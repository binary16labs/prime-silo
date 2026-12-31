// T-068 (owner 2026-12-27: "Machine names are fine, let's move to the challenger"): ONE switch decides
// machine names in public. This test keeps every rule list on that switch — the slice redaction, the
// fail-closed check, the T-067 scrub and the Python mirror the public SAD uses.
//   node tests/longview_audience_machine_test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MACHINE_NAME_RULES,
  PATH_RULES,
  MACHINE_RULES,
  PUBLIC_MACHINE_NAMES_ALLOWED,
  hostRole,
  redact,
  scanPublic
} from "../scripts/longview/lib/audience.mjs";
import { scrubText } from "../scripts/longview/lib/audience_scrub.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0;
const check = (name, fn) => {
  fn();
  pass++;
  console.log(`  ok  ${name}`);
};

const MACHINES = "Built on the t480, checked on optimus and the ASUS vivobook.";

check("the switch is the owner's 2026-12-27 decision: machine names allowed", () => {
  assert.equal(PUBLIC_MACHINE_NAMES_ALLOWED, true);
  assert.deepEqual(MACHINE_RULES, []);
  assert.equal(MACHINE_NAME_RULES.length, 3, "the rules stay defined so one flip brings them back");
});

check("every JS list follows the switch: slice, check and scrub all keep machine names", () => {
  assert.equal(redact(MACHINES), MACHINES);
  assert.deepEqual(scanPublic(MACHINES), []);
  assert.equal(scrubText(MACHINES), MACHINES);
  assert.equal(hostRole("t480"), "t480");
});

check("NEGATIVE: everything else is still removed and still withholds", () => {
  const leaky = "t480 at 192.168.68.125, C:\\Users\\nsdha\\x, a@b.co";
  assert.deepEqual(
    scanPublic(leaky)
      .map((h) => h.kind)
      .sort(),
    ["address", "email", "local path", "user folder"]
  );
  const out = scrubText(leaky);
  assert.deepEqual(scanPublic(out), []);
  assert.match(out, /^t480 at \[address\]/);
});

check("the Python mirror (public SAD estate record) has the same switch and the same rules", () => {
  const py = fs.readFileSync(path.join(ROOT, "runtime/scripts/togaf_epic_v8_parts.py"), "utf8");
  const sw = py.match(/^PUBLIC_MACHINE_NAMES_ALLOWED = (True|False)$/m);
  assert.ok(sw, "togaf_epic_v8_parts.py lost its PUBLIC_MACHINE_NAMES_ALLOWED line");
  assert.equal(sw[1] === "True", PUBLIC_MACHINE_NAMES_ALLOWED, "JS and Python switches differ");
  assert.match(
    py,
    /_REDACT = _PATH_RULES \+ \(\[\] if PUBLIC_MACHINE_NAMES_ALLOWED else _MACHINE_RULES\) \+ \[/
  );
  const block = py.slice(
    py.indexOf("_MACHINE_RULES = ["),
    py.indexOf("# T-088: the same path list")
  );
  const pySources = [...block.matchAll(/re\.compile\(r"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(
    pySources,
    MACHINE_NAME_RULES.map(([re]) => re.source),
    "the Python machine-name rules differ from the JS ones"
  );
  // no machine-name rule may sit in the always-on part of _REDACT
  const always = py.slice(py.indexOf("_REDACT = _PATH_RULES"), py.indexOf("def redact_public"));
  assert.doesNotMatch(always, /t480|optimus|vivobook/);
});

check("T-088: the Python path list is the JS path list", () => {
  const py = fs.readFileSync(path.join(ROOT, "runtime/scripts/togaf_epic_v8_parts.py"), "utf8");
  const block = py.slice(py.indexOf("_PATH_REST = "), py.indexOf("_PATH_RULES = "));
  const [rest, ...starts] = [...block.matchAll(/r"""([\s\S]*?)"""/g)].map((m) => m[1]);
  const js = PATH_RULES.map(([re]) => re.source.replace(/(?<!\\)\\\//g, "/"));
  assert.equal(js.length, 5);
  assert.deepEqual(
    starts.map((s) => s + rest),
    js
  );
});

console.log(`PASS ${pass} checks`);
