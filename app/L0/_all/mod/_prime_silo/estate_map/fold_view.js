// Estate Map — everything the panel decides, as pure functions over the fold (S4).
// Plan: architecture/SOLUTION-estate-map.md §5 · Contract: delivery/tasks/S4.md · Data: S3's
// GET /api/estate/map and /api/estate/map/:machine, and nothing else.
//
// This file has no DOM in it on purpose. Every judgement the panel makes — what is stale, what
// drifted, how big a rectangle is — is a function the gate can run without a browser, because the
// judgements are the part that can be wrong in a way nobody notices. The view is then only markup.
//
// THE RULE THIS PANEL INHERITS, from §7 and from the Release panel before it: **absence of data is
// never drawn as absence of things.** A node that stopped pushing is stale since a time, with
// everything it last said still on screen. A node that pushed no applications reads "not pushed",
// not an empty list. A hub that cannot be reached says so, and does not render an empty estate.

// --- time ----------------------------------------------------------------------------------------

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// "4 minutes", "3 hours", "2 days" — coarse on purpose. A map is minutes old at best, and a
// second-by-second age would imply this page is live when it is a fold of pushes.
export function ageLabel(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "unknown";
  if (ms < MINUTE) return "moments";
  const [n, unit] =
    ms < HOUR
      ? [Math.floor(ms / MINUTE), "minute"]
      : ms < DAY
        ? [Math.floor(ms / HOUR), "hour"]
        : [Math.floor(ms / DAY), "day"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

const bytes = (n) => {
  if (!Number.isFinite(n) || n < 0) return "—";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
};
export { bytes as byteLabel };

// --- machines -------------------------------------------------------------------------------------

// One card per machine the hub has ever heard from. A stale machine is NEVER dropped and never
// blanked: it carries its last volumes, its last counts, and the time it went quiet.
export function machineCards(fold = {}, { now = Date.now() } = {}) {
  return Object.entries(fold.machines ?? {})
    .map(([machine, m]) => {
      const ageMs = Number.isFinite(m.ageMs) ? m.ageMs : now - (Date.parse(m.at ?? "") || 0);
      const volumes = Object.entries(m.volumes ?? {}).map(([volume, v]) => ({
        volume,
        collector: v.collector ?? null,
        status: v.status ?? "unknown",
        rows: v.rows ?? 0,
        errorCode: v.error_code ?? null,
        // a volume the latest sweep did not cover keeps its own, older, timestamp
        at: v.at ?? m.at ?? null,
        ageMs: now - (Date.parse(v.at ?? m.at ?? "") || 0)
      }));
      return {
        machine,
        stale: m.stale === true,
        since: m.since ?? null,
        at: m.at ?? null,
        ageMs,
        ageLabel: ageLabel(ageMs),
        sweepId: m.sweep_id ?? null,
        snapshot: m.snapshot ?? null,
        counts: m.counts ?? {},
        // what the node DID NOT publish, which is a fact about the map and not about the machine
        withheld: withheldCount(m),
        volumes: volumes.sort((a, b) => a.volume.localeCompare(b.volume)),
        // an errored collector is the loudest thing on the card: it means this machine's map is
        // incomplete and says which volume
        errored: volumes.filter((v) => v.status !== "ok")
      };
    })
    .sort((a, b) => Number(a.stale) - Number(b.stale) || a.machine.localeCompare(b.machine));
}

const withheldCount = (m) => Math.max(0, (m.counts?.files ?? 0) - (m.counts?.listed_files ?? 0));

// --- the treemap ----------------------------------------------------------------------------------

// Squarified treemap (Bruls, Huizing, van Wijk). The contract's Scenario is about accounting, not
// aesthetics: the rectangles must be PROPORTIONAL to the values and must tile the box exactly. The
// squarifying is only so the result can be read; the invariant is that areas sum to the box.
//
// Zero and negative values are dropped rather than drawn at zero width, because a rectangle nobody
// can see is indistinguishable from one that is not there, and the legend would still count it.
export function treemap(items = [], box = { x: 0, y: 0, w: 1, h: 1 }) {
  const values = items
    .map((it) => ({ ...it, value: Number(it.value) }))
    .filter((it) => Number.isFinite(it.value) && it.value > 0)
    .sort((a, b) => b.value - a.value);
  const total = values.reduce((s, it) => s + it.value, 0);
  if (!values.length || total <= 0 || box.w <= 0 || box.h <= 0) return [];

  const area = (box.w * box.h) / total; // square units per unit of value
  const out = [];
  let rect = { ...box };
  let row = [];

  const rowMin = () => Math.min(...row.map((r) => r.value));
  const rowMax = () => Math.max(...row.map((r) => r.value));
  const rowSum = () => row.reduce((s, r) => s + r.value, 0);
  const shortest = () => Math.min(rect.w, rect.h);

  // the worst aspect ratio in the row if `next` joined it
  const worst = (sum, side) => {
    const s = sum * area;
    return Math.max(
      (side * side * rowMax() * area) / (s * s),
      (s * s) / (side * side * rowMin() * area)
    );
  };

  const flush = () => {
    const side = shortest();
    const thickness = (rowSum() * area) / side;
    let offset = 0;
    for (const r of row) {
      const length = (r.value * area) / thickness;
      out.push(
        rect.w === side
          ? { ...r, x: rect.x + offset, y: rect.y, w: length, h: thickness }
          : { ...r, x: rect.x, y: rect.y + offset, w: thickness, h: length }
      );
      offset += length;
    }
    if (rect.w === side)
      rect = { x: rect.x, y: rect.y + thickness, w: rect.w, h: rect.h - thickness };
    else rect = { x: rect.x + thickness, y: rect.y, w: rect.w - thickness, h: rect.h };
    row = [];
  };

  for (const item of values) {
    const side = shortest();
    if (!row.length) {
      row.push(item);
      continue;
    }
    if (worst(rowSum(), side) >= worst(rowSum() + item.value, side)) row.push(item);
    else {
      flush();
      row.push(item);
    }
  }
  if (row.length) flush();
  return out;
}

// What the panel puts into the treemap, and — the part that matters — what it refuses to draw.
//
// THE WIRE CANNOT SIZE A VOLUME. The first version of this panel drew one anyway: it split a
// machine's reported bytes across its volumes by the share of FILES each held, and on a fold whose
// C: was small and busy and whose F: was large and sparse it drew them the wrong way round — the
// owner would have read a 900 GB block labelled C:. That is the panel inventing a number the nodes
// never sent, which is worse than showing nothing.
//
// What the fold actually carries, read out of S0 and S3 rather than assumed:
//   - counts.bytes — every file's bytes, PER MACHINE. Authoritative, and the only byte figure that
//     is.
//   - collectors[].rows, folded into volumes[].rows — files PER VOLUME, and no bytes at all:
//     buildMapPayload puts name/kind/volume/status/rows on the wire and stops there.
//   - totals[] — items and bytes per volume and category for the files the node did NOT list, which
//     is the withheld part only (S0: a non-public file "adds only to totals"). Listed files' bytes
//     stay on the node. So totals is a FLOOR under a volume's bytes, never its size.
// So there are two units in one picture, and the panel says which is which: MACHINES are sized by
// bytes, which is real, and the volumes inside a machine are sized by FILE COUNT, which is also
// real. No rectangle is labelled with a byte figure the node did not send, and a volume's
// known-withheld bytes are shown as the floor they are.
//
// The plan's §5 treemap (machine → volume → category, by bytes) is NOT deliverable from this wire.
// That is a gap in S0/S3's payload — the node knows its per-volume bytes at sweep time and does not
// send them — and not something this panel can estimate its way out of.
export function storageView(fold = {}, { now = Date.now() } = {}) {
  const machines = [];
  const unaccounted = [];
  for (const [machine, m] of Object.entries(fold.machines ?? {})) {
    // A node can send a byte count that is not a number, or is negative, or nothing at all. Coercing
    // it makes the problem vanish — Number(null) is 0, and a node that said nothing then reads as a
    // node that said zero — while carrying it makes "reported" a figure that cannot be reconciled.
    // So only an actual, finite, non-negative number counts, and anything else is NAMED.
    const raw = m.counts?.bytes;
    const readable = typeof raw === "number" && Number.isFinite(raw) && raw >= 0;
    const reported = readable ? raw : 0;
    const withheld = byVolume(m.totals);
    const volumes = Object.entries(m.volumes ?? {}).map(([volume, v]) => ({
      key: `${machine}:${volume}`,
      machine,
      volume,
      files: Number(v.rows) || 0,
      status: v.status ?? "unknown",
      // An errored volume carries its code here too. The storage tab was the one place a
      // WALK_INCOMPLETE vanished, and an incomplete volume is precisely the one whose size is a lie
      // by omission.
      errorCode: v.error_code ?? null,
      withheldBytes: withheld.get(volume)?.bytes ?? 0,
      categories: withheld.get(volume)?.categories ?? [],
      stale: m.stale === true
    }));
    for (const v of volumes)
      if (v.files <= 0) unaccounted.push({ ...v, why: "the node listed no files on this volume" });
    const drawable = volumes.filter((v) => v.files > 0);
    if (!readable)
      unaccounted.push({
        key: `${machine}:!bytes`,
        machine,
        volume: "",
        files: 0,
        status: "unknown",
        errorCode: null,
        withheldBytes: 0,
        categories: [],
        stale: m.stale === true,
        why: `this node reported ${JSON.stringify(m.counts?.bytes)} bytes, which the map cannot read`
      });
    if (!drawable.length && reported > 0)
      unaccounted.push({
        key: `${machine}:`,
        machine,
        volume: "",
        files: 0,
        status: "unknown",
        errorCode: null,
        withheldBytes: 0,
        categories: [],
        stale: m.stale === true,
        why: "this node reported bytes and no volume to put them on"
      });
    machines.push({
      key: machine,
      machine,
      value: reported,
      files: volumes.reduce((s, v) => s + v.files, 0),
      stale: m.stale === true,
      ageMs: Number.isFinite(m.ageMs) ? m.ageMs : now - (Date.parse(m.at ?? "") || 0),
      withheldBytes: volumes.reduce((s, v) => s + v.withheldBytes, 0),
      volumes: drawable.sort((a, b) => b.files - a.files)
    });
  }
  machines.sort((a, b) => b.value - a.value || a.machine.localeCompare(b.machine));
  // THE RECONCILIATION THE TAB HAS TO SURVIVE: every byte the nodes reported is either inside a
  // machine rectangle or named in `unaccounted`, and the figures are on screen so the owner can
  // check the subtraction. A machine's 2 TB went missing from this tab before with no total to
  // check it against.
  return {
    machines,
    unaccounted: unaccounted.sort((a, b) => a.key.localeCompare(b.key)),
    // Only what the fold says. Everything the PICTURE says is reconcile()'s, below, because this
    // function has never seen the box and cannot know which blocks the layout could draw.
    bytes: { reported: machines.reduce((s, x) => s + x.value, 0) },
    withheldBytes: machines.reduce((s, x) => s + x.withheldBytes, 0)
  };
}

// totals[] folded per volume: the bytes and categories a node declared it was NOT listing. Rows
// with no volume (an apps collector has none) are kept under "" rather than dropped, because a
// category with bytes behind it is evidence wherever it sits.
function byVolume(totals = []) {
  const out = new Map();
  for (const t of totals ?? []) {
    const volume = String(t?.volume ?? "");
    const held = out.get(volume) ?? { bytes: 0, items: 0, categories: [] };
    held.bytes += Number(t?.bytes) || 0;
    held.items += Number(t?.items) || 0;
    if (t?.category)
      held.categories.push({
        category: String(t.category),
        items: Number(t.items) || 0,
        bytes: Number(t.bytes) || 0
      });
    held.categories.sort((a, b) => b.bytes - a.bytes || a.category.localeCompare(b.category));
    out.set(volume, held);
  }
  return out;
}

// Two levels, laid out with the same squarifier: machines by bytes, and inside each machine its
// volumes by file count. The nesting is the plan's shape; the units differ and the view labels them.
//
// A rectangle under a pixel is not visible, and counting it in the legend while the map does not
// show it is the same lie in a smaller place — so it is marked tooSmall and listed instead.
// THE LINE UNDER THE MAP IS DERIVED FROM THE MAP. It used to be derived from the fold, which meant
// it described a picture that had not been laid out yet: on two machines at a 1000:1 byte ratio the
// smaller block falls under a pixel, the view refuses to draw it, and the line still counted it as
// drawn. On a fifty-node fold that was one rectangle on screen above a line claiming every byte was
// drawn, with 98 "too small to draw" entries printed directly beneath it.
//
// So the only figure that comes from the fold is what the nodes REPORTED. Everything else is counted
// off the rectangles that exist: drawn, too small to see, drawn-but-unsplit, and whatever is left.
export function reconcile(view, rects = []) {
  const reported = (view?.machines ?? []).reduce((s, m) => s + (Number(m.value) || 0), 0);
  const blocks = rects.filter((r) => r.level === "machine");
  const sum = (list) => list.reduce((s, r) => s + (Number(r.value) || 0), 0);
  const visible = blocks.filter((r) => !r.tooSmall);
  const drawn = sum(visible);
  const tooSmall = sum(blocks.filter((r) => r.tooSmall));
  const unsplit = sum(visible.filter((r) => !(r.volumes ?? []).length));
  return {
    reported,
    drawn,
    tooSmall,
    unsplit,
    // bytes that reached neither the picture nor the too-small list: the residue the owner is owed
    // an explanation for, and the reason this is a subtraction rather than a total
    missing: Math.max(0, reported - drawn - tooSmall)
  };
}

export function storageRects(view, box) {
  const rects = [];
  for (const m of treemap(view?.machines ?? [], box)) {
    // A machine block too small to see is counted in the total like any other and shows nothing —
    // the same lie as an invisible volume, one level up, and worth more bytes.
    if (m.w < 1 || m.h < 1) {
      rects.push({ ...m, level: "machine", tooSmall: true });
      for (const v of m.volumes ?? []) rects.push({ ...v, level: "volume", tooSmall: true });
      continue;
    }
    rects.push({ ...m, level: "machine" });
    // The machine's own header — its name AND the bytes it reported — has to stay readable, so the
    // volumes are inset below it rather than over it. Drawn over, the one authoritative byte figure
    // on this tab was the one thing you could not read.
    const pad = Math.min(28, Math.floor(m.h / 3));
    const inner = {
      x: m.x + 1,
      y: m.y + pad,
      w: Math.max(0, m.w - 2),
      h: Math.max(0, m.h - pad - 1)
    };
    if (inner.w <= 0 || inner.h <= 0) {
      for (const v of m.volumes ?? []) rects.push({ ...v, level: "volume", tooSmall: true });
      continue;
    }
    for (const v of treemap(
      (m.volumes ?? []).map((v) => ({ ...v, value: v.files })),
      inner
    ))
      rects.push({ ...v, level: "volume", ...(v.w >= 1 && v.h >= 1 ? {} : { tooSmall: true }) });
  }
  return rects;
}

// --- media ----------------------------------------------------------------------------------------

// The Goal names media roots. The wire carries counts.media / counts.listed_media per machine and
// totals rows of kind "media" per volume and category, so what can honestly be shown is how much
// media each node found, how much of it it published, and the categories behind what it withheld.
// Per-root listings are S5's. A node that has not swept media reads "not swept", never zero — the
// same rule the applications tab follows for a node that pushed no list.
export function mediaView(fold = {}) {
  const machines = Object.entries(fold.machines ?? {}).map(([machine, m]) => {
    const found = Number(m.counts?.media) || 0;
    const listed = Number(m.counts?.listed_media) || 0;
    const rows = (m.totals ?? []).filter((t) => t?.kind === "media");
    return {
      machine,
      stale: m.stale === true,
      swept: found > 0 || rows.length > 0,
      found,
      listed,
      withheld: Math.max(0, found - listed),
      withheldBytes: rows.reduce((s, t) => s + (Number(t.bytes) || 0), 0),
      categories: rows
        .map((t) => ({
          category: String(t.category ?? "—"),
          items: Number(t.items) || 0,
          bytes: Number(t.bytes) || 0
        }))
        .sort((a, b) => b.bytes - a.bytes || a.category.localeCompare(b.category))
    };
  });
  return {
    machines: machines.sort((a, b) => b.found - a.found || a.machine.localeCompare(b.machine)),
    swept: machines.filter((x) => x.swept).map((x) => x.machine),
    notSwept: machines.filter((x) => !x.swept).map((x) => x.machine)
  };
}

// --- applications ---------------------------------------------------------------------------------

// One row per product, one column per machine. A machine that pushed no applications is NOT an
// empty cell: it is "not pushed", because an empty cell reads as "this machine does not have it"
// and that is a claim the map cannot make. S3 pushes counts only; S14 is the contract that puts
// names on the wire, and until it lands every machine reads not-pushed here.
export function applicationMatrix(fold = {}, { only = null } = {}) {
  const machines = Object.keys(fold.machines ?? {}).sort();
  const pushed = machines.filter((m) => Array.isArray(fold.machines[m]?.apps));
  const notPushed = machines.filter((m) => !pushed.includes(m));

  const products = new Map();
  for (const machine of pushed) {
    for (const app of fold.machines[machine].apps) {
      const name = String(app?.name ?? "").trim();
      if (!name) continue;
      const key = normalizeProduct(name, app.version);
      if (only && !only.test(name)) continue;
      const row = products.get(key) ?? { product: name, byMachine: {}, sources: new Set() };
      // the shortest spelling is the product's own, without a source's decoration
      if (name.length < row.product.length) row.product = name;
      const versions = row.byMachine[machine] ?? [];
      if (!versions.includes(app.version)) versions.push(app.version);
      row.byMachine[machine] = versions;
      if (app.source) row.sources.add(app.source);
      products.set(key, row);
    }
  }

  const rows = [...products.values()]
    .map((r) => {
      const held = Object.entries(r.byMachine);
      const all = new Set(held.flatMap(([, vs]) => vs));
      return {
        product: r.product,
        sources: [...r.sources].sort(),
        byMachine: Object.fromEntries(held.map(([m, vs]) => [m, vs.sort()])),
        missingFrom: pushed.filter((m) => !r.byMachine[m]),
        drifted: held.length > 1 && all.size > 1,
        versions: [...all].sort()
      };
    })
    .sort((a, b) => Number(b.drifted) - Number(a.drifted) || a.product.localeCompare(b.product));

  // WHICH OF THESE COLUMNS IS A QUIET NODE. A stale machine's version is its LAST KNOWN version, and
  // drawn identically to a live one it turns "these two disagree" into a claim the fold cannot make:
  // the disagreement may have been resolved days ago and the node simply stopped saying so.
  const stale = Object.fromEntries(machines.map((m) => [m, fold.machines[m]?.stale === true]));
  return { machines, pushed, notPushed, rows, stale };
}

// "Prime-Silo 1.24.5" from the registry is "Prime-Silo" in winget — the same fold S2's reconcile
// does, and deliberately the SAME RULE: a trailing version is stripped only when it is THIS row's
// version. Stripping any version-shaped tail would turn "7-Zip 24.09" at version 24.08 into
// "7-Zip", and S2 killed a mutation that did exactly that. A product name that happens to end in
// a number is a product name.
export function normalizeProduct(name, version) {
  // decoration first, then the version: "Prime-Silo 1.24.5 (x64)" hides its version behind the
  // bitness suffix, and stripping in the other order leaves the version stranded on the name
  let n = String(name ?? "")
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/\s*\[[^\]]+\]$/u, "")
    .replace(/\s*\((?:64|32)-bit\)$/iu, "")
    .replace(/\s*\((?:x64|x86|user|machine)\)$/iu, "")
    .trim();
  const v = String(version ?? "").trim();
  if (v !== "" && n.toLowerCase().endsWith(` ${v.toLowerCase()}`)) n = n.slice(0, -v.length - 1);
  return n.trim().toLowerCase();
}

// The products two or more machines hold at different versions — the question this panel exists to
// answer without a report script.
export function versionDrift(matrix) {
  return (matrix?.rows ?? []).filter((r) => r.drifted);
}

// --- the producer (S17) ---------------------------------------------------------------------------

// What the Sweep control can honestly offer, from GET /api/estate/sweep. A hub that cannot sweep
// says WHY in words the owner can act on, rather than showing a button that would fail or hiding the
// control and leaving them to wonder where it went. A sweep the hub refused is reported as refused,
// never as a map the owner should expect to see.
export function sweepView(s, { now = Date.now() } = {}) {
  const since = (iso) => `${ageLabel(now - (Date.parse(iso ?? "") || NaN))} ago`;
  const last = !s?.last
    ? null
    : s.last.ok
      ? `Last sweep of ${s.last.volumes.join(", ")} finished ${since(s.last.at)}: ${Number(s.last.files).toLocaleString()} files`
      : `Last sweep of ${s.last.volumes.join(", ")} did not reach the map: ${s.last.reason}`;
  // a root the map could never carry is named with its reason, not offered as a button
  const unusable = (s?.unusable ?? []).map((u) => `${u.root} cannot be swept: ${u.reason}`);
  const off = (why) => ({
    can: false,
    why,
    machine: s?.machine ?? null,
    roots: [],
    unusable,
    running: null,
    last
  });
  if (!s || typeof s !== "object")
    return off("The hub did not say whether this machine can sweep.");
  if (s.error) return off(`This machine cannot sweep: ${s.error}.`);
  if (s.policy !== true)
    return off(
      "Sweeping is off: there is no quarantine policy at coordination/estate/quarantine.json, so " +
        "the hub would refuse the map a sweep produced."
    );
  if (!(s.roots ?? []).length) return off("This machine offers no volume the map can carry.");
  return {
    can: !s.running,
    why: null,
    machine: s.machine ?? null,
    roots: s.roots,
    unusable,
    running: s.running
      ? `Sweeping ${s.running.volumes.join(", ")} — started ${since(s.running.since)}`
      : null,
    last
  };
}

// --- backups (S20) --------------------------------------------------------------------------------

// One row per root this machine offers, against the target (F:): its last comparison in words, the
// folders that hold what is only on that root, and where to download the list. Nothing is called a
// copy unless a full hash said so, a root never compared says so, and a failed one says why.
export function compareView(s, { now = Date.now() } = {}) {
  const ago = (iso) => `${ageLabel(now - (Date.parse(iso ?? "") || NaN))} ago`;
  const n = (x) => (Number(x) || 0).toLocaleString();
  const off = (why) => ({ can: false, why, to: s?.to ?? null, drives: [], running: null });
  if (!s || typeof s !== "object")
    return off("The hub did not say whether this machine can compare.");
  if (s.error) return off(`This machine cannot compare: ${s.error}.`);
  if (s.policy !== true)
    return off(
      "Comparing is off: there is no quarantine policy, so private files could be listed."
    );
  if (!s.to) return off("There is no F: on this machine to compare against.");
  const line = (drive, r) => {
    if (!r) return "Not compared yet.";
    if (!r.ok) return `The last comparison failed: ${r.reason}`;
    const priv = r.privateCounted.files
      ? `, ${n(r.privateCounted.files)} of them private and not listed`
      : "";
    const unsure = r.unconfirmed.files ? ` ${n(r.unconfirmed.files)} unconfirmed.` : "";
    const unread = r.unreadable.files ? ` ${n(r.unreadable.files)} could not be read.` : "";
    const against = r.catalogueAt
      ? ` Against the catalogue of ${s.to} from ${ago(r.catalogueAt)}.`
      : "";
    // U1: a user root is named, and its result reads as the owner asked: in Downloads, not on F:
    const role = s.labels?.[drive];
    const only = role ? `In ${nameOf(role, drive)}, not on ${s.to}:` : `Only on ${drive}:`;
    return (
      `Compared ${ago(r.at)}: ${n(r.drive.files)} files, ${bytes(r.drive.bytes)}. ` +
      `${only} ${n(r.onlyHere.files)} files, ${bytes(r.onlyHere.bytes)}${priv}. ` +
      `Already on ${s.to}, by full hash: ${n(r.onTarget.files)}.${unsure}${unread}${against}`
    );
  };
  const drives = Object.entries(s.results ?? {}).map(([drive, r]) => ({
    drive,
    name: nameOf(s.labels?.[drive], drive),
    line: line(drive, r),
    folders: r?.ok
      ? r.folders.map((f) => ({
          folder: f.folder,
          line: `${n(f.files)} files · ${bytes(f.bytes)}`
        }))
      : [],
    csv:
      r?.ok && r.listed
        ? `/api/estate/compare.csv?from=${encodeURIComponent(drive)}&to=${encodeURIComponent(s.to)}`
        : null
  }));
  const r = s.running;
  return {
    can: !r && drives.length > 0,
    why: drives.length
      ? null
      : `Plug in a backup drive: it will appear here, to compare with ${s.to}.`,
    to: s.to,
    drives,
    running: r
      ? `Comparing ${r.from} with ${r.to}: ${r.phase}${r.total ? ` (${n(r.done)} of ${n(r.total)})` : ""}, started ${ago(r.since)}`
      : null
  };
}

// --- library (S21) --------------------------------------------------------------------------------

// F:'s catalogue in words: the last pass, the one running (with a Stop), what kinds of file it holds,
// and its duplicates. A stopped pass says that Catalogue resumes it; a private copy is counted only.
// U1: a user root is named by what it is, never by its path
const ROLE = {
  downloads: "Downloads",
  onedrive: "OneDrive",
  documents: "Documents",
  desktop: "Desktop",
  pictures: "Pictures",
  music: "Music",
  videos: "Videos",
  added: "Added folder"
};
const nameOf = (role, root) => (role ? (ROLE[role] ?? role) : root);

export function libraryView(s, { now = Date.now() } = {}) {
  const ago = (iso) => `${ageLabel(now - (Date.parse(iso ?? "") || NaN))} ago`;
  const n = (x) => (Number(x) || 0).toLocaleString();
  const off = (why) => ({
    can: false,
    why,
    root: null,
    line: null,
    running: null,
    kinds: [],
    dups: null,
    top: [],
    csv: null,
    shelf: [],
    all: false,
    queue: null
  });
  if (!s || typeof s !== "object")
    return off("The hub did not say whether this machine can catalogue.");
  if (s.error) return off(`This machine cannot catalogue: ${s.error}.`);
  if (s.policy !== true)
    return off(
      "Cataloguing is off: there is no quarantine policy, so private files could be listed."
    );
  // U1: EVERY ROOT THIS MACHINE OFFERS, in the owner's order: Downloads first, OneDrive holding its
  // sections, then the data drives. Each says where it stands; one press catalogues them all.
  const q = s.queue ?? null;
  const named = (root) => {
    const e = (s.offered ?? []).find((x) => x.root === root);
    return e ? nameOf(e.role, root) : root;
  };
  const shelf = (s.offered ?? []).map((e) => {
    const c = s.catalogues?.[e.root] ?? null;
    const p = c?.last;
    const skipped = q?.done?.find((d) => d.root === e.root && d.why);
    const state =
      s.running?.root === e.root
        ? "Cataloguing now."
        : q?.waiting?.includes(e.root)
          ? "Waiting in the queue."
          : skipped
            ? `Skipped: ${skipped.why}.`
            : "";
    const at = !c
      ? "Never catalogued."
      : p?.finished_at
        ? `Catalogued ${ago(p.finished_at)}: ${n(c.files)} files, ${bytes(c.bytes)}.`
        : `Not finished after ${n(p?.seen)} files.`;
    const cloud = p?.online_only
      ? ` ${n(p.online_only)} files are only in OneDrive's cloud: listed, never opened.`
      : "";
    return {
      root: e.root,
      name: nameOf(e.role, e.root),
      sections: (e.sections ?? []).map((x) => nameOf(x, x)),
      line: `${state ? `${state} ` : ""}${at}${cloud}`
    };
  });
  const more = {
    shelf,
    all: !s.running && (!q || q.finished) && shelf.length > 0,
    queue: !q
      ? null
      : q.finished
        ? `Catalogue my data finished: ${n(q.done.filter((d) => !d.why).length)} catalogued, ${n(q.done.filter((d) => d.why).length)} skipped.`
        : `Catalogue my data: ${n(q.done.length)} done, ${n(q.waiting.length)} waiting.`
  };
  if (!(s.roots ?? []).includes("F:"))
    return {
      ...off(shelf.length ? null : "There is no F: on this machine to catalogue."),
      ...more,
      can: !s.running
    };
  const c = s.catalogues?.["F:"] ?? null;
  const p = c?.last;
  const failed =
    s.last?.root === "F:" && s.last.failed ? ` The last pass failed: ${s.last.failed}` : "";
  // S23: how the last pass found its files, and when the next one is due - or that none will come
  const listed = !p?.finished_at
    ? ""
    : p.listed_by === "everything"
      ? " Listed by Everything."
      : ` Walked the drive${p.walk_reason ? `: ${p.walk_reason}` : ""}.`;
  const hours = Number(s.rescanHours) || 0;
  const dueAt = p?.finished_at ? Date.parse(p.finished_at) + hours * 3_600_000 : NaN;
  const schedule = !c
    ? ""
    : hours <= 0
      ? " Rescans are off (ESTATE_LIBRARY_RESCAN_HOURS=0)."
      : Number.isFinite(dueAt) && dueAt > now
        ? ` Next rescan in ${ageLabel(dueAt - now)}.`
        : " A rescan is due now.";
  const line =
    (!c
      ? "Never catalogued."
      : p?.finished_at
        ? `Catalogued ${ago(p.finished_at)}: ${n(c.files)} files, ${bytes(c.bytes)}.` +
          (p.unreadable_dirs
            ? ` ${n(p.unreadable_dirs)} folders could not be read, so their files were kept as they were.`
            : "") +
          listed
        : `${p?.stopped_at ? `Stopped ${ago(p.stopped_at)}` : "Not finished"} after ${n(p?.seen)} files: ` +
          `Catalogue again resumes where it stopped.${c.finishedAt ? ` Last finished ${ago(c.finishedAt)}.` : ""}`) +
    schedule +
    failed;
  const r = s.running;
  const eta =
    r?.estimate && r.rate > 0
      ? `, about ${ageLabel(((r.estimate - r.seen) / r.rate) * 1000)} left`
      : ", no estimate until a pass has finished";
  const d = c?.duplicates;
  return {
    ...more,
    can: !r,
    why: null,
    root: "F:",
    line,
    running: r
      ? `Cataloguing ${named(r.root)}${r.started_by === "schedule" ? " (started by the schedule)" : ""}: ${n(r.seen)} files read, ${n(r.hashed)} hashed (${bytes(r.bytes_hashed)}), ` +
        `${Math.round(r.rate || 0)} files/s${eta}. Started ${ago(r.since)}.`
      : null,
    kinds: (c?.kinds ?? []).map((k) => ({
      kind: k.kind,
      line: `${n(k.files)} files · ${bytes(k.bytes)}`
    })),
    // The hub works the duplicates out off its own thread after each pass (claude-s21-verifier: 90 s on
    // the real F:); until then it says so, beside the last answer if it has one under the same rules.
    dups:
      (d
        ? `${n(d.sets)} sets of duplicates, ${bytes(d.wasted)} that one copy each would free` +
          `${d.private ? `, ${n(d.private)} private copies counted and not listed` : ""}` +
          `${c.finishedAt ? "" : " (of the files catalogued so far)"}.`
        : "") +
        (c?.computing ? `${d ? " " : ""}Working out the duplicates of the latest pass…` : "") ||
      null,
    top: (d?.top ?? []).map((t) => ({
      key: t.sha256,
      title: `${n(t.copies)} copies · ${bytes(t.size)} each`,
      paths: t.paths
    })),
    csv: d?.sets && !c.computing ? "/api/estate/library.csv?root=F%3A" : null
  };
}

// --- U6: what is only outside F: ------------------------------------------------------------------

// One line per source, in the owner's order: what to copy onto F:, what is already there, and what
// cannot be told (cloud-only files are never called "on F:"). Counts only; the list is a download.
export function soleView(s, { now = Date.now() } = {}) {
  const n = (x) => (Number(x) || 0).toLocaleString();
  const ago = (iso) => `${ageLabel(now - (Date.parse(iso ?? "") || NaN))} ago`;
  if (!s || typeof s !== "object" || s.error)
    return { why: s?.error ? `Cannot tell: ${s.error}.` : null, rows: [], computing: false };
  if (s.why) return { why: `${s.why}.`, rows: [], computing: false };
  const rows = (s.sources ?? []).map((x) => {
    const name = `${nameOf(x.role, x.root)}${x.attached ? "" : " (away)"}`;
    if (x.why)
      return { key: x.id, name, line: `${x.why[0].toUpperCase()}${x.why.slice(1)}.`, csv: null };
    if (x.computing && !x.last)
      return { key: x.id, name, line: "Working out what is only here…", csv: null };
    const c = x.computing ? x.last : x;
    // the owner's choice (2026-11-15): the headline counts each content once; repeats are said apart
    const repeats = c.to_copy.repeat_bytes ? ` (+${bytes(c.to_copy.repeat_bytes)} of repeats)` : "";
    const cloud = c.cannot_tell.files
      ? ` Cannot tell for ${n(c.cannot_tell.files)} files only in the cloud (${bytes(c.cannot_tell.bytes)}).`
      : "";
    const priv = c.private ? ` ${n(c.private)} private files counted, not listed.` : "";
    return {
      key: x.id,
      name,
      line:
        `${n(c.to_copy.files)} files, ${bytes(c.to_copy.unique_bytes)} to copy onto ${s.target}${repeats}; ` +
        `${n(c.on_f.files)} already there.${cloud}${priv}` +
        (x.source_at ? ` Catalogued ${ago(x.source_at)}, ${s.target} ${ago(x.f_at)}.` : "") +
        (x.computing ? " Updating…" : ""),
      csv: x.listed ? `/api/estate/library/sole.csv?source=${encodeURIComponent(x.id)}` : null
    };
  });
  return {
    why: rows.length ? null : "Nothing catalogued yet besides F:.",
    rows,
    computing: (s.sources ?? []).some((x) => x.computing)
  };
}

// --- U7: the copy plan -----------------------------------------------------------------------------

// One card per source: what would be added to F: and where, whether it fits, what is left out and
// why, and where its proposal stands. Raising puts it forward; only the owner signs, in Governance.
const PROPOSAL_LINE = {
  "not raised": "Not raised yet.",
  open: "Raised: waiting for your signature in Governance.",
  signed: "Signed by you: press Copy when you are ready.",
  declined: "Declined."
};
// U8: a running copy says where it is; the last one says how it went, in counts
function copyLine(c) {
  const k = (c?.running ?? c?.last)?.counts ?? {};
  const n = (x) => (Number(x) || 0).toLocaleString();
  if (c?.running)
    return `Copying ${c.running.source}: step ${c.running.step ?? 0} of ${c.running.steps ?? "?"} · ${n(k.copied)} files, ${bytes(k.bytes || 0)} placed.`;
  const l = c?.last;
  if (!l) return null;
  const said = [
    `${n(k.copied)} copied`,
    k.already ? `${n(k.already)} already there` : "",
    k.refused ? `${n(k.refused)} refused (the name holds other content)` : "",
    k.changed ? `${n(k.changed)} changed since the plan (re-plan to copy them)` : "",
    k.cloud_only ? `${n(k.cloud_only)} only in the cloud` : "",
    k.unreadable ? `${n(k.unreadable)} could not be read` : "",
    k.unsafe_name
      ? `${n(k.unsafe_name)} with a name robocopy would read as a switch (rename them)`
      : "",
    k.repeats_unplaced ? `${n(k.repeats_unplaced)} repeats of a file not placed` : ""
  ].filter(Boolean);
  return `Last copy of ${l.source}: ${l.outcome}${l.why ? ` (${l.why})` : ""}. ${said.join(", ")}.`;
}
export function planView(s) {
  const n = (x) => (Number(x) || 0).toLocaleString();
  if (!s || typeof s !== "object" || s.error)
    return { why: s?.error ? `Cannot plan: ${s.error}.` : null, cards: [] };
  if (s.why) return { why: `${s.why}.`, cards: [] };
  const free =
    s.free_bytes == null ? "free space unknown" : `${bytes(s.free_bytes)} free on ${s.target}`;
  const cards = (s.sources ?? []).map((x) => {
    const name = `${x.source}${x.attached ? "" : " (away)"}`;
    if (x.never) return { key: x.id, name, line: "Never proposed (your policy).", raise: false };
    if (x.why)
      return { key: x.id, name, line: `${x.why[0].toUpperCase()}${x.why.slice(1)}.`, raise: false };
    if (x.computing) return { key: x.id, name, line: "Working out the plan…", raise: false };
    const left = Object.entries(x.excluded ?? {})
      .map(([rule, e]) => `${rule} ${n(e.files)} files, ${bytes(e.bytes)}`)
      .join("; ");
    const parts = [
      `Copy ${n(x.copy.files)} files, ${bytes(x.copy.bytes)} to ${s.target}\\${x.folder.replace("/", "\\")}.`,
      x.fits == null
        ? `Cannot tell if it fits (${free}).`
        : x.fits
          ? `Fits (${free}).`
          : `Does not fit (${free}).`,
      x.repeats.files ? `${n(x.repeats.files)} repeats copied once.` : "",
      x.renames ? `${n(x.renames)} names already on ${s.target} get "(from ${x.source})".` : "",
      left ? `Left out: ${left}.` : "",
      x.cannot_tell.files ? `Not planned: ${n(x.cannot_tell.files)} files only in the cloud.` : "",
      x.proposal?.state === "signed" && !x.proposal.authorised
        ? "Signed, but not by you: it cannot be copied."
        : (PROPOSAL_LINE[x.proposal?.state] ?? "")
    ];
    return {
      key: x.id,
      name,
      line: parts.filter(Boolean).join(" "),
      raise: x.proposal?.state === "not raised" && x.copy.files > 0 && x.fits !== false,
      // U8: Copy only on a proposal the owner signed, and never while a copy runs
      copy: Boolean(x.proposal?.authorised) && x.attached !== false && !s.copy?.running,
      proposal: x.proposal?.id ?? null
    };
  });
  return {
    why:
      s.governance_ok === false
        ? "The governance log does not verify: nothing can be raised until it does."
        : cards.length
          ? null
          : "Nothing to plan yet.",
    cards,
    copying: copyLine(s.copy),
    stop: Boolean(s.copy?.running),
    computing: (s.sources ?? []).some((x) => x.computing) || Boolean(s.copy?.running)
  };
}

// --- the whole page -------------------------------------------------------------------------------

// One call, so the view has no logic of its own. `reachable` is false when the hub did not answer,
// and the view must render that as "cannot tell" rather than as an estate with nothing in it.
export function estateView(fold, { now = Date.now(), reason = null } = {}) {
  if (!fold || typeof fold !== "object" || !fold.machines)
    return {
      reachable: false,
      empty: false,
      reason: reason ?? "the hub did not answer",
      machines: []
    };
  const matrix = applicationMatrix(fold);
  const machines = machineCards(fold, { now });
  return {
    reachable: true,
    reason: null,
    at: fold.at ?? null,
    // A HUB THAT HOLDS NOTHING IS ITS OWN STATE, not the absence of one. Reachable-and-empty used to
    // render as a title, a tab strip and blank space below — indistinguishable from a panel that had
    // failed to draw, which is the single thing this surface must never be. It is also the state this
    // estate is in right now: the hub ships fail-closed, so until coordination/estate/quarantine.json
    // exists it refuses every push and holds nothing. The panel says that, in those words, rather
    // than leaving the owner to guess whether the page is broken.
    empty: machines.length === 0,
    emptyReason:
      machines.length === 0
        ? "The hub answered and holds no pushed maps. A hub with no quarantine policy refuses every " +
          "map (R31), so check that coordination/estate/quarantine.json exists and that a node has run a sweep."
        : null,
    // stale is a fact about the whole estate too: "3 nodes reporting" while every one of them is
    // quiet is a true sentence that reads as a false one
    allStale: machines.length > 0 && machines.every((m) => m.stale),
    machines,
    storage: storageView(fold, { now }),
    media: mediaView(fold),
    applications: matrix,
    drift: versionDrift(matrix)
  };
}
