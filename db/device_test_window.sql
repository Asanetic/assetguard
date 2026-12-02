-- db/device_test_window.sql
-- ---------------------------------------------------------------------------
-- The LIVE test-visibility window.
--
-- One row per device that is CURRENTLY being tested on site. The technician app
-- writes it on every test-alarm poll (GET /api/mainapp/technician/test-alarm),
-- and that poll only runs AFTER the settle countdown, during the test step. The
-- NOC board (listAlarms includeTests + alarmCounts openTests) reads it so a test
-- alarm pops on the board at the SAME moment the app sees it — and never during
-- fitting, settling, or any earlier handling, when no fresh row exists.
--
--   since     — when this device's live test window opened (the countdown start).
--               A test alarm is shown on the board only if created_at >= since,
--               so earlier fitting/settle test alarms stay off the board.
--   polled_at — refreshed on every poll. The board treats the window as LIVE only
--               while polled_at is within the last 45s; once the app stops polling
--               (test done / device live) the row goes stale and the board drops
--               the test automatically. No cleanup job is required — stale rows
--               simply stop matching; the next test for the device upserts them.
--
-- The app layer also creates this table on demand (ensureTestWindowTable in
-- app/api/apiUtils/dataControl/technician.js); this file is the explicit
-- migration. Idempotent and safe to re-run.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS device_test_window (
  device_id TEXT PRIMARY KEY,
  since     TIMESTAMPTZ NOT NULL,
  polled_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Board reads filter on a fresh polled_at; index keeps that cheap at fleet scale.
CREATE INDEX IF NOT EXISTS device_test_window_polled_idx
  ON device_test_window (polled_at);
