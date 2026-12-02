# Device Offline — confirmed at 25 h (offline_hours 24 h + 1 h grace)

Confirms and locks the offline window at **25 h for every device**, consistently
across the three places that decide "offline":
- `dataControl/devices.js` `listStaleDevices` — the Device Offline alarm + status
  flip (`offline_hours` default 24 h × 3600 + 3600 s grace).
- `dataControl/sites.js` — the site-status rollup (same 25 h).
- `mainapp/dashboard/route.js` — the live/offline donut counts (same 25 h).
- `ingest/offlineSweep.js` — the 15-min sweep that raises/clears it.

No LK keepalive handling (you don't use LK). The window is fixed and
interval-independent; per-device `offline_hours` is still honoured if you ever
want a specific device longer/shorter.

## Honest note on "false" offlines at 25 h
Your trackers report roughly once a day with no keepalive in between, so a device
has ~1 h of slack over its 24 h cadence. A daily report that lands more than an
hour late crosses 25 h, the device is flagged Offline (and paged), then clears on
its next report. That is the window being ~equal to the report interval — not a
bug. At 25 h it will occasionally happen; the only ways to reduce it are a wider
window (you chose to keep 25 h) or a "page only after it stays silent through the
next sweep" debounce (ask and I'll add it).

## Files
- app/api/apiUtils/dataControl/devices.js
- app/api/apiUtils/dataControl/sites.js
- app/api/apiUtils/ingest/offlineSweep.js
- app/api/mainapp/dashboard/route.js

## Deploy (web-only, no migration) — clean restart, never touches port 9000
```bash
cd /var/www/html/baseapps/assetguard
python3 -m zipfile -e offline-25h.zip .
npm run build
pm2 delete all
fuser -k 3000/tcp 3010/tcp; sleep 2
PORT=3000 pm2 start npm --name gps-3000 -- start
PORT=3010 pm2 start npm --name assetguard-3010 -- start
```
(The sweep runs in the ingest process gps-3000 — restart both.)
