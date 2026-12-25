// One headless-browser picker for every LONGVIEW PDF (the SAD gate and the book).
//
// Found live 2026-11-22: Edge had an update staged (new_msedge.exe waiting for a restart) and
// its launcher returned exit 0 with an EMPTY DOM for every headless call. The old pickers took
// the first browser that EXISTED, so the SAD gate reported "0 diagrams rendered" for diagrams
// that were fine, and C1's PDFs would have failed hours into the run. Now: the first browser
// that actually renders a probe page wins; LONGVIEW_PDF_BROWSER pins one; none working is a
// loud, specific failure.
import fs from "fs";
import { spawnSync } from "child_process";

export const BROWSER_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"
];

const PROBE = "longview-headless-probe-ok";

/** Does this browser render a page headlessly right now? */
export function probeBrowser(exe, spawn = spawnSync) {
  const r = spawn(
    exe,
    ["--headless", "--disable-gpu", "--no-sandbox", "--dump-dom", `data:text/html,<p>${PROBE}</p>`],
    {
      encoding: "utf8",
      timeout: 60000
    }
  );
  return String(r?.stdout || "").includes(PROBE);
}

let cached = null;

/**
 * { path, tried[] } — path is the first candidate that renders the probe, or null.
 * `tried` lists the browsers that exist but failed (for the error message).
 */
export function findWorkingBrowser({
  env = process.env,
  exists = fs.existsSync,
  probe = probeBrowser,
  useCache = true
} = {}) {
  if (useCache && cached && !env.LONGVIEW_PDF_BROWSER) return cached;
  const list = env.LONGVIEW_PDF_BROWSER ? [env.LONGVIEW_PDF_BROWSER] : BROWSER_CANDIDATES;
  const tried = [];
  for (const p of list) {
    if (!exists(p)) continue;
    if (probe(p)) {
      const r = { path: p, tried };
      if (useCache && !env.LONGVIEW_PDF_BROWSER) cached = r;
      return r;
    }
    tried.push(p);
  }
  return { path: null, tried };
}

export const noBrowserMessage = (tried) =>
  tried.length
    ? `no headless browser rendered a probe page (tried: ${tried.map((p) => p.split("\\").pop()).join(", ")}) — a staged browser update can do this: restart the browser, or set LONGVIEW_PDF_BROWSER to a working one`
    : "no Edge/Chrome found for headless print";
