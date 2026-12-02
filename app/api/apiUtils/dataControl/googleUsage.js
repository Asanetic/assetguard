// app/api/apiUtils/dataControl/googleUsage.js
// Counts the billable Google calls THIS server makes and reports them to Nexis.
//
//   noteGoogleCall("directions")   <- one line next to each Google fetch
//
// What you get in Nexis (app name "AssetGuard Google usage"):
//   * a digest every GOOGLE_USAGE_REPORT_MIN minutes (default 30) when anything
//     was called, with the interval count and today's running total per API;
//   * an immediate alert the first time an API passes its daily threshold.
//
// Counts live in memory (per Node process) and reset at midnight UTC or on a
// restart. It never throws and never blocks a Google call: Nexis being down only
// loses a report. Browser map loads (Maps JavaScript) can't be seen from here —
// check those in Google Cloud Metrics.
//
// Env (all optional):
//   NEXIS_URL                  default https://apps.asanetic.com/nexis/lognexis.php
//   GOOGLE_USAGE_REPORT_MIN    digest interval in minutes, default 30 (0 = off)
//   GOOGLE_USAGE_ALERT_DAILY   e.g. "directions:1500,geocode:1500,geolocation:1500,roads:500"
//   GOOGLE_USAGE_NEXIS=off     turn the whole thing off

const APP_NAME = "AssetGuard Google usage";
const DEFAULT_ALERTS = { directions: 1500, geocode: 1500, geolocation: 1500, roads: 500 };

const interval = {};          // api -> calls since the last digest
const today = {};             // api -> calls today (UTC)
const alerted = new Set();    // apis already alerted today
let day = new Date().toISOString().slice(0, 10);
let timer = null;

function alertLimits() {
  const out = { ...DEFAULT_ALERTS };
  for (const part of String(process.env.GOOGLE_USAGE_ALERT_DAILY || "").split(",")) {
    const [k, v] = part.split(":").map((s) => s && s.trim());
    if (k && Number(v) > 0) out[k] = Number(v);
  }
  return out;
}

function rollDay() {
  const d = new Date().toISOString().slice(0, 10);
  if (d === day) return;
  day = d;
  for (const k of Object.keys(today)) delete today[k];
  alerted.clear();
}

async function sendNexis(message) {
  try {
    const body = new URLSearchParams({ lognexis: APP_NAME, message });
    await fetch(process.env.NEXIS_URL || "https://apps.asanetic.com/nexis/lognexis.php", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(5000),
    });
  } catch { /* a lost report is fine — never disturb tracking */ }
}

function digest() {
  rollDay();
  const apis = Object.keys(interval).filter((k) => interval[k] > 0);
  if (!apis.length) return;
  const lines = apis.map((k) => `${k}: +${interval[k]} (today ${today[k] || 0})`);
  for (const k of apis) interval[k] = 0;
  void sendNexis(`Google calls since last report<br>${lines.join("<br>")}`);
}

export function noteGoogleCall(api) {
  try {
    if (String(process.env.GOOGLE_USAGE_NEXIS || "").toLowerCase() === "off") return;
    rollDay();
    interval[api] = (interval[api] || 0) + 1;
    today[api] = (today[api] || 0) + 1;

    const limit = alertLimits()[api];
    if (limit && today[api] >= limit && !alerted.has(api)) {
      alerted.add(api);
      void sendNexis(`ALERT: ${api} has reached ${today[api]} calls today (threshold ${limit}).`);
    }

    const mins = Number(process.env.GOOGLE_USAGE_REPORT_MIN ?? 30);
    if (!timer && mins > 0) {
      timer = setInterval(digest, mins * 60 * 1000);
      if (timer.unref) timer.unref();   // never keep the process alive for this
    }
  } catch { /* counting must never break a Google call */ }
}
