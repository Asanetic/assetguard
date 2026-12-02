// notify-test.mjs — send a TEST push to ONE named NOC user for given sites,
// WITHOUT raising any alarm. Nobody else is notified; nothing is written to the
// alarms table. It also prints, per site, every NOC-team member who WOULD get the
// push for that site's region, so you can confirm it is only the person you expect.
//
// Run on the VPS, in the app dir:
//   cd /var/www/html/baseapps/assetguard
//   DATABASE_URL=$(grep -E '^DATABASE_URL=' .env.local | sed 's/^DATABASE_URL=//' | tr -d '"') \
//   FIREBASE_SERVICE_ACCOUNT_FILE=/etc/assetguard/firebase-service-account.json \
//   node notify-test.mjs "grace@example.com" 101 102 103
//
// First arg = the NOC user (an email, or a name — matched case-insensitively).
// Remaining args = the site IDs to test. Add --send-anyway to push even if the
// user is NOT in a site's NOC audience (to prove delivery regardless of routing).
// ---------------------------------------------------------------------------
import crypto from "node:crypto";
import fs from "node:fs";
import pg from "pg";

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

const args = process.argv.slice(2);
const sendAnyway = args.includes("--send-anyway");
const rest = args.filter((a) => a !== "--send-anyway");
const who = rest[0];
const siteIds = rest.slice(1).map((s) => String(s).trim()).filter(Boolean);
if (!who || !siteIds.length) {
  console.error('Usage: node notify-test.mjs "<email-or-name>" <siteId> [siteId ...] [--send-anyway]');
  process.exit(1);
}
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) { console.error("FAIL  DATABASE_URL not set (see the header)."); process.exit(1); }

// ---- Firebase access token (same flow as verify-fcm.mjs) ----
function loadServiceAccount() {
  const file = process.env.FIREBASE_SERVICE_ACCOUNT_FILE || process.env.FCM_SERVICE_ACCOUNT_FILE;
  const inline = process.env.FIREBASE_SERVICE_ACCOUNT;
  let text = null;
  if (file && fs.existsSync(file)) text = fs.readFileSync(file, "utf8");
  else if (inline) text = inline.trim().startsWith("{") ? inline : Buffer.from(inline, "base64").toString("utf8");
  if (!text) return null;
  return JSON.parse(text);
}
const b64url = (b) => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function accessToken(acct) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({ iss: acct.client_email, scope: SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }));
  const sig = crypto.createSign("RSA-SHA256").update(`${header}.${claims}`).sign(acct.private_key.replace(/\\n/g, "\n"), "base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const res = await fetch(TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${header}.${claims}.${sig}` }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new Error(body.error_description || body.error || `token exchange failed (${res.status})`);
  return body.access_token;
}
async function sendPush(bearer, projectId, token, title, msgBody, data) {
  const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;
  // Shaped EXACTLY like a real Critical alarm push (type:"alarm", a notification
  // block AND a data block, the alarms_critical channel) so the app displays it
  // identically — a faithful test of whether real alarms will show. Tapping it
  // opens alarm "TEST" (harmless "not found"). All data values must be strings.
  const message = {
    token,
    notification: { title, body: msgBody },
    data: {
      type: "alarm", alarm_id: "TEST", incident_id: "", priority: "Critical",
      name: String(title), site: String(data.site || ""), device_id: "TEST",
      created_at: String(data.ts || Date.now()), channel_id: "alarms_critical", link: "",
    },
    android: { priority: "high", notification: { icon: "ic_stat_assetguard", color: "#EF4444", channel_id: "alarms_critical", tag: "assetguard-test" } },
    apns: { headers: { "apns-priority": "10" }, payload: { aps: { sound: "default" } } },
  };
  const res = await fetch(url, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify({ message }) });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, error: res.ok ? null : (body?.error?.message || `HTTP ${res.status}`) };
}

// The alarm's weather tag uses the same 3-provider module the backend uses, so the
// test push carries the same "[Heavy rain]" bracket a real Critical alarm would.
let weatherForAlarm = null;
try { ({ weatherForAlarm } = await import("./app/api/apiUtils/weather/weather.js")); }
catch (e) { console.log(`(weather module not loaded: ${e?.message || e} — push will have no rain tag)`); }

const client = new pg.Client({ connectionString: DATABASE_URL });
await client.connect();

try {
  // 1. Resolve the target user (email or name).
  const uq = who.includes("@")
    ? await client.query(`SELECT id, name, email, phone, role, status FROM users WHERE lower(email) = lower($1) LIMIT 1`, [who])
    : await client.query(`SELECT id, name, email, phone, role, status FROM users WHERE name ILIKE $1 ORDER BY id LIMIT 1`, [`%${who}%`]);
  const user = uq.rows[0];
  if (!user) { console.error(`FAIL  No user matches "${who}".`); process.exit(1); }
  console.log(`USER  ${user.name} <${user.email}>  role=${user.role}  status=${user.status}  id=${user.id}`);
  if (user.status !== "Active") console.log(`WARN  user is ${user.status}, not Active — a real alarm would NOT reach them.`);

  // 2. Their live push tokens.
  const tq = await client.query(
    `SELECT token FROM technician_push_tokens WHERE user_id = $1::text AND disabled_at IS NULL AND app IS DISTINCT FROM 'technician'`,
    [String(user.id)]);
  const tokens = tq.rows.map((r) => r.token).filter(Boolean);
  console.log(`TOKENS ${tokens.length} active push token(s) on this account.\n`);

  // 3. Per-site: the FULL push audience for a Critical alarm (who WOULD get it),
  //    and whether our user is in it. This mirrors the real routing:
  //      • Administrators (superadmin/admin) — ALWAYS, country-wide;
  //      • NOC-team members whose team covers the site's region;
  //      • the region's response team (field_resp / sec_* / company+asst managers).
  //    (Site-typed contact emails are not shown here — they aren't user accounts.)
  const nocMember = `EXISTS (SELECT 1 FROM noc_teams nt JOIN team_members tm ON tm.team_code = nt.code
        WHERE tm.user_id = u.id AND (nt.covers IS NULL OR array_length(nt.covers,1) IS NULL
          OR ($1::text IS NOT NULL AND EXISTS (SELECT 1 FROM unnest(nt.covers) cv WHERE lower(cv) = lower($1::text)))))`;
  const respRegion = `($1::text IS NOT NULL AND (u.role IN ('field_resp','company_mgr','asst_mgr') OR u.role LIKE 'sec\\_%')
        AND EXISTS (SELECT 1 FROM unnest(u.regions) ur WHERE lower(ur) = lower($1::text)))`;
  const audienceSql = `
    SELECT DISTINCT u.id, u.name, u.email,
           CASE WHEN u.role IN ('superadmin','admin') THEN 'Administrator'
                WHEN ${nocMember} THEN 'NOC team member'
                ELSE 'Response team' END AS reason
      FROM users u
      JOIN technician_push_tokens p ON p.user_id = u.id::text AND p.disabled_at IS NULL AND p.app IS DISTINCT FROM 'technician'
     WHERE u.status = 'Active'
       AND ( u.role IN ('superadmin','admin') OR ${nocMember} OR ${respRegion} )
     ORDER BY u.name`;
  const sitesToSend = [];
  for (const sid of siteIds) {
    // Match by primary key, by the site CODE / Site ID, or by the numeric part of
    // the code — so you can pass whichever identifier you have.
    const sq = await client.query(
      `SELECT id, name, code, security_region, lat, lng FROM sites
        WHERE id::text = $1
           OR upper(btrim(code)) = upper(btrim($1))
           OR NULLIF(regexp_replace(code, '\\D', '', 'g'), '') = $1
        ORDER BY id LIMIT 1`, [sid]);
    const site = sq.rows[0];
    if (!site) { console.log(`SITE ${sid}: NOT FOUND (tried primary key, site code, and Site ID)\n`); continue; }
    const region = site.security_region || null;
    const aud = (await client.query(audienceSql, [region])).rows;
    const inAud = aud.some((a) => String(a.id) === String(user.id));
    console.log(`SITE ${site.id}  ${site.code || ""} ${site.name}  region=${region || "(none)"}`);
    console.log(`  push audience (${aud.length}): ${aud.length ? aud.map((a) => `${a.name} [${a.reason}]`).join(", ") : "(nobody)"}`);
    console.log(`  ${user.name} in audience: ${inAud ? "YES" : "NO"}${inAud ? "" : " — not an admin, and not on a NOC team / response team for this region"}`);

    // The rain tag the real Critical alarm would carry, from the same 3 providers.
    site._wxTag = null;
    if (weatherForAlarm && site.lat != null && site.lng != null) {
      const wx = await weatherForAlarm(Number(site.lat), Number(site.lng)).catch(() => null);
      site._wxTag = (wx && wx.tag) || null;
      if (wx && wx.weather) console.log(`  weather: ${site._wxTag || "(dry — no tag)"}  ${JSON.stringify(wx.weather)}`);
      else console.log(`  weather: (no data — set TOMORROW_API_KEY / OPENWEATHER_API_KEY; Open-Meteo needs none, so this usually means the box can't reach the weather APIs)`);
    } else {
      console.log(`  weather: (${!weatherForAlarm ? "module not loaded" : "site has no coordinates"})`);
    }
    if (inAud || sendAnyway) sitesToSend.push(site);
    console.log("");
  }

  // 4. Send a clearly-marked TEST push to ONLY this user's tokens. No alarm raised.
  if (!sitesToSend.length) { console.log("Nothing to send (user not in any site's audience; use --send-anyway to force)."); process.exit(0); }
  const acct = loadServiceAccount();
  if (!acct) { console.error("FAIL  No Firebase service account (set FIREBASE_SERVICE_ACCOUNT_FILE). Routing was checked above, but no push can be sent."); process.exit(1); }
  if (!tokens.length) { console.error("FAIL  user has no active push token — they must sign in to the app on their phone first."); process.exit(1); }
  const bearer = await accessToken(acct);
  for (const site of sitesToSend) {
    let ok = 0, fail = 0, lastErr = null;
    for (const token of tokens) {
      const r = await sendPush(bearer, acct.project_id,
        token,
        `TEST ALERT — ${site.name}${site._wxTag ? ` ${site._wxTag}` : ""}`,
        `This is a NOTIFICATION TEST for ${site.name}. No real alarm. Please ignore.`,
        { type: "test", site: String(site.name), site_id: String(site.id), ts: String(Date.now()) });
      if (r.ok) ok++; else { fail++; lastErr = r.error; }
    }
    console.log(`SENT  site ${site.id} (${site.name}) → ${ok}/${tokens.length} delivered to ${user.name}${fail ? `  (fail: ${lastErr})` : ""}`);
  }
  console.log(`\nDONE. Test push(es) sent to ${user.name} only. No alarm was raised; no one else was notified.`);
} finally {
  await client.end();
}
