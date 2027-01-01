// T-098: the names step as it is really called, on made-up cards in a temp home. One file with the
// owner's answers serves both sets, only the private one asks, and public shows nothing private.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../scripts/longview/names.mjs", import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), "names-cli-"));
const ws = { private: "t_private", public: "t_public" };
const at = (a, ...p) => path.join(home, "workspaces", ws[a], "longview", ...p);
const git = (...a) => {
  const r = spawnSync("git", ["-C", path.join(home, "repo"), ...a], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
};
const run = (audience, ...args) =>
  spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      BENNY_HOME: home,
      PRIME_SILO_HOME: home,
      LONGVIEW_WORKSPACE: ws[audience],
      LONGVIEW_SKILL_DECISIONS: "",
      YT_WATCH_HOME: home
    }
  });
const build = (a) => {
  const r = run(a, "build", "--audience", a, "--era", "ERA-4", "--repo", path.join(home, "repo"));
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const names = (a) =>
  JSON.parse(fs.readFileSync(at(a, "layers", "names.json"), "utf8")).skills.map((s) => s.name);

try {
  fs.mkdirSync(path.join(home, "repo"));
  git("init", "-q");
  fs.writeFileSync(path.join(home, "repo", "a.mjs"), "1");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "one");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  // six private sessions, five of them public; each phrase is in five sessions of its set or more
  const sids = Array.from({ length: 6 }, (_, i) => `s${i}`);
  for (const a of ["private", "public"]) {
    fs.mkdirSync(at(a, "cards"), { recursive: true });
    fs.mkdirSync(at(a, "layers"), { recursive: true });
    const mine = a === "private" ? sids : sids.slice(1);
    for (const sid of mine)
      fs.writeFileSync(
        at(a, "cards", `${sid}.json`),
        JSON.stringify({
          skills_observed: [
            "Colour palette work",
            ...(a === "private" ? ["Violin varnish recipes"] : [])
          ]
        })
      );
    fs.writeFileSync(
      at(a, "layers", "facts.jsonl"),
      mine
        .map((sid) =>
          JSON.stringify({
            id: `f-${sid}`,
            sid,
            kind: "intent",
            audience: a,
            date: "2026-06-10",
            ts: 1,
            era: "ERA-4",
            text: "x"
          })
        )
        .join("\n") + "\n"
    );
  }
  assert.equal(build("private").suggestions, 2);
  assert.equal(build("public").suggestions, 0, "only the private set asks");

  const decide = (...a) => run("private", "decide", ...a);
  assert.notEqual(decide("--key", "colour palette", "--answer", "SK-nowhere").status, 0);
  assert.notEqual(decide("--key", "colour palette", "--answer", "X", "--in", "NOPE").status, 0);
  const file = path.join(home, "skill-decisions.json");
  assert.ok(!fs.existsSync(file), "a refused answer writes nothing");
  for (const [key, name] of [
    ["colour palette", "Choosing colours"],
    ["violin varnish", "Making varnish"]
  ])
    assert.equal(decide("--key", key, "--answer", name, "--in", "CH-06").status, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).length, 2);

  assert.equal(build("private").suggestions, 0, "never asked again");
  build("public");
  assert.ok(
    names("private").includes("Choosing colours") && names("private").includes("Making varnish")
  );
  assert.ok(names("public").includes("Choosing colours"), "one answer serves both sets");
  assert.ok(!names("public").includes("Making varnish"), "practised in private only");
  const all = fs
    .readdirSync(at("public", "layers"))
    .map((f) => fs.readFileSync(at("public", "layers", f), "utf8"))
    .join("");
  assert.ok(!/varnish/i.test(all), "no public file holds it");

  const before = fs.readFileSync(at("private", "layers", "names.json"), "utf8");
  build("private");
  assert.equal(fs.readFileSync(at("private", "layers", "names.json"), "utf8"), before);
  assert.notEqual(run("public", "build", "--audience", "private", "--era", "ERA-4").status, 0);
  console.log("PASS longview_names_cli");
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
