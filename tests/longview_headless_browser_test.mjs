// The PDF browser picker takes the first browser that RENDERS, not the first that exists.
// (2026-11-22: a staged Edge update returned empty DOMs; the SAD gate read "0 diagrams".)
//   node tests/longview_headless_browser_test.mjs
import assert from "node:assert/strict";
import {
  BROWSER_CANDIDATES,
  findWorkingBrowser,
  noBrowserMessage,
  probeBrowser
} from "../scripts/longview/lib/headless_browser.mjs";

const [edgeX86, edge, chrome] = BROWSER_CANDIDATES;
let pass = 0;
const check = (name, fn) => {
  fn();
  pass++;
  console.log(`  ok  ${name}`);
};
const opts = (installed, working, env = {}) => ({
  env,
  exists: (p) => installed.includes(p),
  probe: (p) => working.includes(p),
  useCache: false
});

check("a working Edge is still first choice", () => {
  assert.equal(findWorkingBrowser(opts([edgeX86, chrome], [edgeX86, chrome])).path, edgeX86);
});

check("NEGATIVE: installed-but-broken Edge is skipped for Chrome, and named in tried", () => {
  const r = findWorkingBrowser(opts([edgeX86, chrome], [chrome]));
  assert.equal(r.path, chrome);
  assert.deepEqual(r.tried, [edgeX86]);
});

check("NEGATIVE: nothing renders → null + a message that names the cause and the fix", () => {
  const r = findWorkingBrowser(opts([edgeX86, chrome], []));
  assert.equal(r.path, null);
  assert.match(
    noBrowserMessage(r.tried),
    /msedge\.exe, chrome\.exe.*staged browser update.*LONGVIEW_PDF_BROWSER/
  );
  assert.match(noBrowserMessage([]), /no Edge\/Chrome found/);
});

check("LONGVIEW_PDF_BROWSER pins one browser, and it must still render", () => {
  const pin = "D:\\portable\\chrome.exe";
  assert.equal(
    findWorkingBrowser(opts([pin, edgeX86], [pin, edgeX86], { LONGVIEW_PDF_BROWSER: pin })).path,
    pin
  );
  assert.equal(
    findWorkingBrowser(opts([pin, edgeX86], [edgeX86], { LONGVIEW_PDF_BROWSER: pin })).path,
    null
  );
});

check("probe requires the probe text in the DOM (exit 0 with empty stdout is a failure)", () => {
  assert.equal(
    probeBrowser("x", () => ({ status: 0, stdout: "" })),
    false
  );
  assert.equal(
    probeBrowser("x", () => ({
      status: 0,
      stdout: "<html><body><p>longview-headless-probe-ok</p></body></html>"
    })),
    true
  );
  assert.equal(
    probeBrowser("x", () => ({ error: new Error("ENOENT") })),
    false
  );
});

assert.equal(edge.includes("Program Files\\Microsoft"), true);
console.log(`PASS ${pass} checks`);
