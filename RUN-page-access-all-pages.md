# Access control — make every page toggleable for any role

## What this fixes
The Access-control "modules" list is DB-driven, and one menu page — **Installation**
(`/mainapp/admin/installation`) — was referenced by the code but never seeded as a
module, so it could not be granted/toggled for any role. This migration guarantees
EVERY current page is in the module list (adds Installation and anything else
missing), un-hides any inactive page, removes stale non-page entries, and re-grants
admins every page. After it, the Access control > Matrix shows all pages and each
can be toggled on/off per role.

## It is DB-only — no code change, no rebuild
The modules and grants are read live from the database. Just run the SQL. Users
see the change on their next page load (their /permissions/mine is re-fetched).

## Run it
```bash
cd /var/www/html/baseapps/assetguard
psql "$(grep -m1 '^DATABASE_URL=' .env.local | cut -d= -f2- | tr -d '"')" -f db/page_access_all_pages.sql
```
(If your live env file is .env.production.local, use that filename instead.)

## Verify
```bash
psql "$(grep -m1 '^DATABASE_URL=' .env.local | cut -d= -f2- | tr -d '"')" \
  -c "SELECT grp, key, name, active FROM modules WHERE type='Page' ORDER BY grp, sort;"
```
You should see all ~33 pages, including `installation`. Then open
Admin > Access control > Matrix, pick any role, and confirm every page (incl.
Installation) has a toggle.

## Notes
- Idempotent — safe to re-run.
- Existing module rows keep their group/name/sort; only missing pages are added.
- Page access is view-only grants per page; the sensitive ACTIONS inside each
  page stay protected by their own API gates (requireAdmin, alarmPerms, …), so
  granting a page never bypasses those.

## File
- db/page_access_all_pages.sql
