// app/api/apiUtils/ingest/offlineSweep.js
// -----------------------------------------------------------------------------
// Device Offline detection. No packet can raise "offline" — it's the ABSENCE of
// packets — so a periodic sweep does it: every 15 min, any enrolled device whose
// last_seen is older than its offline window (config.offline_hours, default 24 h)
// raises a DEVICE_OFFLINE (High) alarm. insertLiveAlarm de-dupes per (device,type)
// so a device that stays offline doesn't stack rows. When the device reports again,
// store.js calls clearOpenAlarm(...) to close the offline alarm automatically.
//
// Runs in-process (like the port listeners). ensureOfflineSweep() is idempotent —
// it starts the interval once per process and is safe to call from any route.
// -----------------------------------------------------------------------------
import { listStaleDevices, setDeviceStatus } from "../dataControl/devices.js";
import { insertLiveAlarm, clearOpenAlarm } from "../dataControl/alarms.js";
import { hasOpenCriticalAlarm, reconcilePowerOffs } from "../dataControl/deviceCommands.js";
import { runIncidentSweep } from "./incidentTracking.js";
import { deviceDataUsage } from "../dataControl/dataUsage.js";
import { query } from "../s_env/db.js";
import { DEFAULTS, ALARM_TYPES } from "./alarmEngine.js";

// LOW_DATA fires when a device's remaining bundle drops to 10% (or less) of what
// it was assigned; it clears again once the bundle is reset or auto-renews.
const LOW_DATA_PCT = 0.10;

const SWEEP_MS = 15 * 60 * 1000; // 15 min cadence

// OPERATIONAL PAUSE for Device Offline detection. Set app_config 'offline_sweep'.pause_until
// to an ISO timestamp to STOP the sweep flagging devices Offline / raising DEVICE_OFFLINE
// until then (the rest of the maintenance sweep still runs). Auto-expires once the time
// passes; delete the key to resume early. Returns the ISO string while paused, else null.
async function offlineDetectionPauseUntil() {
  try {
    const { rows } = await query(`SELECT (value->>'pause_until_epoch')::bigint AS e FROM app_config WHERE key = 'offline_sweep'`);
    const e = rows[0]?.e != null ? Number(rows[0].e) : null;
    if (!e) return null;
    const ms = e * 1000;
    return Date.now() < ms ? new Date(ms).toISOString() : null;
  } catch { return null; }
}

export async function runOfflineSweep() {
  let raised = 0;
  try {
    // Operational pause: when set, skip Device Offline flagging (no DEVICE_OFFLINE
    // alarms, no status flips) — the maintenance tasks below still run. Self-clears.
    const pauseUntil = await offlineDetectionPauseUntil();
    if (pauseUntil) console.log(`[offlineSweep] Device Offline detection PAUSED until ${pauseUntil} — not flagging devices Offline this run`);
    const stale = pauseUntil ? [] : await listStaleDevices(DEFAULTS.offline_hours);
    for (const d of stale) {
      const hrs = Math.floor(Number(d.hours_silent) || 0);
      const age = hrs >= 48 ? `${Math.floor(hrs / 24)} d` : `${hrs} h`;
      const idText = d.device_id || d.imei;
      // A device that went dark WHILE a Critical alarm is open/acked still flips to
      // OFFLINE (the owner wants a raised alarm to be able to trigger the offline
      // status too), but we do NOT raise a SEPARATE Device Offline alarm on top of
      // the open Critical — that incident is already the active alert.
      let inIncident = false;
      try { inIncident = await hasOpenCriticalAlarm(idText, d.imei); } catch { inIncident = false; }
      if (inIncident) {
        try {
          if (String(d.status || "").toLowerCase() !== "offline") {
            await setDeviceStatus(d.id, "Offline");
            console.log(`[offlineSweep] ${idText} silent during an open alarm → status OFFLINE`);
          }
        } catch (e) { console.error("[offlineSweep] set-offline (incident) error:", e?.message || e); }
        continue; // status flipped; the open Critical is the alert, no extra offline alarm
      }
      // Routine miss: flip the DEVICE STATUS to Offline so the maps, device list
      // and everywhere that colours by status show it offline (not just an alarm).
      // listStaleDevices already excludes Testing/Maintenance/Inactive, so only a
      // Live device is flipped; it returns to Live the moment it reports again
      // (store.js → markDeviceOnlineIfOffline). setDeviceStatus rolls up to the site.
      try {
        if (String(d.status || "").toLowerCase() !== "offline") {
          await setDeviceStatus(d.id, "Offline");
          console.log(`[offlineSweep] ${idText} silent ${age} → status OFFLINE`);
        }
      } catch (e) { console.error("[offlineSweep] set-offline error:", e?.message || e); }
      // Routine miss: raise Device Offline (auto-clears when a packet next arrives).
      try {
        const row = await insertLiveAlarm({
          alarmType: ALARM_TYPES.DEVICE_OFFLINE,
          value: age,
          deviceIdText: idText,
          site: d.site || null, serial: d.imei || null,
        });
        if (row) raised++;
      } catch (e) { console.error("[offlineSweep] insert error:", e?.message || e); }
    }
    if (stale.length) console.log(`[offlineSweep] ${stale.length} past window → ${raised} offline alarm(s)`);
    // Power-off reconcile: a pwroff that got no ack but the device then went silent
    // means it powered off → set it Inactive + "Powered off". (Devices that ack are
    // already handled instantly in onReply.)
    try { await reconcilePowerOffs({ graceMin: 15 }); }
    catch (e) { console.error("[offlineSweep] poweroff reconcile error:", e?.message || e); }
    // Reconcile site status from devices (all offline → site Offline, etc.).
    // PAUSED together with device-offline detection: the site rollup computes offline
    // from last_seen independently, so without this a site would still flip Offline
    // during the pause even though its devices are being held. Resumes with the sweep.
    if (pauseUntil) {
      console.log("[offlineSweep] site status recompute PAUSED (offline pause active)");
    } else {
      try {
        const { recomputeAllSiteStatuses } = await import("../dataControl/sites.js");
        await recomputeAllSiteStatuses();
      } catch (e) { console.error("[offlineSweep] site recompute error:", e?.message || e); }
    }
    // Drill mode: auto-close test alarms older than 30 min so they don't linger.
    try {
      const { closeStaleTestAlarms } = await import("../dataControl/alarms.js");
      const n = await closeStaleTestAlarms(30);
      if (n) console.log(`[offlineSweep] auto-closed ${n} stale test alarm(s)`);
    } catch (e) { console.error("[offlineSweep] test-alarm close error:", e?.message || e); }
    // Auto-end missions whose alarm was closed 3+ hours ago but the responder
    // never pressed "End mission". Backend-only — the deployed response app is
    // not touched. No photo is required for an administrative auto-close.
    try {
      const { autoEndStaleMissions } = await import("../dataControl/missions.js");
      const n = await autoEndStaleMissions(3);
      if (n) console.log(`[offlineSweep] auto-ended ${n} mission(s) on long-closed alarms`);
    } catch (e) { console.error("[offlineSweep] mission auto-end error:", e?.message || e); }

    // LOW DATA: every active device with a bundle — raise when ≤10% remains,
    // clear when it has recovered (a reset or the monthly/annual auto-renew).
    try {
      const { rows: devs } = await query(
        `SELECT d.id, d.device_id, d.imei, d.config, s.name AS site
           FROM devices d
           LEFT JOIN sites s ON s.id = d.site_id
          WHERE lower(COALESCE(d.status,'')) NOT IN ('inactive','maintenance')`
      );
      let lowData = 0;
      for (const d of devs) {
        let u;
        try { u = await deviceDataUsage(d); } catch { continue; }
        const assigned = Number(u?.assigned_mb) || 0;
        const remaining = u?.remaining_mb;
        if (!assigned || remaining == null) continue;   // no bundle → nothing to warn on
        const idText = d.device_id || d.imei;
        if (remaining <= assigned * LOW_DATA_PCT) {
          try {
            const row = await insertLiveAlarm({
              alarmType: ALARM_TYPES.LOW_DATA,
              value: remaining,                 // "Low Data — N MB left"
              deviceIdText: idText,
              site: d.site || null, serial: d.imei || null,
            });
            if (row) lowData++;
          } catch (e) { console.error("[offlineSweep] low-data insert:", e?.message || e); }
        } else {
          // Recovered above the threshold — resolve any open Low Data alarm.
          try { await clearOpenAlarm(idText, ALARM_TYPES.LOW_DATA); } catch {}
        }
      }
      if (lowData) console.log(`[offlineSweep] ${lowData} low-data alarm(s) raised`);
    } catch (e) { console.error("[offlineSweep] low-data check:", e?.message || e); }
  } catch (e) {
    console.error("[offlineSweep] error:", e?.message || e);
  }
  return raised;
}

export function ensureOfflineSweep() {
  const g = globalThis;
  if (g.__agOfflineSweep) return;
  g.__agOfflineSweep = true;
  // kick one shortly after boot, then on the cadence
  setTimeout(() => { runOfflineSweep(); }, 10 * 1000);
  const timer = setInterval(() => { runOfflineSweep(); }, SWEEP_MS);
  if (timer.unref) timer.unref(); // don't hold the event loop open

  // Test-alarm auto-close on a TIGHT 1-min cadence, so a test alarm closes right at
  // the 30-minute mark (not up to 15 min later, on the main sweep).
  const closeTests = async () => {
    try {
      const { closeStaleTestAlarms } = await import("../dataControl/alarms.js");
      const n = await closeStaleTestAlarms(30);
      if (n) console.log(`[offlineSweep] auto-closed ${n} test alarm(s) at 30 min`);
    } catch (e) { console.error("[offlineSweep] test-close error:", e?.message || e); }
  };
  setTimeout(closeTests, 15 * 1000);
  const testTimer = setInterval(closeTests, 60 * 1000);
  if (testTimer.unref) testTimer.unref();

  // INCIDENT sweep on a TIGHT 2-min cadence so a device that goes dark during a
  // Geofence / Critical Motion incident is declared DEAD close to the 30-min mark
  // (not up to 15 min late on the main sweep), and a resolved incident de-escalates
  // promptly. Scoped to devices actually in incident tracking, so it is cheap.
  const incident = async () => {
    try { await runIncidentSweep(); }
    catch (e) { console.error("[offlineSweep] incident sweep error:", e?.message || e); }
  };
  setTimeout(incident, 20 * 1000);
  const incidentTimer = setInterval(incident, 2 * 60 * 1000);
  if (incidentTimer.unref) incidentTimer.unref();

  console.log("[offlineSweep] started (offline every 15 min · test-close every 1 min · incident every 2 min)");
}
