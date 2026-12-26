// T-053: the hub-backup and satellite gauges read their producers' RECORDS
// (closeout receipts, satellite provenance.json), and missing evidence reads
// UNKNOWN — never an age, never OVERDUE.  node tests/estate_gauge_test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "estate-gauge-"));
const receipts = path.join(tmp, "receipts.jsonl");
const backupRoot = path.join(tmp, "backups");
fs.mkdirSync(path.join(backupRoot, "sessions-2026-07-26"), { recursive: true });
process.env.ESTATE_CLOSEOUT_RECEIPTS = receipts;
process.env.ESTATE_BACKUP_ROOT = backupRoot;
process.env.BENNY_HOME = tmp;

const { latestHubBackup, latestSatelliteMerge, estateState } =
  await import("../scratch/longview_run/dashboard/estate.mjs");
const iso = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString();

// 1. no evidence at all -> UNKNOWN, with no invented age
let e = estateState("ws");
assert.equal(e.backup.verdict, "UNKNOWN");
assert.equal(e.satellite.lag_verdict, "UNKNOWN");
assert.ok(e.gaps.some((g) => /hub backup evidence missing/.test(g)));
assert.ok(
  !e.gaps.some((g) => /is overdue|\d+(\.\d+)?d old|\(\d+(\.\d+)?d/i.test(g)),
  "missing evidence must not read as overdue or carry an age"
);

// 2. receipts: only backed_up:true counts; newest wins; a dated snapshot folder is NOT the gauge
fs.writeFileSync(
  receipts,
  [
    { ts: iso(0.5), host: "t480", backed_up: false },
    { ts: iso(1), host: "t480", backed_up: true },
    { ts: iso(30), host: "optimus", backed_up: true },
    "not json"
  ]
    .map((r) => (typeof r === "string" ? r : JSON.stringify(r)))
    .join("\n")
);
const hb = latestHubBackup();
assert.equal(hb.backed_up_receipts, 2);
assert.ok(hb.age_days >= 0.9 && hb.age_days <= 1.1, `age ${hb.age_days}`);
assert.equal(hb.host, "t480");

// 3. satellite: provenance.json generated + non-hub hosts
fs.writeFileSync(
  path.join(backupRoot, "provenance.json"),
  JSON.stringify({ generated: iso(4), hub: "t480", counts: { optimus: 3, t480: 2 } })
);
const sm = latestSatelliteMerge();
assert.deepEqual(sm.satellites, ["optimus"]);

e = estateState("ws");
assert.equal(e.backup.verdict, "FRESH");
assert.equal(e.satellite.lag_verdict, "LAGGING");
assert.equal(e.satellite.name, "optimus");
assert.equal(e.backup.snapshots, 1);
assert.ok(e.gaps.some((g) => /satellite merge is lagging \(4d/.test(g)));

// 4. limits unchanged: 8 days -> OVERDUE (the gauge still bites)
fs.writeFileSync(receipts, JSON.stringify({ ts: iso(8), host: "t480", backed_up: true }));
assert.equal(estateState("ws").backup.verdict, "OVERDUE");

fs.rmSync(tmp, { recursive: true, force: true });
console.log("estate_gauge_test: ok (4 checks)");
