// TOGAF EPIC — md → HTML (mermaid-aware, table-aware) → PDF via the system
// browser's headless print (same zero-dependency approach as the LONGVIEW
// book's lib/book_pdf.mjs, extended with: markdown tables, ```mermaid fences
// rendered to REAL SVG diagrams by the vendored mermaid.min.js, and a
// dump-dom validation pass that counts rendered <svg> elements so a silently
// broken diagram fails the build instead of shipping as an empty box.
//
// Usage: node scripts/togaf_epic_pdf.mjs <in.md> <out.pdf> [--html out.html]
import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { findWorkingBrowser, noBrowserMessage } from "../../scripts/longview/lib/headless_browser.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MERMAID = path.join(HERE, "vendor", "mermaid.min.js");

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const inline = (s) =>
  esc(s)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\*([^*]+)\*/g, "<em>$1</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');

// T-094: the short SAD (name ends in _SHORT) gets a calmer page: a sans face, more air, big numbers.
const SHORT_CSS = `
  body{font:12pt/1.7 Verdana,'Segoe UI',Arial,sans-serif;color:#1c2733}
  h1{font-size:24pt;border-bottom:4px solid #2f6f5e}
  h2.chapter{font-size:19pt;color:#2f6f5e;border-bottom:2px solid #2f6f5e}
  h3{font-size:13.5pt;color:#1c2733;margin-top:18pt;page-break-after:avoid}
  p{margin:0 0 10pt;orphans:3;widows:3}
  table{margin:10pt 0 14pt}
  ul{margin:0 0 10pt;padding-left:18pt}
  blockquote{font-style:normal;font-size:13pt;border-left:5px solid #c8702a;color:#1c2733}
  table.numbers{margin:10pt 0 16pt;border:none}
  table.numbers th{font-size:25pt;color:#2f6f5e;background:#eef5f2;border:3px solid #fff;text-align:center;padding:10px 6px 0}
  table.numbers td{font-size:9.5pt;background:#eef5f2;border:3px solid #fff;text-align:center;padding:0 6px 10px}`;

function mdToHtml(md, title) {
  const isShort = /_SHORT\.md$/.test(title);
  let numbers = false; // the next table is a number box
  const lines = md.split(/\r?\n/);
  const out = [];
  let mode = null; // null | 'code' | 'mermaid' | 'table' | 'list'
  let mermaidCount = 0;
  const close = () => {
    if (mode === "list") out.push("</ul>");
    if (mode === "table") out.push("</tbody></table>");
    mode = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (mode === "code" || mode === "mermaid") {
      if (line.trim().startsWith("```")) {
        out.push(mode === "mermaid" ? "</pre>" : "</code></pre>");
        mode = null;
      } else {
        out.push(mode === "mermaid" ? line : esc(line));
      }
      continue;
    }
    const fence = /^```(\w*)/.exec(line.trim());
    if (fence) {
      close();
      if (fence[1] === "mermaid") {
        mermaidCount++;
        out.push('<pre class="mermaid">');
        mode = "mermaid";
      } else {
        out.push("<pre><code>");
        mode = "code";
      }
      continue;
    }
    if (line.trim() === "<!-- numbers -->") { close(); numbers = true; continue; }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue; // separator row
      if (mode !== "table") {
        close();
        out.push((numbers ? '<table class="numbers">' : '<table>') + '<thead><tr>' + cells.map((c) => `<th>${inline(c)}</th>`).join("") + "</tr></thead><tbody>");
        mode = "table"; numbers = false;
      } else {
        out.push("<tr>" + cells.map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>");
      }
      continue;
    }
    if (mode === "table") close();
    if (/^# /.test(line)) { close(); out.push(`<h1>${inline(line.slice(2))}</h1>`); }
    else if (/^## /.test(line)) { close(); out.push(`<h2 class="chapter">${inline(line.slice(3))}</h2>`); }
    else if (/^### /.test(line)) { close(); out.push(`<h3>${inline(line.slice(4))}</h3>`); }
    else if (/^#{4,6} /.test(line)) { close(); out.push(`<h4>${inline(line.replace(/^#+ /, ""))}</h4>`); }
    else if (/^---+\s*$/.test(line)) { close(); out.push("<hr/>"); }
    else if (/^\s*[-*] /.test(line)) {
      if (mode !== "list") { close(); out.push("<ul>"); mode = "list"; }
      out.push(`<li>${inline(line.replace(/^\s*[-*] /, ""))}</li>`);
    } else if (/^> /.test(line)) { close(); out.push(`<blockquote>${inline(line.slice(2))}</blockquote>`); }
    else if (line.trim() === "") { close(); }
    else { close(); out.push(`<p>${inline(line)}</p>`); }
  }
  close();
  const mermaidSrc = fs.readFileSync(MERMAID, "utf8");
  return {
    mermaidCount,
    html: `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
  body{font:11.5pt/1.55 Georgia,'Times New Roman',serif;color:#16202b;max-width:180mm;margin:0 auto;padding:10mm 0}
  h1{font-size:22pt;line-height:1.2;border-bottom:3px solid #16202b;padding-bottom:6pt}
  h2.chapter{font-size:15pt;page-break-before:always;border-bottom:1px solid #9aa7b5;padding-bottom:4pt;margin-top:0}
  h3{font-size:12.5pt;color:#26445e}
  pre{background:#f4f6f9;border:1px solid #dde3ec;border-radius:6px;padding:8px;font:8.5pt/1.4 Consolas,monospace;white-space:pre-wrap;word-break:break-word}
  /* A diagram taller than the printable box can never satisfy page-break-inside:avoid,
     so Chrome overflows it and it collides with the following text. The fit pass below
     scales every SVG into the box; these rules just stop the browser fighting it. */
  pre.mermaid{background:#fff;border:none;text-align:center;page-break-inside:avoid;overflow:hidden;margin:6mm 0}
  pre.mermaid svg{display:block;margin:0 auto;max-width:100% !important;height:auto}
  table{border-collapse:collapse;width:100%;font-size:9.5pt;page-break-inside:avoid}
  th,td{border:1px solid #c8d1dd;padding:4px 7px;text-align:left}
  th{background:#eef1f6}
  blockquote{border-left:3px solid #9aa7b5;margin:8px 0;padding:2px 12px;color:#4a5a6b;font-style:italic}
  code{background:#f0f3f7;padding:0 3px;border-radius:3px;font:0.9em Consolas,monospace}
  hr{border:none;border-top:1px solid #c8d1dd;margin:14px 0}
  @page{margin:16mm 14mm}${isShort ? SHORT_CSS : ""}
</style>
<script>${mermaidSrc}</script>
</head><body>
${out.join("\n")}
<script>
  mermaid.initialize({ startOnLoad: false, theme: "neutral", securityLevel: "loose" });
  (async () => {
    try { await mermaid.run({ querySelector: "pre.mermaid" }); } catch (e) { /* per-diagram errors leave the code visible */ }
    // FIT PASS — the fix for diagrams overlapping body text in the PDF.
    // Mermaid stamps its own inline max-width and an intrinsic height, so a tall
    // diagram overflows the page box. Rescale each SVG from its viewBox into the
    // printable area (180mm x 200mm at 96dpi) so avoid-break can always place it.
    var MAX_W = 680, MAX_H = 756, fitted = 0, scaled = 0;
    document.querySelectorAll("pre.mermaid svg").forEach(function (svg) {
      var vb = svg.viewBox && svg.viewBox.baseVal;
      if (!vb || !vb.width || !vb.height) return;
      svg.removeAttribute("style");
      svg.setAttribute("preserveAspectRatio", "xMidYMid meet");
      var s = Math.min(MAX_W / vb.width, MAX_H / vb.height, 1);
      var w = Math.round(vb.width * s), h = Math.round(vb.height * s);
      svg.setAttribute("width", w); svg.setAttribute("height", h);
      svg.style.width = w + "px"; svg.style.height = h + "px"; svg.style.maxWidth = "none";
      fitted++; if (s < 1) scaled++;
    });
    document.body.setAttribute("data-fit", fitted + "/" + scaled);
    document.body.setAttribute("data-mermaid-done", "1");
  })();
</script>
</body></html>`
  };
}

const [mdPath, pdfPath] = process.argv.slice(2);
if (!mdPath || !pdfPath) { console.error("usage: node togaf_epic_pdf.mjs <in.md> <out.pdf> [--html out.html]"); process.exit(2); }
const htmlFlag = process.argv.indexOf("--html");
const htmlPath = htmlFlag > 0 ? process.argv[htmlFlag + 1] : pdfPath.replace(/\.pdf$/i, ".html");

const md = fs.readFileSync(mdPath, "utf8");
const { html, mermaidCount } = mdToHtml(md, path.basename(mdPath));
fs.writeFileSync(htmlPath, html);

// The first browser that actually renders (a staged Edge update returns an empty DOM).
const { path: browser, tried: browsersTried } = findWorkingBrowser();
if (!browser) {
  const error = noBrowserMessage(browsersTried);
  console.error(error);
  console.log(JSON.stringify({ ok: false, printed: false, error, mermaid_blocks: mermaidCount }));
  process.exit(3);
}
const fileUrl = "file:///" + htmlPath.replace(/\\/g, "/");

// 1. VALIDATION: dump the rendered DOM and count real <svg> diagrams.
const dump = spawnSync(browser, [
  "--headless", "--disable-gpu", "--no-sandbox", "--virtual-time-budget=30000",
  "--dump-dom", fileUrl
], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120000 });
const svgCount = (dump.stdout.match(/<svg[^>]*aria-roledescription/g) || []).length;
const errCount = (dump.stdout.match(/aria-roledescription="error"/g) || []).length;
// Name the broken diagrams by index in document order + the source's first
// lines, so a failed gate says WHAT to fix, not only how many. The source is
// read from the HTML we just wrote (the exact text mermaid saw), so the index
// can never drift from a second markdown parse.
const MERMAID_OPEN = '<pre class="mermaid"';
const diagramSources = html
  .split(MERMAID_OPEN)
  .slice(1)
  .map((c) => c.slice(c.indexOf(">") + 1, c.indexOf("</pre>")).trim().split(/\r?\n/));
const svgErrorBlocks = [];
if (errCount) {
  dump.stdout
    .split(MERMAID_OPEN)
    .slice(1)
    .forEach((c, i) => {
      if (c.includes('aria-roledescription="error"'))
        svgErrorBlocks.push({
          index: i,
          source_head: (diagramSources[i] || []).slice(0, 3).map((l) => l.trim()).join(" | ").slice(0, 200)
        });
    });
}
// fit telemetry: "<fitted>/<scaled-down>" — an unfitted diagram is one that can
// still overflow the page box and collide with body text.
const fitMatch = dump.stdout.match(/data-fit="(\d+)\/(\d+)"/);
const fitted = fitMatch ? Number(fitMatch[1]) : 0;
const fitScaled = fitMatch ? Number(fitMatch[2]) : 0;
// Oversized diagrams are the overlap bug: measure any SVG still taller than the box.
const overTall = (dump.stdout.match(/<svg[^>]*height="(\d+)"/g) || [])
  .map((s) => Number((s.match(/height="(\d+)"/) || [])[1]))
  .filter((h) => h > 760).length;

// 2. PRINT to PDF (same virtual-time budget so diagrams are painted).
const print = spawnSync(browser, [
  "--headless", "--disable-gpu", "--no-sandbox", "--virtual-time-budget=30000",
  `--print-to-pdf=${pdfPath}`, "--no-pdf-header-footer", fileUrl
], { encoding: "utf8", timeout: 180000 });

const printed = fs.existsSync(pdfPath) && fs.statSync(pdfPath).size > 10000;
// ok = the GATE verdict, not just "a pdf exists": every mermaid block must
// have rendered as a real, non-error SVG.
// A diagram that overflows the printable box overlaps the body text, so the fit
// pass is part of the gate, not decoration.
// Fence parity: count mermaid blocks the way a correct parser would (a tagged
// fence opens only OUTSIDE a block; only a bare fence closes). If the HTML
// renderer saw fewer, a stray fence flipped parity and diagrams printed as raw
// code; the C0 SAD lost 102 of 387 diagrams this way while svg>=mermaid held.
// Kept inline (not imported) so the bundled runtime copy stays self-contained;
// the same rule lives in scripts/longview/lib/md_fences.mjs (mermaidBlocks).
let mdMermaid = 0;
{
  let open = null;
  for (const line of md.split(/\r?\n/)) {
    const m = /^\s*```\s*([\w-]*)/.exec(line);
    if (!m) continue;
    if (open === null) {
      open = m[1];
      if (m[1] === "mermaid") mdMermaid++;
    } else if (m[1] === "") open = null;
  }
}
const parityOk = mdMermaid === mermaidCount;
const ok = printed && errCount === 0 && svgCount >= mermaidCount && overTall === 0 && parityOk;
const result = {
  ok,
  printed,
  svg_fitted: fitted,
  svg_scaled_down: fitScaled,
  svg_over_tall: overTall,
  pdf: pdfPath,
  // the real size: a gate failure must not read as "no PDF" when one was printed
  pdf_bytes: printed ? fs.statSync(pdfPath).size : 0,
  html: htmlPath,
  mermaid_blocks: mermaidCount,
  svg_rendered: svgCount,
  svg_errors: errCount,
  svg_error_blocks: svgErrorBlocks,
  fence_parity: { ok: parityOk, md_mermaid_blocks: mdMermaid, html_mermaid_blocks: mermaidCount },
  browser: path.basename(browser)
};
console.log(JSON.stringify(result));
process.exit(ok ? 0 : 1);
