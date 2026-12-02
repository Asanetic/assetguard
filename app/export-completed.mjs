// export-completed.mjs
// Exports ALL completed jobs (installs + maintenance) to Excel, in the same
// layout as the admin Installation page:
//   When | Technician | Type | Site | Device | Outcome | Duration | Tests
//
// Run from the project root (next to /app):
//   npm i exceljs
//   node --env-file=.env.local export-completed.mjs
//
// Optional filters (same ones the route supports):
//   node --env-file=.env.local export-completed.mjs --from=2026-11-01 --to=2026-11-23
//   node --env-file=.env.local export-completed.mjs --type=install --outcome=passed --q=kibisi

import ExcelJS from "exceljs";
import { listCompleted } from "./app/api/apiUtils/dataControl/installation.js";

// ---- optional CLI filters ---------------------------------------------------
const args = Object.fromEntries(
  process.argv.slice(2).filter((a) => a.startsWith("--")).map((a) => {
    const [k, ...v] = a.slice(2).split("=");
    return [k, v.join("=")];
  })
);
const filters = {
  q: args.q || undefined,
  from: args.from || undefined,
  to: args.to || undefined,
  jobType: args.type || undefined,
  outcome: args.outcome || undefined,
};

// ---- formatting helpers -----------------------------------------------------
// "23 Nov, 15:45 EAT"
function fmtWhen(d) {
  if (!d) return "";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(d));
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.day} ${p.month}, ${p.hour}:${p.minute} EAT`;
}

// "1 hr 9 min", "11 min"
function fmtDuration(start, end) {
  if (!start || !end) return "";
  const mins = Math.max(0, Math.round((new Date(end) - new Date(start)) / 60000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h ? `${h} hr${m ? ` ${m} min` : ""}` : `${m} min`;
}

// "1/1" = passed tests / total tests
function fmtTests(tests) {
  let arr = tests;
  if (typeof arr === "string") {
    try { arr = JSON.parse(arr); } catch { arr = []; }
  }
  if (!Array.isArray(arr)) arr = [];
  return `${arr.filter((t) => t && t.result === "pass").length}/${arr.length}`;
}

const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : "");

function typeLabel(r) {
  if (r.job_type === "install") return "Installation";
  if (r.job_type === "maintain") {
    return r.maintenance_type ? `Maintenance (${r.maintenance_type})` : "Maintenance";
  }
  return cap(r.job_type || "");
}

// ---- fetch everything (function caps a page at 100) --------------------------
const all = [];
for (let offset = 0; ; offset += 100) {
  const { rows, total } = await listCompleted({ ...filters, limit: 100, offset });
  all.push(...rows);
  process.stdout.write(`\rFetched ${all.length}/${total}`);
  if (!rows.length || all.length >= total) break;
}
console.log();

// ---- build workbook ---------------------------------------------------------
const wb = new ExcelJS.Workbook();
const ws = wb.addWorksheet("Completed Jobs");
ws.columns = [
  { header: "When", key: "when", width: 20 },
  { header: "Technician", key: "tech", width: 22 },
  { header: "Type", key: "type", width: 16 },
  { header: "Site", key: "site", width: 30 },
  { header: "Device", key: "device", width: 38 },
  { header: "Outcome", key: "outcome", width: 12 },
  { header: "Duration", key: "duration", width: 12 },
  { header: "Tests", key: "tests", width: 8 },
];

for (const r of all) {
  ws.addRow({
    when: fmtWhen(r.finished_at || r.created_at),
    tech: r.technician_name || "",
    type: typeLabel(r),
    site: r.site_name || "",
    device: r.device_id || "",
    outcome: cap(r.outcome || ""),
    duration: fmtDuration(r.started_at, r.finished_at),
    tests: fmtTests(r.tests),
  });
}

ws.getRow(1).font = { bold: true };
ws.views = [{ state: "frozen", ySplit: 1 }];
ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 8 } };

const file = `completed-jobs-${new Date().toISOString().slice(0, 10)}.xlsx`;
await wb.xlsx.writeFile(file);
console.log(`Saved ${file} (${all.length} rows)`);
process.exit(0); // close the DB pool
