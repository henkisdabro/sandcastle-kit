// A partly-done ticket whose remainder only a person can do is not re-run by a drain: the agent's
// explicit `who: "person"` on an `unmet` item says so, and a note written without it is read by its words
// ("needs a deploy", "access I don't have", a file "agents may not edit"). A plain unfinished
// criterion stays re-runnable. No repo, Docker, model or network.
//
//   pnpm test:file test/needs-person.test.ts

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { emptyReport } from "./fake-report.ts";

// Importing burndown.ts must not read the real user config or take real cache slots.
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "sandcastle-test-"));
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "sandcastle-test-"));
const { saidOf } = await import("../src/burndown.ts");
const { needsDecision, partialRerunnable, remainderNote } = await import("../src/autonomy.ts");
type Facts = import("../src/report.ts").Facts;

/** What a pass whose report has this `unmet` item gave (`saidOf`). */
const unmetOf = (text: string, who: "agent" | "person" = "agent") => saidOf([emptyReport({ unmet: { assessed: true, items: [{ who, text }] } })]).unmet;

const PERSON_PHRASES = [
  "the change needs a deploy before the last criterion can be checked",
  "the fix is on a branch that needs a pushed PR to be reviewed",
  "the dashboard setting needs access I don't have",
  "the dashboard setting needs access I do not have",
  "the config file is one agents may not edit",
  "editing the lockfile is not allowed in this repository",
  "the migration cannot be run from this sandbox",
  "the migration can't be run from here",
  "it needs production data to reproduce",
  "the check needs a login to the vendor site",
  "the webhook secret needs the dashboard of the payment provider",
  "which of the two formats to keep is the maintainer's decision",
];
const ROUTINE = ["the export module does not use the new rule yet", "the README does not mention the new flag", "the retry path is not covered by a test"];

test("each phrase that names a person's work makes the remainder a person's", () => {
  for (const phrase of PERSON_PHRASES) assert.equal(needsDecision(phrase), true, phrase);
});

test("a plain unfinished criterion stays re-runnable", () => {
  for (const phrase of ROUTINE) assert.equal(needsDecision(phrase), false, phrase);
});

test('`who: "person"` marks the remainder a person\'s whatever its words say', () => {
  const said = unmetOf("the export module does not use the new rule yet", "person");
  assert.equal(said, "needs a person: the export module does not use the new rule yet");
  assert.equal(needsDecision(said!), true);
  // One item with `who: "person"` among several marks the whole note.
  const mixed = saidOf([emptyReport({ unmet: { assessed: true, items: [{ who: "agent", text: "the retry path is not covered" }, { who: "person", text: "the deploy is not done" }] } })]).unmet;
  assert.equal(mixed, "needs a person: the retry path is not covered; the deploy is not done");
});

test('an item with `who: "agent"` is read as before', () => {
  assert.equal(unmetOf("the retry path is not covered"), "the retry path is not covered");
  assert.equal(needsDecision(unmetOf("the retry path is not covered", "agent")!), false);
});

test("the echoed placeholder, an unassessed report and the earlier report's items are no unmet criterion", () => {
  assert.equal(unmetOf("...", "person"), undefined);
  assert.equal(saidOf([emptyReport({ unmet: { assessed: false, items: [] } })]).unmet, undefined);
  // The last report's alone: the last iteration may have finished what an earlier one left.
  assert.equal(saidOf([emptyReport({ unmet: { assessed: true, items: [{ who: "agent", text: "x" }] } }), emptyReport()]).unmet, undefined);
  assert.equal(saidOf([]).unmet, undefined);
});

test("a marked line is not re-run by the autonomy loop, a plain one is", () => {
  const facts = (unmet: string) =>
    ({ partial: ["1"], tickets: { "1": { state: "merged", unmet } } }) as unknown as Facts;
  assert.deepEqual(partialRerunnable(facts(unmetOf("the retry path is not covered", "person")!)), []);
  assert.deepEqual(partialRerunnable(facts(unmetOf("the retry path is not covered")!)), ["1"]);
  assert.match(remainderNote("needs a person: x"), /needs a person.*hold label/);
});
