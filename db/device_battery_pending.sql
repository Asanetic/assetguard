-- db/device_battery_pending.sql
-- ---------------------------------------------------------------------------
-- Two-reading battery alarm rule (agreed 19 Nov 2026).
--
-- A battery alarm is never raised on a single reading. The FIRST reading below
-- the Low threshold only marks the device "pending confirmation"; the alarm is
-- raised on the NEXT reading that is still low. Because that second report is
-- 12–24 h later and the ingest process restarts often, the pending flag cannot
-- live in memory — it is stored on the device row here:
--
--   batt_pending_since  when the first low reading arrived (the confirmation
--                       clock; a pending older than the device's offline window
--                       is treated as stale and a returning low reading starts
--                       fresh, so rule 3 "no report in 24 h → Offline" holds).
--   batt_pending_pct    that first reading's charge %, for the record.
--
-- NULL on both = no pending (normal, or already-raised/cleared). The app layer
-- also creates these columns on demand (ensureBatteryPendingColumns in
-- dataControl/devices.js); this file is the explicit migration. Idempotent.
-- ---------------------------------------------------------------------------

ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS batt_pending_since TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS batt_pending_pct   DOUBLE PRECISION;
