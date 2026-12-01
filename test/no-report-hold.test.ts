// A pass that returned without a valid schema report holds its ticket for a person (#912): an implement pass with
// commits and a Claude review (full, narrow after a base merge, or after a repair) cannot say what is unmet, so the
// branch is kept, nothing lands and no `reviewed` head is recorded. A pass that threw, a Codex cross-review, a repair and
// a resolve never hold. The pipeline through test/base-red-harness.ts (a fake sandbox, scripted agents and gates), the
// hold's helper and the closing summary; burndown() needs Docker, so its call sites are held by source-match tests.
// No Docker, model or network.
//
//   pnpm test:file test/no-report-hold.test.ts

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { reporting } from "./fake-report.ts";

// The cross-review is read at import: on, so a held full review is shown to spend none.
process.env.CROSS_REVIEW = "1";
const { GREEN, commit, git, harness, red } = await import("./base-red-harness.ts");
const { noReportHold } = await import("../src/burndown.ts");
const { NO_REPORT_NOTE_START } = await import("../src/resolution.ts");
const { readHeads } = await import("../src/run.ts");
const { render } = await import("../src/report.ts");
type Facts = import("../src/report.ts").Facts;

/** An implementer that commits a file and returns no report. */
const implementsWithNoReport = (said = "") => (id: string, wt: string) => {
  commit(wt, `src/ticket-${id}.ts`, `${id}\n`);
  return { stdout: said, report: null };
};
const NONE = { report: null };
const branchKept = (root: string, id: string) => git(root, "rev-parse", "--verify", `agent/issue-${id}`);

// ---- the helper

test("noReportHold gives nothing for a report that came, and the log line and the note for one that did not", () => {
  assert.equal(noReportHold("#7", "7", "reviewer", { came: true }), undefined);
  const held = noReportHold("#7", "7", "implementer", { came: false, missing: "retries exhausted" });
  assert.equal(held?.heldNote, "the implementer gave no report (retries exhausted)");
  assert.equal(held?.log, "#7: the implementer gave no report (retries exhausted) - held for a human.");
  assert.equal(
    held?.note,
    "Sandcastle held this: the implementer gave no report (retries exhausted), so its unmet criteria are unknown. Read the branch, then `sandcastle requeue 7` to run it again.",
  );
  assert.ok(held?.heldNote.includes(NO_REPORT_NOTE_START));
  assert.equal(noReportHold("#7", "7", "reviewer", { came: false })?.heldNote, "the reviewer gave no report (no report)");
});

test("noReportHold appends the agent's hand-back to the note when there is one", () => {
  const held = noReportHold("#7", "7", "reviewer", { came: false, missing: "no result line" }, "I read the branch and it looks fine.");
  assert.ok(held?.note.endsWith("to run it again.\n\nI read the branch and it looks fine."), held?.note);
});

// ---- the implement pass

test("an implement pass with commits and no report ends held, with the note, its branch kept and no review run", async () => {
  const h = harness(() => [GREEN]);
  h.agents.impl = implementsWithNoReport();
  const o = await h.attempt("7");
  assert.equal(o.status, "held");
  assert.equal(o.heldNote, "the implementer gave no report (no result line)");
  assert.equal(o.commits, 1);
  assert.equal(o.reviewCommits, 0);
  assert.deepEqual(h.passes, ["impl-7"], "no review, no gate");
  assert.deepEqual(h.notes, [
    {
      issue: "7",
      kind: "hold",
      text: "Sandcastle held this: the implementer gave no report (no result line), so its unmet criteria are unknown. Read the branch, then `sandcastle requeue 7` to run it again.",
    },
  ]);
  assert.ok(branchKept(h.root, "7"));
  assert.equal(readHeads(h.root)["7"]?.reviewed, undefined);
  assert.ok(h.lines.includes("#7: the implementer gave no report (no result line) - held for a human."), h.lines.join("\n"));
});

test("an implement pass with no commits and a <blocked> hand-back keeps today's hand-back, report or not", async () => {
  const h = harness(() => [GREEN], undefined, undefined, 1, false);
  h.agents.impl = () => ({ stdout: "<blocked>I need a decision.</blocked>", report: null });
  const o = await h.attempt("7");
  assert.equal(o.status, "nochange");
  assert.deepEqual(h.notes, [{ issue: "7", kind: "hold", text: "Sandcastle could not finish this.\n\nI need a decision." }]);
});

test("a tracker agents do not write to has the implementer's hand-back in the hold's note", async () => {
  const h = harness(() => [GREEN], undefined, undefined, 1, false);
  h.agents.impl = implementsWithNoReport("Done.\n<report>Changed the reader; the docs are untouched.</report>");
  const o = await h.attempt("7");
  assert.equal(o.status, "held");
  assert.equal(h.notes.length, 1);
  assert.match(h.notes[0].text, /^Sandcastle held this: the implementer gave no report \(no result line\), so its unmet criteria are unknown\./);
  assert.ok(h.notes[0].text.endsWith("\n\nChanged the reader; the docs are untouched."), h.notes[0].text);
});

test("an implementer with a report lands as before: the hold needs no report to be missing", async () => {
  const h = harness(() => [GREEN]);
  const o = await h.attempt("7");
  assert.equal(o.status, "green");
  assert.deepEqual(h.notes, []);
});

// ---- the reviews

test("a full review with no report ends held with no reviewed head, and spends no cross-review", async () => {
  const h = harness(() => [GREEN]);
  h.agents.review = () => NONE;
  const o = await h.attempt("7");
  assert.equal(o.status, "held");
  assert.equal(o.heldNote, "the reviewer gave no report (no result line)");
  assert.deepEqual(h.passes, ["impl-7", "review-7"], "no review-codex pass, no gate");
  assert.match(h.notes[0].text, /^Sandcastle held this: the reviewer gave no report \(no result line\), so its unmet criteria are unknown\. Read the branch, then `sandcastle requeue 7`/);
  assert.equal(readHeads(h.root)["7"]?.reviewed, undefined, "a ticket whose labels are moved by hand must not land on the next run with no review");
  assert.ok(branchKept(h.root, "7"));
});

test("a full review with a report spends the cross-review", async () => {
  const h = harness(() => [GREEN]);
  const o = await h.attempt("7");
  assert.equal(o.status, "green");
  assert.deepEqual(h.passes, ["impl-7", "review-7", "review-codex-7"]);
});

test("a review that threw is run again with the implementer's model, and that pass's report is the one that counts", async () => {
  const ok = harness(() => [GREEN]);
  let calls = 0;
  ok.agents.review = (_id, wt) => {
    if (calls++ === 0 && wt) throw new Error("boom");
    return reporting({ changelog: ["Fixed: a crash."] });
  };
  const o = await ok.attempt("7");
  assert.equal(o.status, "green");
  assert.deepEqual(ok.passes.filter((p) => p === "review-7"), ["review-7", "review-7"], "the fallback ran");
  assert.deepEqual(o.changelog, ["Fixed: a crash."]);
  assert.ok(ok.lines.some((l) => /review failed \(.*boom.*\)/.test(l)), ok.lines.join("\n"));

  // The fallback's pass is the one whose report counts: with none, the ticket holds.
  const none = harness(() => [GREEN]);
  let again = 0;
  none.agents.review = () => {
    if (again++ === 0) throw new Error("boom");
    return NONE;
  };
  const held = await none.attempt("7");
  assert.equal(held.status, "held");
  assert.equal(held.heldNote, "the reviewer gave no report (no result line)");
});

/** A review that lands a file on the base the first time any review runs (another ticket landing while this one is reviewed). */
const landingOnce = (h: ReturnType<typeof harness>) => {
  let landed = false;
  return () => {
    if (!landed) commit(h.root, "other.txt", "another ticket landed\n");
    landed = true;
  };
};

test("the review of a carried base merge (land-only), with no report, ends held and records no new reviewed head", async () => {
  const h = harness(() => [new Error("the run was stopped"), GREEN]);
  // The base moves while the first attempt's review runs: the kit's base merge before the gates is the only change after it.
  const land = landingOnce(h);
  h.agents.review = () => void land();
  await assert.rejects(h.attempt("7"), /the run was stopped/);
  const reviewed = readHeads(h.root)["7"]?.reviewed;
  assert.ok(reviewed, "the first attempt's review is on record");
  h.agents.review = () => NONE;
  const o = await h.attempt("7");
  assert.equal(o.status, "held");
  assert.equal(o.heldNote, "the reviewer gave no report (no result line)");
  assert.equal(readHeads(h.root)["7"]?.reviewed, reviewed, "the held review recorded nothing");
  assert.ok(h.lines.some((l) => /reviewing the resolution only/.test(l)), h.lines.join("\n"));
});

test("the review after a base merge, with no report, ends held and records no new reviewed head", async () => {
  // A red gate with no repair: the retry has a head record with its review but no green head, so it is not land-only.
  const h = harness(() => [red("FAIL: first"), GREEN], undefined, undefined, 0);
  const land = landingOnce(h);
  h.agents.review = () => void land();
  const first = await h.attempt("7");
  assert.equal(first.status, "gate-failed");
  const reviewed = readHeads(h.root)["7"]?.reviewed;
  assert.ok(reviewed, "the first attempt's review is on record");
  // A red result is for the implementer again: it finds the work done and commits nothing.
  h.agents.impl = () => undefined;
  h.agents.review = () => NONE;
  const o = await h.attempt("7");
  assert.equal(o.status, "held");
  assert.equal(o.heldNote, "the reviewer gave no report (no result line)");
  assert.equal(readHeads(h.root)["7"]?.reviewed, reviewed, "the held review recorded nothing");
  assert.ok(h.lines.some((l) => /only a base merge since its review/.test(l)), h.lines.join("\n"));
});

test("the review after a repair, with no report, ends held with the repair counted and no reviewed head for it", async () => {
  const h = harness(() => [red("FAIL: first"), GREEN]);
  h.agents.repair = (id, wt) => commit(wt, `src/fix-${id}.ts`, "fix\n");
  // The second Claude review of the ticket is the one after the repair (the cross-review is another pass of its own).
  h.agents.review = () => (h.passes.filter((p) => p === "review-7").length === 2 ? NONE : undefined);
  const o = await h.attempt("7");
  assert.equal(o.status, "held");
  assert.equal(o.heldNote, "the reviewer gave no report (no result line)");
  assert.equal(o.repairs, 1);
  assert.ok(o.gates.length > 0, "the gates it passed are carried");
  const tip = git(h.root, "rev-parse", "agent/issue-7");
  assert.notEqual(readHeads(h.root)["7"]?.reviewed, tip, "the repair's commits are unreviewed");
  assert.ok(branchKept(h.root, "7"));
});

// ---- what never holds

test("a repair that returns no report goes on: its follow-ups are lost, nothing holds", async () => {
  const h = harness(() => [red("FAIL: first"), GREEN]);
  h.agents.repair = (id, wt) => {
    commit(wt, `src/fix-${id}.ts`, "fix\n");
    return NONE;
  };
  const o = await h.attempt("7");
  assert.equal(o.status, "green");
  assert.equal(o.repairs, 1);
  assert.deepEqual(h.notes, []);
});

// ---- the call sites (burndown() needs Docker)

const source = readFileSync(join(import.meta.dirname, "../src/burndown.ts"), "utf8");

test("each pass returns whether its report came, from the capture and never from the timings map", () => {
  assert.match(source, /const report: PassReport = \{ came: !!facts\?\.report, missing: facts\?\.missing \?\? "no report" \};/);
  assert.match(source, /capture\?\.begin\(\);/);
  assert.doesNotMatch(source, /holdNoReport\([^)]*reportTimings/);
});

test("the implement pass is held after the hand-back and the nochange return, before the conflict check", () => {
  const at = source.indexOf('const heldImpl = holdNoReport("implementer", impl,');
  assert.ok(at > 0);
  assert.ok(at > source.indexOf("const { blocked, report } = tags(impl.stdout);"), "after the <blocked> hand-back");
  assert.ok(at > source.indexOf("if (impl.commits.length === 0 && branchCommits === 0) {"), "after the nochange return");
  assert.ok(at < source.indexOf('const beforeReview = conflicted("review"'));
  assert.match(source.slice(at, at + 200), /if \(heldImpl\) return heldImpl;/);
});

test("the full review is held right after the Claude review, before the cross-review juncture and before reviewed is recorded", () => {
  const at = source.indexOf('const held = holdNoReport("reviewer", review,');
  assert.ok(at > 0);
  assert.ok(at < source.indexOf('if (CROSS_REVIEW) await juncture("cross-review");'));
  assert.ok(at < source.indexOf("await noteHead(issue.id, branch, { reviewed: sh(\"git\", [\"rev-parse\", branch], project.root), ...(seenThread"));
  assert.match(source, /const fullReview = async \(\): Promise<\{ commits: number; held\?: Outcome \}> =>/);
  // Both callers return the hold.
  assert.equal(source.split("if (full.held) return full.held;").length - 1, 2);
});

test("each narrow review is held before it records reviewed", () => {
  for (const [name, call] of [["heldResolved", "const resolved = await narrowReview("], ["heldMerged", "const merged = await narrowReview("]] as const) {
    const at = source.indexOf(`const ${name} = holdNoReport("reviewer",`);
    assert.ok(at > source.indexOf(call), name);
    const next = source.indexOf("await noteHead(issue.id, branch, { reviewed:", at);
    assert.ok(next > at && source.slice(at, next).includes(`if (${name}) return ${name};`), name);
  }
  assert.match(source, /heldResolved = holdNoReport\("reviewer", resolved, \{[^}]*gates: readHeads\(project\.root\)\[issue\.id\]\?\.gates \?\? \[\]/);
});

test("the review after a repair is held before it records reviewed, with the repairs and gates carried", () => {
  const at = source.indexOf('const heldAfter = after && holdNoReport("reviewer", after,');
  assert.ok(at > 0);
  assert.ok(at < source.indexOf("await noteHead(issue.id, branch, { reviewed:", at));
  assert.match(source.slice(at, at + 400), /repairs: earlierRepairs \+ repairs - idle, idleRepairs: earlierIdle \+ idle, gates: gated\.gates/);
});

// ---- the closing summary

const facts = (over: Partial<Facts> = {}): Facts => ({
  base: "main",
  tracker: "github",
  started: "2026-09-30T06:41:00.000Z",
  finished: "2026-09-30T08:29:00.000Z",
  live: false,
  dryRun: false,
  verify: null,
  gateCount: 2,
  tickets: { "7": { state: "held", title: "Seven", note: "the reviewer gave no report (no result line)" } },
  runnable: [],
  blocked: [],
  standing: ["agent/issue-7"],
  keptWorktrees: [],
  changed: { "7": 2 },
  ...over,
});

test("the closing summary gives a no-report hold the read-then-requeue step, not a hand merge", () => {
  const out = render(facts({ heldNoReport: ["7"] }));
  assert.match(out, /review: git log -p main\.\.agent\/issue-7 {3}then: sandcastle requeue 7/);
  assert.match(out, /Read the 1 held branch\(es\) whose agent gave no report \(commands above\), then `sandcastle requeue <ticket>`/);
  assert.doesNotMatch(out, /Review and merge the 1 held branch/);
  assert.doesNotMatch(out, /git merge/);
  // Any other hold keeps its hand merge.
  const other = render(facts({ heldNoReport: [] }));
  assert.match(other, /Review and merge the 1 held branch/);
});
