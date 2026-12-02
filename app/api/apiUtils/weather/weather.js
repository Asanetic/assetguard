// app/api/apiUtils/weather/weather.js
// ---------------------------------------------------------------------------
// Rain + thunderstorm at a coordinate, from THREE providers, reconciled into one
// CONCLUSION, used to tag alarms (e.g. "Geofence Violation … [Heavy rain]").
//
//   1. Open-Meteo      — no key, free, blends global models (ECMWF/GFS/ICON).
//   2. Tomorrow.io     — key (TOMORROW_API_KEY); radar+satellite nowcast.
//   3. OpenWeatherMap  — key (OPENWEATHER_API_KEY); mature, global.
//
// Only Open-Meteo is required; the other two switch on when their key is set, and
// the more that agree, the more confident the conclusion. Results are cached per
// ~1 km cell for 10 min so a burst of alarms at one site makes at most one round
// of calls. Every lookup is best-effort and time-boxed: on timeout/error the
// alarm is simply not tagged. Set WEATHER_ALARM_TAGS=false to turn tagging off.
// ---------------------------------------------------------------------------

const CACHE = new Map();              // "lat,lng" cell -> { at, data }
const CACHE_TTL_MS = 10 * 60 * 1000;  // 10 minutes
const CACHE_MAX = 3000;
const FETCH_TIMEOUT_MS = 2500;        // per provider; caps the whole lookup

// Rain rate (mm/hr) → bucket. Standard meteorological thresholds.
function classify(mmHr) {
  if (mmHr == null || !(mmHr >= 0.1)) return "none";
  if (mmHr < 2.5) return "light";
  if (mmHr < 7.6) return "moderate";
  if (mmHr < 50) return "heavy";
  return "violent";
}
const RAIN_LABEL = { light: "Light rain", moderate: "Moderate rain", heavy: "Heavy rain", violent: "Violent rain" };

async function getJson(url, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...opts, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(timer); }
}

// ---- providers: each returns { provider, mmHr, thunder, code } or throws ----
async function fromOpenMeteo(lat, lng) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}` +
    `&current=precipitation,rain,weather_code`;
  const d = await getJson(url);
  const c = d.current || {};
  const mmHr = Number(c.precipitation ?? c.rain ?? 0) || 0;
  const code = Number(c.weather_code);
  return { provider: "open-meteo", mmHr, thunder: code >= 95 && code <= 99, code };
}
async function fromTomorrow(lat, lng, key) {
  const url = `https://api.tomorrow.io/v4/weather/realtime?location=${lat},${lng}` +
    `&units=metric&apikey=${encodeURIComponent(key)}`;
  const d = await getJson(url);
  const v = (d && d.data && d.data.values) || {};
  const mmHr = Number(v.precipitationIntensity ?? 0) || 0;
  const code = Number(v.weatherCode);
  return { provider: "tomorrow.io", mmHr, thunder: code === 8000, code };
}
async function fromOpenWeather(lat, lng, key) {
  const url = `https://api.openweathermap.org/data/2.5/weather?lat=${lat}&lon=${lng}` +
    `&units=metric&appid=${encodeURIComponent(key)}`;
  const d = await getJson(url);
  const mmHr = Number((d && d.rain && (d.rain["1h"] ?? d.rain["3h"] / 3)) ?? 0) || 0;
  const id = Number(d && d.weather && d.weather[0] && d.weather[0].id);
  return { provider: "openweathermap", mmHr, thunder: id >= 200 && id < 300, code: id };
}

// ---- reconcile the three into one conclusion ----
function conclude(results) {
  const ok = results.filter(Boolean);
  const base = { available: ok.length, raining: false, intensity: "none", mm_hr: null, thunder: false, providers: ok };
  if (!ok.length) return base;
  const thunder = ok.some((r) => r.thunder);
  // Raining when AT LEAST HALF of the responding providers see measurable rain.
  const rainVotes = ok.filter((r) => r.mmHr >= 0.1).length;
  const raining = rainVotes * 2 >= ok.length;
  // Intensity from the MEDIAN rate of the providers that see rain (robust to one
  // provider over/under-reading); fall back to all if none cross 0.1.
  const rates = (ok.filter((r) => r.mmHr >= 0.1).length ? ok.filter((r) => r.mmHr >= 0.1) : ok)
    .map((r) => r.mmHr).sort((a, b) => a - b);
  const median = rates.length ? rates[Math.floor((rates.length - 1) / 2)] : 0;
  return {
    available: ok.length,
    raining: raining || thunder,
    intensity: raining ? classify(median) : "none",
    mm_hr: Number(median.toFixed(2)),
    thunder,
    providers: ok,
  };
}

function tagOf(c) {
  if (!c) return null;
  const rain = c.intensity !== "none" ? RAIN_LABEL[c.intensity] : null;
  if (c.thunder) return rain ? `[Thunderstorm, ${rain}]` : `[Thunderstorm]`;
  if (!c.raining || !rain) return null;   // dry → no bracket
  return `[${rain}]`;
}

/**
 * Rain/thunderstorm conclusion at a coordinate (cached). Returns
 * { available, raining, intensity, mm_hr, thunder, providers[], tag } or null.
 */
export async function getWeather(lat, lng) {
  if (lat == null || lng == null || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) return null;
  const key = `${Number(lat).toFixed(2)},${Number(lng).toFixed(2)}`; // ~1.1 km cell
  const hit = CACHE.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.data;

  const tmKey = process.env.TOMORROW_API_KEY || "";
  const owKey = process.env.OPENWEATHER_API_KEY || "";
  const results = await Promise.all([
    fromOpenMeteo(lat, lng).catch(() => null),
    tmKey ? fromTomorrow(lat, lng, tmKey).catch(() => null) : Promise.resolve(null),
    owKey ? fromOpenWeather(lat, lng, owKey).catch(() => null) : Promise.resolve(null),
  ]);
  const data = conclude(results);
  data.tag = tagOf(data);
  if (CACHE.size >= CACHE_MAX) CACHE.delete(CACHE.keys().next().value);
  CACHE.set(key, { at: Date.now(), data });
  return data;
}

/**
 * For alarm tagging: the bracket string (or null) plus a compact per-provider
 * comparison to store on the alarm. Never throws; disabled by WEATHER_ALARM_TAGS=false.
 */
export async function weatherForAlarm(lat, lng) {
  if (String(process.env.WEATHER_ALARM_TAGS || "").toLowerCase() === "false") return null;
  try {
    const w = await getWeather(lat, lng);
    if (!w) return null;
    return {
      tag: w.tag || null,
      weather: {
        raining: w.raining, intensity: w.intensity, mm_hr: w.mm_hr, thunder: w.thunder,
        agree: `${w.providers.filter((p) => p.mmHr >= 0.1 || p.thunder).length}/${w.available}`,
        sources: w.providers.map((p) => ({ p: p.provider, mm_hr: Number((p.mmHr || 0).toFixed(2)), code: p.code, thunder: p.thunder })),
      },
    };
  } catch { return null; }
}
