// app/api/apiUtils/monitor/ingestMonitor.js
// -----------------------------------------------------------------------------
// INGEST WATCHDOG — alert superadmins when the device port (9000) is down or not
// receiving data. Runs in the WEB process (not the ingest process), so it can
// still fire when the ingest instance itself has crashed. Two independent signals:
//   1. PORT CLOSED  — a TCP connect to 127.0.0.1:<INGEST_PORT> is refused/timeouts
//      (the listener isn't bound: ingest process down, or port not open).
//   2. NO DATA      — no device has contacted ingest (max devices.last_seen, which
//      every frame incl. LK keepalives refreshes) in over INGEST_SILENCE_ALERT_MIN
//      minutes. Across a live fleet, keepalives arrive constantly, so a long total
//      silence means ingest is effectively dark even if the port looks bound.
//
// Alerts go to SUPERADMIN users by PUSH + EMAIL, ONCE on the transition to down and
// ONCE on recovery (state in app_config 'ingest_monitor'), with a 2-strike confirm so
// a brief blip (e.g. a deploy restart of gps-3000) never pages. NOTE: if the WHOLE
// VPS is down, nothing here can run — pair this with an external dead-man's-switch.
// -----------------------------------------------------------------------------
import net from "net";
import { query } from "../s_env/db.js";
import { notifySuperadmins } from "./superadminAlert.js";

const CHECK_MS = 2 * 60 * 1000;                                    // probe every 2 min
const PORT = Number(process.env.INGEST_PORT) || 9000;
const SILENCE_MIN = Math.max(2, Number(process.env.INGEST_SILENCE_ALERT_MIN) || 10);
const DOWN_CONFIRM = Math.max(1, Number(process.env.INGEST_DOWN_STRIKES) || 2);    // consecutive bad checks before paging
const CONNECT_TIMEOUT_MS = 4000;

// Can we open a TCP connection to the ingest port right now?
function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port });
    let done = false;
    const finish = (ok) => { if (done) return; done = true; try { s.destroy(); } catch {} resolve(ok); };
    try { s.setTimeout(CONNECT_TIMEOUT_MS); } catch {}
    s.once("connect", () => finish(true));
    s.once("timeout", () => finish(false));
    s.once("error", () => finish(false));
  });
}

// Minutes since ANY device last contacted ingest (last_seen is bumped by every frame,
// including LK keepalives). null when there are no devices yet.
async function minutesSinceLastContact() {
  try {
    const { rows } = await query(
      `SELECT EXTRACT(EPOCH FROM (now() - max(last_seen)))/60.0 AS m FROM devices WHERE last_seen IS NOT NULL`
    );
    const m = rows[0]?.m;
    return m == null ? null : Number(m);
  } catch { return null; }
}

async function getState() {
  try { const { rows } = await query(`SELECT value FROM app_config WHERE key = 'ingest_monitor'`); return rows[0]?.value || {}; }
  catch { return {}; }
}
async function setState(v) {
  try {
    await query(
      `INSERT INTO app_config (key, value, updated_at) VALUES ('ingest_monitor', $1::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [JSON.stringify(v)]
    );
  } catch (e) { console.error("[ingestMonitor] setState:", e?.message || e); }
}

export async function runIngestCheck() {
  const open = await portOpen(PORT);
  const silentMin = await minutesSinceLastContact();
  const noData = silentMin != null && silentMin > SILENCE_MIN;
  const down = !open || noData;
  const reason = !open
    ? `device port ${PORT} is CLOSED (not accepting connections)`
    : noData ? `no device has contacted ingest in ~${Math.round(silentMin)} min (port open, but no data)` : null;

  const st = await getState();
  if (down) {
    const strikes = (Number(st.strikes) || 0) + 1;
    if (strikes >= DOWN_CONFIRM && !st.alerted) {
      await setState({ down: true, alerted: true, strikes, since: st.since || new Date().toISOString(), reason });
      await notifySuperadmins("⚠️ AssetGuard ingest DOWN",
        `${reason}. Check pm2 gps-3000 and port ${PORT} on the VPS — devices cannot report.`);
    } else {
      await setState({ ...st, down: true, strikes, since: st.since || new Date().toISOString(), reason });
    }
  } else if (st.alerted) {
    const sinceMs = st.since ? Date.parse(st.since) : null;
    const forTxt = sinceMs ? ` (was down ~${Math.round((Date.now() - sinceMs) / 60000)} min)` : "";
    await setState({ down: false, alerted: false, strikes: 0, recovered_at: new Date().toISOString() });
    await notifySuperadmins("✅ AssetGuard ingest RECOVERED", `Device data ingestion is back to normal${forTxt}.`);
  } else if (st.strikes) {
    await setState({ ...st, down: false, strikes: 0 }); // clear a non-paging strike streak
  }
  return { open, silentMin, down, reason };
}

export function ensureIngestMonitor() {
  const g = globalThis;
  if (g.__agIngestMonitor) return;
  g.__agIngestMonitor = true;
  setTimeout(() => { runIngestCheck().catch((e) => console.error("[ingestMonitor]", e?.message || e)); }, 30_000);
  const t = setInterval(() => { runIngestCheck().catch((e) => console.error("[ingestMonitor]", e?.message || e)); }, CHECK_MS);
  if (t.unref) t.unref();
  console.log(`[ingestMonitor] started — probes port ${PORT} + data freshness every ${CHECK_MS / 60000} min (alert after ${DOWN_CONFIRM} strikes)`);
}
