// app/api/apiUtils/dataControl/media.js
// Site photos captured from the mobile app: the bytes plus the metadata that
// was imprinted on them.
//
// The image lives in Postgres as `bytea` rather than on disk. There is no file
// storage anywhere else in this app to follow, and a filesystem path is the one
// thing that does not survive a container restart or a second instance — the
// photo and the row that describes it stay together this way.
//
// Photos are capped client-side and again here, so the table grows at roughly
// 300 KB a capture.
import { query } from "../s_env/db.js";

let ensuring = null;

/**
 * Makes sure the table is there, creating it only if it genuinely is not.
 *
 * This project has no migration runner, so a route that needs a new table has
 * to cope with its absence. Prefer running site_photos.sql as the database
 * owner — then this function never issues DDL at all.
 */
export async function ensureMediaTable() {
  // Memoised PROMISE, not a boolean: two concurrent first-requests would both
  // see `false` and both run the DDL, and `CREATE TABLE IF NOT EXISTS` is
  // documented as not being race-free — concurrent runs can fail on
  // pg_type_typname_nsp_index. This way the second caller awaits the first.
  if (ensuring) return ensuring;
  ensuring = (async () => {
    // PROBE FIRST, and not with CREATE TABLE IF NOT EXISTS. That statement
    // resolves the target schema and checks CREATE permission on it BEFORE it
    // takes the "already exists" shortcut, so on Postgres 15+ — where `public`
    // no longer grants CREATE to PUBLIC — it raises 42501 for an ordinary app
    // role even when the table is sitting right there. Verified against
    // Postgres 16: the same role that INSERTs happily gets "permission denied
    // for schema public" from IF NOT EXISTS on a table it can already write.
    // A production app role should not hold DDL rights, so this asks a
    // question it is always allowed to ask.
    const probe = await query(`SELECT to_regclass('public.site_photos') AS t`);
    if (probe.rows[0]?.t) return;

    await query(`
    CREATE TABLE IF NOT EXISTS site_photos (
      id           SERIAL PRIMARY KEY,
      -- BIGINT: sites.id is bigserial (see dataControl/sites.js, which casts
      -- to bigint[]), and an int4 key would cap out at 2^31.
      site_id      BIGINT REFERENCES sites(id) ON DELETE CASCADE,
      site_code    TEXT,
      site_name    TEXT,
      photo_type   TEXT NOT NULL DEFAULT 'Before works',
      device_id    TEXT,
      technician   TEXT,
      status       TEXT NOT NULL DEFAULT 'In progress',
      lat          DOUBLE PRECISION,
      lng          DOUBLE PRECISION,
      accuracy_m   DOUBLE PRECISION,
      taken_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      imprinted    BOOLEAN NOT NULL DEFAULT TRUE,
      mime         TEXT NOT NULL DEFAULT 'image/jpeg',
      bytes        INTEGER NOT NULL DEFAULT 0,
      image        BYTEA NOT NULL,
      captured_by  TEXT,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    // Every read is "this site, newest first".
    await query(
      `CREATE INDEX IF NOT EXISTS site_photos_site_taken_idx
         ON site_photos (site_id, taken_at DESC)`
    );
  })().catch((err) => {
    // Let the next request try again rather than caching the failure forever.
    ensuring = null;
    // 42501 here means the table is absent AND this role cannot create it.
    // Re-labelled so the route can say what to do about it: the raw
    // "permission denied for schema public" sends you looking at the INSERT,
    // which is the one thing that is fine.
    if (String(err?.code) === "42501") {
      const missing = new Error(
        "site_photos does not exist and this database role cannot create it — " +
          "run site_photos.sql as the database owner."
      );
      missing.code = "SITE_PHOTOS_MISSING";
      throw missing;
    }
    throw err;
  });
  return ensuring;
}

const numericOrNull = (v) => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const META = `id, site_id, site_code, site_name, photo_type, device_id, technician,
              status, lat, lng, accuracy_m, taken_at, imprinted, mime, bytes,
              captured_by, created_at`;

// Visibility scope: a photo belongs to whoever can VIEW its site or device, so
// photos inherit exactly the region/list scope that sites and devices use
// (regionScope.scopeFilterFor → { regions, siteIds }). A photo is in scope when
// its site is in the caller's regions/list, OR when the device it documents sits
// at such a site. Device-only photos (no site_id) are matched through the device.
// Pass neither regions nor siteIds (both null/undefined) for an unscoped caller
// (an admin, or a country-wide user) — then no scope filter is added.
function photoScopeSql(regions, siteIds, params) {
  if (Array.isArray(regions)) {
    params.push(regions.map((r) => String(r).toLowerCase()));
    const n = params.length;
    return `(EXISTS (SELECT 1 FROM sites s
                      WHERE s.id = site_photos.site_id
                        AND lower(s.security_region) = ANY($${n}::text[]))
          OR EXISTS (SELECT 1 FROM devices d JOIN sites s ON s.id = d.site_id
                      WHERE (d.device_id = site_photos.device_id OR d.imei = site_photos.device_id)
                        AND lower(s.security_region) = ANY($${n}::text[])))`;
  }
  if (Array.isArray(siteIds)) {
    params.push(siteIds);
    const n = params.length;
    return `(site_photos.site_id = ANY($${n}::bigint[])
          OR EXISTS (SELECT 1 FROM devices d
                      WHERE (d.device_id = site_photos.device_id OR d.imei = site_photos.device_id)
                        AND d.site_id = ANY($${n}::bigint[])))`;
  }
  return "";
}

/**
 * Newest first. Never selects `image` — that is what the byte route is for.
 *
 * @param regions/siteIds  the caller's site-visibility scope (from
 *   scopeFilterFor). A photo is returned only if its site/device is in scope, so
 *   photos are visible to anyone who can view the site or device — and to no one
 *   else. Both null/undefined = unscoped (admin / country-wide).
 * @param captured_by when set, only that person's captures. The Capture screen's
 *   personal Log (no site/device filter) passes it so a technician's log is THEIR
 *   log; the site/device galleries do not, so everyone who can see the site sees
 *   all of its photos.
 */
export async function listPhotos({ site_id, device_id, captured_by, regions, siteIds, limit = 50 } = {}) {
  await ensureMediaTable();
  const capped = Math.min(Number(limit) || 50, 200);

  const where = [];
  const params = [];
  if (site_id !== undefined && site_id !== null && site_id !== "") {
    params.push(numericOrNull(site_id));
    where.push(`site_photos.site_id = $${params.length}`);
  }
  // The device's own photo strip — what was fitted, and what it looked like.
  // Added with the technician app: an installation photographs the DEVICE, and
  // without this filter those photos are only reachable through the whole site.
  if (device_id !== undefined && device_id !== null && device_id !== "") {
    params.push(String(device_id));
    where.push(`site_photos.device_id = $${params.length}`);
  }
  if (captured_by) {
    params.push(captured_by);
    where.push(`site_photos.captured_by = $${params.length}`);
  }
  const scope = photoScopeSql(regions, siteIds, params);
  if (scope) where.push(scope);
  params.push(capped);

  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const { rows } = await query(
    `SELECT ${META} FROM site_photos ${clause}
      ORDER BY taken_at DESC, id DESC LIMIT $${params.length}`,
    params
  );
  return rows;
}

/**
 * The bytes, plus just enough metadata to name the file on the way out.
 *
 * site_code/photo_type/taken_at ride along because a download saved as "37" —
 * the row id — is useless the moment it leaves the browser, and these photos
 * get attached to emails and reports.
 */
export async function getPhotoBytes(id, { regions, siteIds, owner } = {}) {
  await ensureMediaTable();
  // Same visibility rule as the list: the bytes are served only if the caller
  // can view the photo's site or device. Without this, iterating the sequential
  // :id would hand any signed-in user every image regardless of scope. Both null
  // (admin / country-wide) = no scope filter.
  const params = [Number(id)];
  let scope = photoScopeSql(regions, siteIds, params);
  // The bytes endpoint also backs the personal capture log, so a user can always
  // see bytes for a photo THEY captured even if its site later moved out of their
  // scope. (captured_by is set server-side from the session, so it is safe.)
  if (scope && owner) {
    params.push(owner);
    scope = `(${scope} OR site_photos.captured_by = $${params.length})`;
  }
  const { rows } = await query(
    `SELECT image, mime, site_code, site_name, photo_type, taken_at
       FROM site_photos WHERE id = $1${scope ? ` AND ${scope}` : ""}`,
    params
  );
  return rows[0] || null;
}

export async function getPhotoMeta(id) {
  await ensureMediaTable();
  const { rows } = await query(`SELECT ${META} FROM site_photos WHERE id = $1`, [Number(id)]);
  return rows[0] || null;
}

export async function insertPhoto(row, buffer) {
  await ensureMediaTable();
  const { rows } = await query(
    `INSERT INTO site_photos
       (site_id, site_code, site_name, photo_type, device_id, technician, status,
        lat, lng, accuracy_m, taken_at, imprinted, mime, bytes, image, captured_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11, now()),$12,$13,$14,$15,$16)
     RETURNING ${META}`,
    [
      // Coerced here as well as in listPhotos: the Android client's Site.id is
      // a string, and an unparseable one would raise 22P02 rather than the
      // 23503 the route knows how to turn into a 422.
      numericOrNull(row.site_id), row.site_code ?? null, row.site_name ?? null,
      row.photo_type || "Before works", row.device_id ?? null, row.technician ?? null,
      row.status || "In progress",
      row.lat ?? null, row.lng ?? null, row.accuracy_m ?? null,
      row.taken_at ?? null, row.imprinted !== false,
      row.mime || "image/jpeg", buffer.length, buffer, row.captured_by ?? null,
    ]
  );
  return rows[0];
}

export async function deletePhoto(id) {
  await ensureMediaTable();
  const { rowCount } = await query(`DELETE FROM site_photos WHERE id = $1`, [Number(id)]);
  return rowCount;
}

/**
 * Delete many photos at once (admin housekeeping, to reclaim space).
 *
 * Returns how many rows went AND the bytes they held — the images live in the
 * `image` BYTEA column, so a bulk delete is the thing that actually frees space
 * in the table. (Postgres reclaims the file space on the next VACUUM / autovacuum;
 * the rows are gone immediately either way.) Ids are coerced to positive integers,
 * so a bad element is skipped rather than failing the whole call.
 */
export async function deletePhotos(ids) {
  await ensureMediaTable();
  const list = (Array.isArray(ids) ? ids : [])
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (!list.length) return { deleted: 0, freedBytes: 0 };
  const { rows } = await query(
    `WITH gone AS (
       DELETE FROM site_photos
        WHERE id = ANY($1::int[])
        RETURNING COALESCE(NULLIF(bytes, 0), octet_length(image)) AS b
     )
     SELECT COUNT(*)::int AS deleted, COALESCE(SUM(b), 0)::bigint AS freed FROM gone`,
    [list]
  );
  const r = rows[0] || {};
  return { deleted: Number(r.deleted) || 0, freedBytes: Number(r.freed) || 0 };
}
