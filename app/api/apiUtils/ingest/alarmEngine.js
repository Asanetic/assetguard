// app/api/apiUtils/ingest/alarmEngine.js
// -----------------------------------------------------------------------------
// Stateful alarm rules. `evaluate(t, device, site, state)` — `state` is a small
// per-device object the caller keeps between packets so we can reason about
// *sequences*, not just single packets.
//
// Model (agreed with user):
//   GEOFENCE_EXIT is the trigger. CRITICAL_MOTION is the escalation that follows:
//   the asset is moving *while off-site*.
//     • With GPS:   breach = outside 30 m; critical = breach AND speed ≥ 5 km/h.
//     • GPS lost:   distance is unknown, so critical comes from SUSTAINED MEMS
//                   movement (or the step counter climbing) across packets —
//                   *sustained* is what separates it from a DISTURBANCE (a
//                   one-off spike). GPS speed, when present, is the authority for
//                   motion; MEMS is only the fallback when there is no fix.
//   DISTURBANCE:   status 3rd digit == '1' (gospel), or a transient MEMS spike.
//   LOW_BATTERY:   battery % ≤ threshold (always).
//
//   Network-derived positions (cell/Wi-Fi) only count for the geofence when the
//   distance clearly exceeds the location accuracy (so a coarse fix near the site
//   doesn't false-trigger).
//
// state shape: { breached:boolean, dyn:number[], lastSteps:number|null }
// -----------------------------------------------------------------------------

export const ALARM_TYPES = {
  DISTURBANCE: "DISTURBANCE",
  // DEPRECATED — no longer produced. A site with an open technician session now
  // marks its alarms source='test' instead of downgrading their tier. Kept only
  // so historical rows still resolve a name and priority.
  DISTURBANCE_TECH: "DISTURBANCE_TECH",
  CRITICAL_MOTION: "CRITICAL_MOTION",
  LOW_BATTERY: "LOW_BATTERY",               // ≤ low_battery_pct  (Medium)
  CRITICAL_LOW_BATTERY: "CRITICAL_LOW_BATTERY", // ≤ critical_battery_pct (High)
  GEOFENCE_EXIT: "GEOFENCE_EXIT",
  HIGH_TEMPERATURE: "HIGH_TEMPERATURE",
  DEVICE_OFFLINE: "DEVICE_OFFLINE",
  LOW_DATA: "LOW_DATA",
  NOTIFICATION_FAILED: "NOTIFICATION_FAILED",
};

// Confirmed defaults (see claude/alarms-and-severity.md). Every one is overridable
// per device via devices.config, and editable per-device or in batch from the UI.
export const DEFAULTS = {
  low_battery_pct: 20,        // ≤ this and > critical => Low Battery (Medium)
  critical_battery_pct: 10,   // ≤ this => Critical Low Battery (High)
  high_temp_c: 55,            // > this => High Temperature (High)
  offline_hours: 24,          // last_seen older than this => Device Offline (High)
  low_data_mb: 1,             // SIM bundle ≤ this (MB) => Low Data (Medium)
  speed_alert_kph: 5,
  geofence_radius_m: 30,
  // NETWORK (Wi-Fi / LBS / Wi-Fi+LBS) geofence FLOOR. A network fix can sit a
  // kilometre from the device's true spot, so for a network-located packet we
  // never raise a geofence breach unless the device is beyond THIS distance —
  // and that is checked AFTER the fix's ± accuracy is taken off (see evaluate).
  // GPS fixes (±~10 m) are unaffected and keep the configured geofence_radius_m.
  geofence_network_floor_m: 1000,
  // A GEOFENCE_EXIT is raised only after this many CONSECUTIVE "outside" readings
  // (accuracy-adjusted), so one bad network estimate never alarms. Default 3.
  geofence_confirm_count: 3,
  // PLAUSIBILITY: a reading is ignored for the geofence if moving from the last
  // accepted position to it would need more than this speed — it's a bad position
  // estimate (e.g. a 92 km LBS jump in 3 s), not real travel. km/h. GPS fixes
  // bypass this (they're authoritative).
  geofence_max_speed_kph: 150,
  // NET accelerometer motion = |sqrt(x²+y²+z²) − 1000mg| (gravity removed;
  // orientation-independent since a resting cell reads ~1 g in any pose).
  disturb_mems_mg: 1800,  // net vector floor for a disturbance (rest idles ~1450 mg; below 1800 = still)
  motion_mems_mg: 3000,   // net vector ≥ this, sustained (≥2 in window) => Critical Motion
  window: 3,              // how many recent MEMS readings define "sustained"
  // DISTURBANCE ESCALATION IS BY TIME, NOT BY COUNT.
  //
  // The clock starts on the first disturbance of an episode (T0). What escalates
  // it is the device STILL reporting at each mark — not how many packets arrive.
  //
  //   T0                     start the clock, raise nothing
  //   T0 .. +60s             ignored entirely, however many packets
  //   first packet ≥  60s    warning 1  (SMS + email, no alarm row)
  //   first packet ≥ 120s    warning 2
  //   first packet ≥ 180s    RAISE the alarm
  //
  // This replaces the old count rule (#1 ignore, #2/#3 warn, #4 raise), which
  // conflated two different things: one violent gust that shakes a mast twenty
  // times in forty seconds counted as four, and raised. Under the time rule that
  // gust produces nothing at all, because it is over before the first mark —
  // while something still reporting three minutes later is real by definition.
  //
  // KNOW THE TRADE: nothing RAISES for a full three minutes. A theft that is
  // done in ninety seconds produces warning 1 and no alarm. Geofence and
  // Critical Motion still fire at full severity, so it is not blind — but the
  // disturbance signal itself is now deliberately slow, in exchange for not
  // crying wolf at every gust.
  // Warning 1 fires IMMEDIATELY on the first disturbance of a shake, so warn1 is
  // no longer a duration gate (kept only as the burst-gap floor). Warning 2 then
  // fires after 30s of continued disturbance and the raise (disturbance / final
  // alarm) after 60s. This is the authoritative default the engine actually uses
  // (resolveConfig feeds it into the decision); env still overrides per deployment.
  disturb_warn1_sec: Math.max(1, Number(process.env.DISTURB_WARN1_SEC) || 1),
  disturb_warn2_sec: Math.max(1, Number(process.env.DISTURB_WARN2_SEC) || 30),
  disturb_raise_sec: Math.max(1, Number(process.env.DISTURB_RAISE_SEC) || 60),

  // Retained for the config editor and for anything still reading it. The
  // decision no longer uses it.
  disturb_streak: Math.max(1, Number(process.env.DISTURB_STREAK) || 4),
  disturb_window_sec: 300, // the streak must accumulate within this window (5 min);
                           // if the run takes longer, the counter resets.
};

const numOr = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

// Battery alarms use a TWO-READING confirmation (agreed 19 Nov 2026), never
// raised on a single reading — see the battery block in evaluate(). The flat 1 h
// grace added to a device's offline window; also the longest a battery-pending
// flag stays valid (a longer gap means the device went offline, so a low reading
// on return starts fresh rather than confirming a day-old one).
const OFFLINE_GRACE_SEC = 3600;

// Confirmation is across REPORTS, not datastreams. One scheduled 12/24 h report
// can contain MORE THAN ONE datastream (several packets in the same wake cycle),
// and the device also sends event-driven packets between reports — all carrying a
// battery value. None of those extra datastreams count as a second reading: a low
// battery is confirmed only by the NEXT SCHEDULED REPORT still being low. We tell
// the next report from same-report datastreams by time: the confirming reading
// must come at least minGap after the first, where minGap is 75 % of the device's
// report interval (wake_interval_sec), floored at 4 h. So datastreams minutes/
// hours apart are ignored; the ~12/24 h-later report confirms.
const BATT_CONFIRM_MIN_FRACTION = 0.75;
const BATT_CONFIRM_MIN_FLOOR_SEC = 4 * 3600;

// Editable alarm thresholds — the single source of truth shared by the engine,
// the config API and the editor UI. Each device stores overrides (flat keys) in
// devices.config; anything unset falls back to DEFAULTS.
export const THRESHOLD_FIELDS = [
  { key: "high_temp_c",          label: "High Temperature", unit: "°C",   min: 0,   max: 150,   tier: "High",     help: "Alarm when enclosure temp is above this." },
  { key: "low_battery_pct",      label: "Low Battery",      unit: "%",    min: 1,   max: 100,   tier: "Medium",   help: "Low battery below this charge (exactly this value is still normal). Confirmed over two readings." },
  { key: "critical_battery_pct", label: "Critical Battery", unit: "%",    min: 1,   max: 100,   tier: "High",     help: "Critically low below this charge (exactly this value counts as Low). Confirmed over two readings." },
  { key: "offline_hours",        label: "Device Offline",   unit: "h",    min: 1,   max: 720,   tier: "High",     help: "Alarm when not seen for longer than this (a flat 1 h grace is added, so the default 24 h fires at 25 h). Independent of the reporting interval." },
  { key: "low_data_mb",          label: "Low Data",         unit: "MB",   min: 0,   max: 100000,tier: "Medium",   help: "Alarm when SIM bundle is at or below this." },
  { key: "geofence_radius_m",    label: "Geofence Radius",  unit: "m",    min: 5,   max: 100000,tier: "Critical", help: "Distance from site that counts as a violation (GPS fixes)." },
  { key: "geofence_network_floor_m", label: "Geofence Net Floor", unit: "m", min: 100, max: 100000, tier: "Critical", help: "Wi-Fi / LBS fixes only: minimum distance before a geofence can fire, after the fix's accuracy is subtracted. Stops coarse network fixes false-firing. Default 1000 m." },
  { key: "geofence_confirm_count", label: "Geofence Confirmations", unit: "readings", min: 1, max: 10, tier: "Critical", help: "Consecutive outside readings required before a geofence alarm is raised. Default 3." },
  { key: "geofence_max_speed_kph", label: "Geofence Max Speed", unit: "km/h", min: 10, max: 2000, tier: "Critical", help: "A reading is ignored for the geofence if reaching it from the last position would need more than this speed (a bad position estimate). GPS fixes bypass it. Default 150." },
  { key: "speed_alert_kph",      label: "Critical Speed",   unit: "km/h", min: 1,   max: 300,   tier: "Critical", help: "Off-site speed that raises Critical Motion." },
  { key: "disturb_mems_mg",      label: "Disturbance",      unit: "mg",   min: 200, max: 8000,  tier: "Critical", help: "Net accelerometer motion (gravity removed) that counts as a disturbance. Rest idles ~1450 mg; below this = still." },
  { key: "motion_mems_mg",       label: "Critical Motion",  unit: "mg",   min: 200, max: 8000,  tier: "Critical", help: "Net accelerometer motion (gravity removed), sustained, that raises Critical Motion." },
];

export function resolveConfig(device) {
  const c = (device && device.config) || {};
  // Prefer flat editor keys; fall back to the legacy nested Add-device shape.
  return {
    low_battery_pct: numOr(c.low_battery_pct, DEFAULTS.low_battery_pct),
    critical_battery_pct: numOr(c.critical_battery_pct, DEFAULTS.critical_battery_pct),
    high_temp_c: numOr(c.high_temp_c, DEFAULTS.high_temp_c),
    offline_hours: numOr(c.offline_hours, DEFAULTS.offline_hours),
    // The device's scheduled report interval (sleep/wake). Default 24 h. Used to
    // size the battery two-reading confirmation gap, so the second low reading
    // must be a genuinely-later report, not the next packet.
    wake_interval_sec: Math.max(60, numOr(c.wake_interval_sec, numOr(c.wake?.interval_sec, 86400))),
    low_data_mb: numOr(c.low_data_mb, DEFAULTS.low_data_mb),
    speed_alert_kph: numOr(c.speed_alert_kph, DEFAULTS.speed_alert_kph),
    geofence_radius_m: numOr(c.geofence_radius_m, numOr(c.geofence?.radius_m, DEFAULTS.geofence_radius_m)),
    geofence_network_floor_m: numOr(c.geofence_network_floor_m, numOr(c.geofence?.network_floor_m, DEFAULTS.geofence_network_floor_m)),
    geofence_confirm_count: Math.max(1, numOr(c.geofence_confirm_count, DEFAULTS.geofence_confirm_count)),
    geofence_max_speed_kph: Math.max(1, numOr(c.geofence_max_speed_kph, DEFAULTS.geofence_max_speed_kph)),
    geofence_enabled: c.geofence?.enabled !== false,
    disturb_mems_mg: numOr(c.disturb_mems_mg, numOr(c.disturbance?.mems_mg, DEFAULTS.disturb_mems_mg)),
    motion_mems_mg: numOr(c.motion_mems_mg, numOr(c.motion?.mems_mg, DEFAULTS.motion_mems_mg)),
    window: numOr(c.window, numOr(c.motion?.window, DEFAULTS.window)),
    disturb_streak: Math.max(1, numOr(c.disturb_streak, DEFAULTS.disturb_streak)),
    disturb_warn1_sec: Math.max(1, numOr(c.disturb_warn1_sec, DEFAULTS.disturb_warn1_sec)),
    disturb_warn2_sec: Math.max(1, numOr(c.disturb_warn2_sec, DEFAULTS.disturb_warn2_sec)),
    disturb_raise_sec: Math.max(1, numOr(c.disturb_raise_sec, DEFAULTS.disturb_raise_sec)),
    disturb_window_sec: Math.max(30, numOr(c.disturb_window_sec, DEFAULTS.disturb_window_sec)),
  };
}

export function haversineMeters(aLat, aLng, bLat, bLng) {
  const R = 6371000, toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(bLat - aLat), dLng = toRad(bLng - aLng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

/**
 * Decide which alarms this packet raises. Pure: no knowledge of tests.
 *
 * The engine used to take a `ctx.techOnSite` flag and downgrade DISTURBANCE to a
 * Low "tech on site" tier. That is gone. Whether a site is under test is not a
 * question about SEVERITY — the alarm is the same alarm — it is a question about
 * whether the alarm is REAL, and that is answered in store.js by marking the row
 * source='test'. Keeping it out of here means the real rules have exactly one
 * shape and cannot be bent by a testing flag.
 */
export function evaluate(t, device, site, state = {}) {
  const c = resolveConfig(device);
  const alarms = [];
  const name = device?.device_id || device?.imei || t.imei;
  if (!Array.isArray(state.dyn)) state.dyn = [];
  if (typeof state.breached !== "boolean") state.breached = false;
  // Per-packet battery signals store.js reads after evaluate — reset every call so
  // a signal set on an earlier packet never leaks into one with no battery reading.
  state.battClearNormal = false;   // a normal reading → clear any open battery alarm
  state.battSupersede = null;      // escalation → clear this now-superseded battery type

  const hasPos = t.lat != null && t.lng != null && site && site.lat != null && site.lng != null;
  const at = { lat: t.lat ?? null, lng: t.lng ?? null };
  let dist = null;

  // ---- geofence: accuracy-adjusted fence + plausibility + N-reading confirm ----
  // Rewritten 22 Nov 2026 to stop single-reading false alarms (a lone bad network
  // estimate used to raise immediately). The accuracy-adjusted fence is UNCHANGED;
  // what's new is (a) a plausibility filter and (b) requiring N consecutive outside
  // readings. Per-device streak (geoOutCount / geoOutSince / geoRaised) and the last
  // accepted position (geoLast) are seeded from, and persisted to, the device row by
  // store.js, so they survive a restart. `geoDirty` tells store.js to write back.
  state.geoDirty = false;
  if (c.geofence_enabled) {
    // SOURCE: GPS = a valid satellite fix (parse: fix flag 'A'); otherwise a NETWORK
    // estimate whose sub-type (wifi+lbs / wifi / lbs) is in t.locSource. Unwired is
    // too coarse to fence on at all.
    const isGps = t.fixValid === true;
    const source = isGps ? "GPS" : (t.locSource || "network");
    const trusted = String(t.geoProvider || "").toLowerCase() !== "unwired";

    // SKIP (neither increment nor reset): no usable position (null or 0,0 — parse
    // already nulls those), or an untrusted Unwired estimate. The reading is still
    // stored as a heartbeat elsewhere; it just doesn't touch the geofence streak.
    if (hasPos && trusted) {
      dist = haversineMeters(Number(site.lat), Number(site.lng), at.lat, at.lng);
      const acc = (t.accuracy && t.accuracy > 0) ? t.accuracy : 0;
      // Accuracy-adjusted fence (UNCHANGED): GPS uses the configured radius; a
      // network fix uses at least the network floor; "outside" only when beyond that
      // PLUS the fix's ± accuracy.
      const effRadius = isGps
        ? c.geofence_radius_m
        : Math.max(c.geofence_radius_m, c.geofence_network_floor_m);
      const outside = dist > (effRadius + acc);

      // PLAUSIBILITY: reject a reading whose implied speed from the last accepted
      // position exceeds the cap — a bad estimate (the 92 km LBS jump), not travel.
      // A GPS fix BYPASSES this (authoritative), so a real GPS recovery to the site
      // is never thrown out, and the device can't get stuck on a bad last position.
      let implausible = false;
      const last = state.geoLast;
      if (!isGps && last && last.lat != null && last.at) {
        const jumpM = haversineMeters(last.lat, last.lng, at.lat, at.lng);
        const dtH = Math.max(1000, Date.now() - last.at) / 3600000;
        if ((jumpM / 1000) / dtH > c.geofence_max_speed_kph) implausible = true;
      }

      if (!implausible) {
        // ACCEPTED reading → it is the new last-accepted position, and state.breached
        // tracks the raw outside check (unchanged input to the Critical-Motion gate).
        state.geoLast = { lat: at.lat, lng: at.lng, at: Date.now() };
        state.breached = outside;
        state.geoDirty = true;

        if (!outside) {
          // Inside the adjusted fence → reset the streak (a GPS inside is included:
          // it always resets, even after network readings said outside).
          if (state.geoOutCount || state.geoRaised || state.geoOutSince) {
            state.geoOutCount = 0; state.geoOutSince = null; state.geoRaised = false;
          }
        } else if (!state.geoRaised) {
          // Outside, no alarm open yet → advance the streak.
          state.geoOutCount = (state.geoOutCount || 0) + 1;
          if (state.geoOutCount === 1) state.geoOutSince = new Date().toISOString();
          if (state.geoOutCount >= c.geofence_confirm_count) {
            state.geoRaised = true;
            alarms.push({ type: ALARM_TYPES.GEOFENCE_EXIT, severity: "warning",
              message: `Geofence exit — ${name} is ${Math.round(dist)} m from site (${source})`,
              ...at, value: Math.round(dist),
              geoSource: source, geoAccuracy: Math.round(acc), geoSince: state.geoOutSince,
              geoOutCount: state.geoOutCount });
          }
        }
        // Outside while an alarm is already open: do nothing — no duplicate, and the
        // streak is left as-is. (insertLiveAlarm also won't open a second one.)
      }
    }
  }
  // Skipped/implausible readings, and readings with no position, leave the geofence
  // streak and last-accepted position untouched (and the previous breached state).

  // ---- MEMS window ----
  const dyn = t.mems && t.mems.valid ? t.mems.dynamic : null;   // NET vector = |√(x²+y²+z²) − 1000| mg
  if (dyn != null) { state.dyn.push(dyn); while (state.dyn.length > c.window) state.dyn.shift(); }
  const elevated = state.dyn.filter((v) => v >= c.motion_mems_mg).length;
  const sustained = elevated >= 2;                                     // ≥2 of the window
  // Step count is stored as data but is NOT a movement trigger — it ticks even on a
  // stationary unit, so it must never raise Critical Motion (per the device's behaviour).
  if (t.steps != null) state.lastSteps = t.steps;

  // ---- critical motion (escalation after geofence) ----
  let critical = false, critVal = null;
  if (t.fixValid) {
    // GPS is the authority: must be off-site AND moving.
    if (state.breached && t.speed != null && t.speed >= c.speed_alert_kph) { critical = true; critVal = `${t.speed} km/h`; }
  } else {
    // No fix: ONLY a sustained net accelerometer vector counts (≥ motion_mems_mg,
    // ≥2 in the window). No step-count or single-spike shortcut.
    if (sustained) { critical = true; critVal = `impact ${Math.max(...state.dyn)} mg (sustained)`; }
  }
  if (critical) {
    alarms.push({ type: ALARM_TYPES.CRITICAL_MOTION, severity: "critical",
      message: `Critical motion — ${name} moving${t.fixValid ? " off-site" : " (no GPS)"} · ${critVal}`,
      ...at, value: critVal });
  }

  // ---- disturbance (gospel status bit) ----
  // Emit a Disturbance CANDIDATE whenever the 00100008 status bit is present. The
  // decision to actually raise the alarm is NOT made here — it's made downstream in
  // disturbanceDecision() against the stored telemetry, so it can count the day's
  // disturbance reports and de-dupe against an already-open alarm:
  //     count 1-3 → skip · count 4 → log the alarm · 5+ (or one already open today)
  //     → log the event only · a new EAT day raises a fresh alarm regardless.
  // Counting from the DB (not an in-memory streak) survives restarts and never
  // double-fires. If a technician is on site the disturbance is expected work, so
  // Disturbance = the status byte's 3rd digit is 1, OR the NET vector is in the
  // disturbance band (≥ disturb_mems_mg). Either source makes this a candidate; the
  // graduated raise (2nd/3rd warn, 4th raise) is decided downstream in
  // disturbanceDecision, which counts BOTH sources from stored telemetry.
  const disturbBit = !!(t.status && t.status.disturbance);
  const disturbMems = dyn != null && dyn >= c.disturb_mems_mg;
  if (disturbBit || disturbMems) {
    const why = disturbBit ? `status ${t.status?.word}` : `${dyn} mg net`;
    alarms.push({
      type: ALARM_TYPES.DISTURBANCE,
      severity: "critical",
      message: `Disturbance on ${name} (${why})`,
      ...at, value: t.status?.word || `${dyn}mg` });
  }

  // ---- battery: TWO-READING confirmation (agreed 19 Nov 2026) --------------
  // A battery alarm is NEVER raised on a single reading. The first reading below
  // the Low threshold only marks the device "pending confirmation"; the alarm is
  // raised on the NEXT reading that is still low, and its SEVERITY comes from that
  // second (confirming) reading — so Low→Critical raises Critical and Critical→Low
  // raises Low. A reading back at/above the Low threshold clears the pending flag
  // and any raised alarm (store.js does the clearing). Thresholds are STRICT:
  // exactly low% is normal, exactly critical% is Low (not Critical).
  //
  // state.battPending ({ since, pct }) is seeded from, and persisted back to, the
  // device row by store.js, so the two readings survive a process restart in the
  // 12–24 h gap between them. A pending older than the offline window is treated
  // as stale: the device went silent (its own Offline rule applies), so a low
  // reading on return is a fresh FIRST reading, not a day-late confirmation.
  // state.battRaised ('low' | 'critical' | null) tracks what is currently raised.
  if (t.battery != null && Number.isFinite(Number(t.battery))) {
    const pct = Number(t.battery);
    const LOW = c.low_battery_pct, CRIT = c.critical_battery_pct;
    const lvl = pct >= LOW ? "normal" : (pct < CRIT ? "critical" : "low");

    // The confirming reading must be a LATER scheduled report, so it has to come at
    // least minGap after the first low reading (and still within the offline
    // window — a longer gap means the device went silent and its Offline rule took
    // over, so a low reading on return is a fresh first reading).
    const minGapMs = Math.max(BATT_CONFIRM_MIN_FLOOR_SEC, BATT_CONFIRM_MIN_FRACTION * c.wake_interval_sec) * 1000;
    const staleMs = (c.offline_hours * 3600 + OFFLINE_GRACE_SEC) * 1000;
    const p = state.battPending;
    const gap = (p && p.since) ? (Date.now() - Date.parse(p.since)) : null;
    const pendingAlive = gap != null && gap <= staleMs;      // first reading still counts
    const confirmReady = pendingAlive && gap >= minGapMs;    // …and enough time has passed

    if (lvl === "normal") {
      // Back to normal: drop the pending flag, and clear any raised alarm.
      state.battPending = null;
      if (state.battRaised) { state.battClearNormal = true; state.battRaised = null; }
    } else if (state.battRaised === "critical") {
      // Already at the top level; a still-low reading never downgrades it. Only a
      // normal reading (above) clears it.
      state.battPending = null;
    } else if (state.battRaised === "low") {
      // A confirmed-low battery that crosses below the critical threshold is
      // surfaced immediately as Critical, superseding the open Low.
      if (lvl === "critical") {
        alarms.push({ type: ALARM_TYPES.CRITICAL_LOW_BATTERY, severity: "warning",
          message: `Critical low battery — ${name} at ${pct}% (critical < ${CRIT}%)`,
          ...at, value: pct });
        state.battSupersede = ALARM_TYPES.LOW_BATTERY;
        state.battRaised = "critical";
      }
      state.battPending = null;
    } else if (confirmReady) {
      // The NEXT scheduled report is still low → confirm and raise at THIS
      // reading's level (so Low→Critical raises Critical, Critical→Low raises Low).
      if (lvl === "critical") {
        alarms.push({ type: ALARM_TYPES.CRITICAL_LOW_BATTERY, severity: "warning",
          message: `Critical low battery — ${name} at ${pct}% (critical < ${CRIT}%, confirmed on 2nd report)`,
          ...at, value: pct });
      } else {
        alarms.push({ type: ALARM_TYPES.LOW_BATTERY, severity: "info",
          message: `Low battery — ${name} at ${pct}% (low < ${LOW}%, confirmed on 2nd report)`,
          ...at, value: pct });
      }
      state.battRaised = lvl;
      state.battPending = null;
    } else if (pendingAlive) {
      // Still low, but too soon to be the next scheduled report (an event packet or
      // an early extra report in the same window) → keep waiting on the SAME
      // pending clock. Do not reset it, do not raise.
    } else {
      // No pending, or a stale one after a long silence → this is a fresh FIRST low
      // reading. The next LATER report confirms it.
      state.battPending = { since: new Date().toISOString(), pct };
    }
  }

  // ---- high temperature (enclosure °C from the MEMS tail; sensor is independent
  //      of the MEMS validity flag, so read temp even when x/y/z are void) ----
  const temp = t.mems && t.mems.temperature != null ? Number(t.mems.temperature) : null;
  if (temp != null && Number.isFinite(temp) && temp > c.high_temp_c) {
    alarms.push({ type: ALARM_TYPES.HIGH_TEMPERATURE, severity: "warning",
      message: `High temperature — ${name} at ${temp}°C (threshold ${c.high_temp_c}°C)`,
      ...at, value: temp });
  }

  return alarms;
}
