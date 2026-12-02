// app/api/apiUtils/ingest/store.js
// Parse a packet, resolve position, store telemetry, and raise alarms — for BOTH
// registered and unregistered devices, so everything is visible in TCP logs.
//   parse -> lookup device by IMEI (found or not) -> geolocate (if no fix)
//         -> insert device_telemetry -> alarm engine -> (registered) update state + alarms
// Unregistered IMEIs are still stored (device_id NULL) and also quarantined in
// unknown_logs, so you can see exactly what's arriving before you register them.
import { findDeviceByImei, touchDeviceLastSeen, recordHeartbeat, markDeviceOnlineIfOffline, setBatteryPending, setGeofenceState } from "../dataControl/devices.js";
import { hasOpenCriticalAlarm } from "../dataControl/deviceCommands.js";
import { isHeartbeatStatus } from "./heartbeat.js";
import { insertDeviceLog, insertUnknownLog } from "../dataControl/deviceLogs.js";
import { insertTelemetry, updateDeviceState, getSiteLatLng, recentVoltages } from "../dataControl/telemetry.js";
import { fuelGauge } from "./batteryModel.js";
import { insertLiveAlarm, clearOpenAlarm, disturbanceDecision } from "../dataControl/alarms.js";
import { toTelemetry } from "./parse.js";
import { evaluate, resolveConfig, ALARM_TYPES } from "./alarmEngine.js";
import { notifyAlarmRaised, notifyDisturbanceEarly } from "../notify/alarmNotify.js";
import { onDisturbancePacket } from "./disturbanceEscalation.js";
import { notifyTestAlarmPush } from "../notify/testAlarmPush.js";
import { geolocate, reverseGeocodeRoad } from "./geolocate.js";
import { isSiteUnderTest } from "./siteUnderTest.js";
import { ensureOfflineSweep } from "./offlineSweep.js";
import { escalateIncidentTracking } from "./incidentTracking.js";

// Per-device motion/geofence state (keyed by device id, or imei when unregistered).
function motionState(key) {
  if (!globalThis.__agMotion) globalThis.__agMotion = new Map();
  let s = globalThis.__agMotion.get(key);
  if (!s) { s = { breached: false, dyn: [], lastSteps: null, batt: [] }; globalThis.__agMotion.set(key, s); }
  return s;
}

// Reset a device's per-packet engine state (breach flag, MEMS window, disturbance
// streak) — used by the simulator so each run starts clean and the 4th-packet
// disturbance debounce restarts.
export function resetMotion(key) {
  try {
    const m = globalThis.__agMotion; if (!m) return;
    m.delete(key); m.delete(String(key)); m.delete(Number(key));
  } catch {}
}

// Clear ALL in-memory engine counters — used by the simulator's "reset" so a fresh
// scenario ALWAYS starts the disturbance debounce from zero (raises on the Nth,
// never earlier). Counters simply rebuild from incoming packets.
export function resetAllMotion() { try { globalThis.__agMotion?.clear(); } catch {} }

// Incident cutoff: alarms before this instant (per device key) are NOT grouped into
// new episodes — so a simulator restart forces the next Disturbance to open a fresh
// incident, WITHOUT the system closing any alarms. ms = epoch millis.
export function setIncidentCutoff(key, ms) {
  if (!globalThis.__agIncidentCut) globalThis.__agIncidentCut = new Map();
  globalThis.__agIncidentCut.set(String(key), ms);
}
function getIncidentCutoff(key) {
  const m = globalThis.__agIncidentCut; if (!m) return null;
  return m.get(String(key)) ?? null;
}

/**
 * @param opts.source "test" forces everything this packet raises to be recorded
 *   as a TEST alarm. Used by the batch "send test alarms" drill. A site with an
 *   open technician job does the same thing on its own — see `underTest` below.
 */
export async function resolveAndStore(rec, ip, port, opts = {}) {
  const forcedTest = opts.source === "test";
  // Who to push a DRILL to. A drill has no technician session, so without an
  // explicit recipient the alarm lands in the Tests tab and nobody's phone ever
  // hears about it. batch-ops passes the admin who fired it.
  const pushTo = opts.pushTo ?? null;
  ensureOfflineSweep(); // idempotent — starts the Device Offline sweep once per process
  const view = {
    receivedAt: new Date().toISOString(),
    imei: rec.imei, cmd: rec.cmd,
    fix: rec.fix ?? null, lat: rec.lat ?? null, lng: rec.lng ?? null,
    speed: rec.speed ?? null, course: rec.course ?? null,
    battery: rec.battery ?? null, signal: rec.signal ?? null,
    motionByte: rec.motionByte ?? null,
    deviceTime: rec.deviceTime ?? null, statusHex: rec.statusHex ?? null,
    src: `${ip || "?"}:${port || 0}`,
    deviceName: null, siteName: null, siteId: null, unknown: false,
    alarms: [], geo: null,
  };

  // Lookup by IMEI (SELECT ... WHERE btrim(imei) = btrim($1)).
  let device = null;
  try { device = await findDeviceByImei(rec.imei); } catch (e) { console.error("[ingest] device lookup error:", e.message); }
  const known = !!device;

  if (known) {
    view.deviceName = device.device_id || device.imei;
    view.siteName = device.site || null;
    view.siteId = device.site_id || null;
    console.log(`[ingest] device ${rec.imei} -> ${device.device_id || device.id}`);
  } else {
    view.unknown = true;
    console.log(`[ingest] device ${rec.imei} -> UNREGISTERED (stored anyway)`);
    try { await insertUnknownLog({ imei: rec.imei, raw: rec.raw, ip, port }); } catch {}
  }

  // Heartbeats / keepalives carry no telemetry; just bump last_seen for known
  // devices. A device returning from Offline usually sends a bare LK keepalive
  // FIRST (its data UD frame can be hours away on a long interval), so this path
  // must also CLEAR the open Device Offline alarm — not only flip the status.
  // Clearing only in the telemetry branch below left a live, keepaliving device
  // showing a stale Device Offline alarm until its next full report (the
  // "false offline" symptom).
  if (!(rec.cmd === "UD" || rec.cmd === "UD2" || rec.cmd === "AL")) {
    if (known) {
      try { await touchDeviceLastSeen(device.id); } catch {}
      // A heartbeat means it's alive — clear any open Offline alarm AND bring it
      // back online if the sweep had marked it Offline.
      try { await clearOpenAlarm(device.device_id || device.imei, ALARM_TYPES.DEVICE_OFFLINE); } catch {}
      try { await markDeviceOnlineIfOffline(device.id); } catch {}
    }
    return { unknown: !known, view };
  }

  const t = toTelemetry(rec);

  // --- battery: firmware reports raw VOLTAGE; convert to % here ---
  // Use the SETTLED voltage = max over the last ~2 min (rejects post-transmit
  // dips; for a device with only 1–2 recent reports it's just the max available,
  // a safe lower bound). Legacy firmware that still sends a % keeps t.battery.
  if (t.voltage != null) {
    let recent = [];
    // Average a window of recent readings (kills report-to-report jitter) and run the
    // software fuel gauge: it holds or eases DOWN and never bounces back up (a primary
    // LiMnO2 cell never recharges), so we never get "15% then 20% then 15%".
    // Tune the averaging window with INGEST_BATTERY_WINDOW_MIN.
    const winMin = Number(process.env.INGEST_BATTERY_WINDOW_MIN) || 15;
    if (device?.id) { try { recent = await recentVoltages(device.id, winMin); } catch {} }
    // device.battery = the last displayed % for this device (the gauge's memory).
    const prevPct = device && Number.isFinite(Number(device.battery)) ? Number(device.battery) : null;
    const { percent } = fuelGauge(t.voltage, recent, prevPct);
    if (percent != null) t.battery = percent;
  }
  view.battery = t.battery ?? null;
  view.voltage = t.voltage ?? null;

  // --- resolve position BEFORE writing the row ---
  if (t.fixValid) {
    t.accuracy = 10; t.locSource = "gps"; t.geoError = null;
    view.geo = { source: "gps", lat: t.lat, lng: t.lng, accuracy: 10 };
    console.log(`[ingest] ${rec.imei} GPS fix ${t.lat},${t.lng} ±10m`);
  } else if (t.cells.length || t.wifi.length) {
    t.locSource = "network";
    try {
      const g = await geolocate({ cells: t.cells, wifi: t.wifi, mcc: t.mcc, mnc: t.mnc });
      // Stamp which provider located it (Google/Unwired) and the Unwired trial
      // snapshot into geo_raw under _ag, so the packet card can show both without
      // a schema change. _ag = AssetGuard meta (not part of the provider payload).
      const agMeta = {};
      if (g.provider) agMeta.provider = g.provider;
      if (g.trials) agMeta.trials = g.trials;
      t.geoRaw = g.raw
        ? { ...g.raw, ...(Object.keys(agMeta).length ? { _ag: agMeta } : {}) }
        : (Object.keys(agMeta).length ? { _ag: agMeta } : null);
      if (g.location && g.location.lat != null) {
        t.lat = g.location.lat; t.lng = g.location.lng; t.accuracy = g.location.accuracy;
        t.networkLocated = true; t.geoError = null; t.locSource = g.source || "network";
        // Which network provider located it (google | unwired). The alarm engine
        // reads this to NOT raise a geofence from an Unwired Labs fix — those are
        // too coarse to trust for a fence. Everything else still uses the fix.
        t.geoProvider = g.provider || "google";
        view.geo = { source: t.locSource, provider: g.provider || "google", lat: t.lat, lng: t.lng, accuracy: t.accuracy, raw: g.raw };
        console.log(`[ingest] ${rec.imei} geolocation OK (${t.locSource} via ${g.provider || "google"}) ${t.lat},${t.lng} ±${t.accuracy}m (from ${t.cells.length} cells, ${t.wifi.length} wifi)`);
      } else {
        t.geoError = g.error || "geolocation failed to compute a position";
        view.geo = { source: "network", error: t.geoError, raw: g.raw };
        console.error(`[ingest] ${rec.imei} geolocation FAILED: ${t.geoError} — raw:`, JSON.stringify(g.raw));
      }
    } catch (e) {
      t.geoError = `geolocation failed to compute a position (${e?.message || "error"})`;
      view.geo = { source: "network", error: t.geoError };
      console.error(`[ingest] ${rec.imei} geolocation ERROR:`, e?.message || e);
    }
  } else {
    t.geoError = "no GPS fix and no cell/Wi-Fi data in this packet to locate from";
    view.geo = { source: "none", error: t.geoError };
  }

  view.status = t.status;
  view.fixValid = t.fixValid;
  view.networkLocated = t.networkLocated;
  view.memsDynamic = t.mems?.dynamic ?? null;
  view.cells = t.cells; view.wifi = t.wifi;
  view.accuracy = t.accuracy; view.locSource = t.locSource; view.geoError = t.geoError ?? null;

  // 1) legacy raw-ish log (known devices only — it's the device_logs feed)
  if (known) {
    try {
      await insertDeviceLog({
        deviceId: device.id, siteId: device.site_id, imei: rec.imei,
        deviceTime: rec.deviceTime, fix: rec.fix, lat: t.lat, lng: t.lng,
        speed: rec.speed, course: rec.course, statusHex: rec.statusHex,
        event: rec.cmd === "AL" ? "Alarm" : null,
        mcc: rec.mcc, mnc: rec.mnc, lac: rec.lac, cellId: rec.cellId,
        raw: rec.raw, ip, port,
      });
    } catch {}
  }

  // 2) alarm engine (uses defaults + no site for unregistered devices)
  const devForEngine = device || { imei: rec.imei, device_id: null, config: {} };
  let site = null;
  if (known) { try { site = await getSiteLatLng(device.site_id); } catch {} }
  // IS THIS DEVICE UNDER TEST?
  //
  // True when a technician has an open job covering it — matched by the device's
  // SITE, or by the device being named in the session's device list. The second
  // matters: a tracker being installed usually has no site_id yet.
  //
  // While true, NOTHING this device reports is a real alarm — not the
  // disturbance the technician meant to cause, not the geofence trip from
  // carrying it to the van, not the offline blip from cutting its power. It is
  // all testing, and it is all recorded as such.
  //
  // Note what this does NOT do: it does not touch the engine. The rules below
  // decide what happened exactly as they always have. This decides only whether
  // what happened was real.
  let testWhy = { underTest: forcedTest, sessionId: null, via: forcedTest ? "drill" : "" };
  if (!forcedTest && known) {
    testWhy = await isSiteUnderTest({
      siteId: device.site_id,
      deviceIdText: device.device_id || device.imei,
      deviceStatus: device.status,
    });
  }
  const underTest = !!testWhy.underTest;
  const alarmSource = underTest ? "test" : "device";

  let alarms = [];
  const engineState = motionState(known ? device.id : `imei:${rec.imei}`);
  // Seed the battery-pending flag from the device row (persisted, so it survives a
  // restart in the 12–24 h gap between the two confirming readings). For unknown
  // devices there is no row, so the in-memory value stands.
  if (known) {
    engineState.battPending = device.batt_pending_since
      ? { since: new Date(device.batt_pending_since).toISOString(),
          pct: Number(device.batt_pending_pct) }
      : null;
    // Seed the geofence streak + last-accepted position (persisted, so the 3-reading
    // confirmation and the plausibility check survive a restart).
    engineState.geoOutCount = Number(device.geofence_out_count) || 0;
    engineState.geoOutSince = device.geofence_out_since ? new Date(device.geofence_out_since).toISOString() : null;
    engineState.geoRaised = !!device.geofence_raised;
    engineState.geoLast = device.geofence_last_lat != null
      ? { lat: Number(device.geofence_last_lat), lng: Number(device.geofence_last_lng),
          at: device.geofence_last_at ? Date.parse(device.geofence_last_at) : Date.now() }
      : null;
  }
  try { alarms = evaluate(t, devForEngine, site, engineState) || []; } catch (e) { console.error("[ingest] engine error:", e.message); }
  const alarmTypes = alarms.map((a) => a.type);
  view.alarms = alarms;

  // Critical Motion records the road it's on. The engine flags it on EVERY moving
  // packet, so look the road up at most once per 5 minutes per registered device.
  let road = null;
  if (known && alarms.some((a) => a.type === ALARM_TYPES.CRITICAL_MOTION) && t.lat != null && t.lng != null) {
    if (engineState.roadAt && Date.now() - engineState.roadAt < 5 * 60 * 1000) {
      road = engineState.road;
    } else {
      try { road = await reverseGeocodeRoad(t.lat, t.lng); } catch {}
      engineState.road = road;
      engineState.roadAt = Date.now();
    }
    if (road) view.road = road;
  }

  // 3) normalized telemetry — stored for BOTH known and unknown (device_id may be NULL)
  let telemetryId = null;
  try {
    telemetryId = await insertTelemetry({ ...t, deviceId: device?.id ?? null, siteId: device?.site_id ?? null, ip, port, alarms: alarmTypes });
  } catch (e) { console.error("[ingest] telemetry insert error:", e.message); }

  // 4) registered devices: keep live state fresh + persist alarms to All Alarms/speaker
  if (known) {
    try { await updateDeviceState(device.id, t); } catch { try { await touchDeviceLastSeen(device.id); } catch {} }
    // The device just reported, so it isn't offline — clear any open offline alarm
    // AND flip its status back to Live if the sweep had marked it Offline.
    try { await clearOpenAlarm(device.device_id || device.imei, ALARM_TYPES.DEVICE_OFFLINE); } catch {}
    try { await markDeviceOnlineIfOffline(device.id); } catch {}

    const deviceIdText = device.device_id || device.imei;

    // Geofence streak + last-accepted position: the engine updates these in
    // engineState and sets geoDirty when an accepted reading changed them. Persist
    // so the 3-reading confirmation and plausibility survive a restart.
    if (engineState.geoDirty) {
      try {
        await setGeofenceState(device.id, {
          outCount: engineState.geoOutCount || 0,
          outSince: engineState.geoOutSince || null,
          raised: !!engineState.geoRaised,
          lastLat: engineState.geoLast?.lat ?? null,
          lastLng: engineState.geoLast?.lng ?? null,
          lastAtMs: engineState.geoLast?.at ?? null,
        });
      } catch {}
    }

    // Battery two-reading rule: persist the pending flag the engine just updated,
    // and act on its clear signals. Only when THIS packet carried a battery
    // reading — a packet without one leaves the flag and any open alarm untouched.
    // (The confirming raise itself is handled in the otherAlarms loop below.)
    if (t.battery != null && Number.isFinite(Number(t.battery))) {
      const prevSince = device.batt_pending_since ? new Date(device.batt_pending_since).toISOString() : null;
      const newSince = engineState.battPending?.since ?? null;
      const prevPct = device.batt_pending_pct != null ? Number(device.batt_pending_pct) : null;
      const newPct = engineState.battPending?.pct ?? null;
      if (prevSince !== newSince || prevPct !== newPct) {
        try { await setBatteryPending(device.id, engineState.battPending ?? null); } catch {}
      }
      if (engineState.battClearNormal) {
        // Back to normal → clear any open battery alarm (no second confirmation).
        try { await clearOpenAlarm(deviceIdText, ALARM_TYPES.LOW_BATTERY); } catch {}
        try { await clearOpenAlarm(deviceIdText, ALARM_TYPES.CRITICAL_LOW_BATTERY); } catch {}
      } else if (engineState.battSupersede) {
        // Escalated Low → Critical: retire the now-superseded Low.
        try { await clearOpenAlarm(deviceIdText, engineState.battSupersede); } catch {}
      }
    }

    const at = t.deviceTime || rec.deviceTime || null;
    // The time marks, not a count. See alarmEngine DEFAULTS.
    const disturbMarks = resolveConfig(device);
    const disturbMemsMg = resolveConfig(device).disturb_mems_mg;   // net-vector disturbance floor

    // Two DIFFERENT day-scoped anchors — they must not be conflated:
    //   • dayStartIso — start of the report's EAT day. Used as the INCIDENT-TYING
    //     window so Disturbance → Geofence → Critical on the same device/day always
    //     share one incident (a new day is a new incident). This is NOT moved by a
    //     simulator reset, so simulating the geofence/critical AFTER the disturbance
    //     (even with a reset in between) still ties them to that day's disturbance.
    //   • countSince — same day start, but never earlier than a simulator-restart
    //     cutoff. Used ONLY as the disturbance COUNT lower bound, so each sim run
    //     restarts the 1-2-3-4 count (raise on the 4th, not the 1st).
    const atMs = Date.parse(at || "") || Date.now();
    const eat = new Date(atMs + 3 * 3600 * 1000);                  // shift to EAT wall clock
    const eatMidnightMs = Date.UTC(eat.getUTCFullYear(), eat.getUTCMonth(), eat.getUTCDate()) - 3 * 3600 * 1000;
    const dayStartIso = new Date(eatMidnightMs).toISOString();     // incident-tying window only
    // Disturbance count is CLOSE-driven, NOT day-scoped: it resets when the last
    // disturbance alarm is closed. The only extra floor is a simulator-reset cutoff.
    const simCut = getIncidentCutoff(device.id) || 0;
    const simCutIso = simCut ? new Date(simCut).toISOString() : null;

    // Raise a (non-disturbance) alarm + notify its site contacts. Returns the row
    // (null when de-duped within today's incident, or when a test alarm of this
    // kind is already open for this device).
    //
    // While the site is under test the row is still written — a geofence trip
    // from carrying a tracker to the van is worth recording, and the technician
    // can see and close it — but NOBODY IS NOTIFIED. Sending a response team to
    // a site somebody is booked to be working on is the failure this prevents.
    async function raiseAndNotify(a) {
      try {
        const isGeo = a.type === ALARM_TYPES.GEOFENCE_EXIT;
        const row = await insertLiveAlarm({
          alarmType: a.type, value: a.value, deviceIdText,
          site: device.site || null, serial: device.imei || rec.imei,
          // A GEOFENCE_EXIT stores the CONFIRMING READING's position (you need to
          // know where the device actually was), plus its source / accuracy / streak
          // start in `details`. Every other alarm keeps the SITE location.
          lat: isGeo ? (a.lat ?? site?.lat) : (site?.lat ?? a.lat),
          lng: isGeo ? (a.lng ?? site?.lng) : (site?.lng ?? a.lng),
          road: a.type === ALARM_TYPES.CRITICAL_MOTION ? road : undefined,
          at, incidentSince: dayStartIso,
          source: alarmSource,
          details: isGeo
            ? { source: a.geoSource, accuracy: a.geoAccuracy, out_since: a.geoSince, out_count: a.geoOutCount }
            : undefined,
        });
        if (row && underTest) {
          notifyTestAlarmPush(row, { siteId: device.site_id, deviceIdText, pushTo, drill: forcedTest });
          console.log(`[alarm] ${a.type} → TEST ALARM ${row.id} (site under test — no escalation)`);
        } else if (row) {
          console.log(`[NOTIFY] firing for ${row.id} (${row.name}, ${row.priority}) site_id=${device.site_id}`);
          // Fire-and-forget: alarm ingestion must NEVER wait on send round-trips.
          // notifyAlarmRaised dispatches the SMS first-thing and handles its own errors.
          notifyAlarmRaised(row, { siteId: device.site_id, deviceStatus: device.status, deviceArmed: device.armed, deviceMuteUntil: device.mute_until })
            .catch((e) => console.error("[NOTIFY] hook error:", e?.message || e));
          // A genuine Geofence breach or Critical Motion arms INCIDENT TRACKING:
          // push the device to 6-min reporting so it can be followed live, and start
          // the 30-min dead window. Idempotent (one incident per device). Never for a
          // test alarm — a technician's drill must not re-task the tracker.
          if (a.type === ALARM_TYPES.GEOFENCE_EXIT || a.type === ALARM_TYPES.CRITICAL_MOTION) {
            escalateIncidentTracking(device).catch((e) => console.error("[incident] escalate hook:", e?.message || e));
          }
        } else {
          console.log(`[alarm] ${a.type} not raised (already open) — no notification`);
        }
        return row;
      } catch (e) { console.error("[alarm] insert error:", e?.message || e); return null; }
    }

    // ESCALATION ORDER (per device, per EAT day): Disturbance MUST be raised before
    // a Geofence alarm, and Geofence before Critical Motion — even when one packet
    // carries several. So we process disturbance first, then gate the rest on what
    // is already raised in the system. Other alarms (battery, temperature, offline,
    // low-data) are not part of the chain and fire normally.
    const isDisturbType = (ty) => ty === ALARM_TYPES.DISTURBANCE || ty === ALARM_TYPES.DISTURBANCE_TECH;

    // HEARTBEAT GATE. A clean idle report (status 00000008/09) with NO open/acked
    // Critical alarm is a heartbeat. It never raises DISTURBANCE (an idle check-in is
    // not a knock), but it CAN raise Geofence / Critical Motion if the device woke up
    // in an outside location — subject to the normal de-dupe (insertLiveAlarm won't
    // re-raise while one is open/acked), plus battery. Because a heartbeat requires NO
    // open/acked Critical to begin with, this is exactly "raise only if not already
    // open/acked". While a Critical is live the device isn't a heartbeat at all.
    let isHeartbeat = false;
    if (isHeartbeatStatus(rec.statusHex)) {
      try { isHeartbeat = !(await hasOpenCriticalAlarm(deviceIdText, device.imei || rec.imei)); }
      catch { isHeartbeat = false; }
    }
    if (isHeartbeat) {
      try { await recordHeartbeat(device.id); } catch {}
      const dropped = alarms.filter((a) => isDisturbType(a.type)).map((a) => a.type);
      if (dropped.length) console.log(`[heartbeat] ${deviceIdText} idle check-in — dropped disturbance ${dropped.join(",")} (geofence/critical still allowed)`);
      alarms = alarms.filter((a) => !isDisturbType(a.type));
    }

    const disturbAlarms = alarms.filter((a) => isDisturbType(a.type));
    const geoAlarms = alarms.filter((a) => a.type === ALARM_TYPES.GEOFENCE_EXIT);
    const critAlarms = alarms.filter((a) => a.type === ALARM_TYPES.CRITICAL_MOTION);
    const otherAlarms = alarms.filter((a) =>
      !isDisturbType(a.type) && a.type !== ALARM_TYPES.GEOFENCE_EXIT && a.type !== ALARM_TYPES.CRITICAL_MOTION);

    // --- 1) DISTURBANCE ---
    //
    // REAL: the graduated rule, untouched. #1 ignore, #2/#3 early warning by SMS
    // and email, #4 raise. One bump is wind, a lorry, a gate; four in a window
    // means something is really happening.
    //
    // TEST: raises on the FIRST disturbance, and notifies nobody.
    //
    // The two never mix. `alarmSource` already decided which this is — the site
    // has an open technician job, or a drill was fired — and that decision is
    // about whether the alarm is REAL, not about how severe it is. So a test
    // does not get a lower threshold; it skips the threshold, because the
    // threshold exists to answer "is somebody interfering with this asset?" and
    // we already know the answer is no.
    //
    // Raising on the first packet is the whole point: a technician shakes a
    // tracker once and needs THAT shake to produce a row, because the row is the
    // proof the device works and the thing their app polls for. Under the
    // graduated rule their first three shakes produced nothing at all, so a
    // perfectly good tracker failed its own test.
    if (disturbAlarms.length) {
      // ONE LINE THAT ANSWERS THE QUESTION.
      //
      // "The device isn't raising test alarms" was impossible to diagnose from
      // the log, because a skipped test and a skipped real disturbance printed
      // the same thing. This says which path the packet took and why, every
      // time, before anything is decided.
      console.log(
        `[underTest] ${deviceIdText} site=${device.site_id ?? "(none)"} → ` +
        (underTest
          ? `TEST (session ${testWhy.sessionId ?? "?"}, matched by ${testWhy.via})`
          : `REAL (${testWhy.via})`)
      );
    }

    for (const a of disturbAlarms) {
      try {
        if (alarmSource === "test") {
          const row = await insertLiveAlarm({
            alarmType: a.type, value: a.value, deviceIdText,
            site: device.site || null, serial: device.imei || rec.imei,
            lat: site?.lat ?? a.lat, lng: site?.lng ?? a.lng, at,
            incidentSince: dayStartIso, source: "test",
          });
          // No notifyAlarmRaised, ever. Waking the escalation chain for a
          // technician testing their own work is the thing this exists to stop.
          //
          // A PUSH is different: it goes only to the technician who opened the
          // job, and it is the whole reason they can put the phone in a pocket.
          // The app's own poll dies with its process; this does not.
          notifyTestAlarmPush(row, { siteId: device.site_id, deviceIdText, pushTo, drill: forcedTest });
          console.log(`[disturbance] ${deviceIdText} → TEST ALARM ${row?.id || "(none)"}`);
          continue;
        }

        // REAL disturbance is handled AFTER this loop by the timer-driven ladder.
      } catch (e) { console.error("[disturbance] gate error:", e?.message || e); }
    }

    // REAL disturbance → the TIMER-DRIVEN ladder owns Warning 1, Warning 2 and the
    // raise (see ingest/disturbanceEscalation.js). Warning 1 fires on this first
    // packet; a background sweep then carries the climb forward on the clock, so
    // Warning 2 and the alarm still fire even if the device goes silent. One call
    // per packet keeps the episode alive and nudges the clock.
    if (alarmSource !== "test" && disturbAlarms.length) {
      const a0 = disturbAlarms[0];
      onDisturbancePacket({
        deviceIdText, serial: device.imei || rec.imei, site: device.site || null,
        siteId: device.site_id, deviceStatus: device.status, deviceArmed: device.armed,
        deviceMuteUntil: device.mute_until, value: a0.value, lat: site?.lat, lng: site?.lng,
      }).catch((e) => console.error("[disturbance] escalation error:", e?.message || e));
    }

    // ORDER, DON'T SUPPRESS. Each alarm fires on its OWN genuine condition (from the
    // engine) — a missing or closed earlier stage never blocks a later one. We just
    // process them in escalation order — Disturbance (above) → Geofence → Critical
    // Motion → others — so when several land in the SAME packet they're recorded in
    // that sequence. De-dupe (one open Geofence / one open Critical per device) and
    // incident grouping live in insertLiveAlarm, so the lifecycle still reads
    // Disturbance → Geofence → Critical under one incident, in true time order.

    // --- 2) GEOFENCE — fires whenever the device is genuinely off-site ---
    for (const a of geoAlarms) await raiseAndNotify(a);

    // --- 3) CRITICAL MOTION — fires whenever motion is genuinely critical ---
    for (const a of critAlarms) await raiseAndNotify(a);

    // --- 4) everything else (battery, temperature, offline, low-data) ---
    for (const a of otherAlarms) await raiseAndNotify(a);
  }

  return { unknown: !known, view };
}
