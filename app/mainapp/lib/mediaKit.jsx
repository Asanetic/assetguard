// app/mainapp/lib/mediaKit.jsx
// Shared, self-contained technician-data UI: photo galleries grouped by stage and
// the technician activity (worklog) log. Reads the existing APIs:
//   GET /api/mainapp/media?site_id=<numeric> | ?device_id=<human id>  -> { photos }
//   GET /api/mainapp/media/<id>            -> the image bytes
//   GET /api/mainapp/technician/worklog?site_id= | ?device_id=        -> { entries }
//   GET /api/mainapp/technician/worklog/<id>                          -> { entry }
// No CSS-module dependency (inline styles) so it drops into any page.
"use client";
import { useEffect, useState } from "react";

const TZ = "Africa/Nairobi";
export const mediaUrl = (id) => `/api/mainapp/media/${encodeURIComponent(id)}`;

function fmtWhen(v) {
  if (!v) return "—";
  try {
    return new Date(v).toLocaleString("en-GB", {
      timeZone: TZ, day: "2-digit", month: "short", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }) + " EAT";
  } catch { return "—"; }
}
// accuracy_m null ⇒ position came from the SITE record, not a live GPS fix.
function locLabel(p) {
  const hasCoord = p.lat != null && p.lng != null;
  if (p.accuracy_m == null) return hasCoord ? "from site record" : "no location";
  return `±${Math.round(Number(p.accuracy_m))} m`;
}

// ---------- one photo tile ----------
const TILE_BOX = {
  display: "block", position: "relative", borderRadius: 10, overflow: "hidden",
  border: "1px solid #e2e8f0", background: "#f1f5f9",
};
function TileInner({ p, selectable, selected }) {
  return (
    <>
      <img src={mediaUrl(p.id)} alt={p.photo_type || "photo"} loading="lazy"
           style={{ width: "100%", height: 130, objectFit: "cover", display: "block" }} />
      <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, padding: "6px 8px",
                    background: "linear-gradient(transparent,rgba(0,0,0,.72))", color: "#fff", fontSize: 11, lineHeight: 1.35 }}>
        {p.device_id ? <div style={{ fontWeight: 700 }}>{p.device_id}</div> : null}
        <div>{fmtWhen(p.taken_at)}</div>
        <div style={{ opacity: .85 }}>
          {(p.captured_by || p.technician || "—")} · {locLabel(p)}
          {p.status ? ` · ${p.status}` : ""}{p.imprinted ? " · stamped" : ""}
        </div>
      </div>
      {selectable ? (
        <div style={{ position: "absolute", top: 6, left: 6, width: 22, height: 22, borderRadius: 6,
                      display: "flex", alignItems: "center", justifyContent: "center",
                      background: selected ? "#7C3AED" : "rgba(255,255,255,.92)",
                      border: `2px solid ${selected ? "#7C3AED" : "#fff"}`, boxShadow: "0 1px 3px rgba(0,0,0,.35)" }}>
          {selected ? <i className="ti ti-check" style={{ color: "#fff", fontSize: 13 }} /> : null}
        </div>
      ) : null}
    </>
  );
}
function PhotoTile({ p, selectable, selected, onToggle }) {
  if (selectable) {
    return (
      <div onClick={() => onToggle(p.id)}
           style={{ ...TILE_BOX, cursor: "pointer", outline: selected ? "3px solid #7C3AED" : "none", outlineOffset: -1 }}
           title="Click to select">
        <TileInner p={p} selectable selected={selected} />
      </div>
    );
  }
  return (
    <a href={mediaUrl(p.id)} target="_blank" rel="noreferrer" style={TILE_BOX}
       title={`${p.device_id || p.site_name || "photo"} · ${fmtWhen(p.taken_at)}`}>
      <TileInner p={p} />
    </a>
  );
}

function Group({ title, tint, photos, selectable, selectedIds, onToggle }) {
  if (!photos.length) return null;
  return (
    <div style={{ marginBottom: 16 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
        <span style={{ width: 8, height: 8, borderRadius: 2, background: tint }} />
        <span style={{ fontSize: 12, fontWeight: 800, letterSpacing: .3, color: "#334155" }}>{title.toUpperCase()}</span>
        <span style={{ fontSize: 11, color: "#94a3b8" }}>{photos.length}</span>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill,minmax(150px,1fr))", gap: 10 }}>
        {photos.map((p) => (
          <PhotoTile key={p.id} p={p}
                     selectable={selectable}
                     selected={!!selectedIds && selectedIds.has(p.id)}
                     onToggle={onToggle} />
        ))}
      </div>
    </div>
  );
}

const fmtBytes = (n) => {
  const b = Number(n) || 0;
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  if (b >= 1024) return `${Math.round(b / 1024)} KB`;
  return `${b} B`;
};

// Photo galleries, grouped by stage. Pass exactly one of siteId (numeric) or
// deviceId (human device_id). deviceId leads with "Device installation".
//
// Admins get a Select mode: tick multiple photos and delete them to free server
// space. The delete is ADMIN-ONLY and enforced server-side (DELETE
// /api/mainapp/media); the button below is just the gate's UI.
export function PhotoGallery({ siteId, deviceId, title = "Photos" }) {
  const [photos, setPhotos] = useState(null); // null = loading
  const [isAdmin, setIsAdmin] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null); // {text, bad}

  useEffect(() => {
    const qs = deviceId != null ? `device_id=${encodeURIComponent(deviceId)}`
             : siteId != null ? `site_id=${encodeURIComponent(siteId)}` : null;
    if (!qs) { setPhotos([]); return; }
    let alive = true;
    fetch(`/api/mainapp/media?${qs}&limit=60`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { photos: [] }))
      .then((d) => { if (alive) setPhotos(Array.isArray(d.photos) ? d.photos : []); })
      .catch(() => { if (alive) setPhotos([]); });
    return () => { alive = false; };
  }, [siteId, deviceId]);

  // Is the signed-in user an admin? Decides whether the Select/Delete UI shows.
  // Server-side is the real gate; this just hides a control that would 403.
  useEffect(() => {
    let alive = true;
    fetch("/api/auth/me", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        const role = d?.user?.role || d?.role;
        if (alive) setIsAdmin(role === "admin" || role === "superadmin");
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  const byType = (t) => (photos || []).filter((p) => String(p.photo_type || "") === t)
    .sort((a, b) => new Date(b.taken_at || 0) - new Date(a.taken_at || 0)); // taken_at, NOT created_at
  const known = new Set(["Before works", "Device installation", "After works"]);
  const other = (photos || []).filter((p) => !known.has(String(p.photo_type || "")))
    .sort((a, b) => new Date(b.taken_at || 0) - new Date(a.taken_at || 0));

  // Device page leads with installation; site page reads before → installation → after.
  const order = deviceId != null
    ? [["Device installation", "#7C3AED"], ["Before works", "#0EA5E9"], ["After works", "#059669"]]
    : [["Before works", "#0EA5E9"], ["Device installation", "#7C3AED"], ["After works", "#059669"]];

  const total = (photos || []).length;
  const allIds = (photos || []).map((p) => p.id);

  function toggle(id) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }
  function exitSelect() { setSelectMode(false); setSelected(new Set()); }

  async function doDelete() {
    const ids = [...selected];
    if (!ids.length) return;
    if (!window.confirm(
      `Delete ${ids.length} photo${ids.length === 1 ? "" : "s"} permanently? ` +
      `This frees server space and cannot be undone.`
    )) return;
    setBusy(true); setNote(null);
    try {
      const res = await fetch("/api/mainapp/media", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) { setNote({ text: d.error || "Delete failed", bad: true }); setBusy(false); return; }
      const goneSet = new Set(ids);
      setPhotos((prev) => (prev || []).filter((p) => !goneSet.has(p.id)));
      setSelected(new Set());
      setSelectMode(false);
      setNote({ text: `Deleted ${d.deleted} photo${d.deleted === 1 ? "" : "s"} · freed ${fmtBytes(d.freedBytes)}`, bad: false });
    } catch {
      setNote({ text: "Network error — nothing was deleted", bad: true });
    }
    setBusy(false);
  }

  const btn = (bg, color, border) => ({
    background: bg, color, border: `1px solid ${border}`, borderRadius: 8,
    padding: "5px 11px", fontSize: 12, fontWeight: 700, cursor: "pointer",
  });

  return (
    <div style={{ border: "1px solid #eef2f7", borderRadius: 12, padding: 16, background: "#fff", marginBottom: 14 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 9, marginBottom: 12, flexWrap: "wrap" }}>
        <span style={{ display: "inline-flex", width: 27, height: 27, borderRadius: 8, background: "#EDE9FE", color: "#7C3AED", alignItems: "center", justifyContent: "center" }}><i className="ti ti-camera" /></span>
        <span style={{ fontSize: 14.5, fontWeight: 700, color: "#0f274a" }}>{title}</span>
        <span style={{ fontSize: 11, fontWeight: 800, color: "#64748b", background: "#f1f5f9", borderRadius: 999, padding: "2px 9px" }}>{total}</span>

        {/* Admin housekeeping: multi-select delete to free space. */}
        {isAdmin && total > 0 ? (
          <span style={{ marginLeft: "auto", display: "flex", gap: 8, alignItems: "center" }}>
            {!selectMode ? (
              <button type="button" style={btn("#fff", "#475569", "#cbd5e1")} onClick={() => setSelectMode(true)}>
                <i className="ti ti-checkbox" style={{ marginRight: 5 }} />Select
              </button>
            ) : (
              <>
                <span style={{ fontSize: 12, color: "#64748b", fontWeight: 700 }}>{selected.size} selected</span>
                <button type="button" style={btn("#fff", "#475569", "#cbd5e1")}
                        onClick={() => setSelected(selected.size === allIds.length ? new Set() : new Set(allIds))}>
                  {selected.size === allIds.length ? "Clear all" : "Select all"}
                </button>
                <button type="button" disabled={busy || selected.size === 0}
                        style={{ ...btn(selected.size ? "#DC2626" : "#FCA5A5", "#fff", selected.size ? "#DC2626" : "#FCA5A5"), cursor: selected.size && !busy ? "pointer" : "not-allowed" }}
                        onClick={doDelete}>
                  <i className="ti ti-trash" style={{ marginRight: 5 }} />{busy ? "Deleting…" : `Delete${selected.size ? ` (${selected.size})` : ""}`}
                </button>
                <button type="button" style={btn("#fff", "#475569", "#cbd5e1")} onClick={exitSelect} disabled={busy}>Cancel</button>
              </>
            )}
          </span>
        ) : null}
      </div>

      {note ? (
        <div style={{ marginBottom: 12, borderRadius: 8, padding: "8px 11px", fontSize: 12.5,
                      background: note.bad ? "#FEE2E2" : "#D1FAE5", color: note.bad ? "#991B1B" : "#065F46" }}>
          {note.text}
        </div>
      ) : null}

      {photos === null ? <div style={{ color: "#94a3b8", fontSize: 13 }}>Loading photos…</div>
        : total === 0 ? <div style={{ padding: 18, textAlign: "center", color: "#94a3b8", fontSize: 12.5, border: "1px dashed #e2e8f0", borderRadius: 10 }}>No photos yet.</div>
        : (
          <>
            {order.map(([t, tint]) => <Group key={t} title={t} tint={tint} photos={byType(t)} selectable={selectMode} selectedIds={selected} onToggle={toggle} />)}
            <Group title="Other" tint="#94a3b8" photos={other} selectable={selectMode} selectedIds={selected} onToggle={toggle} />
          </>
        )}
    </div>
  );
}

// ---------- technician activity (worklog) ----------
const CHECKLIST_FLOW = ["Opened", "PoweredOn", "SimAndBattery", "LedsOn", "LidClosed"];
const chLabel = { Opened: "Opened", PoweredOn: "Powered on", SimAndBattery: "SIM & battery", LedsOn: "LEDs on", LidClosed: "Lid closed" };

function TestRow({ t }) {
  const pass = String(t.result || "").toLowerCase() === "pass";
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5, padding: "3px 0" }}>
      <span style={{ width: 20, color: "#94a3b8" }}>#{t.attempt}</span>
      <span style={{ fontWeight: 700, color: pass ? "#047857" : "#B91C1C" }}>{pass ? "pass" : (t.result || "fail")}</span>
      <span style={{ color: "#94a3b8" }}>{fmtWhen(t.started_at)}</span>
      {t.alarm_id ? <a href={`/mainapp/alarms/${encodeURIComponent(t.alarm_id)}`} style={{ marginLeft: "auto", color: "#2E6CF5", fontWeight: 600 }}>{t.alarm_name || t.alarm_id}</a> : null}
    </div>
  );
}

function Entry({ e }) {
  const [open, setOpen] = useState(false);
  const abandoned = String(e.outcome || "").toLowerCase() === "abandoned";
  const tests = Array.isArray(e.tests) ? e.tests : [];
  const lastTest = tests[tests.length - 1];
  const job = e.job_type === "maintain" ? `Maintenance${e.maintenance_type ? ` · ${e.maintenance_type}` : ""}` : "Install";
  const photoIds = e.photos && typeof e.photos === "object"
    ? [...(e.photos.before || []), ...(e.photos.confirmation || []), ...(e.photos.after || [])] : [];
  return (
    <div style={{ borderBottom: "1px solid #f1f5f9" }}>
      <button onClick={() => setOpen((v) => !v)}
        style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, padding: "10px 2px", background: "transparent", border: 0, cursor: "pointer", textAlign: "left", fontFamily: "inherit" }}>
        <i className={`ti ti-chevron-right`} style={{ fontSize: 15, color: "#94a3b8", transform: open ? "rotate(90deg)" : "none", transition: "transform .15s" }} />
        <span style={{ fontSize: 13, fontWeight: 700, color: "#0f274a", minWidth: 130 }}>{job}</span>
        <span style={{ fontSize: 12.5, color: "#475569" }}>{e.device_id || "—"}</span>
        <span style={{ fontSize: 12, color: "#94a3b8" }}>{e.technician_name || "—"}</span>
        <span style={{ fontSize: 12, color: "#94a3b8" }}>{fmtWhen(e.started_at || e.created_at)}</span>
        <span style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 8 }}>
          {lastTest ? <span style={{ fontSize: 11.5, fontWeight: 700, color: String(lastTest.result).toLowerCase() === "pass" ? "#047857" : "#B91C1C" }}>
            test {String(lastTest.result).toLowerCase() === "pass" ? `pass${tests.length > 1 ? ` (#${lastTest.attempt})` : ""}` : "fail"}</span> : null}
          <span style={{ fontSize: 11.5, fontWeight: 800, borderRadius: 999, padding: "2px 10px",
                        background: abandoned ? "#FEF2F2" : "#ECFDF5", color: abandoned ? "#B91C1C" : "#047857", border: `1px solid ${abandoned ? "#FECACA" : "#A7F3D0"}` }}>
            {abandoned ? "abandoned" : (e.outcome || "passed")}
          </span>
        </span>
      </button>
      {open && (
        <div style={{ padding: "4px 2px 14px 27px", fontSize: 12.5, color: "#334155", display: "grid", gap: 12 }}>
          {/* checklist */}
          <div>
            <div style={{ fontWeight: 700, color: "#64748b", marginBottom: 5 }}>Checklist</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 7 }}>
              {CHECKLIST_FLOW.map((k) => {
                const has = e.checklist && Object.prototype.hasOwnProperty.call(e.checklist, k);
                const val = has ? !!e.checklist[k] : null; // missing = not recorded
                const bg = val === null ? "#f1f5f9" : val ? "#ECFDF5" : "#FEF2F2";
                const fg = val === null ? "#94a3b8" : val ? "#047857" : "#B91C1C";
                return <span key={k} style={{ fontSize: 11.5, borderRadius: 999, padding: "3px 10px", background: bg, color: fg }}>
                  {chLabel[k] || k}{val === null ? " — n/r" : val ? " ✓" : " ✕"}</span>;
              })}
            </div>
          </div>
          {/* tests — full array */}
          {tests.length ? (
            <div>
              <div style={{ fontWeight: 700, color: "#64748b", marginBottom: 3 }}>Tests ({tests.length})</div>
              {tests.map((t, i) => <TestRow key={i} t={t} />)}
            </div>
          ) : null}
          {/* photos */}
          {photoIds.length ? (
            <div>
              <div style={{ fontWeight: 700, color: "#64748b", marginBottom: 5 }}>Photos</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                {photoIds.map((id) => (
                  <a key={id} href={mediaUrl(id)} target="_blank" rel="noreferrer">
                    <img src={mediaUrl(id)} alt="job" loading="lazy" style={{ width: 76, height: 76, objectFit: "cover", borderRadius: 8, border: "1px solid #e2e8f0" }} />
                  </a>
                ))}
              </div>
            </div>
          ) : null}
          {/* meta */}
          <div style={{ color: "#94a3b8", fontSize: 12 }}>
            {(e.lat != null && e.lng != null) ? `${Number(e.lat).toFixed(5)}, ${Number(e.lng).toFixed(5)} · ${e.accuracy_m == null ? "from site record" : `±${Math.round(Number(e.accuracy_m))} m`}` : "no location"}
            {e.finished_at ? ` · finished ${fmtWhen(e.finished_at)}` : ""}
          </div>
          {e.notes ? <div style={{ background: "#f8fafc", border: "1px solid #eef2f7", borderRadius: 8, padding: "8px 10px" }}>{e.notes}</div> : null}
        </div>
      )}
    </div>
  );
}

// Technician activity log. Pass siteId (numeric) or deviceId (human id).
export function TechActivity({ siteId, deviceId, title = "Technician activity" }) {
  const [entries, setEntries] = useState(null);
  useEffect(() => {
    const qs = deviceId != null ? `device_id=${encodeURIComponent(deviceId)}`
             : siteId != null ? `site_id=${encodeURIComponent(siteId)}` : null;
    if (!qs) { setEntries([]); return; }
    let alive = true;
    fetch(`/api/mainapp/technician/worklog?${qs}&limit=50`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : { entries: [] }))
      .then((d) => { if (alive) setEntries(Array.isArray(d.entries) ? d.entries : []); })
      .catch(() => { if (alive) setEntries([]); });
    return () => { alive = false; };
  }, [siteId, deviceId]);

  const sorted = (entries || []).slice().sort((a, b) => new Date(b.started_at || b.created_at || 0) - new Date(a.started_at || a.created_at || 0));
  return (
    <div style={{ border: "1px solid #eef2f7", borderRadius: 12, padding: 16, background: "#fff", marginBottom: 14 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 9, marginBottom: 10 }}>
        <span style={{ display: "inline-flex", width: 27, height: 27, borderRadius: 8, background: "#DBE7FE", color: "#2E6CF5", alignItems: "center", justifyContent: "center" }}><i className="ti ti-clipboard-check" /></span>
        <span style={{ fontSize: 14.5, fontWeight: 700, color: "#0f274a" }}>{title}</span>
        <span style={{ fontSize: 11, fontWeight: 800, color: "#64748b", background: "#f1f5f9", borderRadius: 999, padding: "2px 9px" }}>{(entries || []).length}</span>
      </div>
      {entries === null ? <div style={{ color: "#94a3b8", fontSize: 13 }}>Loading activity…</div>
        : sorted.length === 0 ? <div style={{ padding: 18, textAlign: "center", color: "#94a3b8", fontSize: 12.5, border: "1px dashed #e2e8f0", borderRadius: 10 }}>No technician jobs recorded yet.</div>
        : sorted.map((e) => <Entry key={e.id} e={e} />)}
    </div>
  );
}
