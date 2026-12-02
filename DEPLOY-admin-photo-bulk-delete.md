# Web — admin-only multi-select delete of uploaded photos (free server space)

Re-applied against the current source (it was not present in the latest backup).

Photos are stored as bytes in Postgres (site_photos.image), so deleting them is
what frees space. This adds an ADMIN-ONLY bulk delete with multi-select in the
web photo galleries (device page, site page, installation control).

## What an admin sees
- A "Select" button on the photo panel header (admins only).
- In select mode: tick photos (checkbox + highlight), "Select all" / "Clear all",
  and "Delete (N)" with a confirm. After deleting, a note shows space freed,
  e.g. "Deleted 12 photos · freed 3.4 MB".

Non-admins never see it, and the server enforces admin-only regardless
(DELETE /api/mainapp/media is behind requireAdmin → 403 otherwise). The existing
single-photo delete (admin, or a tech removing their own shot within 30 min) is
unchanged.

## Reclaiming disk
Deletes remove rows immediately; Postgres returns pages to the OS on the next
(auto)VACUUM. For a big cleanup, the DB owner can run
`VACUUM (VERBOSE, ANALYZE) site_photos;` (not VACUUM FULL in busy hours).

## Files
- app/api/apiUtils/dataControl/media.js   (new deletePhotos(ids) → {deleted, freedBytes})
- app/api/mainapp/media/route.js           (new admin-only DELETE handler)
- app/mainapp/lib/mediaKit.jsx             (select mode + delete UI, admin-gated)

## Deploy (web-only, no migration) — clean restart, never touches port 9000
```bash
cd /var/www/html/baseapps/assetguard
python3 -m zipfile -e admin-photo-bulk-delete.zip .
npm run build
pm2 delete all
fuser -k 3000/tcp 3010/tcp; sleep 2
PORT=3000 pm2 start npm --name gps-3000 -- start
PORT=3010 pm2 start npm --name assetguard-3010 -- start
```
