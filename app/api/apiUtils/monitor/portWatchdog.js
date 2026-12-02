// app/api/apiUtils/monitor/portWatchdog.js
// -----------------------------------------------------------------------------
// SELF-HEALING device-port watchdog — runs in the INGEST process (it owns the
// portManager sockets). Every 2 min it:
//   1. REOPENS any enabled listener port that isn't currently bound (ingest went
//      dark while the process stayed alive — e.g. a dropped bind).
//   2. RESETS (close + reopen immediately) a bound port that HAS connected devices
//      but has received NO frame for over STALE_MIN minutes — the listener is wedged,
//      so a clean reopen forces the trackers to reconnect. Per-port cooldown so it
//      cannot thrash. A port with NO connected devices is deliberately NOT reset —
//      reopening would not pull data in and would churn a quietly-sleeping fleet; the
//      web-process ingestMonitor still ALERTS on total no-data for that case.
// EVERY action pushes + emails superadmins.
//
// (Whole-process death is handled elsewhere: pm2 restarts gps-3000 and instrumentation
// reopens the ports on boot; the web-process ingestMonitor alerts meanwhile.)
// -----------------------------------------------------------------------------
import { listPorts } from "../dataControl/listenerPorts.js";
import { openPort, closePort, portRuntime } from "../ingest/portManager.js";
import { notifySuperadmins } from "./superadminAlert.js";

const CHECK_MS = 2 * 60 * 1000;
const STALE_MIN = Math.max(2, Number(process.env.INGEST_SILENCE_ALERT_MIN) || 10);
const RESET_COOLDOWN_MS = Math.max(3, Number(process.env.INGEST_RESET_COOLDOWN_MIN) || 10) * 60 * 1000;

function resetMap() {
  const g = globalThis;
  if (!g.__agPortResetAt) g.__agPortResetAt = {};
  return g.__agPortResetAt;
}

export async function runPortWatchdog() {
  let ports = [];
  try { ports = (await listPorts()).filter((p) => p.enabled).map((p) => Number(p.port)); } catch { return; }
  if (!ports.length) return;

  // 1) Reopen any enabled port that isn't bound/listening.
  const reopened = [];
  for (const port of ports) {
    if (!portRuntime(port).bound) {
      try {
        const r = await openPort(port);
        if (r.ok) reopened.push(port);
        else console.error(`[portWatchdog] reopen ${port} failed: ${r.error}`);
      } catch (e) { console.error(`[portWatchdog] reopen ${port}:`, e?.message || e); }
    }
  }
  if (reopened.length) {
    console.log(`[portWatchdog] reopened closed port(s): ${reopened.join(", ")}`);
    await notifySuperadmins("⚠️ AssetGuard device port reopened",
      `Device ingest port(s) ${reopened.join(", ")} were found CLOSED and were reopened automatically. Trackers can reconnect now.`).catch(() => {});
  }

  // 2) Bound + has connections + no frames for STALE_MIN → wedged → close + reopen.
  const now = Date.now();
  const rmap = resetMap();
  const reset = [];
  for (const port of ports) {
    const rt = portRuntime(port);
    if (!rt.bound || !rt.conns) continue;                       // not bound (step 1), or no devices connected
    const lastMs = rt.lastFrameAt ? Date.parse(rt.lastFrameAt) : null;
    const staleMin = lastMs ? (now - lastMs) / 60000 : null;
    if (staleMin != null && staleMin > STALE_MIN) {
      if (now - (rmap[port] || 0) < RESET_COOLDOWN_MS) { console.log(`[portWatchdog] port ${port} wedged but reset on cooldown`); continue; }
      rmap[port] = now;
      try {
        await closePort(port);
        await openPort(port);
        reset.push({ port, staleMin: Math.round(staleMin), conns: rt.conns });
      } catch (e) { console.error(`[portWatchdog] reset ${port}:`, e?.message || e); }
    }
  }
  if (reset.length) {
    console.log(`[portWatchdog] reset wedged port(s): ${reset.map((r) => `${r.port}(${r.conns}c/${r.staleMin}m)`).join(", ")}`);
    await notifySuperadmins("⚠️ AssetGuard device port reset — no data",
      `Devices were connected but sent no data for over ${STALE_MIN} min. Reopened port(s) ${reset.map((r) => r.port).join(", ")} to recover. If this repeats, check the VPS / upstream network.`).catch(() => {});
  }
  return { reopened, reset };
}

export function ensurePortWatchdog() {
  const g = globalThis;
  if (g.__agPortWatchdog) return;
  g.__agPortWatchdog = true;
  setTimeout(() => runPortWatchdog().catch((e) => console.error("[portWatchdog]", e?.message || e)), 45_000);
  const t = setInterval(() => runPortWatchdog().catch((e) => console.error("[portWatchdog]", e?.message || e)), CHECK_MS);
  if (t.unref) t.unref();
  console.log(`[portWatchdog] started — reopen-if-closed + reset-if-wedged (every ${CHECK_MS / 60000} min, stale ${STALE_MIN} min)`);
}
