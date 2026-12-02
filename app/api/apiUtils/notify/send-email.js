// app/api/apiUtils/notify/send-email.js
// Email sending via SMTP (Gmail / Google Workspace) using nodemailer.
// Configuration is read from the "Email & SMS" admin page (persisted in the
// app_config table); .env values still work as a fallback. See appConfig.js.
//
// WHY A POOLED, REUSED TRANSPORTER (the "sometimes emails fail" fix)
// ------------------------------------------------------------------
// One alarm fans the SAME email out to every recipient AT ONCE (Promise.all in
// alarmNotify). The old code built a BRAND-NEW SMTP connection for every single
// message, so a 20-recipient alarm opened 20 Gmail connections in the same
// instant. Gmail caps simultaneous connections per account and throttles bursts,
// so some of those were refused ("421 Too many concurrent connections", timeouts)
// — which is exactly the intermittent, partial failure being seen.
//
// Now a single pooled transporter is cached per credential set and REUSED: it
// keeps a few connections alive, queues messages onto them, and rate-limits the
// burst. Plus one retry on a transient error. This does NOT help if the cause is
// bad credentials or the daily send quota — those need the admin to fix the
// account; check the [EMAIL ERROR] log line to tell which it is.

import crypto from "node:crypto";
import nodemailer from "nodemailer";
import { getEmailConfig } from "../dataControl/appConfig.js";

// Pooled transporters, keyed by the credential set so a config change rebuilds.
const POOL = new Map();

function transportKey(cfg) {
  const host = cfg.host || "smtp.gmail.com";
  const port = Number(cfg.port) || 465;
  const passHash = crypto.createHash("sha1")
    .update(String(cfg.pass || "").replace(/\s+/g, "")).digest("hex").slice(0, 12);
  return `${host}:${port}:${cfg.user || ""}:${passHash}`;
}

function getTransport(cfg) {
  const key = transportKey(cfg);
  let tx = POOL.get(key);
  if (!tx) {
    const port = Number(cfg.port) || 465;
    tx = nodemailer.createTransport({
      host: cfg.host || "smtp.gmail.com",
      port,
      secure: port === 465, // 465 = SSL, 587 = STARTTLS
      auth: { user: cfg.user, pass: String(cfg.pass).replace(/\s+/g, "") },
      // Reuse a few connections instead of one-per-message; cap the burst so a
      // large fan-out never trips Gmail's concurrency / rate limits.
      pool: true,
      maxConnections: 2,
      maxMessages: 100,
      rateDelta: 1000,
      rateLimit: 5, // ≤ 5 messages/second across the pool — gentle on Gmail's burst limit
      connectionTimeout: 15000,
      greetingTimeout: 10000,
      socketTimeout: 20000,
    });
    // If the pool breaks (auth revoked, host down), drop it so the next send
    // rebuilds rather than reusing a dead connection forever.
    tx.on("error", (e) => { console.error("[EMAIL POOL] transporter error:", e?.message || e); POOL.delete(key); });
    POOL.set(key, tx);
  }
  return tx;
}

// A connection-level failure means the socket is dead → rebuild the pool. A 4xx
// SMTP reply (e.g. Gmail's "421-4.3.0 Temporary System Problem. Try again later"
// during a burst) is message-level: the connection is fine, just retry.
function isConnLevel(err) {
  return /ETIMEDOUT|ECONNRESET|ECONNECTION|ESOCKET|EDNS|ETIMEOUT/i.test(String(err?.code || ""));
}
// Transient conditions worth retrying: connection drops, and the 4xx "slow down /
// try later" replies. A 5xx (bad address, auth) is permanent — no retry.
function isTransient(err) {
  if (isConnLevel(err)) return true;
  const resp = Number(err?.responseCode) || 0;
  if (resp >= 420 && resp < 500) return true;
  return /too many|rate|try again|temporarily|timeout|connection closed|system problem/i.test(String(err?.message || ""));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Send an email with an explicit config object (used by the settings "Send test"
 * button so admins can verify unsaved changes).
 * @returns {Promise<{status:'success'|'error', message:string, id?:string}>}
 */
export async function sendEmailWith(cfg, to, subject, text, html) {
  if (cfg.enabled === false) return { status: "error", message: "Email sending is disabled" };
  if (!cfg.user || !cfg.pass) return { status: "error", message: "Email is not configured (set the SMTP user and password)" };

  const from = cfg.fromEmail
    ? `${cfg.fromName || "AssetGuard"} <${cfg.fromEmail}>`
    : `AssetGuard <${cfg.user}>`;

  // Up to 4 attempts with escalating back-off (≈0.6s, 1.5s, 3.5s + jitter), so a
  // sustained Gmail throttle (repeated 421) is ridden out rather than dropped.
  const MAX_ATTEMPTS = 4;
  let lastErr = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const transporter = getTransport(cfg);
      const info = await transporter.sendMail({ from, to, subject, text, html });
      if (attempt > 1) console.log(`[EMAIL SUCCESS] sent to ${to} on retry ${attempt} (${info.messageId})`);
      else console.log(`[EMAIL SUCCESS] sent to ${to} (${info.messageId})`);
      return { status: "success", message: "Email sent", id: info.messageId };
    } catch (err) {
      lastErr = err;
      // Only rebuild the pool when the socket itself is broken; a 421/4xx reply
      // leaves the connection usable, so keep it and just retry.
      if (isConnLevel(err)) POOL.delete(transportKey(cfg));
      if (attempt < MAX_ATTEMPTS && isTransient(err)) {
        const backoff = Math.min(6000, 300 * 2 ** attempt) + Math.floor(Math.random() * 400);
        await sleep(backoff);
        continue;
      }
      break;
    }
  }
  console.error(`[EMAIL ERROR] ${lastErr?.message || lastErr} (to ${to})`);
  return { status: "error", message: `Failed to send email: ${lastErr?.message || lastErr}` };
}

/** Send an email using the saved/effective email configuration. */
export async function sendEmail(to, subject, text, html) {
  const cfg = await getEmailConfig();
  return sendEmailWith(cfg, to, subject, text, html);
}
