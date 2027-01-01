// T-094 (owner, 2027-01-01: "two sad full and short"): the SHORT SAD, for reading. It is built only
// from the finished full SAD, so it cannot hold anything the full one does not, and the public one is
// made from the public full SAD. Pictures, numbers, tables and "what changed" are made by code. The
// model only retells a passage in plain words, and a sentence with a name or number that is not in
// that passage is dropped. What each text was written from is saved for the blind check.
import crypto from "crypto";

export const shortName = (base) => `${base}_SHORT`;
export const sha12 = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 12);

// ---------------------------------------------------------------- reading the full SAD
const TAIL = /^(How to read this document|Quality gates|Bibliography|Appendix)/;
const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
const cells = (l) =>
  l
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());

/**
 * The full SAD as chapters. A written section can hold its own "## " heading, so a chapter starts only
 * where the generator put a chapter index (or at one of its fixed closing chapters).
 */
export function readFullSad(md) {
  const lines = md.split(/\r?\n/);
  const starts = [];
  let fence = false;
  lines.forEach((l, i) => {
    if (/^\s*```/.test(l)) fence = !fence;
    if (fence || !l.startsWith("## ")) return;
    const title = l.slice(3).trim();
    const next = lines.slice(i + 1, i + 8);
    const end = next.findIndex((x) => x.startsWith("## "));
    const index = (end < 0 ? next : next.slice(0, end)).some((x) =>
      x.startsWith("*Chapter index (")
    );
    if (TAIL.test(title) || index) starts.push([i, title]);
  });
  const chapters = starts.map(([at, title], k) => ({
    title,
    lines: lines.slice(at + 1, starts[k + 1]?.[0] ?? lines.length)
  }));
  const gates = (chapters.find((c) => c.title.startsWith("Quality gates"))?.lines || [])
    .filter(isRow)
    .map(cells)
    .slice(2)
    .map((r) => ({ key: r[0], ok: !/BELOW GATE/.test(r[r.length - 1]) }));
  const leaves = new Set(gates.map((g) => g.key.slice(g.key.indexOf("/") + 1)));
  for (const c of chapters) Object.assign(c, readChapter(c.lines, leaves));
  return { head: lines.slice(0, starts[0]?.[0] ?? 0).join("\n"), chapters, gates };
}

function readChapter(lines, leaves) {
  const diagrams = [];
  const tables = [];
  const sections = [];
  let heading = "";
  let section = null;
  let fence = null;
  let table = null;
  for (const l of lines) {
    if (/^\s*```/.test(l)) {
      if (fence) {
        if (fence.mermaid) diagrams.push({ heading, src: fence.src.join("\n") });
        fence = null;
      } else fence = { mermaid: /mermaid/.test(l), src: [] };
      continue;
    }
    if (fence) {
      fence.src.push(l);
      continue;
    }
    if (isRow(l)) {
      if (!table) tables.push((table = { heading, header: cells(l), rows: [] }));
      else if (!cells(l).every((c) => /^:?-{2,}:?$/.test(c))) table.rows.push(cells(l));
    } else table = null;
    const h = /^#{3,4} (.+)/.exec(l) || /^\*\*(.+?)\*\*/.exec(l);
    if (h) heading = h[1].trim();
    const leaf = /^### (.+)/.exec(l)?.[1].trim();
    if (leaf && leaves.has(leaf.slice(0, 40).trim()) && !sections.some((s) => s.title === leaf))
      sections.push((section = { title: leaf, lines: [] }));
    else if (section) section.lines.push(l);
  }
  for (const s of sections) s.text = plain(s.lines.join("\n"));
  // "planned" = the model chose the section names, so a new name there is not a new subject.
  return {
    diagrams,
    tables,
    sections,
    planned: lines.some((l) => l.startsWith("*Chapter index (planned"))
  };
}

/** A passage without evidence labels, its reference list and the diagram captions. */
export const plain = (t) =>
  t
    .replace(/\n\**References:?\**:?[\s\S]*?(?=\n\*\*Diagram|\n#|$)/gi, "\n")
    .replace(/^\*\*Diagram — .*$/gm, "")
    .replace(/\s*\[EV-[A-Z-]+\]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

// ---------------------------------------------------------------- numbers, by code only
const first = (re, t) => {
  const m = re.exec(t);
  return m ? Number(m[1].replace(/,/g, "")) : null;
};
const chapter = (sad, re) => sad.chapters.find((c) => re.test(c.title));
const tableWith = (c, re) => c?.tables.find((t) => re.test(t.header.join("|")));

export function sadNumbers(sad) {
  const how = (chapter(sad, /^How to read/)?.lines || []).join("\n");
  const eras = tableWith(chapter(sad, /^Heritage/), /^Era\|Sessions/i)?.rows || [];
  const states = (chapter(sad, /^Regulatory Control/)?.tables || [])
    .filter((t) => t.header[0] === "control")
    .flatMap((t) => t.rows.map((r) => r[2]));
  const labels = tableWith(chapter(sad, /^Data Lineage/), /^label\|population/i)?.rows || [];
  const assemblies = assemblyRows(sad);
  const sum = (a) => (a.length ? a.reduce((x, y) => x + y, 0) : null);
  return {
    sessions: sum(eras.map((r) => parseInt(r[1], 10)).filter(Number.isFinite)),
    eras: eras.length || null,
    objects: first(/([\d,]+) classified objects/, how),
    components: first(/([\d,]+) components/, how),
    workflows: first(/([\d,]+) workflow contracts/, how),
    containers: first(/([\d,]+) containers/, how),
    systems: assemblies.length || null,
    projects: sum(assemblies.map((r) => r.n)),
    concepts: Number(labels.find((r) => r[0] === "Concept")?.[1]) || null,
    controls: states.length || null,
    controls_met: states.length ? states.filter((s) => s === "MET").length : null,
    executions: first(/([\d,]+) executions in the Execution/, sad.head),
    sections: sad.gates.length || null,
    sections_below_gate: sad.gates.length ? sad.gates.filter((g) => !g.ok).length : null
  };
}
const NAMES = {
  sessions: "work sessions read",
  eras: "eras",
  objects: "code objects",
  components: "code modules",
  workflows: "workflows",
  containers: "code areas",
  systems: "working systems",
  projects: "code projects",
  concepts: "concepts in the graph",
  controls: "rules checked",
  controls_met: "rules met",
  executions: "recorded runs",
  sections: "written sections (full SAD)",
  sections_below_gate: "sections below the quality gate"
};

function assemblyRows(sad) {
  const src = chapter(sad, /^Two Brains/)?.diagrams.find((d) => /organs"\]/.test(d.src))?.src || "";
  return [...src.matchAll(/\["(.+?)<br\/>(\d+) organs"\]/g)].map((m) => ({ name: m[1], n: +m[2] }));
}

/** What changed between two full SADs. Counts and section names only: the model never sees this. */
export function compareSads(prev, cur) {
  if (!prev) return null;
  const a = sadNumbers(prev);
  const b = sadNumbers(cur);
  const numbers = Object.keys(NAMES)
    .filter((k) => a[k] !== null && b[k] !== null)
    .map((k) => ({ key: k, before: a[k], now: b[k] }));
  const chapters = {};
  for (const c of cur.chapters) {
    if (!c.sections.length) continue;
    const old = prev.chapters.find((p) => p.title === c.title);
    const was = new Map((old?.sections || []).map((s) => [s.title, sha12(s.text)]));
    const now = new Set(c.sections.map((s) => s.title));
    chapters[c.title] = {
      planned: c.planned,
      total: c.sections.length,
      new: c.sections.filter((s) => !was.has(s.title)).map((s) => s.title),
      gone: [...was.keys()].filter((t) => !now.has(t)),
      rewritten: c.sections.filter((s) => was.has(s.title) && was.get(s.title) !== sha12(s.text))
        .length,
      same: c.sections.filter((s) => was.get(s.title) === sha12(s.text)).length
    };
  }
  return { numbers, chapters };
}

// ---------------------------------------------------------------- the twelve chapters
const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const keep = (t, cols, n = 12, width = 90) =>
  t && t.rows.length
    ? {
        header: cols.map((c) => c[1]),
        rows: t.rows.slice(0, n).map((r) =>
          cols.map((c) =>
            short(
              (r[c[0]] ?? "").replace(/^\d{4,}$/, (x) => fmt(+x)),
              c[2] || width
            )
          )
        ),
        more: Math.max(0, t.rows.length - n)
      }
    : null;
const diagram = (c, re) => c?.diagrams.find((d) => re.test(d.src))?.src || null;
// A wide flow prints as a strip of tiny boxes; running it down (or across) makes it readable.
const turn = (src, way) => src && src.replace(/^flowchart \w+/, `flowchart ${way}`);
const pie = (title, pairs) =>
  pairs.some(([, n]) => n > 0)
    ? ["pie showData", `  title ${title}`, ...pairs.map(([k, n]) => `  "${k}" : ${n}`)].join("\n")
    : null;

/**
 * Top down, as the owner's layers run: network, organisation, organisms, organs, then how it works and
 * how it is governed. `from` = the full chapters behind it; `parts` = full sections retold one by one.
 */
export const CHAPTERS = [
  {
    title: "The whole estate on one page",
    asks: "Which machines are there, and how does work reach the centre?",
    from: [/^The Estate/],
    parts: [/^Machine — /, /^The capture loop/],
    numbers: ["sessions", "projects", "workflows", "objects"],
    picture: ([c]) => diagram(c, /capture|close-out/i),
    caption:
      "The machine boxes count every session whose origin is known. The number above counts only the sessions this document reads."
  },
  {
    title: "Where it came from: the five eras",
    asks: "How did it grow, from the first session to now?",
    from: [/^Heritage/],
    parts: [/^ERA-\d/],
    numbers: ["eras", "sessions"],
    picture: ([c]) => turn(diagram(c, /ERA1\[/), "TB"),
    table: ([c]) =>
      keep(tableWith(c, /^Era\|Sessions/i), [
        [0, "Era"],
        [1, "Sessions"],
        [5, "Commits / runs / ledger events"]
      ])
  },
  {
    title: "Who decides: people, agents and rules",
    asks: "Who may do what, and who checks whom?",
    from: [/^Two Brains/, /^The V8 Cycle/],
    parts: [
      /^Invariants/,
      /^The ticket board/,
      /^The deterministic CI/,
      /^Champion and challenger/
    ],
    numbers: ["controls", "controls_met"],
    picture: (cs) => turn(diagram(cs[1], /owner/), "TB")
  },
  {
    title: "The working systems",
    asks: "Which systems does the estate consist of?",
    from: [/^Two Brains/],
    parts: [/^FA-\d/],
    numbers: ["systems", "projects"],
    picture: ([c]) => turn(diagram(c, /organs"\]/), "LR"),
    table: (cs, sad) =>
      keep({ rows: assemblyRows(sad).map((r) => [r.name, String(r.n)]) }, [
        [0, "System"],
        [1, "Code projects in it"]
      ])
  },
  {
    title: "What is inside: the code",
    asks: "What are the big building blocks of the software?",
    from: [/^C4 Architecture/, /^Application Architecture/],
    parts: [/^L2 — /, /^L3 — Components of `(runtime|app|server|scripts)`/],
    numbers: ["containers", "components", "objects"],
    picture: (cs) => diagram(cs[1], /^C4Container/) || cs[0]?.diagrams[1]?.src || null,
    table: (cs) =>
      keep(tableWith(cs[1], /^tier\|boundary/i), [
        [0, "Layer"],
        [1, "Screens and doors"],
        [2, "Logic"],
        [3, "Data"],
        [4, "Total"]
      ])
  },
  {
    title: "What you can do with it",
    asks: "What is it used for, and through which door?",
    from: [/^Business Architecture/, /^Use Case/],
    parts: [/^Use case — /],
    limit: 6,
    numbers: ["workflows", "concepts"],
    picture: ([c]) => diagram(c, /operator/)
  },
  {
    title: "How work runs",
    asks: "What happens from start to finish when a job runs?",
    from: [/^Workflow Architecture/, /^Business Architecture/],
    parts: [
      /^LONGVIEW/,
      /^Knowledge Enrichment/,
      /^TOGAF EPIC v7/,
      /^Counterparty Market Risk — Multi/
    ],
    numbers: ["workflows", "executions"],
    picture: (cs) => turn(diagram(cs[1], /code_scan/), "TB"),
    table: ([c]) =>
      keep({ rows: (c?.sections || []).map((s) => [s.title]) }, [[0, "Workflows by name"]], 30)
  },
  {
    title: "Where the data lives",
    asks: "What is stored, and where?",
    from: [/^Data Architecture/, /^Data Lineage/, /^Storage Architecture/],
    parts: [/^Data Sinks/, /^Data Governance/, /^Storage overview/],
    numbers: ["concepts", "objects"],
    picture: ([c]) => diagram(c, /^erDiagram/),
    table: (cs) =>
      keep(tableWith(cs[1], /^label\|population/i), [
        [0, "Kind of thing"],
        [1, "How many"]
      ]),
    table2: (cs) =>
      keep(tableWith(cs[2], /^directory\|purpose/i), [
        [0, "Folder"],
        [1, "What it is for"],
        [2, "Size (MB)"]
      ])
  },
  {
    title: "Machines, models and connections",
    asks: "What runs where, and what does it need?",
    from: [/^Technology Architecture/, /^Deployment Topology/],
    parts: [/^Process and port/, /^Inference deployment/, /^Portability/],
    numbers: [],
    picture: ([c]) => diagram(c, /subgraph/),
    table: (cs) =>
      keep(
        tableWith(cs[1], /^component\|runtime/i),
        [
          [0, "Part"],
          [1, "Runs on", 50],
          [3, "Port"],
          [4, "Data behind it", 50]
        ],
        14
      )
  },
  {
    title: "How we know what happened",
    asks: "Is every run recorded, and can we trace it?",
    from: [/^Implementation Governance/, /^Observability/],
    parts: [
      /^Execution Contract Register/,
      /^Uncontracted execution/,
      /^Flywheel debt/,
      /^Audit \+ AER/
    ],
    numbers: ["executions", "workflows"],
    picture: ([c]) => c?.diagrams[0]?.src || null
  },
  {
    title: "The rules we follow",
    asks: "Which outside rules do we measure against, and where do we fall short?",
    from: [/^Regulatory Control/],
    parts: [/alignment and gaps$/],
    numbers: ["controls", "controls_met"],
    picture: ([c]) => {
      const st = (c?.tables || [])
        .filter((t) => t.header[0] === "control")
        .flatMap((t) => t.rows.map((r) => r[2]));
      const n = (s) => st.filter((x) => x === s).length;
      return pie("Rules checked, by result", [
        ["Met", n("MET")],
        ["Partly met", n("PARTIAL")],
        ["Not met", n("NOT MET")]
      ]);
    },
    table: ([c]) =>
      keep(
        {
          rows: (c?.tables || [])
            .filter((t) => t.header[0] === "control")
            .flatMap((t) => t.rows.filter((r) => r[2] !== "MET"))
        },
        [
          [0, "Rule", 40],
          [2, "Result"],
          [4, "What is missing", 160]
        ],
        14
      )
  },
  {
    title: "Gaps, risks and what comes next",
    asks: "What is not good enough yet?",
    from: [/^Gap Analysis/, /^The V8 Cycle/],
    parts: [
      /^Baseline vs Target/,
      /^Claimed-vs-Observed/,
      /^Risk Register/,
      /^Transition Roadmap/,
      /^Nothing lost/
    ],
    numbers: ["sections", "sections_below_gate"],
    picture: () => null
  }
];

// ---------------------------------------------------------------- plain words, checked
const PASSAGE = 5000;
const flat = (s) =>
  s
    .toLowerCase()
    .replace(/[`*_\\]/g, "")
    .replace(/[‐-―−]/g, "-")
    .replace(/\s+/g, " ");

/** Names and numbers a sentence uses that the passage does not hold. */
export function unsupported(sentence, passage) {
  const have = flat(passage);
  const marks = new Set([
    ...(sentence.match(/`[^`]+`/g) || []),
    ...(sentence.match(/\b[\w-]*\d[\w.,:/-]*/g) || []),
    ...(sentence.match(/\b[\w-]+\.(?:mjs|js|py|json|md|ya?ml|html|pdf|cmd|ps1)\b/g) || []),
    ...(sentence.match(/\b(?:[A-Z]{2,}[\w-]*|[A-Z][a-z]+[A-Z]\w*)\b/g) || [])
  ]);
  return [...marks].filter((m) => {
    const w = flat(m)
      .replace(/[.,:/-]+$/, "")
      .trim();
    if (!w) return false;
    // A number has to match as a whole: 21 is not in 2143.
    const esc = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return !(
      /\d/.test(w) ? new RegExp(`(?<![\\d.,])${esc}(?![\\d]|[.,]\\d)`) : new RegExp(esc)
    ).test(have);
  });
}

const sentences = (t) =>
  t.match(/[^.!?]+(?:[.!?](?!\s|$)[^.!?]*)*[.!?]+["')\]]*(?=\s|$)|[^.!?]+$/g) || [];

/** Keep only sentences whose names and numbers are in the passage. */
export function keepSupported(text, passage) {
  const kept = [];
  const dropped = [];
  for (const s of sentences(text.replace(/\s+/g, " ").trim())
    .map((x) => x.trim())
    .filter(Boolean)) {
    const bad = unsupported(s, passage);
    if (bad.length) dropped.push({ sentence: s, not_in_source: bad });
    else kept.push(s);
  }
  return { text: kept.join(" "), dropped };
}

export const SYSTEM =
  "You retell a technical passage for a smart reader who is new to the subject and has dyslexia. Plain English. Short sentences, one idea each. Use only what the passage says. Never add a fact, a number, a name, a reason or praise. If the passage is thin, write less.";

/** Every text the short SAD needs, with the passage it must come from. */
export function plannedTexts(sad) {
  const out = [];
  CHAPTERS.forEach((spec, i) => {
    const src = spec.from.map((re) => chapter(sad, re));
    const all = src.flatMap((c) => (c?.sections || []).map((s) => ({ ...s, chapter: c.title })));
    const parts = spec.parts.flatMap((re) => all.filter((s) => re.test(s.title) && s.text));
    const used = [...new Map(parts.map((p) => [`${p.chapter}/${p.title}`, p])).values()].slice(
      0,
      spec.limit || 9
    );
    if (!used.length) return;
    const each = Math.floor(PASSAGE / used.length);
    out.push({
      id: `${i + 1}.0`,
      chapter: i + 1,
      kind: "opening",
      from: used.map((p) => `${p.chapter} / ${p.title}`),
      passage: used.map((p) => `${p.title}\n${p.text.slice(0, each)}`).join("\n\n"),
      ask: `Write the opening of a chapter called "${spec.title}". It answers: ${spec.asks}\nWrite two paragraphs separated by one empty line. First paragraph: what it is (60 to 90 words). Second paragraph: why it matters to the owner (40 to 70 words).`
    });
    used.forEach((p, k) =>
      out.push({
        id: `${i + 1}.${k + 1}`,
        chapter: i + 1,
        kind: "part",
        title: p.title,
        from: [`${p.chapter} / ${p.title}`],
        passage: p.text.slice(0, PASSAGE),
        ask: `Retell this passage, called "${p.title}", in one paragraph of 70 to 110 words.`
      })
    );
  });
  return out;
}
export const promptFor = (t) =>
  `PASSAGE\n${t.passage}\n\nTASK\n${t.ask}\nNo heading, no list, no table, no bold. Start with the subject itself, not with "This passage".`;
export const textKey = (t, model) => sha12(`${model}\n${SYSTEM}\n${promptFor(t)}`);

/**
 * Write the planned texts. `ask(system, user)` is the model. A text whose passage, question and model did
 * not change is taken from `saved` (T-094: reuse, never write the same thing twice).
 */
export async function writeTexts(
  planned,
  { ask, model, saved = {}, log = () => {}, save = () => {} }
) {
  const done = {};
  for (const t of planned) {
    const key = textKey(t, model);
    if (saved[t.id]?.key === key && saved[t.id].text) {
      done[t.id] = { ...saved[t.id], reused: true };
      continue;
    }
    let best = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      let raw = "";
      try {
        raw = await ask(SYSTEM, promptFor(t));
      } catch (e) {
        log(`[sad-short] ${t.id} attempt ${attempt + 1} failed: ${e.message}`);
        continue;
      }
      const paras = raw
        .split(/\n\s*\n/)
        .map((p) =>
          p
            .replace(/^#+ .*$/gm, "")
            .replace(/\*\*/g, "")
            .trim()
        )
        .filter(Boolean)
        .map((p) => keepSupported(p, t.passage));
      const got = {
        text: paras
          .map((p) => p.text)
          .filter(Boolean)
          .join("\n\n"),
        dropped: paras.flatMap((p) => p.dropped)
      };
      if (!best || got.dropped.length < best.dropped.length) best = got;
      if (best.text && !best.dropped.length) break;
    }
    if (!best?.text) {
      log(`[sad-short] ${t.id} has no text: nothing supported came back`);
      continue;
    }
    done[t.id] = { key, ...best, from: t.from, passage: t.passage, model };
    save(done);
  }
  return done;
}

// ---------------------------------------------------------------- the document
const mermaid = (src) => `\`\`\`mermaid\n${src}\n\`\`\``;
const md = (t) =>
  [
    `| ${t.header.join(" | ")} |`,
    `|${t.header.map(() => "---").join("|")}|`,
    ...t.rows.map((r) => `| ${r.join(" | ")} |`),
    ...(t.more ? ["", `*${t.more} more in the full SAD.*`] : [])
  ].join("\n");
const fmt = (n) => n.toLocaleString("en-GB");

function numberBox(keys, n) {
  const have = keys.filter((k) => n[k] !== null && n[k] !== undefined);
  if (!have.length) return null;
  return [
    "<!-- numbers -->",
    `| ${have.map((k) => fmt(n[k])).join(" | ")} |`,
    `|${have.map(() => "---").join("|")}|`,
    `| ${have.map((k) => NAMES[k]).join(" | ")} |`
  ].join("\n");
}

function changedList(titles, keys, diff) {
  if (!diff) return "First short edition, so there is nothing to compare with.";
  const bits = diff.numbers
    .filter((x) => keys.includes(x.key) && x.before !== x.now)
    .map((x) => `${NAMES[x.key]}: ${fmt(x.before)} → ${fmt(x.now)}`);
  const list = (a) =>
    `${a.slice(0, 3).join("; ")}${a.length > 3 ? ` and ${a.length - 3} more` : ""}`;
  const c = titles.map((t) => diff.chapters[t]).filter(Boolean);
  const fixed = c.filter((x) => !x.planned);
  const fresh = fixed.flatMap((x) => x.new);
  const gone = fixed.flatMap((x) => x.gone);
  if (fresh.length) bits.push(`New: ${list(fresh)}`);
  if (gone.length) bits.push(`No longer there: ${list(gone)}`);
  const total = c.reduce((n, x) => n + x.total, 0);
  const same = c.reduce((n, x) => n + x.same, 0);
  bits.push(`${same} of ${total} texts in the full SAD are word for word the same`);
  return bits.map((x) => `- ${x}`).join("\n");
}

export function buildShortSad({
  sad,
  prev = null,
  prevName = null,
  texts = {},
  only = null,
  source,
  generated
}) {
  const n = sadNumbers(sad);
  const diff = compareSads(prev, sad);
  const problems = [];
  const out = [
    "# The estate in short — binary16 architecture",
    "",
    `*The short version of the full architecture document (SAD). Made ${generated.slice(0, 10)} from the full SAD \`${source}\`. Everything here is also in the full one.*`,
    "",
    "## Read this first",
    "",
    "Each chapter starts with a picture or a few numbers. Then it says what the thing is, why it matters and what changed. Read only the chapters you need.",
    "",
    numberBox(["sessions", "systems", "projects", "workflows"], n) || "",
    "",
    md({
      header: ["Chapter", "Answers"],
      rows: CHAPTERS.map((c, i) => [`${i + 1}. ${c.title}`, c.asks])
    }),
    "",
    "### What changed since the last edition",
    ""
  ];
  if (diff) {
    const rows = diff.numbers
      .filter((x) => x.before !== x.now)
      .map((x) => [NAMES[x.key], fmt(x.before), fmt(x.now)]);
    out.push(`Compared with ${prevName}.`, "");
    out.push(
      rows.length ? md({ header: ["What", "Before", "Now"], rows }) : "No counted number changed."
    );
  } else out.push("This is the first short edition, so there is nothing to compare with.");
  CHAPTERS.forEach((spec, i) => {
    if (only && !only.includes(i + 1)) return;
    const src = spec.from.map((re) => chapter(sad, re));
    const have = src.filter(Boolean);
    out.push("", `## ${i + 1}. ${spec.title}`, "", `> ${spec.asks}`, "");
    if (!have.length) {
      problems.push(`chapter ${i + 1}: its full chapter is missing`);
      out.push("*The full SAD of this edition has no chapter on this.*");
      return;
    }
    const box = numberBox(spec.numbers, n);
    const pic = spec.picture(src, sad);
    if (!box && !pic) problems.push(`chapter ${i + 1}: no picture and no numbers`);
    if (box) out.push(box, "");
    if (pic) out.push(mermaid(pic), "", ...(spec.caption ? [`*${spec.caption}*`, ""] : []));
    const paras = (texts[`${i + 1}.0`]?.text || "").split("\n\n").filter(Boolean);
    if (!paras.length) problems.push(`chapter ${i + 1}: no opening text`);
    if (paras[0]) out.push("### What it is", "", paras[0], "");
    if (paras.length > 1) out.push("### Why it matters", "", paras.slice(1).join("\n\n"), "");
    out.push(
      "### What changed",
      "",
      changedList(
        have.map((c) => c.title),
        spec.numbers,
        diff
      ),
      ""
    );
    for (const f of [spec.table, spec.table2]) {
      const t = f && f(src, sad);
      if (t) out.push(md(t), "");
    }
    for (const t of plannedTexts(sad).filter((x) => x.chapter === i + 1 && x.kind === "part"))
      if (texts[t.id]?.text) out.push(`### ${t.title}`, "", texts[t.id].text, "");
    out.push(`*More in the full SAD: ${have.map((c) => c.title).join("; ")}.*`);
  });
  out.push(
    "",
    "## How this was made",
    "",
    '- Code made every picture, number, table and "what changed" line from the full SAD.',
    "- A local model retold the texts in plain words, each from one passage of the full SAD.",
    "- A sentence with a name or number that is not in its passage was removed.",
    `- Removed this time: ${Object.values(texts).reduce((a, t) => a + (t.dropped?.length || 0), 0)} sentences.`,
    ""
  );
  return { md: out.join("\n").replace(/\n{3,}/g, "\n\n"), problems, numbers: n };
}
