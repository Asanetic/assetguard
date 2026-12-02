// app/api/mainapp/media/route.js
// GET  /api/mainapp/media?site_id=&limit=   (signed in) -> photo metadata, newest first
// POST /api/mainapp/media                   (signed in) -> upload one photo
//
// POST is multipart/form-data:
//   file  — the image (required)
//   meta  — a JSON string: { site_id, site_code, site_name, photo_type, device_id,
//           technician, status, lat, lng, accuracy_m, taken_at, imprinted }
//
// Multipart rather than base64-in-JSON: a 300 KB photo becomes 400 KB base64,
// and a field technician is usually on the worst connection of anyone using
// this system.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { NextResponse } from "next/server";
import { listPhotos, insertPhoto, deletePhotos } from "../../apiUtils/dataControl/media.js";
import { getAuth, requireAdmin } from "../../apiUtils/authUtils/session.js";
import { scopeFilterFor } from "../../apiUtils/authUtils/regionScope.js";
import { logAudit } from "../../apiUtils/dataControl/audit.js";

/** Anything larger is a mistake, not a site photo. */
const MAX_BYTES = 8 * 1024 * 1024;
const ALLOWED = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);

export async function GET(request) {
  const me = getAuth(request);
  if (!me) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  const { searchParams } = new URL(request.url);
  // session.js exports getAuth and requireAdmin only, so the role check is
  // inline here rather than importing something that does not exist.
  const admin = me.role === "admin" || me.role === "superadmin";
  const site_id = searchParams.get("site_id") || undefined;
  // Per-DEVICE photos: each tracker's own installation shots. Without this the
  // route ignored the filter and every device at a site showed the same gallery.
  const device_id = searchParams.get("device_id") || undefined;

  // A GALLERY request names a site or a device: its photos are visible to anyone
  // who can view that site/device, so we scope by the caller's site visibility
  // (the same region/list scope sites and devices use) and show ALL of them —
  // not just the caller's own captures.
  //
  // A request with NEITHER is the personal capture LOG ("my photos"): that stays
  // the caller's own captures, so it can't become an unscoped dump of every
  // photo in their region.
  const isGallery = !!(site_id || device_id);
  let scope = { regions: null, siteIds: null };
  if (!admin && isGallery) scope = await scopeFilterFor(me);

  try {
    const photos = await listPhotos({
      site_id,
      device_id,
      regions: scope.regions,
      siteIds: scope.siteIds,
      captured_by: admin || isGallery ? undefined : (me.name || me.email || "\u0000"),
      limit: searchParams.get("limit") || undefined,
    });
    return NextResponse.json({ photos });
  } catch (err) {
    console.error("[media GET] error", err);
    return NextResponse.json({ error: "Failed to load photos" }, { status: 500 });
  }
}

// DELETE /api/mainapp/media   { ids: [...] }   (ADMIN ONLY) -> bulk remove photos
//
// Admin-only by design: this is the "free space" housekeeping tool, so one
// mis-tap must not let a non-admin wipe a site's evidence. (Single-photo delete,
// including a technician removing their own just-taken shot within 30 min, stays
// on DELETE /api/mainapp/media/:id.)
export async function DELETE(request) {
  const gate = requireAdmin(request);
  if (gate.error) return gate.error;
  const me = gate.user;

  let body;
  try { body = await request.json(); }
  catch { return NextResponse.json({ error: "Invalid body" }, { status: 400 }); }

  const ids = Array.isArray(body?.ids)
    ? body.ids.map(Number).filter((n) => Number.isFinite(n) && n > 0)
    : [];
  if (!ids.length) return NextResponse.json({ error: "Select at least one photo" }, { status: 400 });
  if (ids.length > 500) return NextResponse.json({ error: "Delete at most 500 photos at a time" }, { status: 422 });

  try {
    const { deleted, freedBytes } = await deletePhotos(ids);
    logAudit(request, {
      action: "Site photos deleted (bulk)",
      category: "Sites",
      detail: `${deleted} photo(s) removed by ${me.name || me.email} (administrator) — ` +
        `~${(freedBytes / (1024 * 1024)).toFixed(1)} MB freed`,
    });
    return NextResponse.json({ deleted, freedBytes });
  } catch (err) {
    console.error("[media DELETE bulk] error", err);
    if (String(err?.code) === "SITE_PHOTOS_MISSING")
      return NextResponse.json(
        { error: "Photo storage is not set up on the server yet.", code: "SITE_PHOTOS_MISSING" },
        { status: 503 }
      );
    return NextResponse.json({ error: "Delete failed" }, { status: 500 });
  }
}

export async function POST(request) {
  const me = getAuth(request);
  if (!me) return NextResponse.json({ error: "Not signed in" }, { status: 401 });

  let form;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json({ error: "Expected multipart/form-data" }, { status: 400 });
  }

  const file = form.get("file");
  if (!file || typeof file.arrayBuffer !== "function")
    return NextResponse.json({ error: "No photo attached" }, { status: 400 });

  const mime = file.type || "image/jpeg";
  if (!ALLOWED.has(mime))
    return NextResponse.json({ error: `Unsupported image type: ${mime}` }, { status: 415 });

  const buffer = Buffer.from(await file.arrayBuffer());
  if (!buffer.length)
    return NextResponse.json({ error: "The photo was empty" }, { status: 400 });
  if (buffer.length > MAX_BYTES)
    return NextResponse.json({ error: "Photo is larger than 8 MB" }, { status: 413 });

  let meta = {};
  const rawMeta = form.get("meta");
  if (rawMeta) {
    try { meta = JSON.parse(String(rawMeta)); }
    catch { return NextResponse.json({ error: "meta is not valid JSON" }, { status: 400 }); }
  }

  // A site OR a device. The site requirement was written for site photography,
  // where every shot belongs somewhere on the estate. Field-mission evidence
  // does not: a chase ends wherever the vehicle stopped, which is routinely
  // nowhere near the site the device is registered to, and demanding a site
  // there would either block the upload or attach the photo to a place the
  // responder never went. `site_photos.site_id` is already nullable.
  if (!meta.site_id && !meta.site_code && !meta.device_id)
    return NextResponse.json({ error: "A site or a device is required" }, { status: 422 });

  try {
    const photo = await insertPhoto(
      {
        ...meta,
        mime,
        // The signed-in user, not whatever the client claims — `technician` is
        // a chosen name on the form, this is who actually uploaded it.
        captured_by: me.name || me.email || null,
      },
      buffer
    );
    logAudit(request, {
      action: photo.site_id || photo.site_code ? "Site photo captured" : "Device photo captured",
      category: "Sites",
      detail: `${photo.photo_type} at ${photo.site_code || photo.site_name || photo.device_id || "a site"}` +
        `${photo.technician ? ` by ${photo.technician}` : ""}`,
    });
    return NextResponse.json({ photo }, { status: 201 });
  } catch (err) {
    console.error("[media POST] error", err);
    // A bad site_id trips the foreign key rather than a validation branch.
    if (String(err?.code) === "23503")
      return NextResponse.json({ error: "That site does not exist" }, { status: 422 });
    // Names the setup step instead of making someone read the server log. Safe
    // to show: it describes a deployment task, not the schema.
    if (String(err?.code) === "SITE_PHOTOS_MISSING")
      return NextResponse.json(
        { error: "Photo storage is not set up on the server yet.", code: "SITE_PHOTOS_MISSING" },
        { status: 503 }
      );
    return NextResponse.json({ error: "Failed to save the photo" }, { status: 500 });
  }
}
