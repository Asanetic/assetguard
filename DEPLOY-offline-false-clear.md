# Fix: false Device Offline — keepalive now clears the Offline alarm

## The bug
A device returning from Offline usually sends a bare **LK keepalive first**; its
full data (UD) frame can be hours away on a long reporting interval. The ingest
keepalive path updated `last_seen` and flipped the status back to Live, but it
did NOT clear the open **Device Offline** alarm — that only happened on a full
telemetry frame. So a device that was clearly connected and keepaliving kept
showing a stale Device Offline alarm on the board until its next data report.

## The fix
`app/api/apiUtils/ingest/store.js` — the keepalive/heartbeat branch now also
calls `clearOpenAlarm(DEVICE_OFFLINE)` (in addition to `touchDeviceLastSeen` and
`markDeviceOnlineIfOffline`). Any contact — keepalive OR data — now clears the
Offline alarm and brings the device back to Live. One file, ingest-side only.

## Clear the already-stuck ones now (optional one-time SQL)
Devices that are reporting again but still carry an old open Offline alarm will
clear on their next keepalive. To clear them immediately, run as the DB user
(closes Offline alarms for devices seen in the last hour):

```sql
UPDATE alarms a
   SET status = 'Closed', closed_at = now()
  FROM devices d
 WHERE a.alarm_type = 'DEVICE_OFFLINE'
   AND a.status <> 'Closed'
   AND (d.device_id = a.device_id OR d.imei = a.serial)
   AND d.last_seen > now() - interval '1 hour';
```
(Adjust the column names if your `alarms` close columns differ — check the table
first with `\d alarms`.)

## File
- app/api/apiUtils/ingest/store.js

## Deploy (web-only, no migration) — clean restart, never touches port 9000
```bash
cd /var/www/html/baseapps/assetguard
python3 -m zipfile -e offline-false-clear.zip .
npm run build
pm2 delete all
fuser -k 3000/tcp 3010/tcp; sleep 2
PORT=3000 pm2 start npm --name gps-3000 -- start
PORT=3010 pm2 start npm --name assetguard-3010 -- start
```
(The ingest/clear logic runs in gps-3000 — restart both.)
