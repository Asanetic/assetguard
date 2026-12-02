// app/api/apiUtils/ingest/incidentTracking.js
// -----------------------------------------------------------------------------
// INCIDENT TRACKING — when a device genuinely breaches (Geofence) or is being
// carried off while off-site (Critical Motion), two things happen:
//
//   1. ESCALATE the reporting cadence to its fastest — UPT,6 (report every 6 min,
//      the firmware floor) — so the asset can be followed live on the Track page
//      while it is moving. The previous wake interval is remembered so it can be
//      restored once the incident is over (otherwise a device stays on 6-min
//      reporting forever and flattens its primary cell).
//
//   2. Start a tight DEAD WINDOW. A device that is being tracked at 6 min and then
//      goes completely silent for 24 min + 6 min = 30 min (four missed reports +
//      one grace interval) is DECLARED DEAD — the thief has destroyed, shielded or
//      powered it off. The Track page stops its live "waves" and stops showing it
//      as live (see track/live route + TrackDevice.jsx); it revives the instant any
//      frame (data OR keepalive) arrives.
//
// All state lives in devices.config (jsonb) — NO schema change:
//   incident_track_since      ISO — when incident tracking began (presence = armed)
//   wake_before_incident_sec  the wake interval to restore when the incident ends
//   track_dead_at             ISO — stamped once the dead window is crossed (belt
//                             and braces; the Track endpoint also derives it live)
//
// De-escalation (restore the interval, clear the markers) is driven by the sweep
// below once the Geofence / Critical Motion alarm is no longer open.
// -----------------------------------------------------------------------------
import { query } from "../s_env/db.js";
import { queueParamChange } from "../dataControl/deviceCommands.js";
import { setDeviceStatus } from "../dataControl/devices.js";
import { noteEnqueued } from "./commandRunner.js";

// Device statuses this feature drives:
//   "Active Incident" — NEW status: the device is in a live Geofence / Critical
//                       Motion incident and reporting every 6 min.
//   "Inactive"        — reused for a DEAD device: it stopped transmitting during the
//                       incident (sticky; a human reinstates it). "Inactive = dead".
const STATUS_ACTIVE_INCIDENT = "Active Incident";
const STATUS_DEAD = "Inactive";

// The escalated cadence: UPT,6 = report every 6 minutes (the firmware minimum).
const ESCALATED_WAKE_MIN = 6;
const ESCALATED_WAKE_SEC = ESCALATED_WAKE_MIN * 60;

// System default wake interval (24 h) — used as the value to restore when a device
// had no explicit wake interval before the incident, so it returns to daily, not
// to 6-min, after the incident ends.
const DEFAULT_WAKE_SEC = 86400;

// The incident UPT command (escalate to 6-min, and restore afterwards) uses the
// STANDARD command retry policy: the initial send + 3 more, one retry per data stream
// (commandRunner). If the device never acks, the escalation simply isn't applied — and
// the dead-window is tied to the CONFIRMED wake interval, so an un-applied UPT,6 never
// causes a false "dead".

// How many missed reports (at the device's ACTUAL reporting interval) count as DEAD,
// plus one grace interval. Overridable with INCIDENT_DEAD_MISSED (default 4).
const DEAD_MISSED = Math.max(1, Number(process.env.INCIDENT_DEAD_MISSED) || 4);

/**
 * Silence window after which a device IN incident tracking is DEAD — derived from its
 * ACTUAL reporting interval, NOT a fixed 30 min. THIS IS THE CORRECTNESS POINT: a
 * device is only expected to report every 6 min once it has actually ACCEPTED the
 * escalation. commandRunner promotes the LIVE `wake_interval_sec` to 360 only when the
 * device CONFIRMS the `UPT,6` command (an ack); until then it stays the old value
 * (e.g. 24 h). So if the ack never came, the window stays long and we never wrongly
 * declare the device dead for missing 6-min reports it was never switched to send.
 *   confirmed 6-min (360 s)   → (4+1)*360   = 1800 s = 30 min  (the "24 min + 6 min")
 *   not yet applied (86400 s) → (4+1)*86400 = 5 days → never fires on the fast path
 */
export function incidentDeadWindowSec(wakeIntervalSec) {
  const w = Number(wakeIntervalSec);
  const iv = Number.isFinite(w) && w > 0 ? w : DEFAULT_WAKE_SEC;
  return (DEAD_MISSED + 1) * iv;
}

// The two alarm types that arm incident tracking.
const INCIDENT_ALARM_TYPES = ["GEOFENCE_EXIT", "CRITICAL_MOTION"];

/**
 * Arm incident tracking for a device after a REAL Geofence / Critical Motion alarm.
 * Idempotent: once `incident_track_since` is set, a second incident alarm (e.g. the
 * Critical Motion that follows a Geofence) is a no-op. Safe to call fire-and-forget.
 */
export async function escalateIncidentTracking(device) {
  if (!device?.id) return;
  let cfg = {}, imei = device.imei || null, curStatus = null;
  try {
    const { rows } = await query(`SELECT config, imei, status FROM devices WHERE id = $1`, [device.id]);
    cfg = rows[0]?.config || {};
    imei = rows[0]?.imei || imei;
    curStatus = rows[0]?.status || null;
  } catch (e) { console.error("[incident] read error:", e?.message || e); return; }

  if (cfg.incident_track_since) return; // already in incident tracking — nothing to do

  const prevWakeSec = Number(cfg.wake_interval_sec);
  const patch = {
    incident_track_since: new Date().toISOString(),
    wake_before_incident_sec: Number.isFinite(prevWakeSec) ? prevWakeSec : DEFAULT_WAKE_SEC,
  };
  // Remember the status to restore when the incident ends (only if it's a normal
  // operational status — never save "Active Incident" or "Inactive" over a real one).
  if (curStatus && !cfg.status_before_incident &&
      !/^(active incident|inactive)$/i.test(String(curStatus))) {
    patch.status_before_incident = curStatus;
  }
  try {
    await query(
      `UPDATE devices SET config = COALESCE(config,'{}'::jsonb) || $2::jsonb WHERE id = $1`,
      [device.id, JSON.stringify(patch)]
    );
  } catch (e) { console.error("[incident] stamp error:", e?.message || e); }

  // Flip the device status to the new "Active Incident" so it stands out in the
  // device list, maps and detail while the breach is live.
  try { await setDeviceStatus(device.id, STATUS_ACTIVE_INCIDENT); } catch (e) { console.error("[incident] status set error:", e?.message || e); }

  // Queue UPT,6 unless the device is already reporting at (or below) 6 min.
  const alreadyFast = Number.isFinite(prevWakeSec) && prevWakeSec <= ESCALATED_WAKE_SEC;
  if (!alreadyFast) {
    try {
      const res = await queueParamChange({
        ids: [device.id], op: "upt", value: ESCALATED_WAKE_MIN, createdBy: "auto:incident",
      }); // uses the standard retry policy (initial + 3 more, once per data stream)
      if (res && !res.invalid && imei) { try { noteEnqueued(imei); } catch {} }
      console.log(`[incident] ${device.device_id || device.id} escalated → UPT,${ESCALATED_WAKE_MIN} queued (6-min reporting)`);
    } catch (e) { console.error("[incident] UPT queue error:", e?.message || e); }
  } else {
    console.log(`[incident] ${device.device_id || device.id} already at ≤6-min reporting — incident window armed, no UPT re-queued`);
  }
}

/** True while this device still has an OPEN (not Closed) real Geofence / Critical
 *  Motion alarm — i.e. the incident is still live. */
async function stillInIncident(idText, imei) {
  try {
    const { rows } = await query(
      `SELECT 1 FROM alarms
        WHERE alarm_type = ANY($1)
          AND status <> 'Closed' AND source IS DISTINCT FROM 'test'
          AND (device_id = $2 OR serial = $3)
        LIMIT 1`,
      [INCIDENT_ALARM_TYPES, idText || null, String(imei ?? "")]
    );
    return rows.length > 0;
  } catch (e) {
    console.error("[incident] stillInIncident error:", e?.message || e);
    return true; // on error, assume still in incident — never de-escalate on a DB blip
  }
}

/**
 * Sweep devices that are in incident tracking:
 *   • incident still OPEN  → stamp track_dead_at once the 30-min dead window passes
 *     (the Track endpoint derives "dead" live; this is for other surfaces + history).
 *   • incident now CLOSED  → de-escalate: restore the pre-incident wake interval and
 *     clear every incident marker, so the device returns to its normal cadence.
 * Cheap: only ever touches devices with `incident_track_since` set (a handful at a
 * time). Called on a ~2-min cadence from ensureOfflineSweep.
 */
export async function runIncidentSweep() {
  let dead = 0, deescalated = 0;
  let devs = [];
  try {
    const { rows } = await query(
      `SELECT id, device_id, imei, status, config,
              EXTRACT(EPOCH FROM (now() - last_seen))::bigint AS silent_sec
         FROM devices
        WHERE config ? 'incident_track_since'`
    );
    devs = rows;
  } catch (e) { console.error("[incidentSweep] list error:", e?.message || e); return { dead, deescalated }; }
  if (!devs.length) return { dead, deescalated };

  for (const d of devs) {
    const idText = d.device_id || d.imei;
    const cfg = d.config || {};
    const silent = Number(d.silent_sec) || 0;
    // Dead window from the device's ACTUAL (confirmed) interval — so a device whose
    // UPT,6 was never applied (still on its old interval) is NOT declared dead early.
    const deadWindow = incidentDeadWindowSec(cfg.wake_interval_sec);
    const open = await stillInIncident(idText, d.imei);

    if (open) {
      if (silent > deadWindow) {
        // Crossed the dead window → DECLARE DEAD: stamp it and flip the status to
        // Inactive ("Inactive = dead"). Only on the transition in.
        if (!cfg.track_dead_at) {
          try {
            await query(
              `UPDATE devices SET config = COALESCE(config,'{}'::jsonb) || jsonb_build_object('track_dead_at', now()::text) WHERE id = $1`,
              [d.id]
            );
            await setDeviceStatus(d.id, STATUS_DEAD);
            dead++;
            console.log(`[incidentSweep] ${idText} silent ${Math.round(silent / 60)} min during incident → DEAD (status Inactive)`);
          } catch (e) { console.error("[incidentSweep] dead set error:", e?.message || e); }
        }
      } else if (cfg.track_dead_at) {
        // It was declared dead but has started reporting again within the window →
        // REVIVE: clear the dead stamp and put it back to Active Incident.
        try {
          await query(`UPDATE devices SET config = config - 'track_dead_at' WHERE id = $1`, [d.id]);
          await setDeviceStatus(d.id, STATUS_ACTIVE_INCIDENT);
          console.log(`[incidentSweep] ${idText} transmitting again → revived (status Active Incident)`);
        } catch (e) { console.error("[incidentSweep] revive error:", e?.message || e); }
      }
      continue;
    }

    // Incident resolved (no open Geofence / Critical Motion). Was it dead at the end?
    const wasDead = !!cfg.track_dead_at || /^inactive$/i.test(String(d.status || ""));
    const restoreSec = Number(cfg.wake_before_incident_sec);
    const restoreStatus = cfg.status_before_incident || "Live";

    // Clear every incident marker.
    try {
      await query(
        `UPDATE devices
            SET config = (config - 'incident_track_since' - 'wake_before_incident_sec' - 'track_dead_at' - 'status_before_incident')
          WHERE id = $1`,
        [d.id]
      );
    } catch (e) { console.error("[incidentSweep] clear markers error:", e?.message || e); }

    // A DEAD device stays Inactive — it's gone, a human reinstates it. A device that
    // survived the incident goes back to the status it had before (usually Live).
    if (!wasDead) {
      try { await setDeviceStatus(d.id, restoreStatus); } catch (e) { console.error("[incidentSweep] status restore error:", e?.message || e); }
    }

    // Only re-queue a wake change if it actually differs from the escalated 6 min.
    if (Number.isFinite(restoreSec) && restoreSec > ESCALATED_WAKE_SEC) {
      const mins = Math.round(restoreSec / 60);
      if (mins >= 6 && mins <= 1440) {
        try {
          await queueParamChange({ ids: [d.id], op: "upt", value: mins, createdBy: "auto:incident-restore" });
          if (d.imei) { try { noteEnqueued(d.imei); } catch {} }
        } catch (e) { console.error("[incidentSweep] restore queue error:", e?.message || e); }
      }
    }
    deescalated++;
    console.log(`[incidentSweep] ${idText} incident resolved → ${wasDead ? "left Inactive (dead)" : `restored to ${restoreStatus}`}${Number.isFinite(restoreSec) ? `, wake → ${Math.round(restoreSec / 60)} min` : ""}`);
  }

  if (dead || deescalated) console.log(`[incidentSweep] ${devs.length} in incident → ${dead} newly dead, ${deescalated} de-escalated`);
  return { dead, deescalated };
}
