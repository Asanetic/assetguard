// app/api/apiUtils/dataControl/alarms.js
// Asset alarm access — the alarms landing map + list. Severity (priority) is one
// of Critical | High | Medium | Low; status is Open | Acknowledged.
import { query } from "../s_env/db.js";
import { ensureTestWindowTable } from "./technician.js";
import { weatherForAlarm } from "../weather/weather.js";

// `details` (JSONB) carries structured extras on an alarm — currently a geofence
// alarm's { source, accuracy, out_since, out_count }. Added on demand so a server
// that hasn't run db/alarm_details_column.sql still raises alarms. Cached: one
// ALTER per process.
let __alarmDetailsEnsured = null;
function ensureAlarmDetailsColumn() {
  if (__alarmDetailsEnsured) return __alarmDetailsEnsured;
  __alarmDetailsEnsured = query(
    `ALTER TABLE alarms ADD COLUMN IF NOT EXISTS details JSONB`
  ).catch((e) => { __alarmDetailsEnsured = null; throw e; });
  return __alarmDetailsEnsured;
}

// A test alarm is visible to the NOC board ONLY while the device is in its live
// test window — i.e. the technician is actively running the test (after settle)
// and the app is polling test-alarm, which refreshes device_test_window. So the
// test pops on the board at the same moment the app sees it, and fitting/settle
// test alarms never leak onto the board. `alarms.` qualified so it works whether
// the query aliases the table or not (listAlarms + alarmCounts both use `alarms`).
const TEST_IN_WINDOW = `(alarms.source = 'test' AND EXISTS (
  SELECT 1 FROM device_test_window w
   WHERE w.device_id = alarms.device_id
     AND w.polled_at > now() - interval '45 seconds'
     AND alarms.created_at >= w.since))`;

// ---- visibility ------------------------------------------------------------
// SECURITY-side users (security company + security personnel) may see ONLY
// Critical alarms; non-Critical alarms belong to the monitoring company / admins
// / senior users. Callers pass `restrictCritical` (computed from the viewer's
// company via alarmPerms). The legacy role-only helper is kept as a fallback.
const FULL_VIEW_ROLES = new Set(["admin", "superadmin"]);
export function criticalOnly(role) {
  return !FULL_VIEW_ROLES.has(String(role || "").toLowerCase());
}

// Region-scope EXISTS: keep only alarms whose device's site security_region is in the
// caller's regions. Alarms store device_id + serial (imei) + site name; we match the
// device to its site. Returns "" (no filter) when regions is null/undefined.
function regionScopeSql(regions, params) {
  if (!Array.isArray(regions)) return "";
  // Case-insensitive region match (see dataControl/sites.js).
  params.push(regions.map((r) => String(r).toLowerCase()));
  const n = params.length;
  return `EXISTS (SELECT 1 FROM devices d JOIN sites s ON s.id = d.site_id
                   WHERE (d.device_id = alarms.device_id OR d.imei = alarms.serial)
                     AND lower(s.security_region) = ANY($${n}::text[]))`;
}

// List-scope EXISTS: keep only alarms whose device's site is in the caller's
// assigned site list. Returns "" (no filter) when siteIds is null/undefined.
function siteScopeSql(siteIds, params) {
  if (!Array.isArray(siteIds)) return "";
  params.push(siteIds);
  const n = params.length;
  return `EXISTS (SELECT 1 FROM devices d
                   WHERE (d.device_id = alarms.device_id OR d.imei = alarms.serial)
                     AND d.site_id = ANY($${n}::bigint[]))`;
}

export async function listAlarms({ priority, q, status, includeClosed = false, role, restrictCritical, test = "exclude", includeTests = false, regions, siteIds } = {}) {
  const where = [];
  const params = [];
  // The NOC auto-surfacing (includeTests) references device_test_window — make
  // sure it exists so the EXISTS clause never errors the board.
  if (includeTests) { try { await ensureTestWindowTable(); } catch {} }
  const restrict = restrictCritical != null ? restrictCritical : criticalOnly(role);
  const prioOk = priority && priority !== "All" && priority !== "All priorities";
  // Test-alarm visibility:
  //  • test="only"  → the Tests tab: only test rows, unwindowed.
  //  • test="all"   → All Alarms with tests: real + ALL test rows, unwindowed.
  //  • includeTests → the NOC board: real rows, plus test rows ONLY while the
  //                   device is in its LIVE test window (after settle). So a test
  //                   pops at the same time as the app, and fitting/settle test
  //                   alarms stay blocked from the board.
  //  • else         → hide tests (the default control-room view).
  if (test === "only") {
    where.push(`source = 'test'`);
  } else if (test === "all") {
    if (restrict) where.push(`(priority = 'Critical' OR source = 'test')`);
    else if (prioOk) { params.push(priority); where.push(`priority = $${params.length}`); }
  } else if (includeTests) {
    if (restrict) {
      where.push(`((priority = 'Critical' AND source IS DISTINCT FROM 'test') OR ${TEST_IN_WINDOW})`);
    } else {
      where.push(`(source IS DISTINCT FROM 'test' OR ${TEST_IN_WINDOW})`);
      if (prioOk) { params.push(priority); where.push(`(${TEST_IN_WINDOW} OR priority = $${params.length})`); }
    }
  } else {
    where.push(`source IS DISTINCT FROM 'test'`);
    if (restrict) where.push(`priority = 'Critical'`);
    else if (prioOk) { params.push(priority); where.push(`priority = $${params.length}`); }
  }
  const rsql = regionScopeSql(regions, params);
  if (rsql) where.push(rsql);
  const ssql = siteScopeSql(siteIds, params);
  if (ssql) where.push(ssql);
  if (status && status !== "All" && status !== "All statuses") { params.push(status); where.push(`status = $${params.length}`); }
  else if (!includeClosed) where.push(`status <> 'Closed'`); // the map + landing show active alarms only
  if (q && q.trim()) {
    params.push(`%${q.trim().toLowerCase()}%`);
    const i = params.length;
    where.push(`(lower(name) LIKE $${i} OR lower(device_id) LIKE $${i} OR lower(site) LIKE $${i} OR lower(serial) LIKE $${i} OR lower(id) LIKE $${i})`);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  // Latest alarm on top (newest first), regardless of status.
  const { rows } = await query(
    `SELECT * FROM alarms ${clause}
      ORDER BY created_at DESC, id DESC`,
    params
  );
  return rows;
}

/**
 * Drill mode: test alarms stay Open so NOC/field techs can ack them as practice, but
 * they auto-close after a TTL (default 30 min) so they don't linger. They never block
 * real alarms (excluded from the raise de-dupe) and never count in KPIs.
 */
export async function closeStaleTestAlarms(ttlMinutes = 30) {
  try {
    const { rowCount } = await query(
      `UPDATE alarms SET status = 'Closed'
        WHERE source = 'test' AND status <> 'Closed'
          AND created_at < now() - ($1 || ' minutes')::interval`,
      [String(Number(ttlMinutes) || 30)]
    );
    return rowCount;
  } catch (e) { console.error("[closeStaleTestAlarms]", e?.message || e); return 0; }
}

/**
 * Severity counts (Critical/High/Medium/Low EXCLUDE closed, like the prototype),
 * plus the closed total, the open total and critical-open (for the nav badge).
 */
export async function alarmCounts(role, restrictCritical, regions, siteIds) {
  // Test/drill alarms never count toward the KPIs or the nav badge. Scope-filtered
  // so the nav badge / KPI a scoped user sees matches the alarms they can see.
  const cp = [];
  const rsql = regionScopeSql(regions, cp);
  const ssql = siteScopeSql(siteIds, cp);
  const scope = [rsql, ssql].filter(Boolean).map((s) => ` AND ${s}`).join("");
  const { rows } = await query(
    `SELECT priority, status, COUNT(*)::int AS n FROM alarms
      WHERE source IS DISTINCT FROM 'test'${scope}
      GROUP BY priority, status`, cp);
  const bySeverity = { Critical: 0, High: 0, Medium: 0, Low: 0 };
  let open = 0, criticalOpen = 0, closed = 0;
  rows.forEach((r) => {
    if (r.status === "Closed") { closed += r.n; return; } // closed isn't counted in any severity
    bySeverity[r.priority] = (bySeverity[r.priority] || 0) + r.n;
    if (r.status === "Open") { open += r.n; if (r.priority === "Critical") criticalOpen += r.n; }
  });
  // Open TEST alarms in the same scope — reported separately so the UI can show a
  // distinct "installation test" indicator that never mixes with the real totals.
  // Gated by the LIVE test window: this count drives the NOC red bar + siren, so it
  // must only be non-zero while the technician is actively running the test (after
  // settle). Fitting/settle test alarms, and tests whose poll has gone quiet, don't
  // ring here. (Reuses the same scoped params as the counts query above.)
  try { await ensureTestWindowTable(); } catch {}
  const { rows: trows } = await query(
    `SELECT COUNT(*)::int AS n FROM alarms
      WHERE status <> 'Closed'${scope} AND ${TEST_IN_WINDOW}`, cp);
  const openTests = trows[0]?.n || 0;
  const restrict = restrictCritical != null ? restrictCritical : criticalOnly(role);
  // Restricted users only ever see Critical — zero the other tiers and report the
  // open count as the critical-open count (so their badge/speaker match their view).
  if (restrict) {
    return { bySeverity: { Critical: bySeverity.Critical, High: 0, Medium: 0, Low: 0 },
             closed: 0, open: criticalOpen, criticalOpen, openTests };
  }
  return { bySeverity, closed, open, criticalOpen, openTests };
}

// ---- Live alarms raised by the ingest alarm engine -------------------------
// Map the engine's alarm type to the table's (name, priority) shape.
// engine type -> { tier, display name }. Confirmed in claude/alarms-and-severity.md.
const LIVE_META = {
  DISTURBANCE:          { priority: "Critical", name: (v) => `Disturbance${v ? ` — ${v}` : ""}` },
  DISTURBANCE_TECH:     { priority: "Low",      name: () => `Disturbance — tech on site` },
  GEOFENCE_EXIT:        { priority: "Critical", name: (v, o) => `Geofence Violation — ${v} m from site${o?.geoSource ? ` (${o.geoSource})` : ""}` },
  CRITICAL_MOTION:      { priority: "Critical", name: (v, ctx) => `Critical Motion — ${v}${ctx?.road ? ` on ${ctx.road}` : ""}` },
  CRITICAL_LOW_BATTERY: { priority: "High",     name: (v) => `Critical Low Battery — ${v}%` },
  LOW_BATTERY:          { priority: "Medium",   name: (v) => `Low Battery — ${v}%` },
  HIGH_TEMPERATURE:     { priority: "High",     name: (v) => `High Temperature — ${v}°C` },
  DEVICE_OFFLINE:       { priority: "High",     name: () => `Device Offline` },
  LOW_DATA:             { priority: "Medium",   name: (v) => `Low Data — ${v} MB left` },
  NOTIFICATION_FAILED:  { priority: "Medium",   name: () => `Notification Failed To Send` },
};

// Incident (episode) grouping. One Disturbance → one Geofence → one Critical share
// an incident_id. A new Disturbance opens a NEW incident unless the SAME episode is
// still ongoing (an OPEN disturbance for the device within INCIDENT_TTL). Once the
// episode is closed, older than the TTL, or the simulator was restarted (incidentSince
// cutoff), the next Disturbance starts a fresh incident.
const INCIDENT_TTL_MS = 6 * 3600 * 1000;   // 6 hours
const EPISODE_TYPES = new Set(["DISTURBANCE", "GEOFENCE_EXIT", "CRITICAL_MOTION"]);

/**
 * Insert one live alarm, grouped into an incident. Returns the new row, or null
 * when it's a repeat within the same episode (deduped).
 */
/**
 * Every alarm this function actually RAISES, offered to the push channel.
 *
 * `insertLiveAlarm` is the seam because it is the only place that knows the
 * difference between raising an alarm and de-duping one — a de-duped alarm
 * returns null, and a null never reaches here.
 *
 * Note it does NOT distinguish simulated traffic: `mainapp/ingest/simulate`
 * calls `resolveAndStore`, which lands here like any device packet, and the
 * insert stamps `source='device'` on both. Use PUSH_ENABLED=false when
 * exercising the simulator on a server that has Firebase configured.
 *
 * Dynamically imported and never awaited. The dynamic import breaks what would
 * otherwise be a cycle (alarms -> alarmPush -> alarmNotify -> alarms), and not
 * awaiting means a slow or failing FCM call cannot delay a telemetry packet or
 * throw into the ingest path.
 */
function raised(row) {
  if (row) {
    import("../notify/alarmPush.js")
      .then((m) => m.pushAlarmRaised(row, {}))
      .catch((e) => console.error("[push] hook:", e?.message || e));
    // A real CRITICAL alarm (Disturbance / Geofence / Critical Motion — the only
    // Critical-tier types) flips the device to "Active Incident" IF it is currently
    // Live: it's an active, still-reporting device with an open critical event, NOT
    // dead. It reverts to Live when the last critical alarm closes (closeAlarmFull).
    if (row.priority === "Critical" && row.source !== "test") {
      import("./devices.js")
        .then((m) => m.setDeviceActiveIncident(row.device_id, row.serial))
        .catch((e) => console.error("[status] active-incident set:", e?.message || e));
    }
  }
  return row || null;
}

export async function insertLiveAlarm({ alarmType, value, deviceIdText, site, serial, lat, lng, road, at, incidentSince, source = "device", details = null }) {
  // 'test' marks a TEST ALARM — raised by a drill, or by any device at a site
  // with an open technician job. The rest of the platform already understands
  // it: listAlarms hides these from the control room unless asked, the KPI
  // counts leave them out, and the real de-dupe ignores them, so a test can
  // never suppress a real alarm. Still an ordinary row the technician app can
  // find, acknowledge and close.
  const src = source === "test" ? "test" : "device";

  const meta = LIVE_META[alarmType] || { priority: "Medium", name: () => alarmType };

  // A test alarm is labelled AT INSERT, not patched afterwards.
  //
  // The notify layer has always relabelled alarms from a Testing/Maintenance
  // site to "… – test" at Low — but it ran after the row existed, so the row was
  // born as an ordinary alarm and the de-dupe below (which only applies to
  // tests) never fired. Every uplink produced another Disturbance row for the
  // same device. Naming it here makes the row honest from the start and lets one
  // rule cover every test alarm.
  //
  // The suffix and the tier are the platform's existing convention for a test —
  // kept identical so nothing downstream has to learn a second shape.
  const TEST_SUFFIX = " – test";
  const baseName = meta.name(value, { road, geoSource: details?.source });
  const name = src === "test" && !baseName.includes(TEST_SUFFIX.trim())
    ? `${baseName}${TEST_SUFFIX}`
    : baseName;
  const priority = src === "test" ? "Low" : meta.priority;
  // Alarm location is ALWAYS the SITE location. When a caller doesn't supply coords
  // (e.g. the Device Offline sweep) resolve the device's site so it still pins.
  let plat = lat ?? null, plng = lng ?? null;
  if ((plat == null || plng == null) && deviceIdText) {
    try {
      const { rows: sc } = await query(
        `SELECT s.lat, s.lng FROM devices d LEFT JOIN sites s ON s.id = d.site_id
          WHERE d.device_id = $1 OR d.imei = $1 LIMIT 1`, [deviceIdText]);
      if (sc[0]) { if (plat == null) plat = sc[0].lat; if (plng == null) plng = sc[0].lng; }
    } catch (e) { console.error("[insertLiveAlarm] site coord lookup:", e?.message || e); }
  }
  lat = plat; lng = plng;

  // ONE TEST ALARM PER DEVICE PER KIND — REFRESHED, NEVER BLOCKED.
  //
  // The distinction is the whole bug this replaces. The first version returned
  // the existing row untouched, which looked right — one row, no duplicates —
  // and silently deafened the device. The wizard's poll asks for an alarm with
  // `created_at > since`; a row whose timestamp never moves can never satisfy
  // that again. So a single un-closed test alarm meant that tracker could never
  // pass another test, for as long as it stayed open. "No duplicates" became
  // "no alarms".
  //
  // Refreshing keeps both properties at once: the Tests tab still shows exactly
  // one row per device and kind however many uplinks arrive, and that row is
  // always the latest report — so the poll finds it, the notification fires, and
  // the technician sees a current position rather than a stale one.
  //
  // Scoped to OPEN rows: closing one starts a fresh row next time, which is what
  // makes closing meaningful.
  if (src === "test" && deviceIdText) {
    try {
      const { rows: dup } = await query(
        `UPDATE alarms
            SET created_at = now(),
                name       = $3,
                lat        = COALESCE($4, lat),
                lng        = COALESCE($5, lng),
                -- It is happening again: an acknowledged alarm goes back to Open
                -- rather than sitting silently while the device keeps reporting.
                status     = CASE WHEN status = 'Acknowledged' THEN 'Open' ELSE status END
          WHERE id = (
                  SELECT id FROM alarms
                   WHERE device_id = $1 AND alarm_type = $2
                     AND source = 'test' AND status <> 'Closed'
                   ORDER BY created_at DESC
                   LIMIT 1)
        RETURNING *`,
        [deviceIdText, alarmType, name, plat, plng]
      );
      if (dup[0]) {
        console.log(`[test-alarm] ${deviceIdText}/${alarmType} refreshed ${dup[0].id} (no duplicate row)`);
        // Flagged so callers can tell a REFRESH from a first raise. The push
        // hook uses it: one alert per test is the point — a technician shaking a
        // tracker for thirty seconds does not want their phone buzzing on every
        // uplink, and the first one already told them it worked.
        return Object.assign(dup[0], { refreshed: true });
      }
    } catch (e) { console.error("[insertLiveAlarm] test refresh:", e?.message || e); }
  }

  // ---- resolve the incident + per-episode de-dupe --------------------------
  const refMs = at ? Date.parse(at) : Date.now();
  let winStartMs = (Number.isFinite(refMs) ? refMs : Date.now()) - INCIDENT_TTL_MS;
  if (incidentSince) { const s = Date.parse(incidentSince); if (Number.isFinite(s)) winStartMs = Math.max(winStartMs, s); }
  const winStart = new Date(winStartMs).toISOString();
  const refIso = new Date(Number.isFinite(refMs) ? refMs : Date.now()).toISOString();

  let incidentId = null;   // attach to this; null => generate a new incident
  try {
    // The device's active episode: the most recent incident-tagged alarm in the
    // window, no newer than this packet (you cannot join an episode from the
    // future), whose incident is STILL LIVE.
    //
    // AN INCIDENT IS LIVE UNTIL ITS ANCHOR IS CLOSED. The anchor is the alarm
    // that opened it — the earliest row carrying the incident id, normally the
    // disturbance. Closing that is an operator saying "this case is finished",
    // and nothing that happens afterwards belongs to it.
    //
    // Testing `status <> 'Closed'` on ANY member is not the same thing and was
    // the bug: a disturbance closed as a false alarm at 13:24 still had its
    // linked Low Battery sitting open, so the incident stayed alive through it
    // and a Critical Low Battery at 13:30 attached to a case file that had been
    // shut six minutes earlier. It then appeared in the closed alarm's linked
    // list and its lifecycle, below the "Closed" entry — a record that grows
    // after it has been signed off.
    //
    // Long-lived types are exactly the ones that leak this way: a battery alarm
    // stays open for days because the battery is still low, and would keep a
    // closed incident collecting new alarms for as long as it lasts.
    const act = await query(
      `WITH cand AS (
         SELECT a.incident_id, a.created_at
           FROM alarms a
          WHERE a.device_id = $1 AND a.incident_id IS NOT NULL AND a.status <> 'Closed'
            AND a.created_at > $2::timestamptz AND a.created_at <= $3::timestamptz
       )
       SELECT c.incident_id
         FROM cand c
        WHERE COALESCE((
                SELECT anc.status FROM alarms anc
                 WHERE anc.incident_id = c.incident_id
                 ORDER BY anc.created_at ASC, anc.id ASC
                 LIMIT 1), 'Open') <> 'Closed'
        ORDER BY c.created_at DESC
        LIMIT 1`, [deviceIdText, winStart, refIso]);
    const activeInc = act.rows[0]?.incident_id || null;

    const isDisturbType = alarmType === "DISTURBANCE" || alarmType === "DISTURBANCE_TECH";
    if (isDisturbType) {
      // EACH DISTURBANCE IS INDEPENDENT — it always starts a brand-new incident and
      // is NEVER linked to previous alarms of this device (open or closed). A
      // disturbance is always the START of its own case file. (The raise itself is
      // already gated by disturbanceDecision, so we won't double-raise.)
      incidentId = null;
    } else if (EPISODE_TYPES.has(alarmType)) {
      // Geofence / Critical Motion: ONLY ONE open per device at a time. A new one
      // cannot be raised while a previous one of the same type is still open — it
      // must be CLOSED first. (De-dupe is per DEVICE, not per incident, so a new
      // disturbance's incident can't stack a second open geofence/critical.)
      const openSame = await query(
        `SELECT 1 FROM alarms WHERE device_id = $1 AND alarm_type = $2 AND status <> 'Closed' AND source <> 'test' LIMIT 1`,
        [deviceIdText, alarmType]);
      if (openSame.rows[0]) return null;
      // Group under the current disturbance's incident if one is open; else its own.
      incidentId = activeInc;
    } else {
      // non-episode types (battery/temp/offline/…): one open per device+type,
      // tagged onto the active episode if there is one.
      const has = await query(
        `SELECT 1 FROM alarms WHERE device_id = $1 AND alarm_type = $2 AND status <> 'Closed' AND source <> 'test' LIMIT 1`,
        [deviceIdText, alarmType]);
      if (has.rows[0]) return null;
      incidentId = activeInc;
    }
  } catch (e) { console.error("[insertLiveAlarm] incident resolve:", e?.message || e); }

  // ---- insert (COALESCE generates a new incident id when none was attached) --
  const NEWINC = "'INC-' || to_char(now(), 'YYYY') || '-' || nextval('alarms_incident_seq')";

  // WEATHER TAG: CRITICAL-tier alarms only (geofence, critical motion, raised
  // disturbance). Append the rain at the alarm's coordinate to the name
  // ("… [Heavy rain]" / "[Thunderstorm]") and keep the three-provider comparison
  // in details.weather. Reached only AFTER the de-dupe above, so a de-duped alarm
  // costs no lookup. Best-effort and time-boxed — a slow/absent weather service
  // just leaves the alarm un-tagged, never delaying it beyond its own timeout.
  let finalName = name;
  let finalDetails = details;
  if (priority === "Critical" && lat != null && lng != null) {
    try {
      const wx = await weatherForAlarm(lat, lng);
      if (wx && wx.tag) finalName = `${name} ${wx.tag}`;
      if (wx && wx.weather) finalDetails = { ...(details || {}), weather: wx.weather };
    } catch (e) { console.error("[insertLiveAlarm] weather:", e?.message || e); }
  }
  const detailsJson = finalDetails ? JSON.stringify(finalDetails) : null;
  try { await ensureAlarmDetailsColumn(); } catch {}
  try {
    const { rows } = await query(
      // created_at = SERVER time (now()), NOT the device clock. GL trackers often
      // report a wrong/off clock; using it made the raise sort AFTER its own ack/
      // close in the lifecycle log. Server time keeps every lifecycle event on one
      // accurate clock so they read top→bottom in true order. (`at` no longer used.)
      `INSERT INTO alarms (id, name, priority, device_id, site, serial, status, lat, lng, alarm_type, source, road, created_at, incident_id, details)
         SELECT 'ALM-' || to_char(now(), 'YYYY') || '-' || nextval('alarms_live_seq'),
                $1, $2, $3, $4, $5, 'Open', $6, $7, $8, $11, $9, now(),
                COALESCE($10::text, ${NEWINC}), $12::jsonb
       RETURNING *`,
      [finalName, priority, deviceIdText || null, site || null, serial || null,
       lat ?? null, lng ?? null, alarmType, road ?? null, incidentId, src, detailsJson]
    );
    return raised(rows[0]);
  } catch {
    const { rows } = await query(
      `INSERT INTO alarms (id, name, priority, device_id, site, serial, status, lat, lng, alarm_type, source, created_at, incident_id, details)
         SELECT 'ALM-' || to_char(now(), 'YYYY') || '-' || nextval('alarms_live_seq'),
                $1, $2, $3, $4, $5, 'Open', $6, $7, $8, $10, now(),
                COALESCE($9::text, ${NEWINC}), $11::jsonb
       RETURNING *`,
      [finalName, priority, deviceIdText || null, site || null, serial || null,
       lat ?? null, lng ?? null, alarmType, incidentId, src, detailsJson]
    );
    return raised(rows[0]);
  }
}

// ---- Disturbance day-rule -------------------------------------------------
// Decide what to do with an incoming disturbance report, purely from stored data:
//   count = disturbance-bit telemetry reports for this device in the CURRENT run
//           (since `sinceIso` = EAT-midnight, or a later simulator-restart cutoff)
//   'skip'  → count < threshold (the run's 1st..3rd): no alarm.
//   'raise' → count >= threshold AND no open Disturbance for this device today:
//             log the alarm (the 4th).
//   'event' → an open Disturbance already exists for this device today: don't log a
//             new alarm (the 5th and beyond, or a simulator re-run the same day) —
//             the telemetry row itself is the event record.
// A NEW EAT day starts a fresh count and its own open-alarm check, so a genuinely
// new disturbance raises its own alarm even if yesterday's is still open (human
// error left it un-closed) — the alarms just pile up, one per device per day. The
// count is bounded by the reset cutoff so each simulator run restarts at 1 and
// raises on the 4th (never on the 1st just because the day already had reports).
const EAT_TZ = "Africa/Nairobi";
/** Is there an OPEN (not Closed) alarm of the given type(s) for the device, of ANY
 *  age? Used for the Disturbance → Geofence → Critical Motion escalation gate, which
 *  is close-driven (not day-scoped): the chain resets when the alarm is closed. */
export async function hasOpenAlarm(deviceIdText, alarmTypes) {
  const types = Array.isArray(alarmTypes) ? alarmTypes : [alarmTypes];
  try {
    const { rows } = await query(
      `SELECT 1 FROM alarms WHERE device_id = $1 AND alarm_type = ANY($2) AND status <> 'Closed' AND source <> 'test' LIMIT 1`,
      [String(deviceIdText || ""), types]);
    return !!rows[0];
  } catch (e) { console.error("[hasOpenAlarm]", e?.message || e); return false; }
}

/** Is there an OPEN (not Closed) alarm of this type for the device today (EAT)? */
export async function hasOpenAlarmToday(deviceIdText, alarmType, atIso = null) {
  try {
    const { rows } = await query(
      `SELECT 1 FROM alarms
        WHERE device_id = $1 AND alarm_type = $2 AND status <> 'Closed'
          AND (created_at AT TIME ZONE $3)::date = (COALESCE($4::timestamptz, now()) AT TIME ZONE $3)::date
        LIMIT 1`,
      [String(deviceIdText || ""), alarmType, EAT_TZ, atIso || null]
    );
    return !!rows[0];
  } catch (e) { console.error("[hasOpenAlarmToday]", e?.message || e); return false; }
}

/**
 * SQL fragment: exclude telemetry produced by a TEST from the real disturbance
 * streak. `alias` is the device_telemetry alias, `dalias` its devices alias.
 *
 * Without this a test silently changes real-alarm behaviour, which is the one
 * thing the test bypass must never do. Two sources to exclude:
 *
 *   • A DRILL from batch-ops, which feeds packets through the live pipeline with
 *     src_ip = 'batch-test'. Four drills would leave the device sitting at 3/4,
 *     so the next genuine bump — wind, a lorry — raises immediately.
 *
 *   • A TECHNICIAN'S deliberate shake, inside an open on-site session. Those are
 *     real packets from a real device, but they are not evidence anybody is
 *     interfering with the asset, and leaving them in means a visit hands the
 *     site a hair-trigger counter for the rest of the run.
 *
 * The row set here is already bounded to one run's disturbance packets, so the
 * correlated NOT EXISTS is cheap.
 */
const notATestPacket = (alias, dalias) => `
  ${alias}.src_ip IS DISTINCT FROM 'batch-test'
  AND NOT EXISTS (
    SELECT 1 FROM technician_work_sessions s
     WHERE s.site_id = ${dalias}.site_id
       AND ${alias}.received_at >= s.opened_at
       AND ${alias}.received_at <= LEAST(COALESCE(s.closed_at, s.expires_at), s.expires_at)
  )`;

/**
 * How far along is this device's disturbance episode, and what should happen?
 *
 * ---------------------------------------------------------------------------
 * THREE TIME CONSTANTS, AND THEY ARE NOT THE SAME NUMBER
 * ---------------------------------------------------------------------------
 * The previous version had only one, and that is what broke it. A 30-minute
 * window was used BOTH to decide "these packets are the same shake" AND to
 * decide "the device has behaved for long enough, forget it". Those are
 * different questions whose answers are two orders of magnitude apart.
 *
 *   burstGapSec   (120s)  a hole longer than this ENDS THE CURRENT SHAKE.
 *                         Must exceed the device's reporting interval — set it
 *                         to roughly 2.5x that. Too small and one shake is
 *                         counted as several; too large and two unrelated
 *                         bumps are welded into one long "sustained" event.
 *
 *   warn1/2/raise (30/60/90s)  how long a SINGLE shake must last to matter.
 *
 *   gapMin        (30 min) how long the device must stay quiet before the whole
 *                          escalation is forgotten. THE 30-MINUTE RULE.
 *
 * ---------------------------------------------------------------------------
 * WHAT WENT WRONG BEFORE
 * ---------------------------------------------------------------------------
 * `elapsed` was `last packet - first packet of the episode`, with nothing in
 * between required. Two consequences, both reproduced against live data:
 *
 *   1. A device reporting every 5 minutes hit `elapsed = 300s` on its SECOND
 *      disturbance packet and raised immediately. The 60s and 120s warnings
 *      could never fire at that cadence — they were unreachable by
 *      construction, which is why the ladder looked like it had no warnings.
 *
 *   2. One stray bump 20 minutes after a burst — wind, a lorry, a bird — was
 *      inside the 30-minute window, so it joined the episode and read as
 *      `elapsed = 1200s`. It raised a Critical on its own. Worse, it also
 *      moved the quiet-gap boundary, so the 30-minute reset never arrived: one
 *      stray every 29 minutes holds an episode open indefinitely.
 *
 * ---------------------------------------------------------------------------
 * THE LADDER NOW
 * ---------------------------------------------------------------------------
 * Packets are grouped into BURSTS (gaps <= burstGapSec). One burst is one
 * "somebody shook it". A level is reached on whichever of two grounds arrives
 * first — because a device interfered with for three minutes straight and a
 * device bumped four separate times both warrant the same response, and a
 * coarse reporting interval must not silently disable one of them:
 *
 *   SUSTAINED    the LONGEST burst in the episode lasted >= warn1 / warn2 /
 *                raise seconds. Duration inside a burst is real duration: the
 *                packets are dense enough to cover it.
 *
 *   REPETITION   distinct bursts since the reset boundary:
 *                1 -> 0   a single shake, however brief: ignore
 *                2 -> 1   it happened again
 *                3 -> 2   and again
 *                4 -> 3   RAISE
 *
 * level = max(sustained, repetition), and a level fires ONCE, on the packet
 * that crosses it. Both grounds are computed over the same episode, so a shake
 * that is long AND repeated escalates on whichever mark it reaches first.
 *
 * ---------------------------------------------------------------------------
 * THE 30-MINUTE RESET
 * ---------------------------------------------------------------------------
 * The episode ends at the LATEST of: 30 minutes with no disturbance packet,
 * the last time a disturbance alarm was closed (operator re-arm), or a
 * simulator-restart cutoff. Both the burst count and the longest-burst
 * duration go back to zero.
 *
 * NOTE ON "30 MINUTES OF NO DATA AT ALL": that is a STRICTER condition than
 * this one and is fully contained by it — a device sending nothing is by
 * definition sending no disturbance packets, so it resets here too, at the
 * same 30-minute mark. Keying the reset on total silence INSTEAD would mean a
 * device that heartbeats on a timer (which these do) could never reset at all,
 * because the heartbeats themselves would keep the clock alive. This rule is
 * the one that actually delivers "quiet for half an hour, start again".
 *
 * STATELESS BY DESIGN. Nothing about the episode is stored; bursts, counts and
 * boundaries are all derived from `device_telemetry` on each evaluation. The
 * ladder survives a restart mid-episode, and every decision can be
 * reconstructed after the fact from the packets themselves — which is what you
 * want when someone asks why an alarm did or did not fire.
 *
 * @returns {{action:'skip'|'notify'|'raise'|'event', level:number, prevLevel:number,
 *            elapsedSec:number|null, t0:string|null, existing:boolean,
 *            bursts:number, longestSec:number, count:number, threshold:number}}
 *   `count`/`threshold` are kept in the OLD count-rule convention purely so
 *   notifyDisturbanceEarly renders the same "1/3", "2/3" wording it always has.
 */
export async function disturbanceDecision(
  deviceIdText,
  alarmType,
  atIso,
  thresholds = {},
  sinceFloorIso = null,
  memsMg = 1800
) {
  const dev = String(deviceIdText || "");
  const mg = Number(memsMg) || 1800;
  const DTYPES = ["DISTURBANCE", "DISTURBANCE_TECH"];

  // Accept either the config object or a bare number, so an old caller passing
  // `disturb_streak` still gets sane marks instead of NaN.
  const t = typeof thresholds === "object" && thresholds ? thresholds : {};
  // Escalation marks for ONE continuous shake, measured from its first
  // disturbance packet:
  //   Warning 1 -> IMMEDIATELY, on the first disturbance (0s, see sustainedLevel)
  //   Warning 2 -> after warn2 seconds of continued disturbance (30s)
  //   Raise     -> after raise seconds of continued disturbance (60s)
  // warn1 is no longer a duration gate (warning 1 is immediate); it is kept only
  // as the floor for the burst-gap below. Per-device config wins, then env.
  const warn1 = Math.max(1, Number(t.disturb_warn1_sec) || Number(process.env.DISTURB_WARN1_SEC) || 1);
  const warn2 = Math.max(1, Number(t.disturb_warn2_sec) || Number(process.env.DISTURB_WARN2_SEC) || 30);
  const raise = Math.max(warn2 + 1, Number(t.disturb_raise_sec) || Number(process.env.DISTURB_RAISE_SEC) || 60);

  // A hole longer than this ends the current shake. Per-device config first,
  // then env, then 120s. Floored at warn1 so a burst can always reach level 1
  // before it is split — a gap threshold below the first mark would make the
  // sustained ladder unreachable, which is the bug this replaced.
  const burstGapSec = Math.max(
    warn1,
    Number(t.disturb_burst_gap_sec) || Number(process.env.DISTURB_BURST_GAP_SEC) || 120
  );

  // Warning 1 is IMMEDIATE: any disturbance (n >= 1) is at least level 1. The
  // episode then climbs to warning 2 once `sec` seconds have ELAPSED SINCE THE
  // FIRST disturbance (sec = elapsedSec), and to the raise at `raise` seconds —
  // so renewed disturbance after warning 2 escalates even as a separate shake.
  // With no disturbance (n < 1) the level is 0.
  const sustainedLevel = (sec, n) =>
    (Number(n) || 0) < 1 ? 0 : (sec >= raise ? 3 : sec >= warn2 ? 2 : 1);
  // 1 burst is a bump. 2 is a coincidence. 4 is somebody at the mast.
  const repeatLevel = (n) => (n >= 4 ? 3 : n >= 3 ? 2 : n >= 2 ? 1 : 0);
  const levelOf = (sec, n) => Math.max(sustainedLevel(sec, n), repeatLevel(n));

  const idle = {
    action: "skip", level: 0, prevLevel: 0, elapsedSec: null, t0: null,
    existing: false, bursts: 0, longestSec: 0, count: 1, threshold: 4,
  };

  // An OPEN disturbance alarm means we have already raised and are waiting for
  // it to be closed. Further reports are events, not new rows. `source <> 'test'`
  // keeps a technician's visit out of this.
  let existing = false;
  try {
    const { rows } = await query(
      `SELECT 1 FROM alarms WHERE device_id = $1 AND alarm_type = ANY($2) AND status <> 'Closed' AND source <> 'test' LIMIT 1`,
      [dev, DTYPES]);
    existing = !!rows[0];
  } catch (e) { console.error("[disturbanceDecision existing]", e?.message || e); }
  if (existing) return { ...idle, action: "event", existing: true };

  const gapMin = Number(process.env.DISTURB_STREAK_GAP_MIN) || 30;

  let t0 = null, bursts = 0, longestSec = 0, prevBursts = 0, prevLongestSec = 0, packets = 0;
  let elapsedSec = 0, prevElapsedSec = 0;
  try {
    const { rows } = await query(
      `WITH d AS (
         SELECT dt.received_at
           FROM device_telemetry dt
           JOIN devices dd ON dd.id = dt.device_id
          WHERE (dd.device_id = $1 OR dd.imei = $1)
            AND (substr(upper(dt.motion_byte), 3, 1) = '1'
                 OR (dt.mems_dynamic IS NOT NULL AND dt.mems_dynamic >= $5))
            AND ${notATestPacket("dt", "dd")}
       ),
       bound AS (
         SELECT GREATEST(
           -- THE 30-MINUTE RESET: the packet just BEFORE the current run.
           COALESCE((
             SELECT prev FROM (
               SELECT received_at AS rs,
                      lag(received_at) OVER (ORDER BY received_at) AS prev
                 FROM d
             ) q
             WHERE prev IS NOT NULL AND (rs - prev) > ($4 * interval '1 minute')
             ORDER BY rs DESC LIMIT 1), '-infinity'::timestamptz),
           -- operator re-arm
           COALESCE((
             SELECT max(closed_at) FROM alarms
              WHERE device_id = $1 AND alarm_type = ANY($2)
                AND status = 'Closed' AND closed_at IS NOT NULL), '-infinity'::timestamptz),
           COALESCE($3::timestamptz, '-infinity'::timestamptz)
         ) AS b
       ),
       ep AS (SELECT d.received_at FROM d, bound WHERE d.received_at > bound.b),
       -- Gaps-and-islands: a hole wider than the burst threshold starts a new
       -- burst. The running sum is a PREFIX function, so the ids it assigns to
       -- the first n-1 rows are the same ids it would assign if the last row
       -- had never arrived - which is what lets prv below be a plain filter
       -- rather than a second pass over the window.
       eg AS (
         SELECT received_at,
                CASE WHEN lag(received_at) OVER (ORDER BY received_at) IS NULL
                       OR received_at - lag(received_at) OVER (ORDER BY received_at)
                          > ($6 * interval '1 second')
                     THEN 1 ELSE 0 END AS nb
           FROM ep
       ),
       bn AS (SELECT received_at, sum(nb) OVER (ORDER BY received_at) AS burst_id FROM eg),
       last_pkt AS (SELECT max(received_at) AS m FROM ep),
       cur AS (
         SELECT burst_id, min(received_at) AS s, max(received_at) AS e
           FROM bn GROUP BY burst_id
       ),
       prv AS (
         SELECT burst_id, min(received_at) AS s, max(received_at) AS e
           FROM bn, last_pkt WHERE bn.received_at < last_pkt.m GROUP BY burst_id
       )
       SELECT (SELECT min(received_at) FROM ep)                             AS t0,
              (SELECT count(*) FROM ep)                                     AS packets,
              (SELECT count(*) FROM cur)                                    AS bursts,
              COALESCE((SELECT max(EXTRACT(epoch FROM e - s)) FROM cur), 0)  AS longest,
              (SELECT count(*) FROM prv)                                    AS prev_bursts,
              COALESCE((SELECT max(EXTRACT(epoch FROM e - s)) FROM prv), 0)  AS prev_longest,
              -- ELAPSED since the FIRST disturbance of the episode (span t0 -> now).
              -- This is what the ladder escalates on: warn1 @0s, warn2 @30s, raise @60s.
              COALESCE(EXTRACT(epoch FROM (
                (SELECT max(received_at) FROM ep) - (SELECT min(received_at) FROM ep))), 0) AS elapsed,
              -- Same span EXCLUDING the latest packet, so a crossing is detected once.
              COALESCE(EXTRACT(epoch FROM (
                (SELECT max(ep.received_at) FROM ep, last_pkt WHERE ep.received_at < last_pkt.m)
                - (SELECT min(received_at) FROM ep))), 0) AS prev_elapsed`,
      [dev, DTYPES, sinceFloorIso || null, gapMin, mg, burstGapSec]);
    t0             = rows[0]?.t0 || null;
    packets        = Number(rows[0]?.packets || 0);
    bursts         = Number(rows[0]?.bursts || 0);
    longestSec     = Math.round(Number(rows[0]?.longest || 0));
    prevBursts     = Number(rows[0]?.prev_bursts || 0);
    prevLongestSec = Math.round(Number(rows[0]?.prev_longest || 0));
    elapsedSec     = Math.round(Number(rows[0]?.elapsed || 0));
    prevElapsedSec = Math.round(Number(rows[0]?.prev_elapsed || 0));
  } catch (e) {
    console.error("[disturbanceDecision episode]", e?.message || e);
    return idle;
  }

  // No disturbance packets in the episode at all — nothing to decide.
  if (!t0 || packets === 0) return idle;

  // The ladder escalates on ELAPSED TIME since the first disturbance of the episode
  // (warn1 @0s, warn2 @warn2s, raise @raise s), so a SECOND shake after Warning 2 —
  // even a fresh, separate one — still raises once the episode has run past 60s. The
  // REPETITION ground (distinct bursts) stays as an additional fast path.
  const level     = levelOf(elapsedSec, bursts);
  const prevLevel = levelOf(prevElapsedSec, prevBursts);

  const base = {
    level, prevLevel, existing: false,
    // Seconds since the first disturbance of the episode (what the ladder uses).
    elapsedSec,
    bursts, longestSec,
    t0: new Date(t0).toISOString(),
    // Old-convention numbers, for the unchanged warning wording.
    count: level + 1, threshold: 4,
  };

  // Only a CROSSING acts. A packet that adds nothing to either ground changes
  // nothing, which is what makes one shake count as one event.
  if (level <= prevLevel) return { ...base, action: "skip" };
  if (level >= 3) return { ...base, action: "raise" };
  return { ...base, action: "notify" };
}

// Auto-clear an open alarm of a given type for a device (used by the offline sweep
// when a device comes back and reports). Closes any Open/Acknowledged matching row.
export async function clearOpenAlarm(deviceIdText, alarmType) {
  if (!deviceIdText) return 0;
  // Stamp closed_at (only where it isn't already set) so a system auto-close
  // carries a real close time, exactly like a supervisor close. Mission
  // auto-end and any "how long was it closed" logic rely on this timestamp.
  const { rowCount } = await query(
    `UPDATE alarms SET status = 'Closed', closed_at = COALESCE(closed_at, now())
      WHERE device_id = $1 AND alarm_type = $2 AND status <> 'Closed'`,
    [deviceIdText, alarmType]
  );
  return rowCount;
}

export async function acknowledgeAlarm(id) {
  const { rows } = await query(
    `UPDATE alarms SET status = 'Acknowledged' WHERE id = $1 AND status = 'Open' RETURNING *`,
    [id]
  );
  return rows[0] || null;
}

// ---- View Alarm: detail, linked alarms, dual acknowledge, close, lifecycle --

export async function getAlarm(id) {
  const { rows } = await query(`SELECT * FROM alarms WHERE id = $1 LIMIT 1`, [id]);
  return rows[0] || null;
}

// Alarms that belong to the SAME incident (episode) as this one — its disturbance,
// geofence and critical. STRICTLY by incident_id (no time-window fallback, which
// over-tied unrelated alarms). A fresh alarm has its own incident_id, so it is never
// tied to a prior event.
//
// Tying applies only while the anchor is NON-closed (Open or Acknowledged), and only
// its still-open members are listed:
//   • Viewing an OPEN/ACKNOWLEDGED Disturbance → logs its Geofence Violation and
//     Critical Motion escalations under its lifecycle (the sequence).
//   • Viewing a CLOSED alarm (disturbance included) → no links at all.
//   • A CLOSED escalation is not listed under an open disturbance.
export async function getLinkedAlarms(alarm) {
  if (!alarm || !alarm.incident_id) return [];
  // Return EVERY other alarm in the same incident, of ANY status — so the lifecycle
  // log keeps the full chain (Disturbance → Geofence → Critical Motion), in order,
  // even after they/the anchor are closed. Nothing is dropped.
  try {
    const { rows } = await query(
      `SELECT id, name, priority, alarm_type, status, created_at, closed_at, incident_id
         FROM alarms
        WHERE incident_id = $1 AND id <> $2
        ORDER BY created_at ASC`,
      [alarm.incident_id, alarm.id]
    );
    return rows;
  } catch (e) {
    console.error("[getLinkedAlarms] error:", e?.message || e);
    return [];
  }
}

// Record one side's acknowledgement. side is 'monitoring' | 'security'. Sets that
// side's who/when/finding/note and flips Open -> Acknowledged (leaving the other
// side free to still ack). Returns the updated row.
export async function acknowledgeSide(id, side, { by, finding, note } = {}) {
  const s = side === "security" ? "security" : "monitoring"; // whitelist -> safe in SQL
  const { rows } = await query(
    `UPDATE alarms SET
        ack_${s}_at = now(), ack_${s}_by = $2, ack_${s}_finding = $3, ack_${s}_note = $4,
        status = CASE WHEN status = 'Open' THEN 'Acknowledged' ELSE status END
      WHERE id = $1
      RETURNING *`,
    [id, by || null, finding || null, note || null]
  );
  const alarm = rows[0] || null;
  // An acknowledged (still-open) CRITICAL alarm means the device is in an ACTIVE
  // INCIDENT — a live, reporting device being handled, NOT dead. Ensure the status
  // reflects that (no-op if it is already Active Incident, or if a human parked it in
  // a manual state like Testing / Maintenance / In Custody / Inactive). It reverts to
  // Live when the alarm is closed (closeAlarmFull). "Inactive" now means DEAD/powered
  // off, so an ack no longer parks a device there.
  if (alarm && alarm.priority === "Critical" && String(alarm.status || "").toLowerCase() === "acknowledged") {
    try {
      const { setDeviceActiveIncident } = await import("./devices.js");
      await setDeviceActiveIncident(alarm.device_id, alarm.serial);
    } catch (e) { console.error("[acknowledgeSide] active-incident:", e?.message || e); }
  }
  return alarm;
}

export async function closeAlarmFull(id, { by, outcome, note, photos } = {}) {
  const out = outcome === "false" ? "false" : "genuine";
  const { rows } = await query(
    `UPDATE alarms SET status = 'Closed', closed_at = now(), closed_by = $2,
            close_outcome = $3, close_note = $4, close_photos = $5::jsonb
      WHERE id = $1 AND status <> 'Closed'
      RETURNING *`,
    [id, by || null, out, note || null, JSON.stringify(Array.isArray(photos) ? photos : [])]
  );
  const alarm = rows[0] || null;
  // Closing the last open Critical alarm reverts an "Active Incident" device back to
  // Live (it was a live, reporting device with an open critical event). A device that
  // is Inactive (DEAD, or powered off) stays put — those are sticky and a human
  // reinstates them — and In Custody / Testing / Maintenance are left alone too.
  if (alarm) {
    try {
      const { revertActiveIncidentIfResolved } = await import("./devices.js");
      await revertActiveIncidentIfResolved(alarm.device_id, alarm.serial);
    } catch (e) { console.error("[closeAlarmFull] active-incident revert:", e?.message || e); }
  }
  return alarm;
}

// Device state at/around the trigger, for the "Device snapshot" card.
export async function getAlarmDeviceSnapshot(deviceIdText) {
  if (!deviceIdText) return null;
  let dev = null;
  try {
    const { rows } = await query(
      `SELECT id, battery, data_left, firmware, status, config FROM devices WHERE device_id = $1 LIMIT 1`,
      [deviceIdText]
    );
    dev = rows[0] || null;
  } catch { dev = null; }
  let tel = null;
  if (dev) {
    try {
      const { rows } = await query(
        `SELECT speed, battery, received_at FROM device_telemetry WHERE device_id = $1 ORDER BY received_at DESC LIMIT 1`,
        [dev.id]
      );
      tel = rows[0] || null;
    } catch { tel = null; }
  }
  const cfg = (dev && dev.config) || {};
  const motion = cfg.motion_sensitivity ?? cfg.motion?.mems_mg ?? null;
  return {
    battery: tel?.battery ?? dev?.battery ?? null,
    dataBundle: dev?.data_left ?? null,
    motionSensitivity: motion != null ? `${motion}/100` : null,
    speed: tel?.speed ?? null,
    status: dev?.status ?? null,
    firmware: dev?.firmware ?? null,
  };
}

// Assemble the lifecycle log: triggered + linked alarms + each side's ack + close,
// all under this event, sorted oldest-first.
export function buildLifecycle(alarm, linked = [], responses = []) {
  const ev = [];
  // The incident's originating Disturbance — geofence & critical-motion in the SAME
  // incident are escalations of it, so we tie them back to that disturbance and its
  // timestamp. Look across the anchor + linked (all share one incident_id).
  const fmtEAT = (v) => {
    if (!v) return "";
    try {
      return new Date(v).toLocaleString("en-GB", {
        timeZone: "Africa/Nairobi", day: "2-digit", month: "short",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
      }) + " EAT";
    } catch { return ""; }
  };
  const isDisturb = (ty) => ty === "DISTURBANCE" || ty === "DISTURBANCE_TECH";
  const isEscalation = (ty) => ty === "GEOFENCE_EXIT" || ty === "CRITICAL_MOTION";
  const anchorIsDisturbance = isDisturb(alarm.alarm_type);
  const disturbance = [alarm, ...linked]
    .filter((a) => isDisturb(a.alarm_type))
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))[0] || null;
  const closedTag = (a) => (a.status === "Closed" ? " · closed" : "");
  // Detail line for an alarm event:
  //   • Viewing the DISTURBANCE → its geofence/critical read as "Escalation of this
  //     disturbance" (this is the disturbance's own case-file sequence).
  //   • Viewing an escalation → it ties back to its disturbance + timestamp.
  const alarmDetail = (a, base, { anchor = false } = {}) => {
    if (isEscalation(a.alarm_type)) {
      if (anchorIsDisturbance && !anchor) return `Escalation of this disturbance${closedTag(a)}`;
      return disturbance
        ? `Tied to Disturbance · ${fmtEAT(disturbance.created_at)}${closedTag(a)}`
        : `${base}${closedTag(a)}`;
    }
    return base;
  };
  // The anchor alarm + every linked alarm on the same device appear as alarm
  // events, titled by name; the anchor is tagged "(this alarm)".
  ev.push({ at: alarm.created_at, kind: "alarm", alarmType: alarm.alarm_type, thisAlarm: true,
    title: alarm.name, detail: alarmDetail(alarm, `This alarm · ${alarm.device_id || ""}`.trim(), { anchor: true }),
    incident_id: alarm.incident_id || null });
  for (const l of linked) {
    ev.push({ at: l.created_at, kind: "alarm", alarmType: l.alarm_type,
      title: l.name, detail: alarmDetail(l, `Linked ${l.priority} alarm · same device`),
      incident_id: l.incident_id || null });
  }
  // Response started — one per responder (several may respond); team name if the
  // responder is on a team, otherwise just their name.
  for (const rp of responses) {
    const team = rp.team_name || rp.team_code;
    ev.push({ at: rp.started_at, kind: "response", by: rp.responder_by,
      title: "Response started", detail: `by ${rp.responder_by || "responder"}${team ? ` · ${team}` : ""}` });
  }
  const actor = (by, finding, note) => {
    let s = by ? `by ${by}` : "";
    if (finding) s += `${s ? " — " : ""}${finding}`;
    if (note) s += `${s ? " · " : ""}“${note}”`;
    return s;
  };
  if (alarm.ack_monitoring_at) {
    ev.push({ at: alarm.ack_monitoring_at, kind: "ack", title: "Acknowledged — Monitoring",
      by: alarm.ack_monitoring_by, detail: actor(alarm.ack_monitoring_by, alarm.ack_monitoring_finding, alarm.ack_monitoring_note) });
  }
  if (alarm.ack_security_at) {
    ev.push({ at: alarm.ack_security_at, kind: "ack", title: "Acknowledged — Security",
      by: alarm.ack_security_by, detail: actor(alarm.ack_security_by, alarm.ack_security_finding, alarm.ack_security_note) });
  }
  if (alarm.closed_at) {
    ev.push({ at: alarm.closed_at, kind: "closed", title: `Closed — ${alarm.close_outcome === "false" ? "False alarm" : "Genuine"}`,
      by: alarm.closed_by, detail: actor(alarm.closed_by, null, alarm.close_note) });
  }
  return ev.sort((a, b) => new Date(a.at) - new Date(b.at));
}

// ---- Missed alarms (recorded by hand — they feed the SLA report) ----------
export async function listMissedAlarms() {
  const { rows } = await query(`SELECT * FROM missed_alarms ORDER BY created_at DESC`);
  return rows;
}
export async function addMissedAlarm({ kind, device, note }) {
  const k = kind === "timestamp" ? "timestamp" : "recording";
  const { rows } = await query(
    `INSERT INTO missed_alarms (id, kind, device, note)
       VALUES ('MIS-' || nextval('missed_alarms_seq'), $1, $2, $3)
     RETURNING *`,
    [k, String(device || "").trim() || null, String(note || "").trim() || null]
  );
  return rows[0];
}
