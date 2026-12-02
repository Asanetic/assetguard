// app/api/mainapp/track/live/route.js
// GET /api/mainapp/track/live?device=<device_id>  (signed in)
// The device's LATEST real position from device_telemetry (what the tracker — or the
// simulator over TCP — actually reported), so Track follows real data, not a demo drift.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { getAuth } from "../../../apiUtils/authUtils/session.js";
import { query } from "../../../apiUtils/s_env/db.js";
import { incidentDeadWindowSec } from "../../../apiUtils/ingest/incidentTracking.js";

export async function GET(request) {
  if (!getAuth(request)) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const { searchParams } = new URL(request.url);
  const device = searchParams.get("device");
  if (!device) return NextResponse.json({ error: "device is required" }, { status: 400 });
  try {
    const { rows } = await query(
      `SELECT COALESCE(t.device_time, t.received_at) AS at, t.received_at AS received,
              EXTRACT(EPOCH FROM (now() - t.received_at))::bigint AS age_sec,
              t.lat, t.lng, t.speed, t.loc_source, t.accuracy,
              t.fix, t.fix_valid, t.satellites,
              -- Incident tracking: when a Geofence / Critical Motion breach armed it,
              -- and how long since ANY frame (data OR keepalive) was last heard, so a
              -- device that stops transmitting during an incident can be flagged DEAD.
              d.config ->> 'incident_track_since' AS incident_since,
              d.config ->> 'wake_interval_sec' AS wake_sec,
              EXTRACT(EPOCH FROM (now() - d.last_seen))::bigint AS silent_sec
         FROM device_telemetry t JOIN devices d ON d.id = t.device_id
        WHERE d.device_id = $1 AND t.lat IS NOT NULL AND t.lng IS NOT NULL
        ORDER BY t.received_at DESC
        LIMIT 1`,
      [String(device)]
    );
    const r = rows[0];
    const pos = r ? {
      lat: Number(r.lat), lng: Number(r.lng),
      speed: r.speed != null ? Math.round(Number(r.speed)) : null,
      source: r.loc_source || null,
      accuracy: r.accuracy != null ? Math.round(Number(r.accuracy)) : null,
      at: r.at,
      received: r.received || r.at,   // when the platform received it — for "updated N ago"
      // Age computed on the SERVER (now() - received_at), so it is correct even if the
      // VPS wall-clock is skewed. The client rebuilds the fix time on its own clock.
      age_sec: r.age_sec != null ? Number(r.age_sec) : null,
      // GPS health, for the installer's live device screen: a valid 'A' fix, and
      // how many satellites the tracker is currently seeing.
      fix: r.fix || null,
      fix_valid: r.fix_valid === true,
      has_fix: r.fix === "A" && r.fix_valid !== false,
      satellites: r.satellites == null ? null : Number(r.satellites),
    } : null;

    // DEAD = armed for incident tracking AND no contact (any frame) for longer than
    // the dead window. The window comes from the device's ACTUAL (confirmed) reporting
    // interval — so a device whose UPT,6 was never accepted (still on its old interval)
    // is NOT shown dead early. Confirmed 6-min → 30 min; not yet applied → days. The
    // Track page uses this to stop the live "waves"; it revives the moment a packet
    // arrives (silent_sec resets). Derived here, no write on this read path.
    const DEAD_WINDOW_SEC = incidentDeadWindowSec(r && r.wake_sec);
    const inIncident = !!(r && r.incident_since);
    const silentSec = r && r.silent_sec != null ? Number(r.silent_sec) : null;
    const dead = inIncident && silentSec != null && silentSec > DEAD_WINDOW_SEC;
    const dead_since = dead ? new Date(Date.now() - (silentSec - DEAD_WINDOW_SEC) * 1000).toISOString() : null;

    return NextResponse.json({ pos, incident: inIncident, dead, dead_since, silent_sec: silentSec });
  } catch (err) {
    console.error("[track live] error", err);
    return NextResponse.json({ pos: null });
  }
}
