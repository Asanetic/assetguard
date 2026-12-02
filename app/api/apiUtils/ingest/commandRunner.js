// app/api/apiUtils/ingest/commandRunner.js
// -----------------------------------------------------------------------------
// Drains the device_command_queue from inside the TCP listener. A tracker is
// usually asleep, so queued commands (firmware UPGRADE, sensitivity GS, …) are
// sent only when the device WAKES. Called by portManager.ingest for every frame.
//
// Firmware lifecycle (the careful one):
//   wake (heartbeat/data) + no open critical alarm  -> send *HQ,IMEI,UPGRADE#  (status: sent)
//   device replies *HQ,IMEI,V4,UPGRADE#             -> acked
//   device resumes sending DATA after that ack      -> confirmed  (success)
//   no reply by the next heartbeat                  -> resend (until max_attempts)
// Other commands (kind='command', e.g. GS,15) skip the critical-alarm gate and
// are CONFIRMED as soon as the device replies — they apply almost immediately.
//
// A 20 s in-memory cache of "which IMEIs have an active job" keeps the per-frame
// hot path off the DB except for devices that actually have work queued. The
// cache is refreshed from the DB so jobs enqueued by the (possibly separate) web
// process are picked up within the refresh window.
// -----------------------------------------------------------------------------
import {
  getActiveJob, markSent, markAcked, markConfirmed, markFailed,
  firmwareHeldByAlarm, sweepStalled, paramSyncForCommand, commandArg,
} from "../dataControl/deviceCommands.js";
import { setDeviceStatus } from "../dataControl/devices.js";
import { getFirmwareConfig } from "../dataControl/appConfig.js";
import { query } from "../s_env/db.js";

const SWEEP_THROTTLE_MS = 20_000;   // how often onWake kicks the stalled-job sweep
// A never-acked firmware job is confirmed when the device resumes DATA, but only
// once the send is at least this old — so a stray data frame right after we put
// UPGRADE on the wire (before the device reboots into the OTA) can't falsely confirm.
const FW_CONFIRM_MIN_SEC = 120;

function C() {
  if (!globalThis.__agCmdRunner) globalThis.__agCmdRunner = { imeis: new Set(), at: 0 };
  return globalThis.__agCmdRunner;
}

// IMMEDIATE DISPATCH. Every frame checks the device's OWN queue directly (see onWake),
// so a queued command — even one enqueued by the separate web process — goes out the
// instant that device's next frame arrives, with no wait for a cache refresh, and each
// connection does this on its own socket, independently. We keep only a THROTTLED kick
// of the stalled-job sweep here so it isn't run on every single frame.
function maybeSweep() {
  const c = C();
  if (Date.now() - c.at > SWEEP_THROTTLE_MS) { c.at = Date.now(); sweepStalled().catch(() => {}); }
}

/** Back-compat no-op: dispatch is now direct on every frame, so there is no cache to
 *  prime. Kept so existing callers (e.g. incident escalation) don't break. */
export function noteEnqueued(imei) { void imei; }

function isData(cmd) { return cmd === "UD" || cmd === "UD2" || cmd === "AL"; }

/**
 * Put the NEXT queued command for this device on the wire RIGHT NOW, on the same
 * live socket, immediately after the previous one finished — instead of waiting
 * for the device's next wake. A tracker that only heartbeats once every 24 h
 * would otherwise apply one command per day; this drains its whole queue while it
 * is awake, one command per reply.
 *
 * Only a brand-new `pending` job is sent. A job already `sent` (on the wire,
 * awaiting its own reply) or `acked` (firmware waiting for its post-upgrade data)
 * is left alone, so we never double-send and never jump a firmware job that is
 * still confirming. Firmware keeps its gate: never pushed while the device has an
 * open critical alarm. No-op when nothing is queued or there is no socket writer.
 */
async function dispatchNext(imei, send) {
  if (typeof send !== "function") return;
  let next;
  try { next = await getActiveJob(imei); } catch { return; }
  if (!next) { try { C().imeis.delete(String(imei)); } catch {} return; }
  if (next.status !== "pending") return;   // 'sent' already out; 'acked' waits for data
  if (next.kind === "firmware") {
    // Held while a real Critical alarm is live — UNLESS the device/site is in
    // Testing/Maintenance, where firmware is always allowed to send.
    try { if (await firmwareHeldByAlarm(next.device_id_text, imei, next.device_id)) return; }
    catch { return; }
  }
  const frame = `*HQ,${imei},${next.command}#`;
  let ok = false;
  try { ok = !!send(frame); } catch { ok = false; }
  if (ok) { try { await markSent(next.id); } catch {} }
}

/**
 * Handle a parsed heartbeat/data frame from a device (called AFTER the platform
 * ACK). `send(frame)` writes bytes to the device's socket and returns bool.
 */
export async function onWake({ imei, cmd, send }) {
  if (!imei) return;
  maybeSweep();
  // Check THIS device's queue directly on every frame — no cached-IMEI gate — so a
  // freshly-queued command is sent the INSTANT the device's next frame arrives.
  let job;
  try { job = await getActiveJob(imei); } catch { return; }
  if (!job) return;

  // Firmware confirmation: the device came back with DATA after acking → success.
  // On confirm, LABEL the device to the latest firmware version (firmware lives on the
  // OEM servers today, so we record the version once the device is reporting again).
  // Firmware CONFIRMATION on data resume = SUCCESS, whether or not the device sent
  // the UPGRADE ack (some devices update without acking — we must not depend on it).
  // On confirm, LABEL the device to the latest firmware version. For a never-acked
  // ('sent') job the send must be at least FW_CONFIRM_MIN_SEC old (guard above).
  if (job.kind === "firmware" && isData(cmd)) {
    const sentMs = job.sent_at ? Date.parse(job.sent_at) : 0;
    const ageSec = sentMs ? (Date.now() - sentMs) / 1000 : 0;
    if (job.status === "acked" || (job.status === "sent" && ageSec >= FW_CONFIRM_MIN_SEC)) {
      try { await markConfirmed(job.id); } catch {}
      try {
        const fw = await getFirmwareConfig();
        if (fw?.latest && job.device_id) {
          await query(`UPDATE devices SET firmware = $2 WHERE id = $1`, [job.device_id, fw.latest]);
          console.log(`[firmware] ${imei} confirmed (${job.status === "acked" ? "acked" : "no ack"}) → labelled ${fw.latest}`);
        }
      } catch (e) { console.error("[firmware] label error:", e?.message || e); }
      // The device is awake and healthy again after the upgrade (this data frame IS
      // the post-upgrade confirmation telemetry) — drain the next queued command now.
      try { await dispatchNext(imei, send); } catch {}
      return;
    }
  }
  if (job.status === "acked") return; // acked, still just waiting for its data frame

  // (Re)send while pending or sent-without-reply.
  if (job.status === "pending" || job.status === "sent") {
    // Firmware only fires when the device has NO open critical alarm — UNLESS the
    // device/site is in Testing/Maintenance, where it's allowed even with an alarm.
    if (job.kind === "firmware") {
      try { if (await firmwareHeldByAlarm(job.device_id_text, imei, job.device_id)) return; } catch { /* if the check fails, don't push firmware */ return; }
    }
    // No reply → RETRY on each DATA STREAM up to max_attempts (default 4: the initial
    // send + 3 more). Once all attempts are spent with no reply, mark it failed.
    if ((job.attempts || 0) >= (job.max_attempts || 4)) {
      // Firmware is NEVER early-failed for a missing ack — the device may be mid-OTA,
      // or may update without acking at all. Stop resending and let the 3h sweep
      // (sweepStalled) conclude it from the send time, acked or not.
      if (job.kind === "firmware") return;
      try { await markFailed(job.id, "no reply after max attempts"); } catch {}
      // A failed synced-config command never took effect on the device — drop the
      // pending target so the ACTIVE value (the last one the device accepted)
      // stands. The details therefore never show a value the device did not take,
      // and the failed job stays visible in the queue/history for a retry.
      const sync = paramSyncForCommand(job.command);
      if (sync && job.device_id) {
        try { await query(`UPDATE devices SET config = config - $2::text WHERE id = $1`, [job.device_id, sync.pending]); } catch {}
      }
      return;
    }
    // RETRY POLICY: a command is (re)sent ONCE PER DATA STREAM. The INITIAL send goes
    // out on ANY frame (so the command leaves as soon as the device appears), but a
    // RESEND of an already-sent command fires ONLY on a data stream (UD/UD2/AL) — not
    // on a bare keepalive — i.e. "retry whenever the device sends a data stream".
    if (job.status === "sent" && !isData(cmd)) return;
    const frame = `*HQ,${imei},${job.command}#`;
    let ok = false;
    try { ok = !!send(frame); } catch { ok = false; }
    if (ok) { try { await markSent(job.id); } catch {} }
  }
}

/**
 * Handle a device reply frame (raw HQ text, e.g. "*HQ,IMEI,V4,UPGRADE#").
 * Matches it to the device's active 'sent' job by the command word.
 */
export async function onReply({ imei, replyText, send }) {
  if (!imei) return;
  // Look the job up directly — a reply must be matched the instant it arrives,
  // regardless of any cache.
  let job;
  try { job = await getActiveJob(imei); } catch { return; }
  if (!job || job.status !== "sent") return;
  const word = String(job.command || "").split(",")[0].trim().toUpperCase(); // UPGRADE, GS, RESET…
  const reply = String(replyText || "").toUpperCase();
  if (word && reply && !reply.includes(word)) return; // a reply for some other command
  try {
    if (job.kind === "firmware") await markAcked(job.id); // firmware still waits for data to confirm
    else await markConfirmed(job.id);                     // other commands are done on ack
    // A confirmed synced-config command (GS motion / update interval / UPT wake)
    // means the device ACCEPTED the new value — NOW promote the pending value to
    // the ACTIVE config key and clear pending. This is the moment the device
    // details flip to the new value; before it, they showed the last value the
    // device actually had. (Heartbeat prediction picks up a new wake interval
    // only here, too.)
    if (job.kind !== "firmware" && job.device_id) {
      const sync = paramSyncForCommand(job.command);
      const arg = sync ? commandArg(job.command) : null;
      if (sync && Number.isFinite(arg)) {
        try {
          await query(
            `UPDATE devices
                SET config = (COALESCE(config,'{}'::jsonb) || jsonb_build_object($2::text, $3::int))
                             - $4::text
              WHERE id = $1`,
            [job.device_id, sync.live, sync.toStored(arg), sync.pending]
          );
          console.log(`[command] ${imei} confirmed ${job.command} → active ${sync.live} = ${sync.toStored(arg)}`);
        } catch (e) { console.error("[command] config promote error:", e?.message || e); }
      }
    }
    // A power-off (deactivate) command: once the device ACKS pwroff, it has actually
    // powered down — mark it INACTIVE (sticky, manual-exit) AND stamp a powered_off
    // flag so the device page can show a clear "Powered off" indicator (distinct from
    // a device that's merely Inactive for another reason).
    if (job.kind === "poweroff" && job.device_id) {
      try { await setDeviceStatus(job.device_id, "Inactive"); } catch {}
      try {
        await query(
          `UPDATE devices
              SET config = COALESCE(config,'{}'::jsonb)
                           || jsonb_build_object('powered_off', true, 'powered_off_at', now()::text)
            WHERE id = $1`,
          [job.device_id]
        );
      } catch (e) { console.error("[command] powered_off flag error:", e?.message || e); }
      console.log(`[command] ${imei} acked pwroff → device set INACTIVE (powered off)`);
    }
    // CHAIN: the device is awake and has just confirmed this command — put the
    // next queued command on the wire immediately, so a whole queue drains in one
    // wake instead of one command per (up to 24 h) heartbeat. Not for firmware
    // (that confirms later via its post-upgrade data, which chains in onWake) and
    // not after a power-off (the device is going down).
    if (job.kind !== "firmware" && job.kind !== "poweroff") {
      try { await dispatchNext(imei, send); } catch {}
    }
  } catch {}
}
