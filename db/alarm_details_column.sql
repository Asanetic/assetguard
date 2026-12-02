-- db/alarm_details_column.sql
-- ---------------------------------------------------------------------------
-- Structured extras on an alarm. Currently a GEOFENCE_EXIT carries the
-- confirming reading's { source, accuracy, out_since, out_count } here, so you
-- can see which position source raised it and when the outside streak started
-- (the reading's lat/lng are stored in the alarm's own lat/lng columns).
--
-- Also created on demand by ensureAlarmDetailsColumn in dataControl/alarms.js;
-- this is the explicit migration. Idempotent.
-- ---------------------------------------------------------------------------

ALTER TABLE alarms ADD COLUMN IF NOT EXISTS details JSONB;
