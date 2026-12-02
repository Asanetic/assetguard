// app/api/mainapp/alarms/summary/route.js
// GET /api/mainapp/alarms/summary -> { open, critical }  (drives the nav badge)
import { NextResponse } from "next/server";
import { alarmCounts } from "../../../apiUtils/dataControl/alarms.js";
import { getAuth } from "../../../apiUtils/authUtils/session.js";
import { alarmPerms } from "../../../apiUtils/authUtils/alarmPerms.js";
import { getUserOrg } from "../../../apiUtils/dataControl/companies.js";
import { scopeFilterFor } from "../../../apiUtils/authUtils/regionScope.js";

export async function GET(request) {
  const me = getAuth(request);
  if (!me) return NextResponse.json({ open: 0, critical: 0 });
  try {
    const org = (await getUserOrg(me.sub).catch(() => null)) || { role: me.role, purposes: [] };
    const perms = alarmPerms({ role: me.role, purposes: org.purposes });
    const { regions, siteIds } = await scopeFilterFor(me);
    const c = await alarmCounts(me.role, perms.criticalOnly, regions, siteIds);
    // `tests` drives a distinct, silent "installation test" indicator in the bar —
    // only NOC users and admins see it; it never affects the real open/critical
    // counts that ring the siren.
    const purposes = (org.purposes || []).map((x) => String(x).toLowerCase());
    const seesTests = me.role === "noc" || purposes.includes("noc") || perms.canChooseSide;
    return NextResponse.json({ open: c.open, critical: c.criticalOpen, tests: seesTests ? (c.openTests || 0) : 0 });
  } catch {
    return NextResponse.json({ open: 0, critical: 0, tests: 0 });
  }
}
