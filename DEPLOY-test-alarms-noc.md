# Installation test alarms POP as REAL alarms on the NOC board (badged TEST)

During a technician's on-site test (after settle), the test alarm — the SAME row
the technician's phone receives — now pops on the AssetGuard web board for the
**security-company NOC and the monitoring-company NOC** (and admins). It appears
and behaves like a **real alarm** — red bar + siren — so it can be used to PROVE
to a client that a freshly installed device works. Each row is still badged
**TEST** (and the bar shows "· N test") so staff know it was a drill. Real alarms
and everyone else's view are unchanged.

## What changed
- `dataControl/alarms.js`
  - `listAlarms` gains `includeTests`: for NOC/admin, test alarms show alongside
    real ones, and a `source='test'` row is let THROUGH the security-side
    "Critical only" restriction (tests are Low, so they were invisible before).
  - `alarmCounts` returns a separate `openTests` (open tests in scope).
- `mainapp/alarms/route.js` + `alarms/summary/route.js` — surface tests to
  `seesTests = role 'noc' OR company purpose 'noc' OR admin`; region/site scope
  still applies.
- `shell/AppShell.jsx` — the test count is folded into the live total, so the
  **red alarm bar shows and the siren rings** for an install test, exactly like a
  real alarm (RISE still force-unmutes). The bar appends "· N test" and each row
  keeps a blue **TEST** badge, so it stays identifiable internally.
- `alarmmaps/AlarmsMap.jsx` + `alarms/AllAlarms.jsx` — blue **TEST** badge per
  test row.

## Notes
- It is the SAME alarm row as the technician's phone (`source='test'`). The
  ingest/alarm/push path is untouched.
- Test alarms are region-scoped like everything else: a NOC sees install tests
  for sites in their region (a national NOC with empty regions sees all). A device
  not yet tied to a site may be missed by a region-scoped NOC — assign it to its
  site (normal for registered devices).
- Test alarms still auto-close after 30 min, so the red bar/siren clear
  themselves once the test window ends (or close them from the board).

## Files
- app/api/apiUtils/dataControl/alarms.js
- app/api/mainapp/alarms/route.js
- app/api/mainapp/alarms/summary/route.js
- app/mainapp/shell/AppShell.jsx
- app/mainapp/alarmmaps/components/AlarmsMap.jsx
- app/mainapp/alarms/components/AllAlarms.jsx

## Deploy (web-only, no migration) — clean restart, never touches port 9000
```bash
cd /var/www/html/baseapps/assetguard
python3 -m zipfile -e test-alarms-noc.zip .
npm run build
pm2 delete all
fuser -k 3000/tcp 3010/tcp; sleep 2
PORT=3000 pm2 start npm --name gps-3000 -- start
PORT=3010 pm2 start npm --name assetguard-3010 -- start
```
