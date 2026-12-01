// What a Claude pass said of its work (#820, #912): `saidOf` reads the schema-validated reports of the pass's iterations,
// `gapOf`'s guard follows the `Said` it is given, and `reportTiming` says for the step's timings line whether the report
// came. burndown() needs Docker, so the call sites are held by source-match tests at the end.
//
//   pnpm test:file test/report-said.test.ts

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { emptyReport as reportOf } from "./fake-report.ts";

process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "sandcastle-rsd-"));
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "sandcastle-rsd-"));
const { gapOf, reportTiming, saidOf, UNGATED_MAX } = await import("../src/burndown.ts");
const { PERSON_MARK } = await import("../src/autonomy.ts");
type Report = import("../src/agents.ts").Report;
type ReportFacts = import("../src/agents.ts").ReportFacts;

/** The facts a capture gives: the report (or why none) and the reports of every iteration. */
const factsOf = (report: Report | undefined, over: Partial<ReportFacts> = {}): ReportFacts => ({
  ...(report ? { report } : { missing: "no structured_output" }),
  reports: report ? [report] : [],
  tries: report ? 1 : 0,
  ...over,
});

test("a pass with no report said nothing: no unmet, no note, no line, no follow-up, and not even the answer none", () => {
  assert.deepEqual(saidOf([]), { changelog: { lines: [], why: [] }, followups: [] });
});

test("unmet is the items' texts joined, cleaned as a line is, with the person mark when one is a person's", () => {
  const unmet = (items: Report["unmet"]["items"], assessed = true) => saidOf([reportOf({ unmet: { assessed, items } })]).unmet;
  assert.equal(unmet([{ who: "agent", text: "  the flag\n  is missing " }, { who: "agent", text: "" }, { who: "agent", text: "..." }, { who: "agent", text: "the docs" }]), "the flag is missing; the docs");
  assert.equal(unmet([{ who: "agent", text: "the code" }, { who: "person", text: "the deploy" }]), `${PERSON_MARK}the code; the deploy`);
  assert.equal(unmet([{ who: "person", text: `${PERSON_MARK}the deploy` }]), `${PERSON_MARK}the deploy`);
  // A person's item that is dropped marks nothing.
  assert.equal(unmet([{ who: "person", text: "..." }, { who: "agent", text: "the code" }]), "the code");
  assert.equal(unmet([], true), undefined);
  assert.equal(unmet([], false), undefined);
  assert.equal(unmet([{ who: "agent", text: " " }, { who: "agent", text: "..." }]), undefined);
  const long = unmet([{ who: "agent", text: "word ".repeat(600) }]);
  assert.ok(long && long.length <= UNGATED_MAX && long.endsWith("…"));
});

test("ungated is the items joined with '; ', cleaned and cut at a word", () => {
  const ungated = (items: string[]) => saidOf([reportOf({ ungated: items })]).ungated;
  assert.equal(ungated(["  the look\n of it ", "", "...", "the sound"]), "the look of it; the sound");
  assert.equal(ungated([]), undefined);
  assert.equal(ungated(["", "..."]), undefined);
  const long = ungated(["word ".repeat(600)]);
  assert.ok(long && long.length <= UNGATED_MAX && long.endsWith("…"));
});

test("changelog items are judged by the rules of a line, and an empty list is the answer none", () => {
  const read = (items: string[]) => saidOf([reportOf({ changelog: items })]).changelog;
  assert.deepEqual(read(["Added: a thing.", "  Fixed:   another\n thing. "]), { lines: ["Added: a thing.", "Fixed: another thing."], why: [] });
  assert.deepEqual(read([]), { lines: [], why: [], none: true });
  assert.deepEqual(read(["none"]), { lines: [], why: [], none: true });
  assert.deepEqual(read(["Added: x.", "N/A."]), { lines: ["Added: x."], why: [], none: true });
  assert.deepEqual(read(["", "..."]), { lines: [], why: [] });
  assert.deepEqual(read(["Added: " + "x".repeat(500)]), { lines: [], why: ["too long (507 characters)"] });
  assert.deepEqual(read(["- one\n- two"]), { lines: [], why: ["spans list items"] });
  assert.deepEqual(read(["Fixed: merged as 1a2b3c4d5e."]), { lines: [], why: ["holds a commit sha"] });
  // An `Upgrading:` item is a line of its own.
  assert.deepEqual(read(["Changed: a key.", "Upgrading: run setup again."]).lines, ["Changed: a key.", "Upgrading: run setup again."]);
});

test("follow-ups are split into title and evidence", () => {
  const read = (items: string[]) => saidOf([reportOf({ followups: items })]).followups;
  assert.deepEqual(read(["short title - the evidence - with a dash", "title only", "", "...", "title - one line of evidence", ' "quoted - title" - e']), [
    { title: "short title", evidence: "the evidence - with a dash" },
    { title: "title only", evidence: "" },
    { title: '"quoted - title"', evidence: "e" },
  ]);
  const [cut] = read([`${"word ".repeat(60)}- e`]);
  assert.ok(cut.title.length <= 120 && cut.title.endsWith("…"));
});

test("a pass of two iterations files both iterations' follow-ups and changelog lines, and takes unmet and ungated from the last", () => {
  const first = reportOf({
    unmet: { assessed: true, items: [{ who: "agent", text: "first iteration's criterion" }] },
    changelog: ["Added: first."],
    followups: ["first problem - first evidence"],
    ungated: ["first ungated"],
  });
  const last = reportOf({ changelog: ["Fixed: second."], followups: ["second problem - second evidence"], ungated: ["last ungated"] });
  const said = saidOf([first, last]);
  assert.equal(said.unmet, undefined, "the last iteration may have finished what the first left");
  assert.equal(said.ungated, "last ungated");
  assert.deepEqual(said.changelog.lines, ["Added: first.", "Fixed: second."]);
  assert.deepEqual(said.followups.map((f) => f.title), ["first problem", "second problem"]);
  // The last report's empty changelog is the answer none, whatever the first gave.
  assert.equal(saidOf([first, reportOf()]).changelog.none, true);
  assert.deepEqual(saidOf([first, reportOf()]).changelog.lines, ["Added: first."]);
});

const GAP = "Fine.\n\nOne small inaccuracy\nremains in the README. It is minor.\n";

test("gapOf's guard follows the Said it is given: a follow-up or an unmet item files the gap, an empty report does not", () => {
  const gap = "One small inaccuracy remains in the README.";
  assert.equal(gapOf(GAP, saidOf([reportOf()])), gap);
  assert.equal(gapOf(GAP, saidOf([])), gap);
  assert.equal(gapOf(GAP, saidOf([reportOf({ followups: ["the inaccuracy - evidence"] })])), undefined);
  assert.equal(gapOf(GAP, saidOf([reportOf({ unmet: { assessed: true, items: [{ who: "agent", text: "the README" }] } })])), undefined);
  // A tag of the old kinds in the prose files nothing: the report is where a pass says it.
  assert.equal(gapOf(`${GAP}\n<followup>the inaccuracy - evidence</followup>\n`, saidOf([reportOf()])), gap);
});

// ---- the timings line

test("reportTiming: a report that came", () => {
  assert.deepEqual(reportTiming(factsOf(reportOf(), { turns: 3, gapMs: 1200, silenceMs: 800 })), { came: "report", tries: 1, turns: 3, gapMs: 1200, silenceMs: 800 });
  assert.deepEqual(reportTiming(factsOf(reportOf())), { came: "report", tries: 1 });
});

test("reportTiming: no report is missing, with the reason and the timings kept, whatever tags the output held", () => {
  assert.deepEqual(reportTiming(factsOf(undefined, { turns: 2, gapMs: 50, silenceMs: 50, cutOff: true })), {
    came: "missing",
    missing: "no structured_output",
    tries: 0,
    turns: 2,
    gapMs: 50,
    silenceMs: 50,
    cutOff: true,
  });
  assert.equal(reportTiming({ reports: [], tries: 0, missing: "no result line" }).missing, "no result line");
  assert.equal(reportTiming({ reports: [], tries: 0 }).missing, "no report");
  assert.equal(reportTiming(factsOf(undefined, { missing: "invalid: signal is not the completion signal" })).missing, "invalid: signal is not the completion signal");
});

test("reportTiming: a pass that threw is missing, with its failure, unless the retries ran out", () => {
  assert.deepEqual(reportTiming(factsOf(undefined, { missing: "no result line" }), "claude-code exited with code 1 - rate limit"), {
    came: "missing",
    missing: "failed: claude-code exited with code 1 - rate limit",
    tries: 0,
  });
  assert.deepEqual(reportTiming(factsOf(undefined, { missing: "retries exhausted", tries: 5 }), "claude-code exited with code 1"), { came: "missing", missing: "retries exhausted", tries: 5 });
  // A thrown pass never counts as having its report.
  assert.equal(reportTiming(factsOf(reportOf()), "boom").came, "missing");
});

// ---- the call sites (burndown() needs Docker)

const source = readFileSync(join(import.meta.dirname, "../src/burndown.ts"), "utf8");

test("every pass reads what it said through saidOf, and the readers take it from the result", () => {
  assert.match(source, /const said = saidOf\(facts\?\.reports \?\? \[\]\);/);
  assert.match(source, /for \(const f of said\.followups\) ctx\.followUps\?\.push\(/);
  assert.match(source, /return Object\.assign\(r, \{ said, report \}\);/);
  for (const who of ["impl", "resolved", "merged", "after"]) assert.match(source, new RegExp(`\\b${who}\\.said\\.unmet`));
  assert.match(source, /gapOf\(r\.stdout, r\.said\)|reviewGap\(r, isCross\)/);
  assert.match(source, /gapOf\(after\.stdout, after\.said\)/);
  assert.match(source, /noteChangelog\(impl\.said\)/);
  assert.match(source, /noteChangelog\(r\?\.said\)/);
});

test("the pass records whether its report came, and timed puts it on the step's line", () => {
  assert.match(source, /capture\?\.finish\(\)/);
  assert.match(source, /ctx\.reportTimings\?\.set\(issue\.id, reportTiming\(facts\)\)/);
  assert.match(source, /ctx\.reportTimings\?\.set\(issue\.id, reportTiming\(facts, agentFailure\(error\)\)\)/);
  assert.match(source, /const reported = reportTimings\.get\(issue\);\n\s+reportTimings\.delete\(issue\);/);
  assert.match(source, /\.\.\.\(reported \? \{ report: reported \} : \{\}\),/);
  assert.match(source, /tickets: candidates,\n\s+reportTimings,/);
});

test("no source reads REPORT_SCHEMA but reportSchemaGone, and the tests' environment is scrubbed of it", () => {
  const agents = readFileSync(join(import.meta.dirname, "../src/agents.ts"), "utf8");
  assert.doesNotMatch(agents, /process\.env\.REPORT_SCHEMA/);
  assert.match(agents, /export const reportSchemaGone = /);
  assert.match(readFileSync(join(import.meta.dirname, "hermetic-env.ts"), "utf8"), /"REPORT_SCHEMA"/);
  assert.doesNotMatch(readFileSync(join(import.meta.dirname, "../src/cli.ts"), "utf8"), /CROSS_REVIEW, REPORT_SCHEMA,/);
});
