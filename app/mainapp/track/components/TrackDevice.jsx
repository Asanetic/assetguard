// app/mainapp/track/components/TrackDevice.jsx
// Track Device — pursue a moving asset on a real Google Map. The target device
// drifts live (green transmitting waves + growing breadcrumb trail); the operator's
// own position comes from the browser Geolocation API (blue waves). "Get directions"
// routes between them with the Google Directions API and re-routes as both move,
// and the blue speaker gives generated turn-by-turn voice guidance (separate from
// the alarm buzzer). Google's own controls are left in place; a my-location control
// and the guidance speaker are added alongside them.
"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import styles from "./track.module.css";
import { fetchMapsConfig, loadGoogleMaps, createWaveOverlay, targetDeviceIcon, myLocationIcon, responderNavIcon } from "../../lib/googleMaps.js";
import { announce, setGuidanceMuted, cancelGuidance } from "../../lib/navGuidance.js";

const TARGET = "#EF4444", BLUE = "#2E6CF5";  // target device red, my-location blue

// How the latest fix was resolved → label + colour for the chip / popup.
const SRC_META = {
  gps:        { label: "GPS",        color: "#059669", icon: "ti-satellite" },
  "wifi+lbs": { label: "Wi-Fi + LBS", color: "#2E6CF5", icon: "ti-wifi" },
  wifi:       { label: "Wi-Fi",      color: "#2E6CF5", icon: "ti-wifi" },
  lbs:        { label: "LBS (cell)", color: "#7C3AED", icon: "ti-antenna-bars-4" },
  network:    { label: "Network",   color: "#7C3AED", icon: "ti-antenna" },
};
function srcMeta(s) { return SRC_META[String(s || "").toLowerCase()] || { label: s ? String(s) : "—", color: "#64748B", icon: "ti-map-pin" }; }
// If the DB row has no loc_source, fall back to the accuracy radius so the chip is
// never blank: a tight fix is GPS, a wide one is a network (Wi-Fi / cell) fix.
function resolvedSource(fix) {
  if (fix && fix.source) return fix.source;
  const a = fix ? fix.accuracy : null;
  if (a == null) return null;
  if (a <= 50) return "gps";
  if (a <= 1500) return "wifi";
  return "lbs";
}

function haversine(a, b) {
  const R = 6371, dLat = (b.lat - a.lat) * Math.PI / 180, dLng = (b.lng - a.lng) * Math.PI / 180;
  const la1 = a.lat * Math.PI / 180, la2 = b.lat * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function bearing(a, b) {
  const y = Math.sin((b.lng - a.lng) * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180);
  const x = Math.cos(a.lat * Math.PI / 180) * Math.sin(b.lat * Math.PI / 180) -
    Math.sin(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.cos((b.lng - a.lng) * Math.PI / 180);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
function compass(deg) { return ["North", "North-east", "East", "South-east", "South", "South-west", "West", "North-west"][Math.round(deg / 45) % 8]; }
function stripHtml(s) { return String(s || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim(); }
function agoText(v) {
  if (!v) return "—";
  const t = new Date(v).getTime(); if (!Number.isFinite(t)) return "—";
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60); if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60); if (h < 24) return `${h} hr${h > 1 ? "s" : ""} ago`;
  const d = Math.round(h / 24); return `${d} day${d > 1 ? "s" : ""} ago`;
}

export default function TrackDevice() {
  const router = useRouter();
  const params = useSearchParams();
  const deviceId = params.get("device") || "";
  const alarmId = params.get("alarm") || "";          // came from an alarm → allow jumping back to its details
  const respondMode = params.get("respond") === "1"; // arrived via "Track and respond"

  const [canRespond, setCanRespond] = useState(false);
  const [permsReady, setPermsReady] = useState(false);
  const canRespondRef = useRef(false);
  const myUserId = useRef(null);
  const respMarkers = useRef(new Map()); // userId -> { marker, info }
  const respPollTimer = useRef(null);
  useEffect(() => {
    fetch("/api/mainapp/track/perms")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { const cr = !!d?.canRespond; setCanRespond(cr); canRespondRef.current = cr; myUserId.current = d?.userId ?? null; })
      .catch(() => {})
      .finally(() => setPermsReady(true));
  }, []);
  // Only a user allowed to respond, arriving via "Track and respond", sees their
  // OWN location + gets directions. Everyone else (plain Track) watches the target
  // device only — no my-location marker, no directions.
  const showMine = respondMode && canRespond;

  const [device, setDevice] = useState(null);
  const [loading, setLoading] = useState(true);
  const [mapErr, setMapErr] = useState("");
  const [navOn, setNavOn] = useState(false);
  const [popOpen, setPopOpen] = useState(true);
  const [distText, setDistText] = useState("—");
  const [etaText, setEtaText] = useState("—");
  const [awayKm, setAwayKm] = useState(0);
  const [fixAt, setFixAt] = useState(null);   // when the platform received the last fix
  const [, setNowTick] = useState(0);          // 1s re-render so "updated N ago" stays live
  const [mapReady, setMapReady] = useState(false);
  const [mapType, setMapType] = useState("roadmap");
  const [guidMuted, setGuidMuted] = useState(false);
  const [devMuted, setDevMuted] = useState(false);   // alerts muted for THIS device (track-popup toggle)
  const [muting, setMuting] = useState(false);
  const [toast, setToast] = useState("");
  const [notFound, setNotFound] = useState(false);
  const [fix, setFix] = useState({ source: null, accuracy: null }); // latest fix source + ± metres
  // DEAD: the device was armed for incident tracking (a Geofence / Critical Motion
  // breach) and has since gone silent past the 30-min dead window. When dead we stop
  // the live "waves", grey the marker and flip the LIVE chip — it revives on the next
  // packet. deadRef mirrors the state for use inside the map draw callbacks.
  const [dead, setDead] = useState(false);
  const [deadSince, setDeadSince] = useState(null);
  const deadRef = useRef(false);

  const mapRef = useRef(null);
  const gmap = useRef(null);
  const mapsApi = useRef(null);
  const devMarker = useRef(null);
  const accCircle = useRef(null);            // blue accuracy radius around the device
  const fixRef = useRef({ source: null, accuracy: null });
  const myMarker = useRef(null);
  const trailLine = useRef(null);
  const waveRef = useRef(null);
  const overlayRef = useRef(null);
  const popupEl = useRef(null);
  const dirService = useRef(null);
  const dirRenderer = useRef(null);

  const devPos = useRef(null);   // {lat,lng}
  const devStart = useRef(null);
  const myPos = useRef(null);
  const trail = useRef([]);
  const devHeading = useRef(52);
  const navOnRef = useRef(false);
  const lastRouteAt = useRef(0);
  const lastRouted = useRef(null);   // endpoints of the last successful route
  const watchId = useRef(null);      // browser location watch, cleared on leave

  // Leaving the screen must stop GPS tracking and Directions requests.
  useEffect(() => () => {
    navOnRef.current = false;
    if (watchId.current != null) { navigator.geolocation.clearWatch(watchId.current); watchId.current = null; }
  }, []);
  const stepsRef = useRef([]);
  const curStepRef = useRef(-1);
  const guidanceMutedRef = useRef(false);
  const guidanceBtn = useRef(null);
  const speed = useRef(6);

  function flash(msg) { setToast(msg); setTimeout(() => setToast(""), 2200); }

  // Mute / unmute alert NOTIFICATIONS for this device (the alarm is still recorded).
  // hours > 0 mutes; hours = 0 unmutes. Hits the per-device mute route, which the
  // live notify path honours via devices.mute_until.
  async function toggleMuteAlerts() {
    if (muting || !device?.device_id) return;
    const hours = devMuted ? 0 : 2;
    setMuting(true);
    try {
      const r = await fetch(`/api/mainapp/devices/${encodeURIComponent(device.device_id)}/mute`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hours }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { flash(d?.error || (r.status === 403 ? "Not permitted to mute" : "Couldn't mute")); return; }
      setDevMuted(hours > 0);
      flash(hours > 0 ? "Alerts muted for 2 hours" : "Alerts unmuted");
    } catch { flash("Couldn't reach the server"); }
    finally { setMuting(false); }
  }

  // ---- map control overlay handlers (HTML overlay, not Google controls) ----
  function ctrlZoom(d) { const m = gmap.current; if (m) m.setZoom((m.getZoom() || 13) + d); }
  function ctrlFullscreen() {
    const el = mapRef.current?.parentElement || mapRef.current;
    try { if (document.fullscreenElement) document.exitFullscreen(); else el?.requestFullscreen?.(); } catch {}
  }
  function ctrlMapType() {
    const next = mapType === "roadmap" ? "hybrid" : "roadmap";
    gmap.current?.setMapTypeId(next); setMapType(next);
  }
  function ctrlMyLoc() {
    if (gmap.current && myPos.current) { gmap.current.panTo(myPos.current); gmap.current.setZoom(Math.max(gmap.current.getZoom() || 15, 15)); }
    else flash("Getting your location… allow location access");
  }
  function ctrlGuidance() {
    const m = !guidanceMutedRef.current;
    guidanceMutedRef.current = m; setGuidanceMuted(m); setGuidMuted(m);
    flash(m ? "Voice guidance muted" : "Voice guidance on");
  }

  // load the device (target) + its site coordinates
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await fetch("/api/mainapp/devices", { cache: "no-store" });
        const d = r.ok ? await r.json() : { devices: [] };
        const dev = (d.devices || []).find((x) => x.device_id === deviceId) || null;
        if (!alive) return;
        if (!dev) { setNotFound(true); setLoading(false); return; }
        setDevice(dev);
        const lat = dev.site_lat != null ? Number(dev.site_lat) : null;
        const lng = dev.site_lng != null ? Number(dev.site_lng) : null;
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          devStart.current = { lat, lng };
          devPos.current = { lat, lng };
          trail.current = [{ lat, lng }];
          myPos.current = { lat: lat + 0.06, lng: lng + 0.055 }; // fallback until GPS arrives (~9 km away)
        }
      } catch { if (alive) setNotFound(true); }
      finally { if (alive) setLoading(false); }
    })();
    return () => { alive = false; };
  }, [deviceId]);

  // 1s re-render so the popup's "updated N ago" stays live (computed from fixAt).
  useEffect(() => { const id = setInterval(() => setNowTick((n) => n + 1), 1000); return () => clearInterval(id); }, []);

  // init map
  useEffect(() => {
    if (loading || notFound || !devPos.current || !permsReady) return;
    let cancelled = false;
    // Plain Track viewers never get a my-location marker; only responders do.
    const showMineLocal = respondMode && canRespondRef.current;
    if (!showMineLocal) myPos.current = null;
    (async () => {
      try {
        const cfg = await fetchMapsConfig();
        if (!cfg.apiKey) { setMapErr("nokey"); return; }
        const maps = await loadGoogleMaps(cfg);
        try { await maps.importLibrary("routes"); } catch { /* directions optional */ }
        if (cancelled || !mapRef.current) return;
        mapsApi.current = maps;

        // No Google-drawn controls — we render our own as an HTML overlay (see JSX)
        // so their position is fully under our control and never fights the bottom
        // bar. Google's margin on RIGHT_BOTTOM controls is unreliable, which caused
        // the stray control peeking under the bar.
        const map = new maps.Map(mapRef.current, {
          center: devPos.current, zoom: 13, mapTypeId: cfg.mapType || "roadmap",
          gestureHandling: "greedy",
          // Kill EVERY Google-drawn control — we render our own HTML overlay. Flags
          // alone weren't enough: satellite/hybrid adds a circular rotate/tilt control
          // at the bottom-right that peeked behind the bar. disableDefaultUI removes
          // that (and rotateControl:false belts-and-braces).
          disableDefaultUI: true, rotateControl: false,
          streetViewControl: false, mapTypeControl: false,
          zoomControl: false, fullscreenControl: false,
        });
        gmap.current = map;
        setMapType(cfg.mapType === "satellite" || cfg.mapType === "hybrid" ? "hybrid" : "roadmap");
        setMapReady(true);

        // overlay for the custom popup + the transmitting/location waves
        const ov = new maps.OverlayView();
        ov.onAdd = () => {}; ov.onRemove = () => {};
        ov.draw = () => repositionPopup();
        ov.setMap(map);
        overlayRef.current = ov;
        waveRef.current = createWaveOverlay(maps, map, styles.wave);
        ["bounds_changed", "center_changed", "zoom_changed", "drag"].forEach((ev) => map.addListener(ev, repositionPopup));

        // breadcrumb trail (grey dashed) + device + my-location markers
        trailLine.current = new maps.Polyline({
          map, path: [devPos.current], strokeOpacity: 0, zIndex: 1,
          icons: [{ icon: { path: "M 0,-1 0,1", strokeColor: "#94a3b8", strokeOpacity: 1, scale: 2.5 }, offset: "0", repeat: "10px" }],
        });
        // Blue accuracy radius around the device (how tightly the fix is known —
        // small for GPS, wide for LBS/Wi-Fi). Hidden until a fix with accuracy arrives.
        accCircle.current = new maps.Circle({
          map, center: devPos.current, radius: 0, clickable: false, zIndex: 2,
          strokeColor: BLUE, strokeOpacity: 0.45, strokeWeight: 1.5, fillColor: BLUE, fillOpacity: 0.12, visible: false,
        });
        devMarker.current = new maps.Marker({ map, position: devPos.current, icon: targetDeviceIcon(maps, devHeading.current), zIndex: 6, optimized: false });
        devMarker.current.addListener("click", () => setPopOpen((v) => !v));
        if (showMineLocal) {
          myMarker.current = new maps.Marker({ map, position: myPos.current, icon: myLocationIcon(maps, 0), zIndex: 5, optimized: false });
          if (maps.DirectionsService) {
            dirService.current = new maps.DirectionsService();
            dirRenderer.current = new maps.DirectionsRenderer({ map, suppressMarkers: true, preserveViewport: true, polylineOptions: { strokeColor: BLUE, strokeWeight: 6, strokeOpacity: 0.9 } });
          }
        }

        drawWaves();
        fitBoth();
        refreshDistance();
        setTimeout(repositionPopup, 60);
        // MY LOCATION IS FOR THE RESPONDER ONLY. Only the person who arrived via
        // "Track and respond" (respondMode + canRespond) starts geolocation and
        // gets the blue "you" marker. A plain-Track watcher — admin, NOC, anyone
        // who can only watch — never has their location read or shown: no GPS
        // prompt, no marker. Responders additionally broadcast + can route.
        if (showMineLocal) startGeolocation();
        // Every viewer (including plain-Track NOC) watches the responders.
        pollResponders();
        respPollTimer.current = setInterval(pollResponders, 5000);
      } catch (err) { setMapErr(err.message || "Map failed to load."); }
    })();
    return () => { cancelled = true; if (respPollTimer.current) clearInterval(respPollTimer.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, notFound, permsReady]);

  // Live target: poll the device's REAL latest position from telemetry (what the
  // tracker / simulator actually reported) every 4s and move the marker there.
  const lastTelAt = useRef(null);
  useEffect(() => {
    if (loading || notFound) return;
    let alive = true;
    async function tick() {
      try {
        const r = await fetch(`/api/mainapp/track/live?device=${encodeURIComponent(deviceId)}`, { cache: "no-store" });
        if (!r.ok) return;
        const data = await r.json();
        const pos = data?.pos;
        // Update DEAD status FIRST — it must change even when no new fix arrived (a
        // dead device has, by definition, stopped sending fresh positions). On a
        // transition, redraw so the target's waves drop (or return) and the marker
        // greys (or un-greys).
        const isDead = !!data?.dead;
        if (isDead !== deadRef.current) {
          deadRef.current = isDead;
          if (alive) { setDead(isDead); setDeadSince(data?.dead_since || null); }
          drawWaves();
          applyDevice();
        }
        if (!alive || !pos || pos.lat == null || pos.lng == null) return;
        // ignore if the timestamp hasn't advanced (no new packet)
        if (pos.at && lastTelAt.current === pos.at) return;
        lastTelAt.current = pos.at || null;
        const prev = devPos.current ? { ...devPos.current } : null;
        const next = { lat: Number(pos.lat), lng: Number(pos.lng) };
        devPos.current = next;
        if (!devStart.current) devStart.current = next;
        if (prev) devHeading.current = bearing(prev, next);
        trail.current.push(next); if (trail.current.length > 40) trail.current.shift();
        if (pos.speed != null) speed.current = pos.speed;
        // location source + accuracy for the chip, popup, and the blue radius
        fixRef.current = { source: pos.source ?? null, accuracy: pos.accuracy != null ? Number(pos.accuracy) : null };
        setFix(fixRef.current);
        // Use the server-computed age (immune to VPS clock skew): rebuild the fix time
        // on THIS browser's clock, so "Updated N ago" is accurate and keeps counting up
        // when the device goes quiet — instead of being stuck at "0s ago".
        setFixAt(pos.age_sec != null ? Date.now() - pos.age_sec * 1000 : (pos.received || pos.at || null));
        applyDevice();
        refreshDistance();
        maybeRoute();
      } catch { /* keep last position */ }
    }
    tick();
    const id = setInterval(tick, 4000);
    return () => { alive = false; clearInterval(id); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, notFound, deviceId]);

  // Broadcast my position so other Track viewers can see me (responders only).
  function broadcastPosition(pos) {
    if (!deviceId || !pos) return;
    fetch("/api/mainapp/track/position", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device: deviceId, lat: pos.lat, lng: pos.lng }),
    }).catch(() => {});
  }

  // Distinct colours for responders. Deliberately kept WELL CLEAR of red and
  // orange (the target device is red, alarms are red) so a responder icon can
  // never be mistaken for the target — greens, teals, cyan and purples only, and
  // all distinct from the blue "me" marker too.
  const RESP_COLORS = ["#059669", "#7C3AED", "#0891B2", "#C026D3", "#0D9488", "#4338CA"];

  // Every Track viewer polls the active responders for this device and draws a
  // navigation-arrow marker + a name/team tag for each (excluding themselves).
  // Markers PERSIST — once a responder appears, closing the tag or their going
  // idle does NOT remove the icon; it stays at its last known position.
  async function pollResponders() {
    const maps = mapsApi.current, map = gmap.current;
    if (!maps || !map || !deviceId) return;
    let list = [];
    try {
      const r = await fetch(`/api/mainapp/track/responders?device=${encodeURIComponent(deviceId)}`, { cache: "no-store" });
      if (r.ok) list = (await r.json()).responders || [];
    } catch { return; }
    for (const rp of list) {
      if (myUserId.current != null && rp.userId === myUserId.current) continue; // not myself
      if (rp.lat == null || rp.lng == null) continue;
      const pos = { lat: Number(rp.lat), lng: Number(rp.lng) };
      let ent = respMarkers.current.get(rp.userId);
      if (!ent) {
        const color = RESP_COLORS[respMarkers.current.size % RESP_COLORS.length];
        const marker = new maps.Marker({ map, position: pos, icon: responderNavIcon(maps, 0, color), zIndex: 7, optimized: false });
        const info = new maps.InfoWindow({ content: labelHtml(rp.label, color), disableAutoPan: true });
        info.open({ map, anchor: marker });
        ent = { marker, info, label: rp.label, color, prev: null, data: rp };
        // Clicking the responder icon pops their details (works any time, not just
        // on fresh load).
        marker.addListener("click", () => { ent.info.setContent(detailsHtml(ent.data, ent.color)); ent.info.open({ map, anchor: ent.marker }); });
        respMarkers.current.set(rp.userId, ent);
      } else {
        const heading = ent.prev ? bearing(ent.prev, pos) : 0;
        ent.marker.setPosition(pos);
        ent.marker.setIcon(responderNavIcon(maps, heading, ent.color));
        ent.data = rp;
        if (ent.label !== rp.label) { ent.info.setContent(labelHtml(rp.label, ent.color)); ent.label = rp.label; }
      }
      ent.prev = pos;
    }
    drawWaves(); // pulse waves under the responder icons too
    // NOTE: intentionally no removal of stale responders — the icon persists.
  }
  function labelHtml(text, color) {
    return `<div style="font-weight:700;font-size:12px;color:${color || "#7A3E0A"};white-space:nowrap"><i class="ti ti-run"></i> ${String(text || "Responder").replace(/</g, "&lt;")}</div>`;
  }
  function detailsHtml(d, color) {
    if (!d) return labelHtml("Responder", color);
    const esc = (s) => String(s == null ? "" : s).replace(/</g, "&lt;");
    let ago = "—";
    try { const s = Math.max(0, Math.round((Date.now() - new Date(d.updatedAt).getTime()) / 1000)); ago = s < 60 ? `${s}s ago` : `${Math.round(s / 60)}m ago`; } catch {}
    const coords = d.lat != null && d.lng != null ? `${Number(d.lat).toFixed(5)}, ${Number(d.lng).toFixed(5)}` : "—";
    return `<div style="min-width:170px;font-size:12.5px;color:#0F274A">
      <div style="font-weight:800;color:${color || "#0F274A"};display:flex;align-items:center;gap:6px"><i class="ti ti-run"></i> ${esc(d.name || "Responder")}</div>
      <div style="margin-top:4px;color:#64748B">Team: <b style="color:#0F274A">${esc(d.team || "— (no team)")}</b></div>
      <div style="color:#64748B">Position: ${coords}</div>
      <div style="color:#94A3B8;font-size:11.5px;margin-top:3px">Updated ${ago}</div>
    </div>`;
  }

  function startGeolocation() {
    if (typeof navigator === "undefined" || !navigator.geolocation) return;
    watchId.current = navigator.geolocation.watchPosition(
      (p) => {
        const np = { lat: p.coords.latitude, lng: p.coords.longitude };
        const prev = myPos.current;
        myPos.current = np;
        // Lazily create the blue "you" marker on the first real fix — this is how a
        // plain watcher (non-responder) gets one without the fake fallback origin.
        if (!myMarker.current && mapsApi.current && gmap.current) {
          myMarker.current = new mapsApi.current.Marker({
            map: gmap.current, position: np,
            icon: myLocationIcon(mapsApi.current, p.coords.heading ?? 0), zIndex: 5, optimized: false,
          });
        } else if (myMarker.current) {
          myMarker.current.setPosition(np);
          if (prev) myMarker.current.setIcon(myLocationIcon(mapsApi.current, p.coords.heading ?? bearing(prev, np)));
        }
        // Only actual responders publish their position to the mission; a watcher stays private.
        if (respondMode && canRespondRef.current) broadcastPosition(np);
        drawWaves(); refreshDistance(); maybeRoute(); advanceGuidance();
      },
      () => { /* denied — keep the fallback origin */ },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 10000 }
    );
  }

  function applyDevice() {
    const maps = mapsApi.current;
    if (!maps || !devMarker.current) return;
    devMarker.current.setPosition(devPos.current);
    devMarker.current.setIcon(targetDeviceIcon(maps, devHeading.current));
    // Grey the target marker when the device is declared dead (stopped transmitting
    // during an incident); full opacity while it is live.
    if (devMarker.current.setOpacity) devMarker.current.setOpacity(deadRef.current ? 0.4 : 1);
    if (trailLine.current) trailLine.current.setPath(trail.current);
    // blue accuracy radius follows the device; sized to the fix's ± metres
    if (accCircle.current) {
      const acc = fixRef.current.accuracy;
      accCircle.current.setCenter(devPos.current);
      if (acc && acc > 0) { accCircle.current.setRadius(acc); accCircle.current.setVisible(true); }
      else accCircle.current.setVisible(false);
    }
    drawWaves(); repositionPopup();
  }
  function drawWaves() {
    if (!waveRef.current) return;
    const pts = [];
    // A DEAD target emits no waves — it has stopped transmitting. Live targets pulse.
    if (devPos.current && !deadRef.current) pts.push({ ...devPos.current, color: TARGET }); // target — live transmitting
    if (myPos.current) pts.push({ ...myPos.current, color: BLUE });    // my location
    // responders pulse too, each in its own colour
    for (const ent of respMarkers.current.values()) {
      if (ent.prev) pts.push({ ...ent.prev, color: ent.color });
    }
    waveRef.current.setPoints(pts);
  }
  function fitBoth() {
    const maps = mapsApi.current, map = gmap.current;
    if (!maps || !map || !devPos.current) return;
    // No my-location (plain Track viewer) — just center on the target device.
    if (!myPos.current) { map.setCenter(devPos.current); map.setZoom(15); return; }
    const b = new maps.LatLngBounds(); b.extend(devPos.current); b.extend(myPos.current);
    map.fitBounds(b, 90);
  }

  function refreshDistance() {
    if (!devPos.current || !myPos.current) return;
    if (!navOnRef.current) { setAwayKm(+haversine(myPos.current, devPos.current).toFixed(1)); }
  }

  function maybeRoute() {
    if (!navOnRef.current || !dirService.current || !dirRenderer.current || !devPos.current || !myPos.current) return;
    const now = Date.now();
    if (now - lastRouteAt.current < 30000) return;               // at most 2 a minute
    const prev = lastRouted.current;
    if (prev && haversine(prev.from, myPos.current) < 0.05        // km: neither end
             && haversine(prev.to, devPos.current) < 0.05) return; // moved 50 m
    lastRouteAt.current = now;
    const ends = { from: { ...myPos.current }, to: { ...devPos.current } };
    dirService.current.route(
      { origin: myPos.current, destination: devPos.current, travelMode: mapsApi.current.TravelMode.DRIVING },
      (res, status) => {
        if (status !== "OK" || !res.routes[0] || !navOnRef.current) return;
        lastRouted.current = ends;
        dirRenderer.current.setDirections(res);
        const leg = res.routes[0].legs[0];
        setDistText(leg.distance?.text || "—");
        setEtaText(leg.duration?.text || "—");
        setAwayKm(leg.distance ? +(leg.distance.value / 1000).toFixed(1) : awayKm);
        stepsRef.current = leg.steps || [];
        advanceGuidance(true);
      }
    );
  }

  // announce the maneuver for the step nearest ahead of the operator
  function advanceGuidance(forceFirst) {
    if (!navOnRef.current || guidanceMutedRef.current || !myPos.current) return;
    const steps = stepsRef.current; if (!steps.length) return;
    let best = 0, bestD = Infinity;
    steps.forEach((s, i) => {
      const sp = s.start_location;
      const d = haversine(myPos.current, { lat: sp.lat(), lng: sp.lng() });
      if (d < bestD) { bestD = d; best = i; }
    });
    if (forceFirst || best !== curStepRef.current) {
      curStepRef.current = best;
      const instr = stripHtml(steps[best].instructions);
      const dist = steps[best].distance?.text ? ` in ${steps[best].distance.text}` : "";
      announce(`${instr}${dist}`);
    }
  }

  function toggleNav() {
    const on = !navOnRef.current;
    navOnRef.current = on; setNavOn(on);
    if (on) {
      lastRouteAt.current = 0; lastRouted.current = null; curStepRef.current = -1;
      maybeRoute();
      flash("Live route via Google Directions API");
    } else {
      if (dirRenderer.current) dirRenderer.current.set("directions", null);
      cancelGuidance();
      setDistText("—"); setEtaText("—");
      refreshDistance();
    }
  }

  function shareLoc() {
    const link = typeof window !== "undefined" ? `${window.location.origin}/mainapp/track?device=${encodeURIComponent(deviceId)}` : "";
    try { if (navigator.clipboard) navigator.clipboard.writeText(link); } catch {}
    flash("Live location link copied");
  }

  // ---- popup positioning ----
  function repositionPopup() {
    const ov = overlayRef.current, el = popupEl.current, maps = mapsApi.current;
    if (!ov || !el || !maps || !devPos.current) return;
    const proj = ov.getProjection(); if (!proj) return;
    const pt = proj.fromLatLngToContainerPixel(new maps.LatLng(devPos.current.lat, devPos.current.lng));
    if (!pt) return;
    el.style.left = Math.round(pt.x) + "px";
    el.style.top = Math.round(pt.y) + "px";
  }
  useEffect(() => { repositionPopup(); /* eslint-disable-next-line */ }, [popOpen, device]);

  const siteName = device?.site || "—";
  const siteCode = device?.site_code || "—";
  const battery = device?.battery != null ? `${device.battery}%` : "—";
  // Real geofence status: distance of the device's live position from the SITE
  // centre vs the device's configured geofence radius. Read the SAME field the
  // alarm engine uses — the FLAT `geofence_radius_m` (default 30 m), with the legacy
  // nested `geofence.radius_m` only as a fallback. The old code read the nested key
  // and defaulted to 100 m, so every device showed a 100 m fence regardless of its
  // real setting.
  const gfRadius = Number(
    device?.config?.geofence_radius_m ?? device?.config?.geofence?.radius_m ?? 30
  );
  const siteCenter = device && device.site_lat != null && device.site_lng != null
    ? { lat: Number(device.site_lat), lng: Number(device.site_lng) } : null;
  const distM = siteCenter && devPos.current ? Math.round(haversine(siteCenter, devPos.current) * 1000) : null;
  const outsideM = distM != null ? distM - gfRadius : null;
  const geoInside = outsideM != null && outsideM <= 0;
  const geoText = outsideM == null ? null
    : geoInside ? `Within its ${gfRadius}m geofence`
    : `${outsideM}m outside its ${gfRadius}m geofence`;
  // REAL distance of the asset from its site (straight line) — shown on top. This
  // is the meaningful "how far has it gone" figure, and unlike the responder↔device
  // distance it is always available (a plain watcher has no location of their own).
  const awayFromSite = distM == null ? "—"
    : distM < 1000 ? `${distM} m`
    : `${(distM / 1000).toFixed(distM < 10000 ? 1 : 0)} km`;

  if (notFound) {
    return (
      <div className={styles.page}>
        <div className={styles.mapOverlay}>
          <i className="ti ti-navigation-off" />
          <div>Device not found.<br /><a href="/mainapp/devices">Back to all devices</a></div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.page}>
      <div ref={mapRef} className={styles.mapReal} />

      <button className={styles.back} onClick={() => router.back()} aria-label="Back"><i className="ti ti-arrow-left" /></button>

      {/* map controls — HTML overlay, fixed just above the bottom bar (bottom-right) */}
      {!mapErr && mapReady ? (
        <div className={styles.mapCtrls}>
          <button className={styles.mapCtrlBtn} title="Full screen" onClick={ctrlFullscreen}><i className="ti ti-maximize" /></button>
          <button className={styles.mapCtrlBtn} title={mapType === "roadmap" ? "Satellite view" : "Map view"} onClick={ctrlMapType}><i className={`ti ${mapType === "roadmap" ? "ti-satellite" : "ti-map-2"}`} /></button>
          <button className={styles.mapCtrlBtn} title="Zoom in" onClick={() => ctrlZoom(1)}><i className="ti ti-plus" /></button>
          <button className={styles.mapCtrlBtn} title="Zoom out" onClick={() => ctrlZoom(-1)}><i className="ti ti-minus" /></button>
          <button className={styles.mapCtrlBtn} title="Voice guidance" onClick={ctrlGuidance} style={{ color: guidMuted ? "#9aa0a6" : "#2e6cf5" }}><i className={`ti ${guidMuted ? "ti-volume-off" : "ti-volume"}`} /></button>
          <button className={styles.mapCtrlBtn} title="My location" onClick={ctrlMyLoc}><i className="ti ti-current-location" /></button>
        </div>
      ) : null}

      {!mapErr && device ? (
        <div className={styles.chips}>
          {dead ? (
            <span className={styles.chip} style={{ color: "#B91C1C", fontWeight: 800 }} title="No contact during an active incident — the device has stopped transmitting">
              <span className={styles.dot} style={{ background: "#B91C1C" }} />DEAD · NO SIGNAL
            </span>
          ) : (
            <span className={styles.chip}><span className={`${styles.dot} ${styles.live}`} />LIVE</span>
          )}
          <span className={styles.chip}><span className={styles.dot} style={{ background: TARGET }} />{device.device_id}</span>
          <span className={styles.chip} title="Straight-line distance of the device from its site">
            <i className="ti ti-map-pin" style={{ fontSize: 13, color: geoInside ? "#059669" : "#DC2626" }} />{awayFromSite} from site
          </span>
          <span className={styles.chip} title={`Fix from ${srcMeta(resolvedSource(fix)).label}${fix.accuracy != null ? ` · ±${fix.accuracy} m accuracy` : ""}`}>
            <i className={`ti ${srcMeta(resolvedSource(fix)).icon}`} style={{ fontSize: 13, color: srcMeta(resolvedSource(fix)).color }} />
            {srcMeta(resolvedSource(fix)).label}{fix.accuracy != null ? ` · ±${fix.accuracy} m` : ""}
          </span>
        </div>
      ) : null}

      {/* device popup */}
      {!mapErr && device && popOpen ? (
        <div ref={popupEl} className={styles.popup}>
          <div className={styles.popCard}>
            <div className={styles.popHead}>
              <button className={styles.popX} onClick={() => setPopOpen(false)} aria-label="Close"><i className="ti ti-x" /></button>
              <div className={styles.popName}>{device.device_id}</div>
              <div className={styles.popSite}>{siteName} · {siteCode}</div>
            </div>
            <div className={styles.popBody}>
              {dead ? (
                <div className={styles.breach} style={{ background: "#FEE2E2", color: "#991B1B" }}>
                  <i className="ti ti-skull" style={{ fontSize: 14 }} />
                  Device declared dead — stopped transmitting during the incident{deadSince ? ` (since ${agoText(deadSince)})` : ""}. Last fix {agoText(fixAt)}.
                </div>
              ) : null}
              {geoText ? (
                <div className={styles.breach} style={geoInside ? { background: "#D1FAE5", color: "#065F46" } : undefined}>
                  <i className={`ti ${geoInside ? "ti-shield-check" : "ti-alert-triangle"}`} style={{ fontSize: 14 }} />{geoText}
                </div>
              ) : null}
              <div className={styles.popRow}><span className={styles.popK}>Speed</span><span className={styles.popV}>{speed.current} km/h</span></div>
              <div className={styles.popRow}><span className={styles.popK}>Heading</span><span className={styles.popV}>{compass(devHeading.current)}</span></div>
              <div className={styles.popRow}><span className={styles.popK}>Battery</span><span className={styles.popV} style={{ color: "#059669" }}>{battery}</span></div>
              <div className={styles.popRow}><span className={styles.popK}>Fix source</span><span className={styles.popV} style={{ color: srcMeta(resolvedSource(fix)).color, fontWeight: 700 }}>{srcMeta(resolvedSource(fix)).label}</span></div>
              <div className={styles.popRow}><span className={styles.popK}>Accuracy</span><span className={styles.popV}>{fix.accuracy != null ? `±${fix.accuracy} m` : "—"}</span></div>
              <div className={styles.popRow}><span className={styles.popK}>Updated</span><span className={styles.popV}>{agoText(fixAt)}</span></div>
              <div className={styles.popBtns}>
                {alarmId
                  ? <button className={`${styles.popBtn} ${styles.popBtnPrimary}`} onClick={() => router.push(`/mainapp/alarms/${encodeURIComponent(alarmId)}`)}><i className="ti ti-clipboard-list" style={{ fontSize: 15 }} /> View alarm details</button>
                  : <button className={styles.popBtn} onClick={() => router.push(`/mainapp/devices/view?device=${encodeURIComponent(device.device_id)}`)}><i className="ti ti-device-analytics" style={{ fontSize: 15 }} /> View device</button>}
                <button className={styles.popBtn} onClick={toggleMuteAlerts} disabled={muting}>
                  <i className={`ti ${devMuted ? "ti-bell" : "ti-bell-off"}`} style={{ fontSize: 15 }} /> {muting ? "Saving…" : devMuted ? "Unmute alerts" : "Mute alerts"}
                </button>
              </div>
            </div>
            <div className={styles.popTail} />
          </div>
        </div>
      ) : null}

      {mapErr === "nokey" ? (
        <div className={styles.mapOverlay}>
          <i className="ti ti-navigation" />
          <div>No Google Maps key found.<br />Set one in <a href="/mainapp/admin/maps">Admin → Google Maps</a> or add <code>GOOGLE_MAPS_API_KEY</code> to your .env.</div>
        </div>
      ) : mapErr ? (
        <div className={styles.mapOverlay}><i className="ti ti-alert-triangle" /><div>{mapErr}</div></div>
      ) : null}

      {/* bottom bar */}
      {!mapErr && device ? (
        <div className={styles.bar}>
          {showMine ? (
            <>
              <div className={styles.stat}><div className={styles.statK}>DISTANCE</div><div className={styles.statV}>{navOn ? distText : `${awayKm} km`}</div></div>
              <div className={styles.sep} />
              <div className={styles.stat}><div className={styles.statK}>EST. DRIVE</div><div className={styles.statV}>{navOn ? etaText : `~${Math.round(awayKm * 1.8)} min`}</div></div>
              <div className={styles.sep} />
            </>
          ) : null}
          <div className={styles.stat}><div className={styles.statK}>DEVICE SPEED</div><div className={styles.statV}>{speed.current} km/h</div></div>
          {navOn ? <span className={styles.apiTag}><span className={styles.dot} />Live route via Google Directions API</span> : null}
          <span className={styles.spacer} />
          {showMine ? <button className={styles.share} onClick={shareLoc} aria-label="Share live location"><i className="ti ti-share-2" /></button> : null}
          {showMine ? (
            <button className={`${styles.directions} ${navOn ? styles.directionsStop : ""}`} onClick={toggleNav}>
              <i className={navOn ? "ti ti-x" : "ti ti-directions"} style={{ fontSize: 18 }} />{navOn ? "Stop navigation" : "Get directions"}
            </button>
          ) : (
            <span className={styles.watching}><span className={styles.dot} />Watching response mission</span>
          )}
        </div>
      ) : null}

      {toast ? <div className={styles.toast}>{toast}</div> : null}
    </div>
  );
}
