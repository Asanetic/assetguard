-- check-push-notifications.sql   (read-only)
-- Run on the VPS:
--   cd /var/www/html/baseapps/assetguard && set -a && . ./.env.local && set +a
--   psql "$DATABASE_URL" -f check-push-notifications.sql

\echo '== 1. Last 10 real alarms: notification rows raised per channel =='
SELECT al.id,
       left(al.name, 24)                                   AS alarm,
       al.priority,
       to_char(al.created_at,'MM-DD HH24:MI')              AS raised_at,
       count(*) FILTER (WHERE n.channel='push'  AND n.status IN ('sent','delivered')) AS push_ok,
       count(*) FILTER (WHERE n.channel='push'  AND n.status='failed')                AS push_fail,
       count(*) FILTER (WHERE n.channel='email')                                      AS email,
       count(*) FILTER (WHERE n.channel='sms')                                        AS sms
  FROM alarms al
  LEFT JOIN notifications n ON n.alarm_id = al.id::text
 WHERE al.source IS DISTINCT FROM 'test'
 GROUP BY al.id, al.name, al.priority, al.created_at
 ORDER BY al.created_at DESC
 LIMIT 10;

\echo '== 2. The most recent alarm: every notification row it produced =='
WITH a AS (
  SELECT id, name, priority, created_at
    FROM alarms
   WHERE source IS DISTINCT FROM 'test'
   ORDER BY created_at DESC, id DESC
   LIMIT 1)
SELECT a.id AS alarm_id, left(a.name,24) AS alarm, a.priority,
       to_char(a.created_at,'MM-DD HH24:MI') AS raised_at,
       n.channel, n.status, count(*) AS rows, left(max(n.error),80) AS sample_error
  FROM a
  LEFT JOIN notifications n ON n.alarm_id = a.id::text
 GROUP BY a.id, a.name, a.priority, a.created_at, n.channel, n.status
 ORDER BY n.channel NULLS FIRST, n.status;

\echo '== 3. When did the LAST push row land, and what was its status? =='
SELECT to_char(created_at,'MM-DD HH24:MI') AS at, alarm_id, left(coalesce(name,recipient),24) AS who,
       role, status, left(error,80) AS error
  FROM notifications
 WHERE channel='push'
 ORDER BY created_at DESC
 LIMIT 15;
