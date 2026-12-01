// `changelog: true`: the implement and review prompts ask for each changelog line as an item of the
// report's `changelog` field (and only then), `saidOf` reads them, the config key is checked, and the
// closing summary lists the merged tickets' lines under Done, grouped Added / Changed / Fixed.
// No Docker, model or network.
//
//   pnpm test:file test/changelog-lines.test.ts

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Project } from "../src/config.ts";
import { emptyReport } from "./fake-report.ts";

// Importing run.ts must not read the real user config or take real cache slots.
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "sandcastle-test-"));
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "sandcastle-test-"));
const { saidOf, CHANGELOG_MAX } = await import("../src/burndown.ts");
const { loadProject } = await import("../src/config.ts");
const { renderPrompts } = await import("../src/run.ts");
const { makeTracker } = await import("../src/tracker.ts");
const { render } = await import("../src/report.ts");
const { fakeTracker } = await import("./fixtures.ts");
type Facts = import("../src/report.ts").Facts;

const facts = (over: Partial<Facts> = {}): Facts => ({
  base: "main",
  tracker: "github",
  started: "2026-09-30T06:41:00.000Z",
  finished: "2026-09-30T08:29:00.000Z",
  live: false,
  dryRun: false,
  verify: null,
  gateCount: 2,
  tickets: {},
  runnable: [],
  blocked: [],
  standing: [],
  keptWorktrees: [],
  changed: {},
  ...over,
});

const body = (text: string, heading: string) => {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.startsWith(heading));
  const next = lines.findIndex((l, i) => i > at && l.startsWith("## "));
  return lines.slice(at + 1, next < 0 ? undefined : next).join("\n");
};

/** What a pass whose report has these `changelog` items gave: the lines, how many items were no line, and whether it said `none`. */
const read = (...changelog: string[]) => {
  const { lines, why, none } = saidOf([emptyReport({ changelog })]).changelog;
  return { lines, dropped: why.length, ...(none ? { none } : {}) };
};

test("a report's changelog items are read in order, one line each", () => {
  assert.deepEqual(read("Fixed: a\n  b", "Added: c").lines, ["Fixed: a b", "Added: c"]);
});

test("the placeholder and an empty item are no line, and an empty list is the answer none", () => {
  assert.deepEqual(read("...", "  "), { lines: [], dropped: 0 });
  assert.deepEqual(read(), { lines: [], dropped: 0, none: true });
});

test("an item that is no changelog line is dropped and counted, never cut off", () => {
  const long = `Fixed: ${"word ".repeat(300)}`;
  const sha = "Fixed: the reader, in commit 3f2a9c1d, takes the line";
  const list = "Fixed: the reader\n- takes the base's line\n- not the branch's";
  const fine = "Fixed: the reader takes the branch's line in version 1315 of the 7 gates.";
  assert.deepEqual(read(long), { lines: [], dropped: 1 });
  assert.deepEqual(read(sha), { lines: [], dropped: 1 });
  assert.deepEqual(read(list), { lines: [], dropped: 1 });
  assert.deepEqual(read(long, sha, fine, "..."), { lines: [fine], dropped: 2 });
  assert.ok(read(`Fixed: ${"x".repeat(CHANGELOG_MAX - 7)}`).lines.length === 1, "a line at the limit stays");
  // A word that merely looks like a hash is no sha.
  assert.equal(read("Fixed: a defaced label is kept").dropped, 0);
});

test("an item that quotes a tag in backticks is kept whole", () => {
  const line = "Fixed: an agent answering `<changelog>none</changelog>` is no longer printed as a changelog line.";
  assert.deepEqual(read(line).lines, [line]);
});

test("a tag of the old kind in a pass's message is no changelog line: the outcome comes from the report", () => {
  // `saidOf` takes reports alone: a final message cannot reach it.
  assert.deepEqual(saidOf([]).changelog, { lines: [], why: [] });
});

test("the closing summary lists merged tickets' lines under Done, grouped, with the ticket", () => {
  const out = render(
    facts({
      tickets: {
        "3": { state: "merged", title: "a", changelog: ["Fixed: the report drops a line", "Added: a `changelog` key"] },
        "4": { state: "merged", title: "b", changelog: ["Changed: help names the key", "Reworded the docs"] },
        "5": { state: "held", title: "c", files: ["a"], changelog: ["Added: never landed"] },
      },
      changed: { "5": 1 },
    }),
  );
  const done = body(out, "## ✅ Done").split("\n");
  const at = done.indexOf("Changelog lines the agents suggested:");
  assert.ok(at >= 0, done.join("\n"));
  assert.deepEqual(done.slice(at + 1, at + 5), [
    "  Added: a `changelog` key (#3)",
    "  Changed: help names the key (#4)",
    "  Changed: Reworded the docs (#4)",
    "  Fixed: the report drops a line (#3)",
  ]);
  assert.ok(!out.includes("never landed"), out);
});

test("a merged ticket whose suggested line was dropped says so, and a ticket that did not land says nothing", () => {
  const out = render(
    facts({
      tickets: {
        "3": { state: "merged", title: "a", changelog: ["Fixed: kept"], changelogDropped: 1 },
        "4": { state: "merged", title: "b", changelogDropped: 1 },
        "5": { state: "held", title: "c", files: ["a"], changelogDropped: 1 },
      },
      changed: { "5": 1 },
    }),
  );
  const done = body(out, "## ✅ Done");
  assert.match(done, /A suggested line for #3 was not a changelog line/);
  assert.match(done, /A suggested line for #4 was not a changelog line/);
  assert.ok(!done.includes("#5 was not"), done);
  assert.ok(!out.includes("…"), out);
});

test("with no lines recorded the summary has no changelog block", () => {
  assert.ok(!render(facts({ tickets: { "3": { state: "merged", title: "a" } } })).includes("Changelog lines"));
});

const project = (root: string, changelog?: boolean): Project => ({
  root,
  name: "changelog-test",
  baseBranch: "main",
  label: "ready-for-agent",
  concurrency: 1,
  mounts: [],
  setup: [],
  lean: { keep: [], dropHooks: [] },
  gates: [{ name: "unit", command: "echo gate-ok" }],
  hookTests: [],
  land: "merge",
  generated: [],
  implement: {},
  review: {},
  repair: {},
  tracker: fakeTracker(),
  ...(changelog === undefined ? {} : { changelog }),
});

test("the implement and review prompts ask for `changelog` items only when the project says so", (t) => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-changelog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const asked = (p: Project) => {
    const paths = renderPrompts(p, makeTracker(p));
    return Object.fromEntries(
      (["implement", "review", "rereview", "remerge", "repair", "resolve"] as const).map((k) => {
        const text = readFileSync(paths[k], "utf8");
        assert.ok(!text.includes("{{KIT_"), k);
        return [k, text.includes("`changelog` field of your report") && !text.includes("<changelog>")];
      }),
    );
  };
  assert.deepEqual(asked(project(root)), { implement: false, review: false, rereview: false, remerge: false, repair: false, resolve: false });
  assert.deepEqual(asked(project(root, true)), { implement: true, review: true, rereview: true, remerge: true, repair: false, resolve: false });
});

test("without the key the implement prompt is the one with the ask taken out", (t) => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-changelog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const render = (p: Project) => readFileSync(renderPrompts(p, makeTracker(p)).implement, "utf8");
  const on = render(project(root, true));
  const ask = on.slice(on.indexOf("**Changelog lines.**"), on.indexOf("The orchestrator runs every gate after you exit,"));
  assert.ok(ask.includes("`changelog` field of your report"));
  assert.equal(on.replace(ask, ""), render(project(root)));
});

test("`changelog` must be true or false", async (t) => {
  // A fresh directory per load: Node caches an imported config by its path.
  const load = (extra: string) => {
    const root = mkdtempSync(join(tmpdir(), "sc-config-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, ".sandcastle"));
    writeFileSync(join(root, ".sandcastle/config.ts"), `export default { name: "t", tracker: "files", gates: [{ name: "t", command: "true" }], ${extra} };\n`);
    return loadProject(root);
  };
  assert.equal((await load("changelog: true")).changelog, true);
  await assert.rejects(load('changelog: "yes"'), /`changelog` must be true or false, not "yes"/);
});
