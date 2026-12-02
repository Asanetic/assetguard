-- db/device_geofence_streak.sql
-- ---------------------------------------------------------------------------
-- Geofence confirmation streak + last-accepted position (per device).
--
-- A GEOFENCE_EXIT is raised only after N consecutive "outside" readings (default
-- 3), and a reading is ignored if reaching it from the last accepted position
-- would need an implausible speed. Both need per-device state that survives a
-- process restart (the in-memory engine state is wiped on restart), so it lives
-- on the device row:
--
--   geofence_out_count  consecutive outside readings so far (reset to 0 inside).
--   geofence_out_since  when the current outside streak started.
--   geofence_raised     whether a GEOFENCE_EXIT is open for this outside episode
--                       (so a 4th+ outside reading doesn't raise a duplicate).
--   geofence_last_lat/lng/at  the last ACCEPTED (plausible, non-null) position and
--                       time, used by the plausibility (speed) check.
--
-- The app layer also creates these on demand (ensureGeofenceColumns in
-- dataControl/devices.js); this file is the explicit migration. Idempotent.
-- ---------------------------------------------------------------------------

ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS geofence_out_count INTEGER,
  ADD COLUMN IF NOT EXISTS geofence_out_since TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS geofence_raised    BOOLEAN,
  ADD COLUMN IF NOT EXISTS geofence_last_lat  DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS geofence_last_lng  DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS geofence_last_at   TIMESTAMPTZ;
