// app/api/apiUtils/monitor/superadminAlert.js
// Push + email alert to SUPERADMIN users — shared by the ingest watchdogs
// (ingestMonitor in the web process, portWatchdog in the ingest process).
import { query } from "../s_env/db.js";

// Active superadmins' live push tokens + account emails.
async function superadminRecipients() {
  const out = { tokens: [], emails: [] };
  try {
    const { rows } = await query(
      `SELECT p.token FROM technician_push_tokens p JOIN users u ON u.id::text = p.user_id
        WHERE p.disabled_at IS NULL AND p.app IS DISTINCT FROM 'technician'
          AND u.status = 'Active' AND u.role = 'superadmin'`
    );
    out.tokens = [...new Set(rows.map((r) => r.token).filter(Boolean))];
  } catch (e) { console.error("[superadminAlert] token lookup:", e?.message || e); }
  try {
    const { rows } = await query(
      `SELECT DISTINCT lower(email) AS email FROM users
        WHERE status = 'Active' AND role = 'superadmin' AND email IS NOT NULL AND btrim(email) <> ''`
    );
    out.emails = rows.map((r) => r.email);
  } catch (e) { console.error("[superadminAlert] email lookup:", e?.message || e); }
  return out;
}

/** Push + email `title`/`body` to every active superadmin. Never throws. */
export async function notifySuperadmins(title, body) {
  const { tokens, emails } = await superadminRecipients();
  try {
    const { isConfigured, sendToToken } = await import("../notify/fcm.js");
    if (isConfigured() && tokens.length) {
      const msg = {
        notification: { title, body },
        data: { type: "system", kind: "ingest", created_at: String(Date.now()) },
        android: { priority: "high", notification: { icon: "ic_stat_assetguard", color: "#EF4444", channel_id: "alarms_critical", tag: "ingest-monitor" } },
        apns: { headers: { "apns-priority": "10" }, payload: { aps: { sound: "default" } } },
      };
      await Promise.all(tokens.map((t) => sendToToken(t, msg).catch(() => {})));
    }
  } catch (e) { console.error("[superadminAlert] push error:", e?.message || e); }
  try {
    const { sendEmail } = await import("../notify/send-email.js");
    const html = `<div style="font-family:system-ui,-apple-system,Arial,sans-serif;color:#0F274A;line-height:1.6">
        <div style="background:#B91C1C;color:#fff;font-weight:800;padding:10px 14px;border-radius:10px;display:inline-block">AssetGuard ingest</div>
        <h2 style="margin:14px 0 6px">${title}</h2><p>${body}</p>
        <p style="color:#94A3B8;font-size:12px">Automated ingest watchdog · you are receiving this as a superadmin.</p></div>`;
    await Promise.all(emails.map((e) => sendEmail(e, title, body, html).catch(() => {})));
  } catch (e) { console.error("[superadminAlert] email error:", e?.message || e); }
  console.log(`[superadminAlert] ${tokens.length} push + ${emails.length} email superadmin(s): ${title}`);
  return { pushed: tokens.length, emailed: emails.length };
}
