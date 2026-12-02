-- db/page_access_all_pages.sql
-- ---------------------------------------------------------------------------
-- Make sure EVERY current app page is in the Access-control module list, so any
-- page can be toggled for any role in Admin > Access control > Matrix.
--
-- Source of truth for the page set: app/mainapp/lib/pageAccess.js (NAV_MODULE /
-- ROUTE_RULES). The gap this fixes: the "installation" page is referenced by the
-- code but was never seeded as a module, so it could not be granted to a role.
--
-- Idempotent and safe to re-run. Existing module rows keep their group / name /
-- sort (ON CONFLICT DO NOTHING); only missing pages are inserted.
-- ---------------------------------------------------------------------------

-- 1) Every current PAGE module. Missing ones are added; existing ones unchanged.
INSERT INTO modules (name, key, grp, type, active, sort) VALUES
  ('Sites Map',          'sites_map',        'Sites',    'Page', true,   1),
  ('All Sites',          'sites_all',        'Sites',    'Page', true,   2),
  ('Group Sites',        'sites_group',      'Sites',    'Page', true,   4),
  ('Add Site',           'site_add',         'Sites',    'Page', true,   5),
  ('Devices Map',        'devices_map',      'Devices',  'Page', true,   7),
  ('All Devices',        'devices_all',      'Devices',  'Page', true,   8),
  ('Group Devices',      'devices_group',    'Devices',  'Page', true,  10),
  ('Add Device',         'device_add',       'Devices',  'Page', true,  11),
  ('Device Logs & Ports','device_logs',      'Devices',  'Page', true,  12),
  ('Parsed & Aligned',   'tcplogs',          'Devices',  'Page', true,  13),
  ('Simulator',          'simulator',        'Devices',  'Page', true,  14),
  ('Alarms Map',         'alarms_map',       'Alarms',   'Page', true,  15),
  ('All Alarms',         'alarms_all',       'Alarms',   'Page', true,  16),
  ('Missed Alarms',      'alarms_missed',    'Alarms',   'Page', true,  18),
  ('Alarm Thresholds',   'alarm_config',     'Alarms',   'Page', true,  19),
  ('Live Response',      'response',         'Response', 'Page', true,  24),
  ('Route Playback',     'playback',         'Track',    'Page', true,  31),
  ('Playback Exports',   'playback_exports', 'Track',    'Page', true,  32),
  ('Heartbeats',         'heartbeats',       'Reports',  'Page', true,  34),
  ('Reports',            'reports',          'Reports',  'Page', true,  35),
  ('Dashboard',          'dashboard',        'Admin',    'Page', true,  39),
  ('Users & Roles',      'users_roles',      'Admin',    'Page', true,  40),
  ('Access Control',     'access_control',   'Admin',    'Page', true,  45),
  ('Notifications',      'notifications',    'Admin',    'Page', true,  46),
  ('Companies',          'companies',        'Admin',    'Page', true, 106),
  ('NOC Teams',          'noc_teams',        'Admin',    'Page', true, 107),
  ('Installation',       'installation',     'Admin',    'Page', true, 108),
  ('Settings',           'settings',         'Admin',    'Page', true, 109),
  ('Google Maps',        'google_maps',      'Admin',    'Page', true, 110),
  ('Firmware',           'firmware',         'Admin',    'Page', true, 111),
  ('Email & SMS',        'messaging',        'Admin',    'Page', true, 112),
  ('Audit Logs',         'audit',            'Admin',    'Page', true, 113),
  ('My Profile',         'profile',          'Account',  'Page', true, 105)
ON CONFLICT (key) DO NOTHING;

-- 2) Un-hide any page that exists but was left inactive (an inactive row is kept
--    out of the matrix), and make sure the two "add" entries are Pages. Does not
--    touch group / name / sort of existing rows.
UPDATE modules SET active = true, type = 'Page'
 WHERE key IN ('sites_map','sites_all','sites_group','site_add','devices_map',
   'devices_all','devices_group','device_add','device_logs','tcplogs','simulator',
   'alarms_map','alarms_all','alarms_missed','alarm_config','response','playback',
   'playback_exports','heartbeats','reports','notifications','dashboard','users_roles',
   'access_control','companies','noc_teams','installation','settings','google_maps',
   'firmware','messaging','audit','profile');

-- 3) Drop modules that are no longer real pages, so the list shows only pages
--    (viewing a site/device/alarm rolls up to its list page; these had no page).
--    role_permissions rows cascade away via the FK.
DELETE FROM modules WHERE key IN (
  'missions','capture','notifications_all','approvals',
  'site_view','device_view','alarm_detail','device_track');

-- 4) Baseline so no role is ever stranded with nothing: the landing page
--    (Alarm Maps) and their own profile.
INSERT INTO role_permissions (role_key, module_key, perm_key)
SELECT r.key, p.key, 'view'
  FROM roles r
  CROSS JOIN (VALUES ('alarms_map'), ('profile')) AS p(key)
ON CONFLICT DO NOTHING;

-- 5) Admins get every page explicitly (they also bypass the page gate in code).
INSERT INTO role_permissions (role_key, module_key, perm_key)
SELECT r.key, m.key, 'view'
  FROM roles r
  CROSS JOIN modules m
 WHERE r.key IN ('superadmin', 'admin') AND m.type = 'Page'
ON CONFLICT DO NOTHING;

-- Check: list every page module after running.
-- SELECT grp, key, name, active FROM modules WHERE type='Page' ORDER BY grp, sort;
