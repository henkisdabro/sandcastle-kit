// The reviewer's report `ungated` items: how they are read (`saidOf`), how the closing summary lists a
// merged ticket that carries one, and that the review prompt asks for them. No repo for most of it;
// no Docker, model or network.
//
//   pnpm test:file test/ungated.test.ts

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Project } from "../src/config.ts";
import { emptyReport } from "./fake-report.ts";

// Importing run.ts must not read the real user config or take real cache slots.
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "sandcastle-test-"));
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "sandcastle-test-"));
const { saidOf } = await import("../src/burndown.ts");
const { renderPrompts } = await import("../src/run.ts");
const { makeTracker } = await import("../src/tracker.ts");
const { render } = await import("../src/report.ts");
const { fakeTracker } = await import("./fixtures.ts");
type Facts = import("../src/report.ts").Facts;

/** What a pass whose report has these `ungated` items said (`saidOf`). */
const ungatedOf = (...items: string[]) => saidOf([emptyReport({ ungated: items })]).ungated;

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

// The body of one section: the lines between its heading and the next.
const body = (text: string, heading: string) => {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.startsWith(heading));
  const next = lines.findIndex((l, i) => i > at && l.startsWith("## "));
  return lines.slice(at + 1, next < 0 ? undefined : next).join("\n");
};

test("the report's ungated items are one note, in order", () => {
  assert.equal(ungatedOf("open the page"), "open the page");
  assert.equal(ungatedOf("first", "second"), "first; second");
});

test("the placeholder, an empty item and no item give no note, and a pass with no report gives none either", () => {
  assert.equal(ungatedOf("..."), undefined);
  assert.equal(ungatedOf("  "), undefined);
  assert.equal(ungatedOf(), undefined);
  assert.equal(saidOf([]).ungated, undefined);
});

test("only the last report's ungated items count: an earlier iteration's are the last one's to restate", () => {
  assert.equal(saidOf([emptyReport({ ungated: ["early"] }), emptyReport({ ungated: ["late"] })]).ungated, "late");
  assert.equal(saidOf([emptyReport({ ungated: ["early"] }), emptyReport()]).ungated, undefined);
});

test("an item that spans lines is one line", () => {
  assert.equal(ungatedOf("open the page\n   and check\tpage 2"), "open the page and check page 2");
});

test("a merged ticket with an ungated line is listed under Needs you, once, and counted", () => {
  const out = render(
    facts({
      tickets: {
        "3": { state: "merged", title: "Rebuild the PDFs", ungated: "open docs/guide.pdf and check page 2" },
        "4": { state: "merged", title: "b" },
      },
    }),
  );
  const needs = body(out, "## 🙋 Needs you");
  assert.ok(needs.split("\n").includes("- #3 Rebuild the PDFs - merged - check by hand: open docs/guide.pdf and check page 2"), needs);
  assert.ok(!needs.includes("#4"), needs);
  assert.match(out, / - 1 need you - /);
  const done = body(out, "## ✅ Done");
  assert.match(done, /2 merged and closed on GitHub: #3 #4/);
  assert.match(out, /Check #3 by hand: merged, but no gate exercises the change/);
});

test("a held ticket with an ungated line is listed once, as held", () => {
  const out = render(
    facts({
      tickets: { "3": { state: "held", title: "Rebuild the PDFs", files: ["a.txt"], ungated: "open docs/guide.pdf" } },
      changed: { "3": 1 },
    }),
  );
  const needs = body(out, "## 🙋 Needs you");
  assert.equal(needs.split("\n").filter((l) => l.startsWith("- ")).length, 1, needs);
  assert.ok(!needs.includes("check by hand"), needs);
  assert.match(out, / - 1 need you - /);
  assert.ok(!out.includes("Check #3 by hand"));
});

test("a merged ticket whose close failed and that has an ungated line counts once in the headline", () => {
  const out = render(
    facts({ tickets: { "3": { state: "merged", title: "a", closeFailed: "boom", ungated: "look" } } }),
  );
  assert.match(out, / - 1 need you - /);
});

test("the review prompts ask for `ungated` items and gain no placeholder", (t) => {
  assert.ok(readFileSync(join(import.meta.dirname, "../prompts/review.md"), "utf8").includes("`ungated`"));
  const root = mkdtempSync(join(tmpdir(), "sandcastle-ungated-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project: Project = {
    root,
    name: "ungated-test",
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
  };
  const paths = renderPrompts(project, makeTracker(project));
  for (const file of [paths.review, paths.rereview]) {
    const text = readFileSync(file, "utf8");
    assert.ok(text.includes("`ungated`") && !text.includes("<ungated>"), file);
    assert.ok(!text.includes("{{KIT_"), file);
  }
});
