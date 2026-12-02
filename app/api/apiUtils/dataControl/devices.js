// app/api/apiUtils/dataControl/devices.js
// Device registry access. The IMEI lookup runs on every ingested packet.
import { query } from "../s_env/db.js";
import { THRESHOLD_FIELDS, resolveConfig } from "../ingest/alarmEngine.js";
import { planToMb } from "./dataUsage.js";

// Coerce an incoming thresholds patch to the allowed numeric keys, clamped to
// each field's range. Anything else is dropped — the client can't write arbitrary
// config keys through this path.
export function sanitizeThresholds(patch = {}) {
  const out = {};
  for (const f of THRESHOLD_FIELDS) {
    if (patch[f.key] == null || patch[f.key] === "") continue;
    let n = Number(patch[f.key]);
    if (!Number.isFinite(n)) continue;
    n = Math.min(f.max, Math.max(f.min, n));
    out[f.key] = n;
  }
  return out;
}

// Every device with its resolved alarm thresholds (config merged over defaults),
// for the threshold editor + batch selection.
export async function listDeviceAlarmConfigs() {
  const { rows } = await query(
    `SELECT d.id, d.device_id, d.imei, d.status, d.config, s.name AS site
       FROM devices d LEFT JOIN sites s ON s.id = d.site_id
      ORDER BY d.device_id ASC NULLS LAST, d.id ASC`
  );
  return rows.map((d) => {
    const c = resolveConfig(d);
    const thresholds = {};
    for (const f of THRESHOLD_FIELDS) thresholds[f.key] = c[f.key];
    return { id: d.id, device_id: d.device_id, imei: d.imei, status: d.status, site: d.site, thresholds };
  });
}

// Apply a thresholds patch to one or many devices (per-device edit = one id,
// batch = many). Merges over existing config so untouched keys are preserved.
export async function batchSetAlarmConfig(ids = [], patch = {}) {
  const clean = sanitizeThresholds(patch);
  if (!ids.length || !Object.keys(clean).length) return 0;
  const { rowCount } = await query(
    `UPDATE devices SET config = COALESCE(config, '{}'::jsonb) || $2::jsonb
      WHERE id = ANY($1::bigint[])`,
    [ids.map(Number).filter(Number.isFinite), JSON.stringify(clean)]
  );
  return rowCount;
}

export async function findDeviceByImei(imei) {
  const { rows } = await query(
    `SELECT d.*, s.name AS site, s.code AS site_code
       FROM devices d
       LEFT JOIN sites s ON s.id = d.site_id
      WHERE btrim(d.imei) = btrim($1)
      LIMIT 1`,
    [String(imei ?? "").trim()]
  );
  return rows[0] || null;
}

export async function touchDeviceLastSeen(id) {
  await query(`UPDATE devices SET last_seen = now() WHERE id = $1`, [id]);
}

// ---- battery "pending confirmation" state ---------------------------------
// The two-reading battery rule (alarmEngine) needs the FIRST low reading to be
// remembered until the SECOND report 12–24 h later — across process restarts —
// so it lives on the device row, not in memory. See db/device_battery_pending.sql.
let __battColsEnsured = null;
export function ensureBatteryPendingColumns() {
  if (__battColsEnsured) return __battColsEnsured;
  __battColsEnsured = query(
    `ALTER TABLE devices
       ADD COLUMN IF NOT EXISTS batt_pending_since TIMESTAMPTZ,
       ADD COLUMN IF NOT EXISTS batt_pending_pct   DOUBLE PRECISION`
  ).catch((e) => { __battColsEnsured = null; throw e; });
  return __battColsEnsured;
}

/**
 * Persist (or clear) a device's battery-pending flag. `pending` is
 * { since, pct } for the first low reading awaiting confirmation, or null to
 * clear it. Fire-and-forget safe: never throws into the ingest path.
 */
export async function setBatteryPending(deviceId, pending) {
  try {
    await ensureBatteryPendingColumns();
    await query(
      `UPDATE devices SET batt_pending_since = $2, batt_pending_pct = $3 WHERE id = $1`,
      [deviceId, pending?.since ?? null, pending ? Number(pending.pct) : null]
    );
  } catch (e) { console.error("[devices] setBatteryPending:", e?.message || e); }
}

// ---- geofence confirmation streak + last-accepted position -----------------
// The geofence rule needs the consecutive-outside streak and the last accepted
// position to survive restarts (the in-memory engine state is wiped on restart).
// See db/device_geofence_streak.sql.
let __geoColsEnsured = null;
export function ensureGeofenceColumns() {
  if (__geoColsEnsured) return __geoColsEnsured;
  __geoColsEnsured = query(
    `ALTER TABLE devices
       ADD COLUMN IF NOT EXISTS geofence_out_count INTEGER,
       ADD COLUMN IF NOT EXISTS geofence_out_since TIMESTAMPTZ,
       ADD COLUMN IF NOT EXISTS geofence_raised    BOOLEAN,
       ADD COLUMN IF NOT EXISTS geofence_last_lat  DOUBLE PRECISION,
       ADD COLUMN IF NOT EXISTS geofence_last_lng  DOUBLE PRECISION,
       ADD COLUMN IF NOT EXISTS geofence_last_at   TIMESTAMPTZ`
  ).catch((e) => { __geoColsEnsured = null; throw e; });
  return __geoColsEnsured;
}

/**
 * Persist a device's geofence streak + last-accepted position. `g` is
 * { outCount, outSince, raised, lastLat, lastLng, lastAtMs }. Never throws.
 */
export async function setGeofenceState(deviceId, g = {}) {
  try {
    await ensureGeofenceColumns();
    await query(
      `UPDATE devices SET geofence_out_count = $2, geofence_out_since = $3,
              geofence_raised = $4, geofence_last_lat = $5, geofence_last_lng = $6,
              geofence_last_at = $7
        WHERE id = $1`,
      [deviceId, g.outCount ?? 0, g.outSince ?? null, !!g.raised,
       g.lastLat ?? null, g.lastLng ?? null,
       g.lastAtMs ? new Date(g.lastAtMs).toISOString() : null]
    );
  } catch (e) { console.error("[devices] setGeofenceState:", e?.message || e); }
}

/**
 * A device that just reported is back online: flip it from Offline → Live. ONLY
 * touches a device whose status is currently 'Offline', so Testing / Maintenance /
 * Inactive (sticky, manual) are never disturbed. Rolls the change up to the site.
 * Returns true if it actually changed one.
 */
export async function markDeviceOnlineIfOffline(id) {
  if (!id) return false;
  const { rowCount } = await query(
    `UPDATE devices SET status = 'Live'
      WHERE id = $1 AND lower(COALESCE(status,'')) = 'offline'`,
    [id]
  );
  if (rowCount) {
    try { const { recomputeSitesForDevices } = await import("./sites.js"); await recomputeSitesForDevices([id]); } catch {}
  }
  return rowCount > 0;
}

/**
 * Refresh `last_seen` for a device identified by IMEI, used by LK/CCID KEEPALIVES
 * — they carry no telemetry to store, but they PROVE the device is alive and
 * connected, so they must keep `last_seen` fresh or the offline sweep flags a
 * live device (a device that keepalives often but uploads data rarely was being
 * falsely marked Offline — and the control room paged — once 25 h passed since
 * its last UD frame). If the sweep had already marked it Offline, flip it back to
 * Live (Inactive/Testing/Maintenance stay sticky) and recompute its site.
 * Returns { id, device_id, imei, was_offline } or null when no such device.
 */
export async function touchSeenByImei(imei) {
  if (!imei) return null;
  const { rows } = await query(
    `WITH before AS (
       SELECT id, status FROM devices WHERE imei = $1
     ), upd AS (
       UPDATE devices
          SET last_seen = now(),
              status = CASE WHEN lower(COALESCE(status,'')) = 'offline' THEN 'Live' ELSE status END
        WHERE imei = $1
        RETURNING id, device_id, imei
     )
     SELECT u.id, u.device_id, u.imei,
            (lower(COALESCE(b.status,'')) = 'offline') AS was_offline
       FROM upd u JOIN before b ON b.id = u.id`,
    [imei]
  );
  const row = rows[0] || null;
  if (row?.was_offline) {
    try { const { recomputeSitesForDevices } = await import("./sites.js"); await recomputeSitesForDevices([row.id]); } catch {}
  }
  return row;
}

/**
 * Devices that have reported before but have now gone silent past their offline
 * window (per-device config.offline_hours, default 24 h). Never-seen devices are
 * excluded so a freshly-registered tracker isn't flagged before its first packet.
 * Drives the Device Offline sweep.
 */
// Devices that have gone silent past their OFFLINE WINDOW. This is a FIXED
// window, NOT the reporting/wake interval: a device is Offline only when it has
// not been heard from for its offline_hours (per-device config.offline_hours,
// default 24 h) PLUS a flat 1 h grace — i.e. 25 h by default — no matter how
// often it is meant to report (2 h, 6 h, 12 h, 24 h all use the same window).
// "Offline" therefore means "not heard from in over a day", not "missed one
// short-interval report". ANY packet (heartbeat, critical, tracking) refreshes
// last_seen, so a device that is reporting never trips it. Devices already
// Inactive / Testing / Maintenance are excluded.
const OFFLINE_GRACE_SEC = 3600; // flat 1 h grace on top of the offline window
export async function listStaleDevices(defaultHours = 24) {
  const { rows } = await query(
    `SELECT d.id, d.device_id, d.imei, d.last_seen, d.status, s.name AS site,
            EXTRACT(EPOCH FROM (now() - d.last_seen)) / 3600.0 AS hours_silent,
            (COALESCE(NULLIF(d.config->>'offline_hours','')::numeric, $1) * 3600
             + $2) AS offline_window_sec
       FROM devices d
       LEFT JOIN sites s ON s.id = d.site_id
      WHERE d.last_seen IS NOT NULL
        AND lower(COALESCE(d.status,'')) NOT IN ('inactive','testing','maintenance','active incident','in custody')
        AND now() - d.last_seen >
            ((COALESCE(NULLIF(d.config->>'offline_hours','')::numeric, $1) * 3600
              + $2) * interval '1 second')`,
    [defaultHours, OFFLINE_GRACE_SEC]
  );
  return rows;
}

// Record a heartbeat: stamp last-heartbeat = now() and predict the next one at
// now() + wake interval. Prediction stays simple; the ±tolerance window absorbs
// the device clock's small wobble.
export async function recordHeartbeat(deviceId) {
  if (!deviceId) return;
  await query(
    `UPDATE devices SET
        hb_last_at = now(),
        hb_next_at = now() + (COALESCE(NULLIF(config->>'wake_interval_sec','')::numeric,
                                       NULLIF(config->>'offline_hours','')::numeric * 3600,
                                       86400) * interval '1 second')
      WHERE id = $1`,
    [deviceId]
  );
}

// Set a device's operational status (Live | Active Incident | Offline | Testing |
// Maintenance | Inactive | In Custody).
export async function setDeviceStatus(deviceId, status) {
  if (!deviceId || !status) return;
  await query(`UPDATE devices SET status = $2 WHERE id = $1`, [deviceId, String(status)]);
  // Roll the change up to the device's site (all-same → that state; mixed → Live).
  try {
    const { recomputeSitesForDevices } = await import("./sites.js");
    await recomputeSitesForDevices([deviceId]);
  } catch {}
}

// Mark a currently-LIVE device as "Active Incident": it has an open Critical alarm
// but is STILL REPORTING / visible — not dead. No-op for any other status (Testing,
// Maintenance, Inactive, In Custody, Offline, or already Active Incident), so it never
// overrides an intentional/sticky state. Matched by device_id OR imei.
export async function setDeviceActiveIncident(deviceIdText, serial = null) {
  if (!deviceIdText && !serial) return false;
  try {
    const { rows } = await query(
      `UPDATE devices SET status = 'Active Incident'
        WHERE (device_id = $1 OR imei = $2)
          AND lower(coalesce(status,'')) = 'live'
        RETURNING id`,
      [deviceIdText || null, serial || null]
    );
    if (rows[0]) { try { const { recomputeSitesForDevices } = await import("./sites.js"); await recomputeSitesForDevices([rows[0].id]); } catch {} }
    return !!rows[0];
  } catch (e) { console.error("[devices] setDeviceActiveIncident:", e?.message || e); return false; }
}

// Revert an "Active Incident" device to Live once NO open Critical alarm remains for
// it — called when an alarm is closed. Leaves every other status alone (a dead
// Inactive device, In Custody, etc. stay put), so it only ever undoes the auto
// Active-Incident flag.
export async function revertActiveIncidentIfResolved(deviceIdText, serial = null) {
  if (!deviceIdText && !serial) return false;
  try {
    const { rows } = await query(
      `UPDATE devices d SET status = 'Live'
        WHERE (d.device_id = $1 OR d.imei = $2)
          AND lower(coalesce(d.status,'')) = 'active incident'
          AND NOT EXISTS (
            SELECT 1 FROM alarms a
             WHERE (a.device_id = $1 OR a.serial = $2)
               AND a.priority = 'Critical' AND a.status <> 'Closed' AND a.source <> 'test')
        RETURNING id`,
      [deviceIdText || null, serial || null]
    );
    if (rows[0]) { try { const { recomputeSitesForDevices } = await import("./sites.js"); await recomputeSitesForDevices([rows[0].id]); } catch {} }
    return !!rows[0];
  } catch (e) { console.error("[devices] revertActiveIncidentIfResolved:", e?.message || e); return false; }
}

export async function listDevices({ q, site_id, status, orientation, regions, siteIds } = {}) {
  const where = [];
  const params = [];
  // Region scope: only devices whose SITE security_region is in `regions` (array).
  // Case-insensitive so "WESTERN"/"Western"/"western" all match (see sites.js).
  if (Array.isArray(regions)) {
    params.push(regions.map((r) => String(r).toLowerCase()));
    where.push(`lower(s.security_region) = ANY($${params.length}::text[])`);
  }
  // List scope: only devices whose site is in the user's assigned list.
  if (Array.isArray(siteIds)) {
    params.push(siteIds);
    where.push(`d.site_id = ANY($${params.length}::bigint[])`);
  }
  if (q && q.trim()) {
    params.push(`%${q.trim().toLowerCase()}%`);
    const i = params.length;
    where.push(`(lower(d.device_id) LIKE $${i} OR lower(d.imei) LIKE $${i} OR lower(s.name) LIKE $${i})`);
  }
  if (site_id) { params.push(site_id); where.push(`d.site_id = $${params.length}`); }
  if (status && status !== "all") { params.push(status); where.push(`lower(d.status) = lower($${params.length})`); }
  if (orientation && orientation !== "all") { params.push(orientation); where.push(`lower(d.orientation) = lower($${params.length})`); }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const { rows } = await query(
    `SELECT d.*, s.name AS site, s.code AS site_code, s.region AS region,
            s.lat AS site_lat, s.lng AS site_lng,
            u.up_bytes, u.up_n
       FROM devices d
       LEFT JOIN sites s ON s.id = d.site_id
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(COALESCE(octet_length(dt.raw), 90)), 0)::bigint AS up_bytes,
                COUNT(*)::int AS up_n
           FROM device_telemetry dt
          WHERE dt.device_id = d.id
            AND (NULLIF(d.config->>'data_reset_at','') IS NULL
                 OR dt.received_at >= (d.config->>'data_reset_at')::timestamptz)
       ) u ON true
       ${clause}
      ORDER BY d.id ASC`,
    params
  );
  // Attach an estimated data-bundle summary (uplink-only for the list — downlink is
  // tiny; the device page computes the full figure).
  const MB = 1024 * 1024;
  for (const d of rows) {
    const cfg = d.config || {};
    const assignedMb = planToMb(cfg.data_plan, cfg.data_bundle_mb);
    const usedMb = (Number(d.up_bytes || 0) + Number(d.up_n || 0) * 40) / MB;
    const remainingMb = assignedMb > 0 ? Math.max(0, assignedMb - usedMb) : null;
    d.data_usage = {
      assigned_mb: assignedMb > 0 ? assignedMb : null,
      used_mb: Math.round(usedMb * 100) / 100,
      remaining_mb: remainingMb != null ? Math.round(remainingMb * 100) / 100 : null,
      pct: assignedMb > 0 ? Math.min(100, Math.round((usedMb / assignedMb) * 1000) / 10) : null,
      estimate: true,
    };
    d.data_left = remainingMb != null ? (remainingMb >= 1024 ? `${Math.round((remainingMb / 1024) * 100) / 100} GB` : `${Math.round(remainingMb)} MB`) : (d.data_left || null);
    delete d.up_bytes; delete d.up_n;
  }
  return rows;
}

/** Status counts, for the devices-map legend. */
export async function deviceStatusCounts() {
  const { rows } = await query(`SELECT status, COUNT(*)::int AS n FROM devices GROUP BY status`);
  return rows.reduce((a, r) => ((a[r.status] = r.n), a), {});
}

// ---- registration (Add device + Import devices) ----------------------------
// Devices are registered with just a site, an IMEI and an orientation; the human
// display id is generated the same way the prototype documents it:
//   <site-number>_<SiteNamePascal>_<V|H>   e.g. 001_NairobiHeadquarters_V
// battery / data / last_seen stay null until the device starts reporting.

function siteNumFromCode(code) {
  const m = String(code || "").match(/(\d+)\s*$/);
  return m ? m[1].padStart(3, "0") : "000";
}
function normOrientation(v) {
  const s = String(v || "").trim().toLowerCase();
  if (s.startsWith("v")) return "Vertical";
  if (s.startsWith("h")) return "Horizontal";
  return null;
}
/**
 * Resolve a site from a "Site ID" reference. A Site ID is a number (e.g. 619142),
 * but we also accept the full site code (NBI-HQ-001) so existing sheets keep
 * working. Matching order: exact code -> primary key id -> the numeric part of
 * the code (001 in NBI-HQ-001).
 */
async function getSiteByRef(ref) {
  const s = String(ref || "").trim();
  if (!s) return null;
  let r = await query(`SELECT id, name, code FROM sites WHERE upper(code) = upper($1) LIMIT 1`, [s]);
  if (r.rows[0]) return r.rows[0];
  if (/^\d+$/.test(s)) {
    const n = parseInt(s, 10);
    r = await query(`SELECT id, name, code FROM sites WHERE id = $1 LIMIT 1`, [n]);
    if (r.rows[0]) return r.rows[0];
    r = await query(`SELECT id, name, code FROM sites WHERE NULLIF(regexp_replace(code, '\\D', '', 'g'), '')::int = $1 LIMIT 1`, [n]);
    if (r.rows[0]) return r.rows[0];
  }
  return null;
}
async function deviceIdExists(id, exceptId = null) {
  // exceptId lets a RENAME check uniqueness while ignoring the device's own
  // current row, so a device that already holds the target name is not bumped
  // off it. Registration calls this with one argument (no exception).
  const { rows } = await query(
    exceptId == null
      ? `SELECT 1 FROM devices WHERE device_id = $1 LIMIT 1`
      : `SELECT 1 FROM devices WHERE device_id = $1 AND id <> $2 LIMIT 1`,
    exceptId == null ? [id] : [id, exceptId]
  );
  return rows.length > 0;
}
/** Generate a unique display id for a site + orientation (bumps on collision). */
async function uniqueDeviceId(site, orientation) {
  const oL = (normOrientation(orientation) || "Vertical").charAt(0);
  const base = `${siteNumFromCode(site.code)}_${String(site.name || "").replace(/\s+/g, "")}_${oL}`;
  let candidate = base, i = 1;
  // eslint-disable-next-line no-await-in-loop
  while (await deviceIdExists(candidate)) { i++; candidate = `${base}${i}`; }
  return candidate;
}

/** Register one device. Returns the created row (joined to its site). */
// Factory defaults applied to every new device (manual add + import), so alarms /
// heartbeat behave sensibly from day one. Any provided config overrides these.
export const DEVICE_DEFAULT_CONFIG = {
  geofence_enabled: true,
  geofence_radius_m: 30,
  motion_sensitivity: 30,
  upload_interval_s: 3,     // moving/report cadence
  wake_interval_sec: 86400, // 24 h sleep/wake interval
  data_bundle_mb: 50,       // default data bundle: 50 MB, annually (manual reset only)
  data_bundle_period: "annually",
  data_plan: "50 MB annually",
};

export async function createDevice({ site_code, imei, orientation, sim = null, status = "Testing", config = null }) {
  const code = String(site_code || "").trim();
  const imeiV = String(imei || "").trim();
  if (!imeiV) throw new Error("IMEI is required");
  const site = await getSiteByRef(code);
  if (!site) throw new Error(`Unknown Site ID: ${code}`);
  const o = normOrientation(orientation);
  const device_id = await uniqueDeviceId(site, o);
  const { rows } = await query(
    `INSERT INTO devices (device_id, imei, sim, site_id, orientation, status)
       VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (imei) DO UPDATE SET site_id = EXCLUDED.site_id, orientation = EXCLUDED.orientation, sim = COALESCE(EXCLUDED.sim, devices.sim)
     RETURNING id`,
    [device_id, imeiV, sim, site.id, o, status || "Testing"]
  );
  // Persist install settings over the factory defaults. Only fill missing keys on an
  // EXISTING device so we don't clobber a re-imported device's saved config.
  if (rows[0]) {
    const merged = { ...DEVICE_DEFAULT_CONFIG, ...(config || {}) };
    if (!merged.data_reset_at) merged.data_reset_at = new Date().toISOString(); // start the bundle counter now
    try {
      await query(
        `UPDATE devices SET config = $2::jsonb || COALESCE(config, '{}'::jsonb) WHERE id = $1`,
        [rows[0].id, JSON.stringify(merged)]
      );
    } catch { /* config column not present yet — device still saved */ }
  }
  const { rows: full } = await query(
    `SELECT d.*, s.name AS site, s.code AS site_code, s.lat AS site_lat, s.lng AS site_lng
       FROM devices d LEFT JOIN sites s ON s.id = d.site_id WHERE d.id = $1`,
    [rows[0].id]
  );
  return full[0];
}

/**
 * Bulk import from the "Import devices from Excel" flow. Each row carries only
 * the three columns the template ships with: site code, IMEI, orientation.
 * Upserts by IMEI (re-importing an IMEI just re-points it at the site / flips
 * its orientation). Returns { imported, updated, skipped, total }.
 */
export async function importDevices(rows = []) {
  let imported = 0, updated = 0, skipped = 0;
  for (const raw of rows) {
    const code = String(raw.site || "").trim();
    const imei = String(raw.imei || "").trim();
    if (!code || !imei) { skipped++; continue; }
    // eslint-disable-next-line no-await-in-loop
    const site = await getSiteByRef(code);
    if (!site) { skipped++; continue; }
    const o = normOrientation(raw.ori);
    const sim = String(raw.sim || "").trim() || null;
    // eslint-disable-next-line no-await-in-loop
    const device_id = await uniqueDeviceId(site, o);
    // eslint-disable-next-line no-await-in-loop
    // Imported devices get status Testing + the factory default config (geofence 30 m,
    // sensitivity 30, moving 3 s, wake 24 h). Existing devices keep their own config.
    const { rows: out } = await query(
      `INSERT INTO devices (device_id, imei, sim, site_id, orientation, status, config)
         VALUES ($1,$2,$3,$4,$5,'Testing',$6::jsonb)
       ON CONFLICT (imei) DO UPDATE SET
         site_id = EXCLUDED.site_id, orientation = EXCLUDED.orientation,
         sim = COALESCE(EXCLUDED.sim, devices.sim),
         config = COALESCE(devices.config, EXCLUDED.config)
       RETURNING (xmax = 0) AS inserted`,
      [device_id, imei, sim, site.id, o, JSON.stringify({ ...DEVICE_DEFAULT_CONFIG, data_reset_at: new Date().toISOString() })]
    );
    if (out[0]?.inserted) imported++; else updated++;
  }
  return { imported, updated, skipped, total: imported + updated };
}

// ---- batch operations (Group devices) -------------------------------------
const DEVICE_BATCH_COLS = { status: "status", firmware: "firmware" };

// ---- per-device monitoring controls (Group devices) -----------------------
/** Arm (true) / disarm (false) a set of devices. */
export async function setDevicesArmed(ids = [], armed = true) {
  if (!ids.length) return 0;
  const { rowCount } = await query(
    `UPDATE devices SET armed = $1 WHERE id = ANY($2::bigint[])`, [!!armed, ids]);
  return rowCount;
}

/** Mute a set of devices for `amount unit` (minutes|hours|days); amount<=0 clears. */
export async function setDevicesMute(ids = [], amount = 0, unit = "hours") {
  if (!ids.length) return 0;
  const n = Number(amount) || 0;
  if (n <= 0) {
    const { rowCount } = await query(
      `UPDATE devices SET mute_until = NULL WHERE id = ANY($1::bigint[])`, [ids]);
    return rowCount;
  }
  const u = ["minutes", "hours", "days"].includes(String(unit)) ? String(unit) : "hours";
  const { rowCount } = await query(
    `UPDATE devices SET mute_until = now() + ($1 || ' ' || $2)::interval
      WHERE id = ANY($3::bigint[])`, [String(n), u, ids]);
  return rowCount;
}

/** Merge a config JSONB patch into a set of devices (data plan / SIM / flags). */
export async function setDevicesConfig(ids = [], patch = {}) {
  if (!ids.length || !patch || !Object.keys(patch).length) return 0;
  const { rowCount } = await query(
    `UPDATE devices SET config = COALESCE(config, '{}'::jsonb) || $2::jsonb
      WHERE id = ANY($1::bigint[])`, [ids, JSON.stringify(patch)]);
  return rowCount;
}

/** Apply the same column patch to many devices. Returns rows affected. */
export async function batchUpdateDevices(ids = [], patch = {}) {
  if (!ids.length) return 0;
  const sets = [];
  const params = [];
  for (const k in patch) {
    if (DEVICE_BATCH_COLS[k]) { params.push(patch[k]); sets.push(`${DEVICE_BATCH_COLS[k]} = $${params.length}`); }
  }
  if (!sets.length) return 0;
  params.push(ids);
  const { rowCount } = await query(
    `UPDATE devices SET ${sets.join(", ")} WHERE id = ANY($${params.length}::bigint[])`,
    params
  );
  return rowCount;
}

/** Reassign many devices to another site (by Site ID or code). Rows affected.
 *
 * A device's display id (its NAME) encodes the site it belongs to —
 *   <site-number>_<SiteNamePascal>_<V|H>   e.g. 001_NairobiHeadquarters_V
 * so moving a device to another site must RENAME it into that site's
 * nomenclature, otherwise its name would keep pointing at the old site. Each
 * moved device is renamed here, preserving its own orientation (V/H) and staying
 * unique across all devices (the suffix bumps on a clash, exactly like a new
 * registration). Devices already at the target site are left untouched.
 *
 * Only the display id changes. Telemetry and the command queue key on the
 * numeric devices.id (not the text name), so they follow the device
 * automatically; historical alarms keep the name the device had when they were
 * raised, which is the correct record of what happened at the old site.
 */
export async function reassignDevices(ids = [], siteRef, orientation = null) {
  if (!ids.length) return 0;
  const site = await getSiteByRef(siteRef);
  if (!site) throw new Error(`Unknown Site ID: ${siteRef}`);

  // Optional: force a Vertical/Horizontal orientation for every device being
  // moved (chosen at reassignment time). Invalid/blank => keep each device's own.
  const forced = normOrientation(orientation); // 'Vertical' | 'Horizontal' | null

  const { rows } = await query(
    `SELECT id, device_id, orientation, site_id FROM devices WHERE id = ANY($1::bigint[])`,
    [ids]
  );

  let affected = 0;
  for (const d of rows) {
    // Nothing to do only when the device is ALREADY at this site AND no new
    // orientation was chosen (a forced V/H still means rename, even in place).
    if (String(d.site_id ?? "") === String(site.id) && !forced) continue;
    const useOrientation = forced || normOrientation(d.orientation) || "Vertical";
    // Rebuild the name in the DESTINATION site's nomenclature, unique across all
    // devices. Sequential so each rename is visible to the next uniqueness check.
    // eslint-disable-next-line no-await-in-loop
    const newDeviceId = await uniqueDeviceId(site, useOrientation);
    // eslint-disable-next-line no-await-in-loop
    const { rowCount } = await query(
      `UPDATE devices SET site_id = $1, device_id = $2, orientation = $3 WHERE id = $4`,
      [site.id, newDeviceId, useOrientation, d.id]
    );
    affected += rowCount;
  }
  return affected;
}

/**
 * Rebuild the display IDs of every device at a site after that site's NAME or
 * CODE changed, so each device's name still reads its site's nomenclature —
 *   <site-number>_<SiteNamePascal>_<V|H>   e.g. 001_NairobiHeadquarters_V
 * Without this, renaming a site leaves its devices pointing at the OLD name.
 *
 * Mirrors reassignDevices, but in place: each device keeps its own orientation,
 * the name stays unique across all devices (the suffix bumps on a clash), and a
 * device that is ALREADY correctly named is left untouched (so this is a safe
 * no-op when the name did not really change). Returns how many were renamed.
 *
 * Only the text device_id changes. Telemetry and the command queue key on the
 * numeric devices.id, and ingest matches on IMEI, so both follow the device
 * automatically; historical alarms keep the name the device had when they were
 * raised, which is the correct record — exactly as a site MOVE already behaves.
 */
export async function renameDevicesForSite(siteId) {
  const s = await query(`SELECT id, code, name FROM sites WHERE id = $1`, [siteId]);
  const site = s.rows[0];
  if (!site) return 0;
  // Oldest first, so the device that holds the un-suffixed base keeps it and the
  // later ones take the bumped suffixes — stable against needless churn.
  const { rows } = await query(
    `SELECT id, device_id, orientation FROM devices WHERE site_id = $1 ORDER BY id ASC`,
    [siteId]
  );
  let renamed = 0;
  for (const d of rows) {
    const oL = (normOrientation(d.orientation) || "Vertical").charAt(0);
    const base = `${siteNumFromCode(site.code)}_${String(site.name || "").replace(/\s+/g, "")}_${oL}`;
    let candidate = base, i = 1;
    // Unique across all OTHER devices (ignore this device's own current id).
    // eslint-disable-next-line no-await-in-loop
    while (await deviceIdExists(candidate, d.id)) { i++; candidate = `${base}${i}`; }
    if (candidate === d.device_id) continue; // already correctly named
    // eslint-disable-next-line no-await-in-loop
    await query(`UPDATE devices SET device_id = $1 WHERE id = $2`, [candidate, d.id]);
    renamed++;
  }
  if (renamed) console.log(`[devices] renamed ${renamed} device(s) after site ${site.code} name/code change`);
  return renamed;
}

/**
 * The distinct sites a set of devices currently belong to.
 *
 * Called BEFORE a transfer or a delete so the emptied source site(s) can be
 * recomputed afterwards (a device that has moved or been deleted no longer
 * points back to where it was). See sites.recomputeSites.
 */
export async function siteIdsForDevices(ids = []) {
  if (!ids.length) return [];
  const { rows } = await query(
    `SELECT DISTINCT site_id FROM devices
      WHERE id = ANY($1::bigint[]) AND site_id IS NOT NULL`,
    [ids]
  );
  return rows.map((r) => r.site_id);
}

export async function batchDeleteDevices(ids = []) {
  if (!ids.length) return 0;
  const { rowCount } = await query(`DELETE FROM devices WHERE id = ANY($1::bigint[])`, [ids]);
  return rowCount;
}
