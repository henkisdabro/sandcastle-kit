// The issue-burndown orchestrator, for any project with a `.sandcastle/config.ts`.
//
//   Phase 0  Base    - every gate on the base commit, in the image; a red one
//                      stops the run before any agent starts (gates.ts).
//   Phase 1  Fan out - one sandbox per queued issue, own branch: implement,
//                      review (and optionally cross-review) on the same warm
//                      sandbox.
//   Phase 2  Gate    - the project's gates, run by the ORCHESTRATOR via
//                      exec(), never self-reported by an agent. A red gate
//                      gets a bounded repair pass fed its output, and a
//                      repair that turns it green is reviewed again.
//   Phase 3  Land    - on one worker beside the pipelines, each green branch merges
//                      to the base branch as it goes green, and its issue is
//                      closed with a comment. A branch that does not hold the
//                      base's tip is merged and gated in a sandbox first. Red
//                      branches, and green ones that change hooks/CI/install
//                      scripts, are left standing.
//   Phase 4  Verify  - the gates once more on the merged base branch, because
//                      two branches green on their own can be red together.
//
// Environment: TICKETS=1,2 (ISSUES is the older name; instead of the queue label), CONCURRENCY, DRY_RUN=1 (`sandcastle run 1 2
// --dry --concurrency N` set the same three),
// SANDCASTLE_TEST_RED_GATE=1, SKIP_BASE_GATES=1, plus the model variables in agents.ts and the
// machine-wide limits in pool.ts.

import { createSandbox, type Sandbox } from "@ai-hero/sandcastle";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { format } from "node:util";
import { agentFailure, configureAttribution, CROSS_REVIEW, CROSS_REVIEW_MODEL, COMPLETION_TIMEOUT_SECONDS, IMPL_MODEL, MODELS_LINE, passReport, REVIEW_MODEL, crossReview, implAgent, implementNote, type Override, type Report, type ReportFacts, resolveAgent, reviewWithFallback, ticketOverride } from "./agents.ts";
import { red, runApiKeyLine } from "./api-key.ts";
import { PERSON_MARK } from "./autonomy.ts";
import { localConfigLine, type Project } from "./config.ts";
import { BaseRedError, changedDockerfiles, exitWords, FAILING_TESTS_SHOWN, type Failure, type Gate, type GateRun, disjointReds, flakedTests, landingFlaked, threeRunsNote, failingTestFile, failingTests, failureKey, gateBase, gateLine, gateMs, gateRed, timingLines, requireGreenBase, hooksThatRanClean, stepTimes, timedGate, timedLandingGate, baseRecordedGreen, BASE_RED, withQueued, writeLandingLine, rewroteLine, runGates as gatesIn, setLoadHold, noteGreenCommit, type ProofKind, likelyLoad, loadMade, wholeTests, repairCheck, rerunRedVerify, verifyPlan, verifyBase, verifyFailing, VERIFY_LOG } from "./gates.ts";
import { blockedNote, blockerProblems, blockerResolver, blockerTicket, commentBlockLine, commentOnlyBlocks, openBlockers, openBlockersNow, refLabel, type Blocker } from "./blockers.ts";
import { assertGitConfigBaseline, assertGitUnchanged, assertWorktreeRecords, checkBeforeClose, disableHostGitGc, disableHostGitHooks, gitFingerprint, GuardStop, guardWords, holdAndReap, largeFiles, openOrAbandon, pinHostGitConfig, protectedChanges, protectedPlanLines, pruneBackup, recordGitConfigStart, removeOwnScratchOnExit, replaceRefsWarning, type Fingerprint } from "./guard.ts";
import { heldWords } from "./verdict.ts";
import { alwaysLoadedRules, alwaysLoadedSegment, checkHooks, hiddenReferences, reportHookCheck, unmatched, unmatchedLines, writePlan } from "./lean.ts";
import { openSandboxView, type SandboxView, sandboxPanes } from "./herdr.ts";
import { terminalHost } from "./terminal-host.ts";
import { coreStatusLine } from "./herdr-core.ts";
import { registerRun } from "./live-runs.ts";
import { agentBaseline, onNoPsi, cpuFields, cpuOf, peakOf, pressureFields, pressureOf, readMachineCpu, recordPeak, sampling } from "./peaks.ts";
import { isTicketState, type PlanUsage, type RunRecord, type TicketRecord, type TicketState } from "../mod/hooks/run-record.ts";
import { createSharedMeter, estimateBeside, estimateSlots, joinPool, leaseSlot, limit, limitWithSource, myShare, otherRuns, recordOfRun, setDemand, setLandingNear, sharedBelowAsk, type SlotClaim, type SlotLease, splitAtStart, startLines, uncountRoom, uncountSlot, usage, type WaitReason } from "./pool.ts";
import {
  addTokens, agentLogging, archiveFinishedLogs, assertCleanBase, baseIsTheRunsLine, forgetHead, gatesLog, holdAwake, keepAwake, landOnlyHead, limitResets, logAgentExit, logExpansionFailure, logSaysLimit, markLog, markPass, narrowReviewBase, NO_TOKENS, openStatusPane, preflight, readHeads, recordHead, releaseAwake, reviewedOnlyHead, sayStart,
  createLoadMeter, createTailFilter, namedTicketsFromEnv, recordPreflightFailure, recordRun, renderPrompts, runTokens, type Tokens, carriedKind, isRemainder, tokenLine, priceRun, typicalTimes, typicalGateMs, firstSlotWait, usedArgs, logOwner, implChangelogView, liveTokenWriter, peakContexts, createTokenCount, tokensNoteWords,
} from "./run.ts";
import { mergeCheckGap, mergeTree, NO_REPORT_NOTE_START, rebuildOnBase, resetMergeCheckGap, mergeTreeSupported, noteMissingObjects, rewrittenNote, splitStrays, namedStraysView, strayChanges, strayNote, type NamedStray } from "./resolution.ts";
import { kitVersion } from "./upgrading.ts";
import { resolveVersions, versionsLine } from "./versions.ts";
import { startClock, type StartClock } from "./start-clock.ts";
import { assertSetup, cpusLine, credentials, oomKills, oomNote, withOom, ensureImage, errorLine, machineSettings, ownCommitList, ownCommits, ownRange, projectApiKeySpend, recordFork, sandboxConfig, sandboxCpus, setupHook, sh, staleBaseParents } from "./sandbox.ts";
import { readDockerInfo, turnDockerInfo } from "./runtime.ts";
import { memoryLine, poolWarningsNow, sandboxMemory } from "./size.ts";
import { LATEST_ISSUE, ensureTriageLabel, makeTracker, readTicketState, TRACKER_READ_MS, trackerTokenUser, type Ticket, type Tracker } from "./tracker.ts";
import { closingReport, summary, turnOfHead } from "./report.ts";
import { notifyCommand, runNotify } from "./notify.ts";
import { type ResolvedSettings, resolveSettings, settingsGroup } from "./run-settings.ts";
import { type LoadPause, loadPauseLine, loadRecord } from "./load-pause.ts";
import { createPauseHandling, createUsagePause, crossReviewSkippedWords, readCodexAuth, showsCodexUsage, showsPlanUsage, usageLine, usageEndpointWindows, usagePauseLine, usageReadingLost, usageStop, type UsageWatch, watchUsage } from "./usage.ts";
import { execGate, lockWorktree, releaseBranchWorktree, unlockAll, unlockWorktree } from "./worktree-lock.ts";
import { OperatorError, reportedError, SlowStartError } from "./errors.ts";
import { hostIdentity, regensFor, resolveGenerated, shq } from "./generated.ts";
import { sandboxOpener } from "./land.ts";
import {
  carriedBranch, carriedMergeLine, conflictLine, createHostGit, rebuiltLine, landingOfTree, firstAttemptIdleRepairs, firstAttemptRepairs, firstAttemptReviewCommits, firstAttemptReviewLog, type From, greenCarriedLine, type HostGit, didMerge, isAncestor, type LandContext, landingSlotNote, landingWork, pipelineWorkers, type RedLanding, rememberFailed, repairFromRed, reviewCommitLines, reviewedCarriedLine, slotTurn, trackerMade,
} from "./landing.ts";
import { accountLanding, causeWords, type Context, createLedger, outcomesFile, personCommentsSince, repairWords, seenComments, stoppedLine, trustOf } from "./ledger.ts";
import { type Attempted, type Change, type Conflict, createFixBoard, createSchedule, fileShareLine, fileShareSummary, fileWaitNote, isDocFile, resolveHoldNote, sharesByFile, type FileShare, type FixBoard, type HoldChange, type Park, type Start, StoppedWhileParked, type StopCause, stoppedWaitNote, type TicketFiles } from "./schedule.ts";
import { holdForUsage, readPause } from "./detach.ts";
import { commitOf, expandTouches, parseTouches, unmergeableFiles } from "./touches.ts";
import { blockerChain } from "./lint.ts";
import { plainText } from "./plain-text.ts";

// Where they lived before landing.ts and ledger.ts; callers and tests still import them from here.
export { abortLanding, mergeBranch } from "./landing.ts";
export { closeComment, notLandedComment, pipelineOutcome, refusedRecord } from "./ledger.ts";

type Issue = Ticket;
type Outcome = {
  issue: string;
  branch: string;
  // "green", never "shipped": the pane titles said shipped while nothing had
  // landed, and the status table said queued - a run read as going in circles.
  status: "green" | "gate-failed" | "nochange" | "merged-earlier" | "held" | "conflict";
  /**
   * What its branch no longer merged onto the base with (`conflict`), found on the host before its review or its
   * gates: the pipeline stopped there, and the scheduler sends it back to resolve the merge (`conflictBefore`).
   */
  conflict?: Conflict;
  /** Why the kit held a finished branch for a person (`held`): nothing was handed back by an agent. */
  heldNote?: string;
  /** The agent handed the ticket back through the tracker's hold label (`nochange`), read as the pipeline ended (`handBack`). */
  handedBack?: boolean;
  commits: number;
  /** The branch tip the gates passed on; landing refuses a branch that moved since. */
  head?: string;
  reviewCommits: number;
  /** The review commits as `<short hash> <subject>` lines (`reviewCommitLines`): the merge comment lists them. */
  reviewLog?: string[];
  /** The repair passes that committed: one that changed nothing (the repairer judged the red a flake) is `idleRepairs`. */
  repairs: number;
  idleRepairs?: number;
  /** The last repair pass committed nothing and ended with `<verdict>outside-branch</verdict>` (`repairVerdict`): its line and the tests it judged flaky. */
  outside?: { line: string; tests: string[]; by?: string };
  /** Red twice on test timeouts while the machine's CPU pressure was high (`loadMade`): no repair pass; the ticket says to run it again when the machine is quiet. */
  loadRed?: true;
  gates: Gate[];
  /** Test ids the last red gate named. */
  failing?: string[];
  /** Test ids that went red on one run of a gate and green on a later one: a flake the re-runs ruled out. */
  flaked?: string[];
  /** Its branch had work from an earlier run: landing takes it first. */
  carried?: boolean;
  /** Repaired green, but the review of the repair failed: held, never merged unreviewed. */
  unreviewed?: boolean;
  /** What a reviewer said no gate exercises (its report's `ungated` items), for the closing summary. */
  ungated?: string;
  /** The `changelog` lines of the implementer's and reviewers' reports (`changelog: true`), for the closing summary. */
  changelog?: string[];
  /** How many `changelog` items were no changelog line (too long, a list, a commit sha) and were left out: the summary says so. */
  changelogDropped?: number;
  /** An agent answered with an empty `changelog` (or the item `none`) and no pass gave a line: the ticket needs no entry (not "no suggested line"). */
  changelogNone?: boolean;
  /** Why each dropped item was (`judgeChangelog`), as many as the pass that gave the lines saw; older records have none. */
  changelogDroppedWhy?: string[];
  /** The acceptance criterion an agent knowingly left undone (its report's `unmet` items): the branch lands, the ticket stays open. */
  unmet?: string;
  /** What a reviewer said in prose about a gap it filed neither as a `followups` nor as an `unmet` item (`gapOf`), for the closing summary. */
  gap?: string;
  /** The cross-review was skipped for Codex's plan limit: the line said, for the closing summary. */
  crossSkipped?: string;
};

/**
 * A green branch's conflict resolution the kit held (`strayChanges`). The branch is a finished one,
 * so it reports what it carries - its commits and the gates it passed at its green head - not the
 * nothing of a ticket that did no work.
 */
export const heldResolution = (issue: string, branch: string, heldNote: string, carried: Pick<Outcome, "commits" | "reviewCommits" | "gates"> & Partial<Pick<Outcome, "repairs" | "idleRepairs">>): Outcome => ({
  issue,
  branch,
  status: "held",
  heldNote,
  repairs: 0,
  ...carried,
});

/** Whether a pass's last iteration returned a valid report and, when not, why (`pass`). An agent with no capture counts as no report. */
export type PassReport = { came: boolean; missing?: string };

/**
 * The hold for a pass that returned without a valid report (missing, cut off, invalid, retries exhausted): an implement pass
 * with commits or a Claude review pass. Its unmet criteria are unknown, so it must not land (fail-closed, as ADR 0006 has the
 * guards); the branch is kept. `undefined` when the report came. A pass that threw never gets here (`pass` throws), and a Codex
 * cross-review, a repair or a resolve never holds. `handBack` is the agent's `<report>` where the tracker is one agents do not
 * write to: the ledger drops the comment that would have carried it, so the note does.
 */
export const noReportHold = (ref: string, id: string, who: "implementer" | "reviewer", report: PassReport, handBack?: string): { heldNote: string; log: string; note: string } | undefined => {
  if (report.came) return undefined;
  const heldNote = `the ${who} ${NO_REPORT_NOTE_START} (${report.missing ?? "no report"})`;
  return {
    heldNote,
    log: `${ref}: ${heldNote} - held for a human.`,
    note: `Sandcastle held this: ${heldNote}, so its unmet criteria are unknown. Read the branch, then \`sandcastle requeue ${id}\` to run it again.${handBack ? `\n\n${handBack}` : ""}`,
  };
};

/**
 * The kept worktree of a pipeline that ended with no commits: the agent finished and its commit
 * was refused (a git hook, a full disk, a signing failure), so Sandcastle kept the worktree for
 * its uncommitted files. That is not "nothing to change" - the work exists.
 */
export const keptFor = (o: Pick<Outcome, "issue" | "status" | "commits">, kept: { issue: string; path: string }[]) =>
  o.status === "nochange" && o.commits === 0 ? kept.find((k) => k.issue === o.issue) : undefined;

/** A kept worktree as the record shows it: relative to the project, as the worktrees live in .sandcastle/worktrees/<name>. */
export const keptPath = (root: string, path: string) => {
  const inside = relative(root, path);
  return inside && !inside.startsWith("..") && !isAbsolute(inside) ? inside.split(sep).join("/") : path;
};

/** The run's own steps, timed beside a ticket's states: they are the run line's `stage`, never a ticket's state. */
type Stage = "image" | "preflight" | "hook check" | "base gates" | "verify";

/**
 * The `.git` check at a pipeline's end, in its `finally`, before its sandbox closes (Sandcastle's close runs
 * `git status` on the host in the worktree). A failure is kept (`kept`) for the attempt, which stops the run with
 * it, and never thrown: thrown from the `finally`, it replaced a red or no-change pipeline's result, which was then
 * recorded as a finished branch that "lands on a later run".
 */
export const settleAfter = async (settle: () => Promise<void>, kept: (error: unknown) => void): Promise<void> => {
  try {
    await settle();
  } catch (error) {
    kept(error);
  }
};

/**
 * What one attempt reports of its pipeline: what it returned or threw, and the `.git` check after
 * it (`check`, when that failed), which stops the run. A green branch is then stopped - finished,
 * it lands on a later run; any other result keeps its own ending, and a crash its own error.
 * `limited`: the crashed pipeline's agent hit the plan's usage limit.
 */
export const attempted = (issue: string, result: PromiseSettledResult<Outcome>, check?: { error: unknown }, limited: { resets?: string } | boolean = false): Attempted<Outcome, Outcome> => {
  const tampered: StopCause[] = check ? [{ kind: "tampered", error: check.error }] : [];
  // Parked by a pause when the run stopped: thrown on to the scheduler, which ends it as parked, with the check -
  // dropped, a `.git` change found after a non-safety stop went unreported, as no check closes the run.
  if (result.status === "rejected" && result.reason instanceof StoppedWhileParked) throw new StoppedWhileParked(tampered);
  if (result.status === "rejected") return { kind: "crashed", error: result.reason, causes: [...tampered, ...(limited ? [{ kind: "plan limit" as const, ticket: issue, ...(typeof limited === "object" && limited.resets !== undefined && { resets: limited.resets }) }] : [])] };
  const value = result.value;
  if (value.status === "green" || value.status === "merged-earlier") return check ? { kind: "stopped", cause: tampered[0] } : { kind: "green", green: value };
  // Never pushed on as green: the gates vouched for no commit of it. The requeue-once rule decides what comes next.
  if (value.status === "conflict" && value.conflict) return { kind: "conflict", outcome: value, conflict: value.conflict, ...(check && { causes: tampered }) };
  return { kind: "pipeline", outcome: value, ...(check && { causes: tampered }) };
};

/**
 * An agent that can write to the tracker (GitHub) hands a ticket back itself - hold label on, queue
 * label off - and commits nothing, so its pipeline ends as nochange. Read in the attempt as the
 * pipeline ends, so its ending arrives complete: reported as "nothing to change", a question for a
 * human read as a ticket that needed no work. Work left uncommitted is a refused commit, not a
 * hand-back; a dry run's agents write nothing; an unreadable tracker leaves it "no change".
 */
export const handBack = async (o: Outcome, tracker: Pick<Tracker, "agentsWrite" | "get" | "getAsync">, at: { uncommitted: boolean; dryRun: boolean }): Promise<Outcome> => {
  if (!tracker.agentsWrite || at.dryRun || o.status !== "nochange" || at.uncommitted) return o;
  try {
    return (await readTicketState(tracker, o.issue)).held ? { ...o, handedBack: true } : o;
  } catch {
    return o;
  }
};

/**
 * The check beside the tracker's word before a pipeline starts (every pipeline: a carried branch that only lands or
 * only gets a review, and a second attempt too): a queued GitHub ticket by an author who is no owner, member or
 * collaborator, which that author wrote or edited after the queue label was last added, is held for a person, who reads
 * the change and accepts it with `sandcastle requeue` (a new label time). `held`: the note the ticket is held with.
 * `unread`: the read failed or was given up, so the ticket is not started this turn and stays queued - a GitHub
 * hiccup must not move tickets to the hold label. A tracker with no such read (ticket files) is never asked.
 * An edit made after the pipeline starts is not caught: the check is at start only.
 */
export const outsiderEdit = async (tracker: Pick<Tracker, "editedSinceQueued">, id: string, runStart: number, limitMs = TRACKER_READ_MS): Promise<{ kind: "held"; why: string; note: string } | { kind: "unread"; why: string } | undefined> => {
  if (!tracker.editedSinceQueued) return undefined;
  let change: string | undefined;
  try {
    change = await tracker.editedSinceQueued(id, runStart, limitMs);
  } catch (error) {
    return { kind: "unread", why: `could not read whether its author edited it after it was queued (${errorLine(error)}); not started this turn, it stays queued` };
  }
  if (!change) return undefined;
  const why = `its author changed it after it was queued (${change})`;
  return { kind: "held", why, note: `Sandcastle held this: ${why}. Read it, then \`sandcastle requeue ${id}\` to run it.` };
};

// What an issue's pane and sidebar entry say when its pipeline ends - the
// status table's words, so the two never disagree.
const finishWord = (o: Outcome) =>
  ({ green: "ready to land", "gate-failed": "gate red", nochange: "no change", "merged-earlier": "ready to land", held: "needs a human", conflict: "merge conflict" })[o.status];

// A fence one backtick longer than any run inside, so gate output cannot
// close it and carry on as prompt text.
const fence = (text: string) => {
  const f = "`".repeat(Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length)) + 1);
  return `${f}\n${text}\n${f}`;
};

// The last tag wins, an example or a placeholder ("...") does not count, and
// a hand-back only stands if nothing was reported after it.
const tags = (text: string) => {
  const last = (name: string) =>
    [...text.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, "g"))]
      .map((m) => ({ text: m[1].trim(), at: m.index! }))
      .filter((m) => m.text && m.text !== "...")
      .at(-1);
  const report = last("report");
  const blocked = last("blocked");
  return blocked && (!report || blocked.at > report.at) ? { blocked: blocked.text } : { report: report?.text };
};

/**
 * A repair pass that judged the red outside its branch (`<verdict>outside-branch</verdict>`, as `prompts/repair.md` asks) and
 * the line it gave: `Flaky: <the failing tests as the gate output names them>`. The last verdict tag counts; a line is the
 * verdict's own without the tests too.
 *
 * The `tests` are ids of the red run the repair was given (`failing`: `wholeTests` of its failure), never the agent's prose,
 * which a `;` inside a title or another wording of the same test would split or multiply. An id is kept when its test name
 * (the text after its last `::`, else the whole id: a vitest or jest id is the file path) occurs in the line; a line that
 * names something matching no id keeps every id. No line, `Flaky: none` (with or without a reason after it) or no readable
 * ids (a lint or type gate, a clipped output) give no tests.
 */
export const repairVerdict = (text: string, failing: string[] = []): { line: string; tests: string[] } | undefined => {
  const at = [...text.matchAll(/<verdict>\s*outside-branch\s*<\/verdict>/g)].at(-1);
  if (!at) return undefined;
  const line = [...text.matchAll(/^[ \t]*Flaky:[ \t]*(.+)$/gm)].map((m) => m[1].trim()).filter((l) => l && l !== "...").at(-1);
  // `Flaky: none - <why>` names nothing either: its words would match no id and record every one.
  if (!line || !failing.length || /^none\b/i.test(line)) return { line: line ?? "", tests: [] };
  const named = testsNamed(line, failing);
  return { line, tests: named.length ? named : [...failing] };
};

/**
 * The ids of `failing` (a red run's tests, `wholeTests` of its failure) that `text` names: an id is named when its test name
 * (the text after its last `::`, else the whole id: a vitest or jest id is the file path) occurs in the text. One rule for the
 * repair's `Flaky:` line (`repairVerdict`) and for a repair's follow-ups (`FollowUp.tests`), so the two cannot drift.
 */
export const testsNamed = (text: string, failing: readonly string[]): string[] =>
  failing.filter((id) => {
    const cut = id.lastIndexOf("::");
    const name = cut >= 0 ? id.slice(cut + 2) : id;
    return name !== "" && text.includes(name);
  });

// A spent plan allowance fails every issue after it the same way, each one
// after paying for a sandbox and an install. The first one stops the queue.
// Only what each log's latest pass wrote counts (`passStarts`), as in `passHitLimit`: a re-run that fails early would
// otherwise read the limit message of the pass before it and stop the queue for the wrong reason.
export const hitLimit = (root: string, issue: string) => planLimit(root, issue) !== undefined;

/** The limit a ticket's agent hit, with the reset time its line gives when it gives one; undefined when none. Same reading as `hitLimit`. */
export const planLimit = (root: string, issue: string): { resets?: string } | undefined => {
  const logs = join(root, ".sandcastle/logs");
  if (!existsSync(logs)) return undefined;
  let found: { resets?: string } | undefined;
  for (const f of readdirSync(logs)) {
    // Not the .jsonl sidecar: its last lines are raw tool results, and a file the agent merely read could say "usage limit".
    if (!f.endsWith(".log") || logOwner(f) !== issue) continue;
    const log = readFileSync(join(logs, f));
    const from = passStarts.get(f) ?? 0;
    const text = log.subarray(log.length < from ? 0 : from).toString("utf8");
    if (!logSaysLimit(text)) continue;
    const resets = limitResets(text);
    found = { ...found, ...(resets !== undefined && { resets }) };
  }
  return found;
};

// Where each agent log's latest pass began, by the log's file name (they all live in .sandcastle/logs): Sandcastle appends a re-run to the same log.
export const passStarts = new Map<string, number>();

// How many bytes a pass's readable log holds before the pass starts. Sandcastle appends to the same log when a pass runs
// again, so what the pass itself wrote is what follows this offset.
const logSize = (logging: { type?: string; path?: string } | undefined) => {
  try {
    return logging?.type === "file" && typeof logging.path === "string" ? statSync(logging.path).size : 0;
  } catch {
    return 0;
  }
};

// Whether this pass's own readable log ends saying the allowance is spent: not another pass's of the ticket, whose log an
// earlier run may have left that way, so a pass that failed for another reason is never taken for the limit. Only what the
// pass wrote after `from` counts: a re-run that fails early writes fewer lines than the tail `logSaysLimit` reads, and the
// limit message of the pass before it would be read again.
const passHitLimit = (logging: { type?: string; path?: string } | undefined, from: number) => {
  try {
    if (logging?.type !== "file" || typeof logging.path !== "string") return false;
    const log = readFileSync(logging.path);
    // A log shorter than before the pass was rewritten, not appended to: all of it is this pass's.
    return logSaysLimit(log.subarray(log.length < from ? 0 : from).toString("utf8"));
  } catch {
    return false;
  }
};

// A report's `ungated` items: what a person should check because no gate exercises the change. One line,
// cut to UNGATED_MAX at a word with a closing "…" (the report then points at the review log).
export const UNGATED_MAX = 2000;
export const cutAtWord = (text: string, max: number): string => {
  if (text.length <= max) return text;
  // Room for the "…"; back up to the last space so no word is left half-written, unless
  // the head is one unbroken run (a path or URL), which is cut where it stands.
  const head = text.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  return `${(space > 0 ? head.slice(0, space) : head).trimEnd()}…`;
};
/**
 * Several agents' notes as one: each trimmed, one trailing "." taken off (an ellipsis keeps its dots) so the "; " joint
 * does not read ".;", repeats dropped after that (the first one's text stays), and a final "." put back when the last
 * note ended in a single one.
 */
export const joinNotes = (items: string[]): string => {
  const seen = new Set<string>();
  const kept: { given: string; body: string }[] = [];
  for (const raw of items) {
    const given = raw.trim();
    if (!given) continue;
    const body = given.endsWith(".") && !given.endsWith("...") ? given.slice(0, -1) : given;
    if (seen.has(body)) continue;
    seen.add(body);
    kept.push({ given, body });
  }
  const last = kept.at(-1)?.given ?? "";
  const single = last.endsWith(".") && !last.endsWith("..");
  return kept.map((k) => k.body).join("; ") + (single ? "." : "");
};
// The texts of every `<tag>...</tag>` an agent put on lines of its own, in order (only `<stray>`: the hand-back and
// the repair's verdict have their own readers, and a pass's outcome comes from its report). A tag named in
// prose - inside inline code, a fenced block or mid-sentence - is the agent explaining, not
// reporting, and the lazy match would otherwise run from that mention to the next real closing
// tag and record the prose between. So fenced blocks are blanked first, then the opening tag must
// start its line and the closing tag end one (the prompts ask for "a line of its own"); the
// content may still wrap over several lines but never holds another opening tag. A fence never closed blanks nothing: dropping a real
// tag after a stray one costs more than reading a mention.
// `attrs`: an opening tag may carry attributes (`<stray path="...">`), returned beside the text; only a tag
// asked for with `withAttrs` takes any.
const ownLineMatches = (text: string, tag: string, withAttrs = false): { attrs: string; text: string }[] => {
  const unfenced = text.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, "");
  // A tag quoted in inline code inside the line (``Moved `<stray>` handling: ...`` is no tag) is the line's
  // words, not a tag: its brackets are masked while matching, so the line is neither cut there nor refused.
  const masked = unfenced.replace(/`[^`\n]+`/g, (code) => code.replace(/</g, "\uE000").replace(/>/g, "\uE001"));
  const unmask = (t: string) => t.replace(/\uE000/g, "<").replace(/\uE001/g, ">");
  const open = withAttrs ? `<${tag}(?:[ \\t]+([^<>\\n]*?))?[ \\t]*>` : `<${tag}()>`;
  return [...masked.matchAll(new RegExp(`^[ \\t]*${open}((?:(?!<${tag}[ \\t>])[\\s\\S])*?)</${tag}>[ \\t]*$`, "gm"))].map((m) => ({ attrs: unmask(m[1] ?? ""), text: unmask(m[2]) }));
};
// A report's item as one line: whitespace folded; empty and the echoed placeholder "..." are no line.
// Plain text first: the line is stored in the run record and printed in the summary, and an agent can be steered into
// writing an escape sequence that would reach the user's terminal there.
const oneLine = (raw: string | undefined): string | undefined => {
  const said = raw === undefined ? undefined : plainText(raw).replace(/\s+/g, " ").trim();
  return said && said !== "..." ? said : undefined;
};
// A report's `unmet` items: the acceptance criteria an agent knowingly left undone. An item with `who: "person"` says the
// remainder needs a person (access, a deploy, a human-only file, a decision): the note keeps that as `PERSON_MARK` in
// front, so the run record's `unmet` carries it to the report and the status view, and no other run is spent on it (`needsDecision`).
const unmetNote = (said: string, byPerson: boolean) => cutAtWord(byPerson && !said.startsWith(PERSON_MARK) ? PERSON_MARK + said : said, UNGATED_MAX);
// The resolver's `<stray path="...">reason</stray>` lines: each cleanly merged file it had to change, and why. Read like
// every own-line tag, so a tag named in prose or code is no claim; a line with no path or no reason names nothing.
export const strayNamesOf = (text: string): NamedStray[] =>
  ownLineMatches(text, "stray", true).flatMap((m) => {
    const path = m.attrs.match(/(?:^|\s)path\s*=\s*(["'])(.+?)\1/)?.[2]?.trim();
    const why = m.text.replace(/\s+/g, " ").trim();
    return path && why && why !== "..." ? [{ path, why: cutAtWord(why, 300) }] : [];
  });
// What a full review is shown of the implementer's `unmet` items: their words are dropped from the ticket's
// leftovers once a full review ran (`left`), so the reviewer must finish the criterion or restate it, or it is lost.
// Empty when the implementer gave none, so the prompt carries no heading over nothing.
export const implUnmetView = (unmet: string | undefined): string =>
  unmet
    ? "# What the implementer left undone\n\nThe implementer's report listed this under `unmet`, naming an acceptance criterion it knowingly left undone:\n\n" +
      `> ${unmet}\n\n` +
      "Finish it yourself, or restate it in your own report's `unmet` items. A criterion your report neither " +
      "finishes nor restates is dropped from the ticket as done.\n\n"
    : "";

// How much of the implementer's final message a full review is shown: the prompt asks the implementer for about 20 lines.
export const IMPL_SAID_MAX = 4000;
// An implementer's whole final message, with the completion signal (an own-line `<promise>` block) and fenced blocks taken out first: a caveat ("I did not check that the new test fails without the
// change") sits anywhere in its prose, usually in a list mid-message with a status line after it, and no other pass
// reads that prose. Cut at a word to IMPL_SAID_MAX; undefined when the message has no prose. A `<report>` keeps its
// words and loses only its tags: with a tracker agents do not write to, the implementer's prose for the ticket,
// caveat and all, is in it.
export const implementerSaidOf = (text: string): string | undefined => {
  const prose = text
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, "")
    .replace(/^[ \t]*<promise\b[^>\n]*>[\s\S]*?<\/promise>[ \t]*$/gm, "")
    .replace(/<\/?report>/g, "")
    .replace(/(\n[ \t]*){3,}/g, "\n\n")
    .trim();
  return prose ? cutAtWord(prose, IMPL_SAID_MAX) : undefined;
};
// What a full review is shown of it, for `IMPL_SAID`: the message quoted, with the ask to make any check the
// implementer says it did not make. Empty when there is none, so the prompt carries no heading over nothing.
export const implSaidView = (said: string | undefined): string =>
  said
    ? "# What the implementer said\n\nThe implementer's final message, quoted as it wrote it. If it says " +
      "it did not check something (a test not shown to fail without the change, a platform it did not run), make that check yourself " +
      "before you accept the claim:\n\n" +
      `${said.split("\n").map((l) => `> ${l}`.trimEnd()).join("\n")}\n\n`
    : "";

// The `changelog` items of an agent's report, each one line, in order. Every item counts, not the last alone: a
// ticket may need several lines. An empty item or the echoed placeholder "..." does not count. A changelog line is
// one or two sentences, so an item that is longer than CHANGELOG_MAX, spans list items or holds a commit sha is an
// agent's whole message, not a line: it is counted in `dropped` and never shown, least of all cut off. `none` or
// `n/a` alone in an item (any case, a full stop allowed) is no line, and `none: true` says an agent gave it (the
// key is absent otherwise); an empty `changelog` list is the same answer (`saidOf`).
export const CHANGELOG_MAX = 500;
const saysNone = /^(?:none|n\/a)\.?$/i;
const listItem = /^[ \t]*(?:[-*+•]|\d+[.)])[ \t]/m;
const commitSha = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/;
// `why` has one entry per dropped item, in order: what the closing summary says of it (`droppedWords`).
export type ChangelogScan = { lines: string[]; why: string[]; none?: true };
// The rules for each text an agent gave as a changelog line.
const judgeChangelog = (raws: readonly string[]): ChangelogScan => {
  const lines: string[] = [];
  const why: string[] = [];
  let none = false;
  for (const raw of raws) {
    const said = oneLine(raw);
    if (!said) continue;
    if (saysNone.test(said)) none = true;
    else if (said.length > CHANGELOG_MAX) why.push(`too long (${said.length} characters)`);
    else if (listItem.test(raw)) why.push("spans list items");
    else if (commitSha.test(said)) why.push("holds a commit sha");
    else lines.push(said);
  }
  return { lines, why, ...(none ? { none: true as const } : {}) };
};

/** A ticket's dropped items as the run keeps them: how many, and why where a pass said (an older record has a count alone). */
export type ChangelogDrops = { count: number; why: string[] };

// Adds one pass's lines to the ticket's and returns how many items were no line. A full review that gives
// any lines gives the full set for the branch (its prompt asks it to restate the implementer's along with
// its own), so its set replaces the earlier one: a rewording then shows once however few words it shares,
// and a distinct change that shares words is not dropped for it. The items the implementer's report had
// dropped went with that message: `drops`, when given, becomes the review's own. A narrow pass (after a
// conflict resolution, a base merge or a repair) sees only what it reviewed, not the branch: its set is
// lines for what it changed itself, so it adds to the earlier set - replacing would drop every line the
// implementer gave - and its drops are added. A pass that gives none (no item, or only `none`) leaves the
// earlier set standing and adds its drops. Two lines of one pass are two changes, however alike their words ("`size --json`
// prints ..." and "`status --json` prints ...").
export const addChangelog = (have: string[], read: ChangelogScan, narrow = false, drops?: ChangelogDrops): number => {
  const replaces = !!read.lines.length && !narrow;
  if (drops) {
    if (replaces) {
      drops.count = read.why.length;
      drops.why = [...read.why];
    } else {
      drops.count += read.why.length;
      drops.why.push(...read.why);
    }
  }
  if (!read.lines.length) return read.why.length;
  if (narrow) {
    for (const line of read.lines) if (!have.includes(line)) have.push(line);
  } else have.splice(0, have.length, ...read.lines);
  return read.why.length;
};

/** A problem outside its ticket that an agent named in a `followups` item: the kit files it for triage once the run has landed. */
export type FollowUp = {
  title: string;
  evidence: string;
  /** The title as the agent wrote it, only when `title` was cut to `FOLLOWUP_TITLE_MAX`. */
  fullTitle?: string;
  from: string;
  phase: string;
  /** Set for a repair pass's line only: the ids of the red run it was given that its title or evidence names (`testsNamed`). Lines naming one test are one issue whichever ticket said them. */
  tests?: string[];
};
/** A repair pass's follow-up tagged with the tests of the red run it names (`testsNamed`); nothing for another pass or no match. */
const testsOfRepair = (phase: string, f: { title: string; evidence: string }, failing: readonly string[] | undefined): { tests?: string[] } => {
  const tests = phase === "repair" && failing ? testsNamed(`${f.title}\n${f.evidence}`, failing) : [];
  return tests.length ? { tests } : {};
};
/**
 * A follow-up as the run record keeps it: `id` is the ticket filed, absent in a dry run (which files nothing) or when filing failed (`failed`).
 * `evidence` (whole, absent when the agent gave none) and `fullTitle` (only when `title` was cut) are what a person filing it by hand
 * needs from the summary instead of the agents' logs; `title` stays the de-duplication key and the filed issue's title.
 */
export type FiledFollowUp = { title: string; from: string; phase: string; evidence?: string; fullTitle?: string; id?: string; failed?: string };
/** The record's entry for a follow-up heard: the evidence and the uncut title only when there are some. */
const recordedOf = (f: FollowUp): FiledFollowUp => ({
  title: f.title,
  from: f.from,
  phase: f.phase,
  ...(f.evidence ? { evidence: f.evidence } : {}),
  ...(f.fullTitle ? { fullTitle: f.fullTitle } : {}),
});

// A ticket title is short: a longer one is a paragraph, cut at a word. GitHub refuses more than 256.
export const FOLLOWUP_TITLE_MAX = 120;
// Every `followups` item of a report, in order, as `title - evidence`. An agent that
// left a problem in prose lost it (nobody reads the message), so the kit reads these and files them.
// The title is what comes before the first " - " outside double quotes ("...", “...”) and backticks, so a
// title quoting UI text or a command that holds one keeps it; with none outside them (an unclosed quote)
// it is the first " - ". The first and not the last: the evidence is often a command and its output.
// The echoed placeholder counts for nothing.
const titleSplit = (said: string): number => {
  let quote = "";
  for (let i = 0; i < said.length; i++) {
    const c = said[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"') quote = '"';
    else if (c === "“") quote = "”";
    else if (c === "`") quote = "`";
    else if (said.startsWith(" - ", i)) return i;
  }
  return said.indexOf(" - ");
};
const readFollowUps = (raws: readonly string[]): Omit<FollowUp, "from" | "phase">[] =>
  raws.flatMap((raw) => {
    const said = oneLine(raw);
    if (!said || said === "title - one line of evidence") return [];
    const at = titleSplit(said);
    const title = (at > 0 ? said.slice(0, at) : said).trim();
    const cut = cutAtWord(title, FOLLOWUP_TITLE_MAX);
    return [{ title: cut, ...(cut !== title ? { fullTitle: title } : {}), evidence: at > 0 ? said.slice(at + 3).trim() : "" }];
  });

/** What a Claude pass said of its work, in its report or reports (`saidOf`). */
export type Said = { unmet?: string; ungated?: string; changelog: ChangelogScan; followups: Omit<FollowUp, "from" | "phase">[] };

/**
 * What a pass said of its work, from the reports its iterations returned (`ReportFacts.reports`, oldest first). `unmet` and
 * `ungated` are the last report's alone (an earlier iteration's unmet criterion may be finished by the last); the changelog
 * lines and the follow-ups are the union across every report, so a follow-up an earlier iteration named is still filed. An
 * empty `changelog` list in the last report is the answer `none`. With no report there is nothing to read: no `none` either,
 * and an earlier iteration with no report adds nothing.
 */
export const saidOf = (reports: readonly Report[]): Said => {
  const last = reports.at(-1);
  if (!last) return { changelog: { lines: [], why: [] }, followups: [] };
  const items = last.unmet.assessed ? last.unmet.items.flatMap((i) => { const t = oneLine(i.text); return t ? [{ who: i.who, text: t }] : []; }) : [];
  const unmet = items.length ? unmetNote(joinNotes(items.map((i) => i.text)), items.some((i) => i.who === "person")) : undefined;
  const ungatedItems = last.ungated.flatMap((u) => oneLine(u) ?? []);
  const changelog = judgeChangelog(reports.flatMap((r) => r.changelog));
  return {
    unmet,
    ungated: ungatedItems.length ? cutAtWord(joinNotes(ungatedItems), UNGATED_MAX) : undefined,
    changelog: last.changelog.length ? changelog : { ...changelog, none: true },
    followups: readFollowUps(reports.flatMap((r) => r.followups)),
  };
};

/** One pass's report as the step's timings line records it (`reportTiming`). */
export type ReportTiming = { came: "report" | "missing"; missing?: string; tries?: number; turns?: number; gapMs?: number; silenceMs?: number; cutOff?: true };

/**
 * Whether the report came, for the step's timings line. `failed` is `agentFailure`'s text for a pass that threw: it came
 * to nothing (`missing: failed: ...`) unless the capture saw the retries run out, which is the better reason. With no
 * report, `came` is `missing` and `missing` keeps the reason. (An older line's `came` may be `tags`: nothing reads it.)
 */
export const reportTiming = (facts: ReportFacts, failed?: string): ReportTiming => {
  const common = {
    ...(facts.tries !== undefined ? { tries: facts.tries } : {}),
    ...(facts.turns !== undefined ? { turns: facts.turns } : {}),
    ...(facts.gapMs !== undefined ? { gapMs: facts.gapMs } : {}),
    ...(facts.silenceMs !== undefined ? { silenceMs: facts.silenceMs } : {}),
    ...(facts.cutOff ? { cutOff: true as const } : {}),
  };
  // The capture's own reason is the better one: the retries that ran out (Claude), or the code of a turn Codex failed (`failed: invalid_json_schema`).
  if (failed !== undefined) return { came: "missing", missing: facts.missing === "retries exhausted" || facts.missing?.startsWith("failed: ") ? facts.missing : `failed: ${failed}`, ...common };
  if (facts.report) return { came: "report", ...common };
  return { came: "missing", missing: facts.missing ?? "no report", ...common };
};
// A reviewer that names a known gap in prose and files it as neither a `followups` nor an `unmet` item
// of its report loses it: nobody reads the message. The words that name one, as a person writes them ("left alone",
// "remains", "a gap", "not fixed"); the wording of the prompts alone did not hold.
const GAP_WORDS = /\b(?:left\s+(?:alone|unfixed|as\s+is|undone)|remains?|remaining|gaps?|not\s+(?:fixed|addressed|handled)|unfixed|unaddressed|still\s+(?:fails?|broken|wrong))\b/i;
// What the same words say when they report there is nothing left ("nothing remains", "no gaps", "no remaining
// issue"), and a thing that "remains green" or "remains unchanged" - or "unaffected", the platform sentence
// every review prompt asks for, which would otherwise list nearly every merged ticket. Also "the remaining tests
// pass", "every remaining criterion is met" ("all 36 remaining ... match" too) and a test that "covers the gap the
// ticket describes": a first run flagged each of these as a gap. And a remaining thing the reviewer calls right
// ("the only remaining mention is in past entries, which is correct"), and an omission the ticket itself asked
// for ("left alone, as the ticket asked"). And prose about a gap already dealt with: "Gap fixed.", "were rightly left
// alone", "each unfixed case" of a test, "the branch had opened this gap" and remaining things that are "different
// rules that still apply". Narrowly: "every unfixed caller still reads the old key" and "the remaining issues that
// still apply ... are not fixed" are real gaps, and a negation matches its clause (`isGap` splits a sentence at a contrast).
// Also "filled two gaps in the tests" (or "to fill the one gap the implementer named"), a time between events ("three 0.6 s gaps") and the word naming the kit's own
// gap sentence or gap test files: each read as a gap in one run's closing summary.
const GAP_NEGATED =
  /\b(?:nothing|none|no|neither|without|zero)\b(?:\s+\w+){0,3}?\s+(?:remains?|remaining|gaps?)\b|\bremains?\s+(?:unchanged|unaffected|untouched|green|correct|valid|intact|passing|accurate|true|compatible|in\s+place|the\s+same|as\s+(?:is|before|it\s+was))\b|\b(?:no|nothing|none)\b[^.]*\bleft\s+(?:alone|unfixed)\b|\b(?:every|each|all(?:\s+the)?)\s+(?:\d+\s+)?remaining\b|\bremaining\s+(?:\w+\s+){0,3}?(?:pass(?:es|ed)?|(?:is|are)\s+(?:met|green|fine|done)|hold)\b|\b(?:covers?|covered|clos(?:es|ed|e)|fill(?:s|ed)?|fix(?:es|ed)?|address(?:es|ed)?)\s+(?:(?:the|this|that)\s+(?:one|only|last)\s+|(?:the|this|that|a|one|two|three|both|all|these|those|\d+)\s+)gaps?\b|\b\d[\d.]*\s*(?:ms|s|sec|seconds?|m|min|minutes?)\s+gaps?\b|\bgap\s+(?:sentences?|tests?|test\s+files?|files?|lines?|detector|words?)\b|\bremaining\b.*,\s*which\s+(?:is|are)\s+(?:correct|fine|expected|intended|deliberate|ok(?:ay)?)\b|\bleft\s+alone,?\s+as\s+the\s+(?:ticket|issue|brief)\s+(?:asked|said|says|required?|requires|specified|wanted|directed|instructed)\b|\b(?:rightly|correctly|properly|deliberately|intentionally)\s+left\s+(?:alone|as\s+is|unfixed)\b|\bgaps?,?\s+(?:is\s+|was\s+|now\s+|has\s+been\s+)?(?:fixed|closed|addressed|covered)\b|\b(?:each|every)\s+unfixed\s+(?:case|run|test)s?\b(?![^.]*\bstill\b)|\bhad\s+(?:opened|introduced|created|caused)\s+(?:this|the|that|a)\s+gap\b|\bremaining\s+(?:\w+\s+){0,3}?(?:are|is)\s+(?:different|other|separate|unrelated)\b/i;
// A gap reported with its fix ("found one gap ... and fixed both"). It says nothing of what follows it: in "I fixed
// all the typos; one gap remains in the README" the gap is after the fix, and "I have not fixed it" and "I have not yet fixed it" are no fix.
const GAP_FIXED = /\bfound\b.*\band\s+fixed\b|(?<!(?:\bnot|\bnever|n't)\s+(?:(?:yet|fully|really|actually|properly)\s+)?)\bfixed\s+(?:both|all|each|it|them|these|those)\b/i;
// A contrast ends a clause: a negation in one ("I fixed the gap in src, but the same gap remains in skill/run.md")
// must not hide a gap named in the other. A semicolon ends one too.
const CONTRAST = /;|,?\s+but\s+/i;
const isGap = (sentence: string): boolean => {
  const clauses = sentence.split(CONTRAST);
  // A fix reports the gaps before it ("found a gap, but fixed it"), so only the clauses from the last fix on count.
  const fix = clauses.findLastIndex((c) => GAP_FIXED.test(c));
  return clauses.slice(Math.max(fix, 0)).some((clause) => {
    if (!GAP_WORDS.test(clause) || GAP_NEGATED.test(clause)) return false;
    const fixed = GAP_FIXED.exec(clause);
    return !fixed || isGap(clause.slice(fixed.index + fixed[0].length));
  });
};
// A line that is a heading, not a sentence: a Markdown heading, or a short bold label ("**Checked and left as
// is**"). It would otherwise join the paragraph under it and be quoted with it.
const MD_HEADING = /^#{1,6}\s/;
const BOLD_LINE = /^((?:[-*+•]\s+)?)(?:\*\*([^*]+)\*\*|__([^_]+)__):?$/;
const LABEL_WORDS = 6;
// A wholly bold line is a label only when its text reads like one: at most six words, no sentence punctuation,
// and no colon with words after it. A reviewer who writes the gap itself in bold ("**One gap remains: the
// Linux path is untested.**") has said a sentence, which is read as prose with its bold markers dropped.
const boldLine = (line: string): { label: boolean; prose: string } | undefined => {
  const m = BOLD_LINE.exec(line);
  if (!m) return undefined;
  const inner = (m[2] ?? m[3]).trim().replace(/:$/, "");
  const label = !/[.!?;]|:\s*\S/.test(inner) && inner.split(/\s+/).length <= LABEL_WORDS;
  return { label, prose: `${m[1]}${inner}` };
};
// Code is no prose of the reviewer's: `gap-in-prose` is a file name, and `\b` treats its hyphen as a word edge.
const withoutCode = (sentence: string) => sentence.replace(/`[^`\n]*`/g, "");
// Nor is text in double quotes: a review of the detector itself quotes its example sentences ("The gap
// remains; I have not yet fixed it."), and an approving one quotes what a document says. Only the test skips it:
// the sentence a person reads keeps its quoted words. A code span goes first, so a quote mark inside it pairs with nothing.
const QUOTED = /`[^`\n]*`|"[^"]*"|\u201c[^\u201d]*\u201d/g;
const withoutQuotes = (sentence: string) => sentence.replace(QUOTED, (m) => (m.startsWith("`") ? m : ""));
// A quote is held whole while a unit is split into sentences: a quoted sentence's own full stop ends no sentence of the reviewer's.
const QUOTE_HELD = /\uE000(\d+)\uE000/g;
// The sentences of a message, read as a person would: a tag's content (`<report>`) and a
// fenced block are no prose, a heading is no sentence, a list item is a unit of its own, and a paragraph's
// wrapped lines join. Each sentence keeps the unit it came from, for the context a gap sentence needs.
const sentencesOf = (text: string): { text: string; unit: number }[] => {
  const prose = text.replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm, "").replace(/<(\w+)>[\s\S]*?<\/\1>/g, "");
  const units: string[] = [];
  let open = false;
  for (const raw of prose.split("\n")) {
    let line = raw.replace(/^[ \t]*>+[ \t]?/, "").trim();
    const bold = boldLine(line);
    if (bold && !bold.label) line = bold.prose;
    if (!line || MD_HEADING.test(line) || bold?.label) open = false;
    else if (open && !/^(?:[-*+•]|\d+[.)])\s/.test(line)) units[units.length - 1] += ` ${line}`;
    else {
      units.push(line);
      open = true;
    }
  }
  return units.flatMap((u, unit) => {
    const quotes: string[] = [];
    return u
      .replace(QUOTED, (m) => (m.startsWith("`") ? m : `\uE000${quotes.push(m) - 1}\uE000`))
      .split(/(?<=[.!?])\s+(?=[A-Z"`(*\uE000])/)
      .map((s) => s.replace(QUOTE_HELD, (_, i: string) => quotes[Number(i)]).replace(/^(?:[-*+•]|\d+[.)])\s+/, "").trim())
      .map((s) => ({ text: s, unit }));
  });
};
// A sentence that points back at the one before it ("That is a coverage gap ..."): quoted alone, the person
// has to open the review log to learn what "That" is.
const ANAPHOR = /^(?:That|This|It|These|Those|Which)\b/;
// A lead-in names nothing itself ("One edge case I left alone.", "Two things I did not change:"): no digit,
// code span, quote, path or identifier (a dot, slash, underscore or camelCase inside a word) and no proper name
// (a capital after the first word, "I" apart), and it ends the thought with a full stop or a colon. What it
// leads into is the sentences after it, so quoted alone it tells the person nothing. A number word is no digit.
const LEAD_IN_END = /[.:]$/;
const NAMING = /[\d`"\u201c/\\_]|[a-z][A-Z]|\w\.\w/;
const isLeadIn = (sentence: string): boolean => {
  const text = sentence.trim();
  if (!LEAD_IN_END.test(text) || NAMING.test(text)) return false;
  return text
    .split(/\s+/)
    .slice(1)
    .every((w) => !/^[A-Z]/.test(w.replace(/^[(*]+/, "")) || /^I(?:['\u2019]\w+)?\W*$/.test(w));
};
// The gap sentences of a reviewer's final message, when it filed none: a report with a `followups` or an
// `unmet` item has said it the way the kit reads. Several sentences are one note. A gap sentence that opens
// with an anaphor brings the sentences before it in its paragraph, as many as fit under UNGATED_MAX (the
// nearest first), because what it points at is one of them. A gap sentence that is a lead-in (`isLeadIn`)
// brings the sentences after it in its unit instead, in order, within the same size.
// A gap still open, said anywhere in the message: it outweighs an opening that says the gap was fixed.
const STILL_OPEN = /\b(?:remains?|not\s+(?:yet\s+)?(?:fixed|addressed|handled)|left\s+(?:alone|unfixed|undone)|unfixed|still\s+(?:fails?|broken|wrong|open))\b/i;
export const gapOf = (text: string, filed: Said): string | undefined => {
  if (filed.followups.length || filed.unmet) return undefined;
  const all = sentencesOf(text);
  // A review that opens by saying it found a gap and fixed it ("I found one gap in the implementer's work and fixed it.")
  // then describes that gap under a bold lead-in: a fixed gap, not one left, unless a sentence says one is still open.
  if (all.length && GAP_FIXED.test(all[0]!.text) && !all.some((s) => STILL_OPEN.test(withoutCode(withoutQuotes(s.text))))) return undefined;
  const take = new Set<number>();
  all.forEach((s, i) => {
    if (!isGap(withoutCode(withoutQuotes(s.text)))) return;
    take.add(i);
    if (isLeadIn(s.text)) {
      let size = s.text.length;
      for (let j = i + 1; j < all.length && all[j].unit === s.unit && size + all[j].text.length < UNGATED_MAX; j++) {
        take.add(j);
        size += all[j].text.length + 1;
      }
    }
    if (!ANAPHOR.test(s.text)) return;
    let size = s.text.length;
    for (let j = i - 1; j >= 0 && all[j].unit === s.unit && size + all[j].text.length < UNGATED_MAX; j--) {
      take.add(j);
      size += all[j].text.length + 1;
    }
  });
  // Sentences that do not follow each other in one unit are joined with an ellipsis: run together, two bullets' halves read as one sentence.
  let said = "";
  let last: number | undefined;
  const seen = new Set<string>();
  for (const i of [...take].sort((x, y) => x - y)) {
    if (seen.has(all[i].text)) continue;
    seen.add(all[i].text);
    said += last === undefined ? all[i].text : `${last === i - 1 && all[last].unit === all[i].unit ? " " : " … "}${all[i].text}`;
    last = i;
  }
  return said ? cutAtWord(said, UNGATED_MAX) : undefined;
};
/** Whether a pass's final message is JSON (`JSON.parse` succeeds): a report is not prose, and a prose reader has nothing to find in it. */
const isJson = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/**
 * The gap a review pass left in prose, for the review loop. The cross-review's final message is
 * the JSON report (or, a report that came out wrong, still JSON): its words are the schema's, not a reviewer's prose, so
 * `gapOf` reads none of it.
 */
export const reviewGap = (r: { stdout: string; said: Said }, cross: boolean): string | undefined =>
  cross && isJson(r.stdout) ? undefined : gapOf(r.stdout, r.said);

// The phase a pass's name says, in the words a person reads in the filed ticket.
const phaseOf = (name: string) =>
  name.startsWith("impl-") ? "implement" : name.startsWith("review-codex-") ? "cross-review" : name.startsWith("review-") ? "review" : name.split("-")[0];
// One problem named by two agents, or twice by one, is one ticket.
const titleKey = (title: string) => title.replace(/\s+/g, " ").trim().toLowerCase();
// A `path:line` an agent names: the other way two passes of one ticket (implement, review) say the same
// finding in different words. A path is `dir/file.ext` or `file.ext`; whether it is a place is up to the
// base tree (`exists`), so `api.example.com:443` is not one and a root-level `status.sh:40` is.
const PLACE = /(?<![\w@.:/-])((?:[\w@.-]+\/)*[\w@-]+(?:\.[\w-]*[A-Za-z][\w-]*)+):(\d+)/g;
// A path with no line behind it (`in site/js/status.js`, `(status.sh)`).
const FILE_ONLY = /(?<![\w@.:/-])((?:[\w@.-]+\/)*[\w@-]+(?:\.[\w-]*[A-Za-z][\w-]*)+)(?![\w@/-]|:\d|\.\w)/g;
// Words that say nothing of what a finding is about: two titles share a finding by what remains.
const STOPWORDS = new Set(
  ("about after again also because before being between could does doing done each either else from have here into just like make more most much must never only other over same should since some still such than that their them then there these they this those through under until very were what when where which while will with without would your").split(" "),
);
// The significant words of a title: 4 letters or more, no stopword, and not any path the title names.
const significantWords = (title: string, paths: readonly string[]): Set<string> =>
  new Set(
    [...paths].sort((x, y) => y.length - x.length).reduce((t, p) => t.split(p).join(" "), title).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !STOPWORDS.has(w)),
  );
/** One file a finding names: its line when it gave one, and `firm` when that is a `path:line` of the title. */
type Spot = { path: string; line?: number; firm: boolean };
/** Where a finding is: the source ticket's files it names (none: a path-less finding), and its title's words. */
type Seat = { from: string; spots: Spot[]; words: Set<string>; key: string };
/** What `placeSeat` asks of the base tree: is this path a file there? A host such as `api.example.com` is not. */
export type PathExists = (path: string) => boolean;
/** The base tree's one file of a bare name (`client.ts`), when exactly one has it: undefined for none or several. */
export type NamedOnBase = (name: string) => string | undefined;
const cleanPath = (p: string) => p.replace(/^(?:\.\/)+/, "");
// Every match of `re` in `text` that is a file of the base tree: by its path, or - a bare name with no `/`, not a
// file at the root - as the one file of the tree that has the name (`named`). `whole` is the text it was written as.
const filesIn = (re: RegExp, text: string, exists: PathExists, named?: NamedOnBase) => {
  const found: { path: string; line?: number; whole: string }[] = [];
  for (const m of text.matchAll(re)) {
    const given = cleanPath(m[1]);
    const path = exists(given) ? given : given.includes("/") ? undefined : named?.(given);
    if (path) found.push({ path, line: m[2] === undefined ? undefined : Number(m[2]), whole: m[1] });
  }
  return found;
};
// Every file a finding names counts, the title's first, then the evidence's: a `path:line` in the title is used as
// it is (`firm`). A place found only in the evidence, or a file with no line, counts only beside a title that
// shares significant words (`sameFinding`): the evidence often cites a line another finding is about, and two titles
// that name a file say little by it. A file is one place however often it is named; the first wording stands, and
// a line only a later one gives completes it. A finding that names no file of the base tree gets a seat with no
// spots, which `sameFinding` matches on its title alone.
const placeSeat = (f: FollowUp, exists: PathExists, named?: NamedOnBase): Seat => {
  const spots = new Map<string, Spot>();
  const wholes: string[] = [];
  const add = (at: { path: string; line?: number; whole: string }, firm: boolean, inTitle: boolean) => {
    if (inTitle) wholes.push(at.whole);
    const had = spots.get(at.path);
    if (!had) spots.set(at.path, { path: at.path, line: at.line, firm });
    else if (had.line === undefined && at.line !== undefined) had.line = at.line;
  };
  for (const at of filesIn(PLACE, f.title, exists, named)) add(at, true, true);
  for (const at of filesIn(FILE_ONLY, f.title, exists, named)) add(at, false, true);
  for (const at of filesIn(PLACE, f.evidence, exists, named)) add(at, false, false);
  for (const at of filesIn(FILE_ONLY, f.evidence, exists, named)) add(at, false, false);
  return { from: f.from, spots: [...spots.values()], words: significantWords(f.title, wholes), key: titleKey(f.title) };
};
/** Whether `path` is a file of the base branch (`git cat-file`): the host's `exists` for `fileFollowUps`. */
export const onBase = (root: string, base: string): PathExists => (path) => {
  try {
    return sh("git", ["cat-file", "-t", `${base}:${path}`], root) === "blob";
  } catch {
    return false;
  }
};
/**
 * The base tree's one file of a bare name, from one `git ls-tree` of the base, taken at the first ask and kept for
 * the run: the host's `named` for `fileFollowUps`. A name two files share, or none, gives undefined.
 */
export const namedOnBase = (root: string, base: string): NamedOnBase => {
  let byName: Map<string, string[]> | undefined;
  return (name) => {
    if (!byName) {
      byName = new Map();
      try {
        for (const path of sh("git", ["ls-tree", "-r", "--name-only", "-z", base], root).split("\0")) {
          if (!path) continue;
          const key = path.slice(path.lastIndexOf("/") + 1);
          byName.set(key, [...(byName.get(key) ?? []), path]);
        }
      } catch {
        // A base that cannot be listed resolves no name, as a caller giving none does.
      }
    }
    const paths = byName.get(name);
    return paths?.length === 1 ? paths[0] : undefined;
  };
};
const WORDS_SHARED = 2;
// With no file to agree on, the titles are all there is to go by, so they must share more: the same tooling
// failure worded twice shares three, and two unrelated findings of one ticket rarely do.
const WORDS_SHARED_NO_PLACE = 3;
// Per source ticket: the same place named for another ticket is a different finding. Two findings are one when any
// place of one matches a place of the other: at one line, when either names it in its title; otherwise (or with no
// line on one side) their titles must overlap. Two findings that name no place, or only one of which names one, are one
// when their titles overlap by more: the same gap is worded twice, one wording citing the file and the other not.
const sameFinding = (a: Seat, b: Seat): boolean => {
  if (a.from !== b.from) return false;
  // The same title from the same ticket is the same finding, however few words it has: how an earlier run's filing is met.
  if (a.key === b.key) return true;
  const shared = [...a.words].filter((w) => b.words.has(w)).length;
  if (!a.spots.length || !b.spots.length) return shared >= WORDS_SHARED_NO_PLACE;
  const overlap = shared >= WORDS_SHARED;
  return a.spots.some((x) =>
    b.spots.some((y) => {
      if (x.path !== y.path) return false;
      if (x.line !== undefined && y.line !== undefined) return x.line === y.line && (x.firm || y.firm || overlap);
      return overlap;
    }),
  );
};
/** The issue (or, for a line only listed, `""`) of each file's findings, by `from` and path: what `sameFinding` is asked of. */
export type Places = Map<string, { id: string; seat: Seat }[]>;
// A seat is kept under each file it names (a path-less one under none), so a finding meets those of any of its files;
// and under its title, so an earlier run's filing, placed by its title alone, meets the same title whatever its evidence names.
const placesKeys = (s: Seat) => [...(s.spots.length ? s.spots.map((p) => `${s.from}\0${p.path}`) : [`${s.from}\0`]), `${s.from}\0\0${s.key}`];
// A seat that names a file also meets the path-less ones, and a path-less seat meets those of every file: `sameFinding`
// matches the two on their titles alone, so the buckets (one per file) would otherwise never be compared.
const placeOf = (places: Places, seat: Seat) => {
  const keys = seat.spots.length ? [...placesKeys(seat), `${seat.from}\0`] : [...places.keys()].filter((k) => k.startsWith(`${seat.from}\0`));
  for (const key of keys) {
    const found = places.get(key)?.find((p) => sameFinding(p.seat, seat));
    if (found) return found;
  }
  return undefined;
};
const addPlace = (places: Places, seat: Seat, id: string) => {
  // Not twice: each turn of a run seeds the earlier filings again (`createFollowUpBook`'s `earlier`).
  for (const key of placesKeys(seat)) {
    const had = places.get(key) ?? [];
    if (!had.some((p) => p.id === id && p.seat.key === seat.key)) places.set(key, [...had, { id, seat }]);
  }
};
// What was said again about an issue already filed, as the comment on it.
const repeatComment = (f: FollowUp, ref: (id: string) => string) =>
  `Named again by the ${f.phase} agent working on ${ref(f.from)}, as the same finding, worded "${f.title}":\n\n${f.evidence || "(no evidence given)"}`;
// Whether a ticket a person filed is the same finding as a follow-up: its body (the `Touches:` line included, a
// pattern equal to the path too) names a file the follow-up is about, and its title shares three significant words
// with the follow-up's (`WORDS_SHARED_NO_PLACE`, the rule for a pair the files alone cannot settle). A follow-up
// naming no file of the base tree is never matched: there the title is all there is, and a person's ticket is no repeat.
const namesPlaceOf = (t: Ticket, seat: Seat): boolean => {
  const paths = seat.spots.map((s) => s.path);
  const named = paths.some((p) => new RegExp(`(?<![\\w@.-])${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w@-])`).test(t.body) || parseTouches(t.body).includes(p));
  if (!named) return false;
  const words = significantWords(t.title, paths);
  return [...seat.words].filter((w) => words.has(w)).length >= WORDS_SHARED_NO_PLACE;
};
// The titles filed by every turn of this `sandcastle run`: a turn that re-runs a ticket (partly done,
// requeued) hears its agents name the same problem again, and that is still one ticket.
const filedThisRun = new Set<string>();
// The issue each place was filed as, by every turn of this run (`placeSeat`): the same finding in other words is a comment on it.
const placesThisRun: Places = new Map();
/** The issue each failing test's follow-ups were filed as (`FollowUp.tests`): a repair of another ticket naming the same test comments on it. */
export type TestIssues = Map<string, string>;
// By every turn of this run, like `placesThisRun`.
const testIssuesThisRun: TestIssues = new Map();

/**
 * Files each follow-up as a new ticket for triage through the project's tracker (`create`), its body
 * naming the source ticket and phase, a title already filed in this run once. A follow-up naming the
 * same place as one already filed for the same source ticket (`placeSeat`), whatever its title, or sharing three
 * significant words of its title with one when either of the two names no place, is not filed:
 * its evidence is a comment on that issue (`places` holds the issue of each place) and it is not
 * returned, unless the comment fails. A follow-up that would be a new ticket is first met against the open tickets
 * carrying the `triage` label (one `open` read per call, none when it fails): one whose body or `Touches:` line names
 * the follow-up's place and whose title shares three significant words is commented on the same way. A dry run files nothing and returns them unfiled, for the summary to list.
 * `write` is how a tracker write is made (the host's git mutex in a run: a ticket file is a commit on
 * the base). `seen` is the titles already filed, shared by a run's turns. A failed filing is kept with
 * its reason, never thrown, and its title left unseen for a later turn to file: the run's landings stand.
 */
export const fileFollowUps = async (
  tracker: Pick<Tracker, "create" | "ref" | "comment"> & Partial<Pick<Tracker, "open" | "openAsync">>,
  followUps: readonly FollowUp[],
  o: { dryRun: boolean; write: (fn: () => string) => Promise<string>; seen?: Set<string>; places?: Places; byTest?: TestIssues; exists: PathExists; named?: NamedOnBase; triage?: string },
): Promise<FiledFollowUp[]> => {
  const seen = o.seen ?? new Set<string>();
  const places = o.places ?? new Map();
  const byTest = o.byTest ?? new Map<string, string>();
  const tie = (f: FollowUp, id: string) => {
    for (const t of f.tests ?? []) if (!byTest.has(t)) byTest.set(t, id);
  };
  const out: FiledFollowUp[] = [];
  // The open tickets awaiting triage, read once for the batch and only when a follow-up gets as far as a new ticket. A
  // list that fails, or is not answered in time (`TRACKER_READ_MS`), files as before: the check is a courtesy, never a
  // reason to lose a follow-up. Read asynchronously: up to 500 issues, while the run's other work goes on.
  let awaiting: Ticket[] | undefined;
  const awaitingTriage = async (): Promise<Ticket[]> => {
    if (awaiting) return awaiting;
    try {
      const open = o.triage === undefined || !tracker.open ? [] : tracker.openAsync ? await tracker.openAsync(false) : tracker.open(false);
      awaiting = open.filter((t) => t.labels?.includes(o.triage!) || t.status === o.triage);
    } catch {
      awaiting = [];
    }
    return awaiting;
  };
  for (const f of followUps) {
    const key = titleKey(f.title);
    if (seen.has(key)) continue;
    const at = recordedOf(f);
    const place = placeSeat(f, o.exists, o.named);
    // A repair's line naming a test another line already got an issue for is about that test, whichever ticket said it.
    const ofTest = o.dryRun ? undefined : f.tests?.map((t) => byTest.get(t)).find((id) => id !== undefined);
    const first = ofTest ?? (o.dryRun ? undefined : placeOf(places, place)?.id);
    if (first !== undefined) {
      try {
        await o.write(() => {
          tracker.comment(first, repeatComment(f, tracker.ref));
          return first;
        });
        seen.add(key);
        tie(f, first);
      } catch (error) {
        out.push({ ...at, failed: errorLine(error) });
      }
      continue;
    }
    if (o.dryRun) {
      seen.add(key);
      out.push(at);
      continue;
    }
    const same = place.spots.length ? (await awaitingTriage()).find((t) => t.id !== f.from && namesPlaceOf(t, place)) : undefined;
    if (same) {
      try {
        await o.write(() => {
          tracker.comment(same.id, repeatComment(f, tracker.ref));
          return same.id;
        });
        seen.add(key);
        addPlace(places, place, same.id);
        tie(f, same.id);
      } catch (error) {
        out.push({ ...at, failed: errorLine(error) });
      }
      continue;
    }
    const body =
      `${f.evidence || "(no evidence given)"}\n\n` +
      `Reported by the ${f.phase} agent working on ${tracker.ref(f.from)} as outside that ticket, and filed by sandcastle for triage: queue it or close it.`;
    try {
      const id = await o.write(() => tracker.create(f.title, body, f.from));
      out.push({ ...at, id });
      seen.add(key);
      addPlace(places, place, id);
      tie(f, id);
    } catch (error) {
      out.push({ ...at, failed: errorLine(error) });
    }
  }
  return out;
};

/**
 * What the pipelines' `followups` items go into, and the run record behind it. Each item is written to
 * the record as its pass ends, as an unfiled entry (no `id`): a run that stops before its end (a crash,
 * a safety stop) never reaches the filing after the landings, and its lines were then in memory only -
 * not in the closing summary, and unknown to the next run. A title is listed once, and not at all when
 * an earlier turn of the run filed it (`seen`). A line naming the `path:line` of one already heard for
 * the same source ticket (`placeSeat`) is not listed: it is held until that one is filed, and then
 * commented on its issue. Held, it is retried by each `file` until it is commented; one whose first
 * failed to file stays held, and a dry run lists and comments none.
 *
 * `file` files the entries still unfiled (`fileFollowUps`) and writes what each became to the record, and
 * returns those it settled now: calling it again files nothing twice, and a title whose filing failed is
 * not tried again by it. `unsafe` is the reason when writing to the tracker is not safe - the shared
 * `.git` changed - and then nothing is written: each stays in the record as failed with that reason, which
 * the summary lists under Needs you as one to file by hand. A dry run writes nothing either way, so
 * `unsafe` changes nothing for it.
 */
export type FollowUpBook = {
  push(f: FollowUp): void;
  file(unsafe?: string): Promise<FiledFollowUp[]>;
  /** What is named already from one ticket, for its agents' prompts: earlier runs' filings, then this run's lines (`alreadyNamedView`). */
  namedFrom(from: string): NamedFollowUp[];
  /** What this run's passes named from every ticket but one, for that ticket's agents' prompts (`runTicketsView`). Earlier runs' filings are left out: they are another run's. */
  namedByOthers(from: string): NamedFollowUp[];
};
/** A follow-up named from a ticket already: `id` is the issue it was filed as, absent while this run has yet to file it; `phase` the pass of this run that named it; `from` the ticket whose agent named it, in `namedByOthers`. */
export type NamedFollowUp = { title: string; id?: string; phase?: string; from?: string };
export const createFollowUpBook = (
  run: { update(fields: { followUps: FiledFollowUp[] }): void },
  o: {
    tracker: Pick<Tracker, "create" | "ref" | "comment"> & Partial<Pick<Tracker, "open">>;
    dryRun: boolean;
    /** The triage label (GitHub) or status (files): a follow-up that repeats an open ticket carrying it is a comment on that ticket. */
    triage?: string;
    write: (fn: () => string) => Promise<string>;
    seen?: Set<string>;
    places?: Places;
    /** The issue each failing test's follow-ups were filed as; fresh by default, shared by a run's turns. */
    byTest?: TestIssues;
    exists: PathExists;
    named?: NamedOnBase;
    /** What earlier runs filed (`filedBefore`): the same finding named again is a comment on that issue, as a repeat within a run is. */
    earlier?: readonly FiledFollowUp[];
  },
): FollowUpBook => {
  const seen = o.seen ?? new Set<string>();
  const places = o.places ?? new Map();
  const byTest = o.byTest ?? new Map<string, string>();
  // Older records may lack evidence, so a filing is met by its title: the same one, or a match under the place rules.
  for (const e of o.earlier ?? []) if (e.id !== undefined) addPlace(places, placeSeat({ title: e.title, evidence: "", from: e.from, phase: e.phase }, o.exists, o.named), e.id);
  const heard: FollowUp[] = [];
  // The same finding as a listed one, in other words: comments on its issue once there is one.
  let repeats: FollowUp[] = [];
  const listedPlaces: Places = new Map();
  // By title, in the order the lines arrived: what the run record's `followUps` holds.
  const listed = new Map<string, FiledFollowUp>();
  const keep = () => run.update({ followUps: [...listed.values()] });
  return {
    push(f) {
      const key = titleKey(f.title);
      if (seen.has(key)) return;
      if (!listed.has(key)) {
        const place = placeSeat(f, o.exists, o.named);
        if (placeOf(listedPlaces, place) || placeOf(places, place)) {
          repeats.push(f);
          return;
        }
        addPlace(listedPlaces, place, "");
      }
      heard.push(f);
      if (listed.has(key)) return;
      listed.set(key, recordedOf(f));
      keep();
    },
    async file(unsafe) {
      const unfiled = heard.filter((f) => {
        const at = listed.get(titleKey(f.title));
        return at && !at.id && !at.failed;
      });
      const refuse = unsafe !== undefined && !o.dryRun;
      const settled = await fileFollowUps(o.tracker, unfiled, {
        dryRun: o.dryRun,
        // Not the tracker's own refusal, but recorded as one: it is the same entry, and the same line to file by hand.
        write: refuse ? async () => { throw new Error(unsafe); } : o.write,
        seen,
        places,
        byTest,
        exists: o.exists,
        named: o.named,
        triage: o.triage,
      });
      // One met as a repeat of an issue already there (an open ticket awaiting triage) is a comment, not returned: left
      // listed with no id, the summary would tell a person to file by hand the very duplicate the comment avoided.
      const commented = unfiled.map((f) => titleKey(f.title)).filter((key) => seen.has(key) && !settled.some((s) => titleKey(s.title) === key));
      for (const key of commented) listed.delete(key);
      if (settled.length) for (const s of settled) listed.set(titleKey(s.title), s);
      if (settled.length || commented.length) keep();
      if (!o.dryRun && !refuse) {
        repeats = repeats.filter((f) => !seen.has(titleKey(f.title)));
        const ready = repeats.filter((f) => placeOf(places, placeSeat(f, o.exists, o.named)));
        // A comment that fails is not recorded: it stays held, and the next `file` tries it again.
        if (ready.length) await fileFollowUps(o.tracker, ready, { dryRun: false, write: o.write, seen, places, byTest, exists: o.exists, named: o.named });
        repeats = repeats.filter((f) => !seen.has(titleKey(f.title)));
      }
      if (!settled.length) return [];
      return [...new Set(settled.map((s) => titleKey(s.title)))].map((key) => listed.get(key)!);
    },
    namedFrom(from) {
      const out = new Map<string, NamedFollowUp>();
      for (const e of o.earlier ?? []) if (e.from === from && e.id !== undefined && !out.has(titleKey(e.title))) out.set(titleKey(e.title), { title: e.title, id: e.id });
      for (const l of listed.values()) if (l.from === from) out.set(titleKey(l.title), { title: l.title, ...(l.id !== undefined ? { id: l.id } : { phase: l.phase }) });
      return [...out.values()];
    },
    namedByOthers(from) {
      return [...listed.values()].filter((l) => l.from !== from).map((l) => ({ title: l.title, from: l.from, ...(l.id !== undefined ? { id: l.id } : { phase: l.phase }) }));
    },
  };
};

/**
 * The follow-ups an agent is shown as already named from its ticket (`FOLLOWUPS_NAMED`): each with the issue it was
 * filed as, or, when this run has yet to file it, the pass that named it. A review never saw the implementer's
 * lines, and a later run never knew what an earlier one filed, so each restated the problem in other words.
 * Empty when there are none, so the prompt carries no heading over nothing.
 */
export const alreadyNamedView = (named: readonly NamedFollowUp[], ref: (id: string) => string): string =>
  named.length
    ? "# Follow-ups already named from this ticket\n\nThese problems outside this ticket are filed already, or will be when this run lands. " +
      "Do not give a `followups` item for any of them again, in any wording; a problem not on this list gets its own item.\n\n" +
      named.map((n) => (n.id !== undefined ? `- ${ref(n.id)} ${n.title}` : `- ${n.title} (named by this ticket's ${n.phase ?? "earlier"} pass)`)).join("\n") +
      "\n\n"
    : "";

/**
 * The rest of `FOLLOWUPS_NAMED`: the run's other tickets (`others`, by ref and title) and what their agents have named
 * so far (`byOthers`), each list left out when empty. A problem one of them covers is that ticket's work or filed
 * already, and the agent judges the meaning: the kit compares nothing across tickets (`sameFinding` stays per source
 * ticket) and writes nothing to them.
 */
export const runTicketsView = (
  others: readonly { id: string; title: string }[],
  byOthers: readonly NamedFollowUp[],
  ref: (id: string) => string,
): string =>
  (others.length
    ? "# Other tickets in this run\n\nThese tickets run in this same run. A problem one of them covers is that ticket's work, not a finding of yours: " +
      "give it no `followups` item, in any wording.\n\n" +
      others.map((t) => `- ${ref(t.id)} ${t.title}`).join("\n") +
      "\n\n"
    : "") +
  (byOthers.length
    ? "# Named by other tickets this run\n\nThese problems were named by the agents of other tickets of this run, and are filed already or will be when this run lands. " +
      "Give no `followups` item for any of them, in any wording.\n\n" +
      byOthers
        .map((n) => (n.id !== undefined ? `- ${ref(n.id)} ${n.title}` : `- ${n.title} (named by ${n.from !== undefined ? ref(n.from) : "another ticket"}'s ${n.phase ?? "earlier"} pass)`))
        .join("\n") +
      "\n\n"
    : "");

/**
 * The follow-ups earlier runs filed (an issue id on the entry), from the project's `logs/history.jsonl`, read as
 * `changelogSince` reads it: a line that does not parse is skipped, and so is a dry run's. Only the tickets in `from`
 * when given. A ticket's follow-up filed in two runs (one the earlier missed) is listed twice. An issue that is closed
 * (`isClosed`; one it cannot tell stays) is left out: a new problem in the same file is not a comment on a closed issue.
 */
export const filedBefore = (root: string, from?: ReadonlySet<string>, isClosed?: (id: string) => boolean | undefined): FiledFollowUp[] => {
  const file = join(root, ".sandcastle/logs/history.jsonl");
  if (!existsSync(file)) return [];
  const out: FiledFollowUp[] = [];
  const closed = new Map<string, boolean>();
  const gone = (id: string) => {
    if (!isClosed) return false;
    if (!closed.has(id)) closed.set(id, isClosed(id) === true);
    return closed.get(id)!;
  };
  for (const text of readFileSync(file, "utf8").split("\n")) {
    if (!text.includes('"followUps"')) continue;
    try {
      const run = JSON.parse(text);
      if (!Array.isArray(run?.followUps) || run.dryRun) continue;
      for (const f of run.followUps) {
        if (typeof f?.title === "string" && typeof f.from === "string" && typeof f.phase === "string" && (typeof f.id === "string" || typeof f.id === "number") && (!from || from.has(f.from)) && !gone(String(f.id))) {
          out.push({ title: f.title, from: f.from, phase: f.phase, id: String(f.id) });
        }
      }
    } catch {
      /* a line that does not parse is skipped */
    }
  }
  return out;
};

/** The tickets `TICKETS` (or `ISSUES`, its older name; or `sandcastle run 12 15`) names, refused before anything starts when one is closed. */
export const namedTickets = (tracker: Tracker, list: string): Issue[] =>
  list.split(",").map((n) => {
    const t = tracker.get(n.trim());
    if (!t.open) throw new OperatorError(`${tracker.ref(t.id)} is closed, so a run would not work on it. Leave it out, or reopen it first.`);
    return t;
  });

/**
 * A carried branch as the start estimate and the timings lines class it (`carriedKind`). A land-only branch with a
 * person's comment since its review gets the full review all the same (the pipeline's `lateComment`), so it costs a
 * whole ticket and is priced as one to review. The comments are those the queue read, which the pipeline falls back to.
 */
export const carriedKindAtStart = (root: string, base: string, issue: Pick<Issue, "id" | "comments" | "author" | "commentBy">, tokenUser: string | null = null): "carried" | "unreviewed" | undefined => {
  const kind = carriedKind(root, base, issue.id);
  return kind === "carried" && personCommentsSince(issue.comments ?? [], readHeads(root)[issue.id]?.comments, trustOf(issue, tokenUser), readHeads(root)[issue.id]?.commentsAt).length > 0 ? "unreviewed" : kind;
};

/**
 * What a ticket's gates run is called in the pool's wait line. It names the project, as the landing
 * label does: with several projects' runs on one machine, "#252 gates" says nothing of which run waits.
 */
export const gatesLabel = (project: { name: string }, ref: (id: string) => string, id: string, what = "gates"): string => `${project.name} ${ref(id)} ${what}`;

/**
 * The tickets a turn runs plus the rest of the queue: a named ticket not queued (hand-picked) stays, as it was.
 * `scope` is the operator's own list (the ids `sandcastle run 12 15` named, carried across every turn): the
 * queue then adds only tickets inside it, so a ticket the operator left out is never listed, recorded or reported.
 */
export const wholeQueue = (tracker: Tracker, named: Issue[], scope?: ReadonlySet<string>): Issue[] => [
  ...named,
  ...tracker.queued(false).filter((t) => !named.some((n) => n.id === t.id) && (!scope || scope.has(t.id))),
];

/**
 * The operator's named list as ticket ids, for `wholeQueue`'s `scope`. A ticket the tracker cannot read
 * keeps the id as typed: a later turn must not throw on a ticket closed or removed since the first.
 */
export const scopeIds = (tracker: Tracker, list: string, known: Issue[] = []): Set<string> =>
  new Set(
    list.split(",").map((n) => {
      const typed = n.trim();
      const hit = known.find((t) => t.id === typed);
      if (hit) return hit.id;
      try {
        return tracker.get(typed).id;
      } catch {
        return typed;
      }
    }),
  );

/**
 * The merge `git log` found for a ticket (`found`: its short hash and commit time) when nobody reopened the ticket
 * since. The reopen check is asynchronous and time-limited (`TRACKER_READ_MS`) where the tracker has one; a check that
 * cannot be made, or is not answered in time, counts as a reopen, so the ticket runs normally.
 */
export const notReopened = async (tracker: Pick<Tracker, "reopenedSince" | "reopenedSinceAsync">, issue: string, found: string, limitMs?: number): Promise<string | undefined> => {
  const [merge, mergedAt] = found.split(" ");
  let reopened: boolean;
  try {
    reopened = tracker.reopenedSinceAsync ? await tracker.reopenedSinceAsync(issue, Date.parse(mergedAt), limitMs) : tracker.reopenedSince(issue, Date.parse(mergedAt));
  } catch {
    reopened = true;
  }
  return reopened ? undefined : merge;
};

/**
 * Every queued ticket with an open blocker, whether or not this turn runs it. A later autonomy
 * turn names its tickets in `TICKETS`, and a `waiting` built from those alone loses every
 * dependant outside the list - so the closing summary never says they were freed.
 */
export const waitingTickets = async (project: Project, tracker: Tracker, whole: Issue[]): Promise<{ issue: string; on: string[] }[]> =>
  [...(await openOnQueue(project, tracker, whole))].map(([id, on]) => ({ issue: id, on: on.map(refLabel) }));

/**
 * The open blockers of each ticket in `whole` that has any, in queue order. Read for a run, so asynchronously and
 * given up at `limitMs`: a blocker, or a ticket's blocker links, that cannot be read in time counts as open.
 */
export const openOnQueue = async (project: Project, tracker: Tracker, whole: Issue[], limitMs = TRACKER_READ_MS): Promise<Map<string, Blocker[]>> => {
  const resolve = blockerResolver(project, tracker, new Set(whole.map((i) => i.id)), limitMs);
  const open = await Promise.all(whole.map((i) => openBlockers(project, tracker, resolve, i, limitMs)));
  return new Map(whole.flatMap((i, at) => (open[at].length ? [[i.id, open[at]] as const] : [])));
};

/**
 * The files the ticket's existing branch changes. Three dots: its own changes since it forked or
 * last merged the base, so work that landed on the base meanwhile is not counted against it. No
 * branch (a new ticket) or an empty diff means no files. `--no-renames` lists both ends of a rename.
 * A branch that merged a base since rewritten (`staleBaseParents`) has no merge base to count from:
 * the three dots would list everything the rewrite moved, so it is the files its own commits changed
 * (the pipeline re-creates it from those commits).
 */
export const branchFiles = (root: string, base: string, id: string): string[] => branchRead(root, base, id).files;

/** The branch's files and its tip (undefined for no branch), from one reading. */
const branchRead = (root: string, base: string, id: string): { files: string[]; tip?: string } => {
  try {
    const branch = `agent/issue-${id}`;
    const tip = sh("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], root);
    if (staleBaseParents(base, branch, root).length) {
      return { tip, files: [...new Set(sh("git", ["log", "--no-merges", "--no-renames", "--name-only", "--format=", "-z", ...ownRange(base, branch, root)], root).split("\0").filter(Boolean))] };
    }
    return { tip, files: sh("git", ["diff", "--no-renames", "--name-only", "-z", `${base}...${branch}`], root).split("\0").filter(Boolean) };
  } catch {
    return { files: [] };
  }
};

// What each reading of a ticket's files was made from: its branch's tip and the base commit. The
// base matters as well as the tip because `unmergeableFiles` reads sizes at the base, so a minified
// file the base gained since changes the unmergeable set of a branch that did not move.
const readFrom = new WeakMap<TicketFiles, string>();
const sourceOf = (base: string, tip: string | undefined) => `${base}\0${tip ?? ""}`;

/**
 * What a ticket will change: its branch's files and its `Touches:` line (src/touches.ts), and which of them git cannot merge.
 * The base is resolved to a commit once here, so the reads below name it by sha and spawn nothing to resolve it again.
 */
export const ticketFiles = (project: Project, ticket: Issue): TicketFiles => {
  const base = commitOf(project.root, project.baseBranch) ?? project.baseBranch;
  const { files, tip } = branchRead(project.root, base, ticket.id);
  const all = [...new Set([...files, ...expandTouches(project.root, base, parseTouches(ticket.body ?? ""))])];
  const read = { all, unmergeable: unmergeableFiles(project.root, base, all, project.generated ?? []) };
  readFrom.set(read, sourceOf(base, tip));
  return read;
};

/**
 * A ticket in flight changes files its first reading did not see: its branch gains a lockfile
 * change after the start. Adds the branch's files now to what was read, and recomputes which of
 * them git cannot merge. A reading made from the same branch tip and base commit as `files` is
 * returned as it is: nothing it was made from has moved, so two git reads would find the same. The
 * check is two `rev-parse`; when the tip or the base moved, one `git diff` and, for the sizes, one cached tree read.
 */
export const refreshFiles = (project: Project, ticket: Issue, files: TicketFiles): TicketFiles => {
  const base = commitOf(project.root, project.baseBranch) ?? project.baseBranch;
  let tip: string | undefined;
  try {
    tip = sh("git", ["rev-parse", "--verify", "--quiet", `refs/heads/agent/issue-${ticket.id}`], project.root);
  } catch {
    tip = undefined;
  }
  if (readFrom.get(files) === sourceOf(base, tip)) return files;
  const all = [...new Set([...files.all, ...branchRead(project.root, base, ticket.id).files])];
  const read = { all, unmergeable: unmergeableFiles(project.root, base, all, project.generated ?? []) };
  readFrom.set(read, sourceOf(base, tip));
  return read;
};

/** A typical issue's length in ms, from `typicalTimes`' seconds; undefined with no history. */
export const typicalIssueMs = (typical: Record<string, number>): number | undefined => (typical.issue ? typical.issue * 1000 : undefined);

/** Ms as the heartbeat and the per-issue lines say them: `45s`, `120m`. */
const minutes = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`);

/**
 * The run's heartbeat: the tickets working and their step, the landings in flight (and the step each is at, once
 * it says one), the sent-back tickets waiting to resolve (each with what it waits for, `for`, when told), the green tickets queued for the landing worker, then the
 * run's wait for a sandbox slot (`slotWait`, when its oldest open wait began; `createSlotWaits`) once it is longer
 * than a typical issue takes (`typicalMs`; with no history nothing is said, as the estimate says nothing then). The wait
 * is the run's, not a ticket's: a worker leases its slot before it takes a ticket. No line when none of these is in flight.
 */
export const heartbeatLine = (o: {
  now: number;
  clock: string;
  working: { ref: string; phase: string; since: number }[];
  landing?: { ref: string; phase?: string; since: number }[];
  resolving?: { ref: string; since: number; for?: string[] }[];
  queued?: { ref: string; since: number }[];
  slotWait?: number;
  /** What holds the slot wait back, when not a full pool alone: the run's share beside another run, or the slot kept for landing. */
  waitsFor?: "share" | "landing";
  typicalMs?: number;
}): string | undefined => {
  const stalled = o.typicalMs !== undefined && o.slotWait !== undefined && o.now - o.slotWait > o.typicalMs;
  const parts: string[] = [];
  if (o.working.length) parts.push(`working: ${o.working.map((w) => `${w.ref} ${w.phase} ${minutes(o.now - w.since)}`).join(", ")}`);
  if (o.landing?.length) parts.push(`landing: ${o.landing.map((w) => `${w.ref}${w.phase ? ` ${w.phase}` : ""} ${minutes(o.now - w.since)}`).join(", ")}`);
  if (o.resolving?.length) parts.push(`waiting to resolve a conflict: ${o.resolving.map((w) => `${w.ref} ${minutes(o.now - w.since)}${w.for?.length ? ` (for ${w.for.join(", ")})` : ""}`).join(", ")}`);
  if (o.queued?.length) parts.push(`queued to land: ${o.queued.map((w) => `${w.ref} ${minutes(o.now - w.since)}`).join(", ")}`);
  const why = o.waitsFor === "share" ? " (this run's share beside another run)" : o.waitsFor === "landing" ? " (the pool's last free slot is kept for a landing)" : "";
  if (stalled) parts.push(`waiting for a sandbox slot: ${minutes(o.now - o.slotWait!)}${why}`);
  return parts.length ? `[${o.clock}] ${parts.join("; ")}` : undefined;
};

/**
 * The run's waits for a machine-wide sandbox slot: a pipeline worker's for the next ticket (slot first,
 * `Work.slot` in src/schedule.ts) and a ticket's own as a pause ends. None of them is a ticket's in the queue, so
 * what they say is the run's: `share` is told each time what holds a wait back changes - `held` is whether the run's
 * share or the slot kept for landing does (the run record's `waitsForShare`, which an older view reads), `waitsFor`
 * which of the two (`waitsFor`; the share wins while waits of both kinds are open) - and `since` is when the oldest
 * wait still open began (the heartbeat). Each wait `begin`s as it asks the pool, hands the pool's reason to `onWait`,
 * and `end`s as it is served or given up.
 */
export const createSlotWaits = (share: (held: boolean, waitsFor?: "share" | "landing") => void, now: () => number = Date.now) => {
  const open = new Map<object, { since: number; why?: "share" | "landing" }>();
  let told: "share" | "landing" | undefined;
  // The time with at least one wait open, closed waits summed: workers wait side by side, and their sum is not time the run lost.
  let waitedTotal = 0;
  let waitedSince = 0;
  const tell = () => {
    const whys = [...open.values()].map((w) => w.why);
    const waitsFor = whys.includes("share") ? "share" : whys.includes("landing") ? "landing" : undefined;
    if (waitsFor === told) return;
    told = waitsFor;
    share(waitsFor !== undefined, waitsFor);
  };
  return {
    begin() {
      const key = {};
      if (!open.size) waitedSince = now();
      open.set(key, { since: now() });
      return {
        onWait(why: WaitReason) {
          const wait = open.get(key);
          if (!wait) return;
          wait.why = why === "share" || why === "landing" ? why : undefined;
          tell();
        },
        end() {
          if (open.delete(key) && !open.size) waitedTotal += now() - waitedSince;
          tell();
        },
      };
    },
    /** Milliseconds with a wait open so far, the one still open counted up to now. */
    get waitedMs(): number {
      return waitedTotal + (open.size ? now() - waitedSince : 0);
    },
    get since(): number | undefined {
      const all = [...open.values()].map((w) => w.since);
      return all.length ? Math.min(...all) : undefined;
    },
  };
};

/**
 * The run record's side of the file hold. `start`: each ticket `createSchedule` parked behind a file
 * is said and put on `waiting` (before the run record exists), and the mergeable files that tickets
 * starting together share are named, one line per file (`fileShareSummary`; the pair list goes to `log`). `tell`: what the scheduler tells of the hold as the run goes -
 * a ticket that starts, one that waits (and for whom now), one left for the next run - written to
 * the record, with `waiting` naming the ticket in flight each waits for now, never one that is gone.
 */
export const createHoldRecord = (o: {
  waiting: { issue: string; on: string[] }[];
  ref(id: string): string;
  say(line: string): void;
  log?(line: string): void;
  /** Tickets whose hold the start plan's ticket list already says: `start` records them but does not say them a second time. */
  listed?: ReadonlySet<string>;
}) => {
  // Every ticket started so far: `waiting` is the start-of-run list, so each write filters against all of them.
  const started = new Set<string>();
  // The status view's queue position (`order`) follows the scheduler's start queue: a requeued ticket
  // goes before a released one, and both before every ticket not yet started, whose order is its place
  // in `start` (from 0). Each kind in the order it arrived, so the view's "next to start" is true.
  const AHEAD = 1_000_000;
  let sentBack = 0;
  let released = 0;
  type Record = { ticket(id: string, fields: TicketRecord): void; update(fields: RunRecord): void };
  const write = (run: Record, fields: RunRecord = {}) => run.update({ waiting: o.waiting.filter((w) => !started.has(w.issue)), ...fields });
  // What the ticket waits for: the ticket that holds its file now (`holder`), not the one it was
  // parked behind first. With no holder left (a stopped run) `was` is dropped from it, and a ticket
  // that waits for nothing more leaves the list.
  const waitsFor = (run: Record, id: string, was: string | undefined, holder?: string) => {
    const at = o.waiting.findIndex((w) => w.issue === id);
    const on = holder ? [o.ref(holder)] : at >= 0 ? o.waiting[at].on.filter((b) => b !== (was && o.ref(was))) : [];
    if (at >= 0) {
      if (on.length) o.waiting[at].on = on;
      else o.waiting.splice(at, 1);
    } else if (on.length) o.waiting.push({ issue: id, on });
    write(run);
  };
  // One line per file, not per pair: the pairs of a wide run number in the dozens. The pairs go to the log.
  // A release says only the tickets not said yet on each file (`#N joins #a #b`): a released ticket's line names every
  // ticket it shares the file with, so the same file was said again at each release with one more ticket in it.
  const said = new Set<string>();
  const told = new Map<string, Set<string>>();
  const sayShares = (pairs: { id: string; share: FileShare }[]) => {
    const fresh: string[] = [];
    for (const [file, ids] of sharesByFile(pairs)) {
      if (isDocFile(file)) continue;
      const known = told.get(file) ?? new Set<string>();
      const joining = ids.filter((id) => !known.has(id));
      if (!joining.length) continue;
      fresh.push(known.size ? `${file}: ${joining.map(o.ref).join(" ")} joins ${ids.filter((id) => known.has(id)).map(o.ref).join(" ")}` : `${file}: ${ids.map(o.ref).join(" ")}`);
      told.set(file, new Set([...known, ...ids]));
    }
    fresh.sort();
    // The count line for the docs files every ticket touches, once.
    for (const line of fileShareSummary(o.ref, pairs).filter((l) => l.endsWith("(not listed)") && !said.has(l))) fresh.push(line);
    if (fresh.length) {
      o.say(said.size ? "  more tickets that share files:" : "  tickets that share files; if they conflict at landing, the later one is sent back and its merge resolved (once, or again if another ticket lands while it resolves):");
      for (const line of fresh) {
        said.add(line);
        o.say(`    ${line}`);
      }
    }
    for (const { id, share } of pairs) o.log?.(fileShareLine(o.ref, id, share));
  };
  return {
    start(candidates: readonly Start<{ id: string }>[]) {
      const pairs: { id: string; share: FileShare }[] = [];
      for (const { ticket, file, shares } of candidates) {
        if (file) {
          o.waiting.push({ issue: ticket.id, on: [o.ref(file.with)] });
          if (!o.listed?.has(ticket.id)) o.say(`  ${o.ref(ticket.id)} ${fileWaitNote(o.ref, file)}`);
        }
        for (const share of shares ?? []) pairs.push({ id: ticket.id, share });
      }
      sayShares(pairs);
    },
    tell(run: Record, c: HoldChange | { kind: "requeued"; id: string }) {
      switch (c.kind) {
        case "requeued":
          run.ticket(c.id, { order: sentBack++ - 2 * AHEAD });
          return;
        case "started":
          started.add(c.id);
          o.say(`  ${o.ref(c.id)} ${c.after.kind === "blockers" ? "released: its last blocker has landed; it starts at the next free slot" : `released: ${o.ref(c.after.freed)} is done with the file they both change; it starts at the next free slot`}`);
          sayShares(c.shares.map((share) => ({ id: c.id, share })));
          run.ticket(c.id, { state: "queued", note: null, ...(c.after.kind === "blockers" && { order: released++ - AHEAD }) });
          write(run, { stage: "running" });
          return;
        case "waits":
          if (c.parked) o.say(`  ${o.ref(c.id)} ${fileWaitNote(o.ref, c.wait)}`);
          run.ticket(c.id, { state: "blocked", note: fileWaitNote(o.ref, c.wait) });
          waitsFor(run, c.id, undefined, c.wait.with);
          return;
        case "next run":
          run.ticket(c.id, { note: stoppedWaitNote(o.ref, c.wait) });
          waitsFor(run, c.id, c.freed, c.wait?.with);
          return;
        case "resolve waits": {
          const note = resolveWaitNote(o.ref, c);
          // Said first, and again when a ticket joins the list (`joined`): a line that named only the first list hid the
          // tickets that held the resolve after it. One that only leaves the list updates the record's note, not the log.
          if (c.first || c.joined) o.say(`  ${o.ref(c.id)} ${note}: a resolve made now would conflict again with the landing of a ticket that shares its files`);
          run.ticket(c.id, { note });
          return;
        }
        case "resolve queued":
          run.ticket(c.id, { note: "waits for a free slot to resolve its conflict" });
          return;
        case "resolve starts":
          o.say(`  ${o.ref(c.id)} resolves its conflict now: the tickets it waited for have landed or left the run`);
          run.ticket(c.id, { note: null });
          return;
        case "resolve holds":
          // Blocked, as a ticket parked behind a file is: it cannot start until the resolve it shares a file with has.
          run.ticket(c.id, { state: "blocked", note: resolveHoldNote(o.ref, c) });
          return;
        case "resolve frees":
          run.ticket(c.id, { state: "queued", note: null });
      }
    },
  };
};

/**
 * A resolve wait's note: the branches queued to land have landed, and a ticket still in its gates "lands or
 * leaves the run" - it may never reach a landing, so "has landed" would promise one.
 */
export const resolveWaitNote = (ref: (id: string) => string, c: { for: string[]; running: string[] }): string => {
  const list = (ids: string[], one: string, many: string) => `${ids.map(ref).join(", ")} ${ids.length > 1 ? many : one}`;
  const queued = c.for.filter((id) => !c.running.includes(id));
  const parts = [...(queued.length ? [list(queued, "has landed", "have landed")] : []), ...(c.running.length ? [list(c.running, "lands or leaves the run", "land or leave the run")] : [])];
  return `waits to resolve its conflict until ${parts.join(" and ")}`;
};

/** The hold notes, an agent's <blocked> or the kit's own hold: the ledger says the ticket is held, and gives it no second comment. */
type Note = { issue: string; kind: "hold"; text: string };

/** One step of a run or a ticket, timed into logs/timings.jsonl and the run record (burndown's `timed`). */
export type Timed = <T>(issue: string, phase: TicketState | Stage, fn: () => Promise<T> | T, note?: string, model?: () => string | undefined, queuedMs?: number) => Promise<T>;

/**
 * The `started` a step's run.json write carries: at the ticket's first `setup` only, kept through a
 * requeued second attempt or a resume, as the status view's TIME for a finished ticket is
 * `since - started`, its whole wall time, not its last attempt's. `attemptStarted` is every `setup`'s:
 * the ETA counts a working ticket's time left from it, and from the first start a second attempt after a
 * long first one read as overdue.
 */
export const firstStart = (prior: TicketRecord | undefined, phase: TicketState, sinceMs: number): { started?: number; attemptStarted?: number } => {
  if (phase !== "setup") return {};
  const at = Math.floor(sinceMs / 1000);
  return typeof prior?.started === "number" ? { attemptStarted: at } : { started: at, attemptStarted: at };
};

const spanWords = (ms: number): string => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`);

/**
 * The summary line's time for a ticket, each part labelled so tickets compare: `work 19m + 8m waiting, landing 12m`.
 * Work is the pipeline's time (`took`) less the waits inside it (`waited`: a gates slot, another ticket's fix, the
 * plan's limit); the landing's own elapsed (its wait for a gates slot included) is only given for a ticket that
 * landed. A wait for a machine-wide sandbox slot is no ticket's: a worker leases its slot before it takes a ticket
 * (slot first), so the wait is the run's (`createSlotWaits`).
 */
export const ticketTime = (tookMs: number | undefined, waitedMs = 0, landingMs?: number): string => {
  const parts: string[] = [];
  if (tookMs !== undefined) {
    const waiting = Math.min(Math.max(waitedMs, 0), tookMs);
    parts.push(`work ${spanWords(tookMs - waiting)}${waiting > 0 ? ` + ${spanWords(waiting)} waiting` : ""}`);
  }
  if (landingMs !== undefined) parts.push(`landing ${spanWords(landingMs)}`);
  return parts.length ? ` ${parts.join(", ")}` : "";
};

/**
 * A sent-back ticket's resolve wait lies before its attempt, outside the pipeline's `took`: it goes into both `took` (the
 * ticket's time) and `waited` (the part of it that is no work), so `ticketTime` shows the work unchanged and the waiting grown.
 */
export const addResolveWait = (took: Map<string, number>, waited: Map<string, number>, issue: string, resolveWaitMs: number | undefined): void => {
  if (!(typeof resolveWaitMs === "number" && resolveWaitMs > 0)) return;
  took.set(issue, (took.get(issue) ?? 0) + resolveWaitMs);
  waited.set(issue, (waited.get(issue) ?? 0) + resolveWaitMs);
};

/** A ticket's sandbox as its pipeline uses it: `run` is every agent pass, `exec` every git command in it. */
// `sandboxId`: the container's name (Sandcastle 0.14.0 on), which the CPU limit and the stop before a close address it by.
export type PipelineBox = Pick<Sandbox, "worktreePath" | "exec" | "run" | "close" | "sandboxId">;

/**
 * What one ticket's pipeline works through, as `LandContext` is what a landing does: its sandbox
 * (`open`, whose `run` is each agent pass), its gate runs (`gate`), the step timer and what the run
 * keeps across attempts. burndown() gives the real ones; a test gives fakes, so the pipeline - the
 * requeue's repair count, the gate run skipped on an unmoved base - runs with no Docker or model.
 */
export type PipelineContext = {
  project: Project;
  tracker: Tracker;
  runId: string;
  /** The turn of this run that wrote a head record (its `run`), when an earlier turn did: a carried branch's lines name it. Absent: none is known. */
  turnOfHead?(headRun: string | undefined): number | undefined;
  dryRun: boolean;
  /** Repair passes per attempt (`repair.attempts`). */
  repair: number;
  /** SANDCASTLE_TEST_RED_GATE: the first gate run counts as red, to test the repair pass. */
  testRedGate: boolean;
  prompts: ReturnType<typeof renderPrompts>;
  /** Each ticket's own implementer (its `model:` and `effort:` labels). */
  overrides: ReadonlyMap<string, Override>;
  /** Opens the ticket's sandbox on its branch: Sandcastle's `createSandbox` in a run. */
  open: (branch: string) => Promise<PipelineBox>;
  /**
   * One run of the project's gates in the ticket's sandbox. With `rerunOnRed` it runs a red gate again once, from that
   * gate on, inside the same gates slot (the result is the re-run's, its `rerunOf` the run that went red): the
   * pipeline then makes no `regate` call of its own, which would queue for a second slot. A port that ignores it is
   * followed by `regate`. The ticket's gates, asked with `rerunOnRed`, also run a third time in that same slot when the
   * re-run is red on the same gate on tests disjoint from the first red's (`runGates`' `thirdOnDisjoint`): the result is
   * then the third run's, its `rerunOf` the re-run and that one's `rerunOf` the first red, and the pipeline makes no
   * `regate` call for it either. The landing port asks for neither, so a landing runs at most twice.
   *
   * `onSlot`: awaited once the gates slot is granted, before the first gate (`GateProgress.onSlot`); `false` runs no gate and
   * gives the slot back, the result a `GateRun` with no gates and no failures. A fake port calls it before it returns its run,
   * as the grant. Only the first gate run of an attempt passes one (the base moves during the wait for the slot).
   */
  gate: (box: PipelineBox, id: string, rerunOnRed?: boolean, onSlot?: () => Promise<boolean>) => Promise<GateRun>;
  /**
   * The gates from the one named on (`from`) - that one, then each after it in config order - in the ticket's sandbox:
   * what an attempt's first red gets before any repair pass, in case it was only the machine being busy. A pipeline
   * given none repairs at once.
   */
  regate?: (box: PipelineBox, id: string, from: string) => Promise<GateRun>;
  /** Every gate on the base's tip, in a sandbox of its own (`gateBase`): what a failure no branch caused is checked against. `issue` is the ticket whose red asked. */
  baseGate: (issue: string) => Promise<GateRun>;
  /**
   * Whether the green-base record holds the base's tip now: the gates passed on it already, so a red is not the base's
   * and no run is made to find out. A pipeline given none runs the base gates as it did.
   */
  baseRecordedGreen?: () => boolean;
  /** Tests found red on the base mid-run, told once each: the run record keeps them for the closing summary. */
  baseWentRed: (tests: string[]) => void;
  timed: Timed;
  run: { ticket(id: string, fields: TicketRecord): void };
  view: Pick<SandboxView, "claim">;
  host: Pick<HostGit, "begin" | "settle"> & Partial<Pick<HostGit, "write" | "check">>;
  /** The requeue-once state: a requeued ticket's line, while its second attempt is to come. */
  requeuedAs: ReadonlyMap<string, string>;
  /** This run's pipeline results so far: a requeued ticket's first attempt is among them. */
  results: readonly PromiseSettledResult<Outcome>[];
  /** Each ticket's red landing gate, for its requeue (`repairFromRed`); read once, by its next pipeline. */
  reds: Map<string, RedLanding>;
  /** The tickets landed so far in this run, with the files each changed (`LandContext.landed`): who a branch that no longer merges collides with. None, and it is named with no one. */
  landed?: ReadonlyMap<string, { files: string[]; commit: string }>;
  /** Who is repairing which failure, shared by the run's pipelines: a ticket red on one another is repairing waits for that landing. A pipeline given none waits for no one. */
  fixes?: FixBoard;
  /** What the agents reported, by ticket, when they cannot write to the tracker. */
  reports: Map<string, string>;
  notes: Note[];
  /** Where the `followups` items of every agent pass go as the pass ends: the run's book (`createFollowUpBook`), which records and later files them. A pipeline given none keeps none. */
  followUps?: { push(f: FollowUp): unknown; namedFrom?(from: string): NamedFollowUp[]; namedByOthers?(from: string): NamedFollowUp[] };
  /** The tickets this turn may run (`burndown()`'s `candidates`): each agent is shown the others by ref and title (`runTicketsView`). None, and it is shown none. */
  tickets?: readonly { id: string; title: string }[];
  /** Where a pass (Claude, or the Codex cross-review) leaves whether its report came (`reportTiming`), by ticket, for the step's timings line to take. A pipeline given none records none. */
  reportTimings?: Map<string, ReportTiming>;
  /** Each ticket's time in its pipelines, added up over its attempts. */
  took: Map<string, number>;
  /** Each ticket's waits inside `took` that are not its work - a gates slot, another ticket's fix - left out of its usual time. */
  waited?: Map<string, number>;
  /**
   * With `USAGE_PAUSE` set: an agent of the ticket hit the plan's usage limit during `phase`. Pauses the run until
   * the window resets and returns true - the pass then runs again after the resume - or false when no reading says
   * when that is, and the limit stops the queue as it does without the setting.
   */
  limitPause?: (phase: string) => boolean;
  /**
   * With `USAGE_PAUSE` set: the cross-review is skipped while Codex's plan window is at the threshold (it is a second
   * opinion, and the run does not pause for Codex). The line to say, `cross-review skipped - Codex 5-hour usage 98%, resets 14:05`, or undefined while the plan is open.
   */
  crossReviewSkip?: () => string | undefined;
  /** Worktrees Sandcastle kept for their uncommitted files. */
  keptWorktrees: { issue: string; path: string }[];
  /** The `.git` check that failed after a ticket's pipeline, by ticket: its attempt stops the run with it. */
  tampered: Map<string, unknown>;
};

/**
 * The worktree under the project's `.sandcastle/worktrees/` that has `branch` checked out, as the kit's sandboxes
 * keep theirs; none for a branch no worktree holds, or one a person's own worktree holds elsewhere. Git lists the
 * real path of a worktree, so the directory is compared under the root and under its realpath (as a project under
 * macOS's `/tmp` needs).
 */
const keptWorktreeOf = (project: Project, branch: string): string | undefined => kitWorktrees(project).find((w) => w.branch === branch)?.path;

/**
 * Every worktree git lists under the project's `.sandcastle/worktrees/`, with the branch it has checked out ("" for none).
 * Not one whose directory is gone (a person removed it): no git runs there, the kit's prune before the add
 * (`openOrAbandon`) clears its record, and its record check would read the missing `.git` file as tampering.
 */
const kitWorktrees = (project: Project): { path: string; branch: string }[] => {
  const under = [...new Set([project.root, realpathSync(project.root)])].map((r) => join(r, ".sandcastle", "worktrees") + sep);
  return sh("git", ["worktree", "list", "--porcelain"], project.root)
    .split("\n\n")
    .flatMap((entry) => {
      const lines = entry.split("\n");
      const path = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
      const branch = lines.find((l) => l.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length) ?? "";
      return path && under.some((u) => resolve(path).startsWith(u)) && existsSync(path) ? [{ path, branch }] : [];
    });
};

/**
 * The kit's worktrees Sandcastle's open would reuse for `branch`, as it finds them: the one that has the branch checked
 * out, and the one at the branch's own path (`agent-issue-<n>`) whatever it has checked out.
 */
const reusedWorktrees = (project: Project, branch: string): string[] =>
  kitWorktrees(project)
    .filter((w) => w.branch === branch || basename(w.path) === branch.replace(/\//g, "-"))
    .map((w) => w.path);

/**
 * True when nothing in the worktree is uncommitted or untracked (what Sandcastle's close keeps a worktree for), so
 * a move of its checkout loses nothing. Asked of git with the options a config could turn off; a worktree git
 * cannot read (gone, its record rewritten) is not clean. Submodules are never looked into: recursing runs the status
 * in a repository the sandbox nested in its worktree, with that repository's own config and filters, on the host -
 * and only the command-line flag holds, as a `.gitmodules` the sandbox wrote can set `ignore = none`.
 */
const worktreeIsClean = (project: Project, path: string) => {
  try {
    return sh("git", ["-C", path, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=all"], project.root) === "";
  } catch {
    return false;
  }
};

/**
 * A ticket's sandbox while it only waits for a gates slot. The first wait for one (`gateWait`: the scheduler's answer to the
 * attempt) moves the counted sandbox lease to an uncounted lock (`uncount`: the container lives on, the limit and the run's
 * shares do not count it) and frees the ticket's worker; `retake` leases a counted slot again - through the scheduler, which
 * serves it as a worker's ask, ahead of tickets that have not started - and only then lets the uncounted lock go. `gateWait`
 * says no when the run already has its gates limit of such waiters: the ticket keeps its slot and its worker.
 */
export const createGateSeat = (ports: { gateWait(): boolean; retake(): Promise<{ slot?: SlotLease } | undefined>; uncount(lease: SlotLease): SlotLease | undefined; room?(): boolean }) => {
  let waiting: SlotLease | undefined;
  let off = false;
  let asking = false;
  return {
    /** The ticket's sandbox is on the uncounted lock and its worker is not its own. */
    get off() {
      return off;
    },
    /** It waits for a worker to take a counted slot again (`retake`): a fix-board waiter holding one must not wait for it (`fixWaitStuck`). */
    get asking() {
      return asking;
    },
    /** Whether `lease` was moved to the uncounted lock; the lease is spent then. False: the ticket keeps it. */
    move(lease: SlotLease): boolean {
      // The machine's places outside the count are all taken (`uncountSlot`): ask before the scheduler frees the worker.
      if (ports.room && !ports.room()) return false;
      if (!ports.gateWait()) return false;
      try {
        const moved = ports.uncount(lease);
        // Lost the race for the last place: the worker is free already, as when the move fails below.
        if (!moved) return false;
        waiting = moved;
      } catch (error) {
        // The scheduler has the worker free already: the ticket goes on with the counted slot it holds, one more than its share.
        console.log(`  could not move a sandbox slot off the count (${String(error).slice(0, 120)}); the ticket keeps it`);
        return false;
      }
      off = true;
      return true;
    },
    /**
     * A wait for a gates slot while the ticket is off already (its gates slot was granted, `gateSlot`, and no retake since: a
     * `regate`): tell the scheduler it waits again, so it counts in the gates limit once more. It holds no lease to move.
     */
    waitAgain() {
      if (off) ports.gateWait();
    },
    /** A counted slot again; undefined when the run is paused (the caller parks and asks again). None to hold without the port or on a stopped run: the uncounted lock stays. */
    async retake(): Promise<{ slot?: SlotLease } | undefined> {
      asking = true;
      const taken = await ports.retake().finally(() => (asking = false));
      if (!taken) return undefined;
      off = false;
      if (taken.slot) {
        waiting?.release();
        waiting = undefined;
      }
      return taken;
    },
    /** The container closes (a pause, the attempt's end): the uncounted lock goes. */
    release() {
      waiting?.release();
      waiting = undefined;
    },
  };
};

/**
 * The fix board's `stuck` (`createFixBoard`): a waiter that holds its worker stops waiting on a ticket that waits for a worker
 * to take back a counted slot (`createGateSeat`'s `asking`) - with one worker, each would wait for the other for good. A
 * waiter off its worker holds none, and keeps waiting.
 */
export const fixWaitStuck = (seats: { get(id: string): { off: boolean; asking: boolean } | undefined }) => (waiter: string, on: string) => !seats.get(waiter)?.off && !!seats.get(on)?.asking;

/** One ticket's pipeline: implement, review, gate with repair, in its own sandbox. */
export const createPipeline = (ctx: PipelineContext) => {
  const { project, tracker, runId, dryRun, repair, testRedGate, prompts, overrides, open, gate, baseGate, baseRecordedGreen, baseWentRed, timed, run, view, host, requeuedAs, results, reds, reports, notes, took, keptWorktrees, tampered } = ctx;
  const fixes = ctx.fixes ?? createFixBoard();
  const waited = ctx.waited ?? new Map<string, number>();
  const landed = ctx.landed ?? new Map<string, { files: string[]; commit: string }>();
  const base = project.baseBranch;
  const ref = tracker.ref;
  /**
   * The records of a kit worktree the host is about to run git in, held to git's own (`assertWorktreeRecords`). A
   * failure is the ticket's `tampered`, which stops the run as a failed `.git` check does, and is thrown.
   */
  const checkRecords = (issue: string, path: string, when: string) => {
    try {
      assertWorktreeRecords(project, path, when);
    } catch (error) {
      tampered.set(issue, error);
      throw error;
    }
  };
  /** The run's `.git` check (`host.check`) before a ticket's sandbox opens, and before each repair pass in it. A failure is the ticket's `tampered`, as above, and is thrown. */
  const checkGit = async (issue: string, when: string) => {
    try {
      await host.check?.(when);
    } catch (error) {
      tampered.set(issue, error);
      throw error;
    }
  };

  // A run that died between merging a branch and closing its issue leaves the
  // issue queued with its work already on base. Re-running it finds nothing
  // to do and reports `nochange`, so the issue would stay open for good. Our
  // own merge message finds it instead - unless someone reopened the issue
  // after that merge, which asks for more work, not for a close. Any doubt
  // (gh unreachable) means a normal run, which is what happened before.
  const mergedEarlier = async (issue: string, branch: string) => {
    const found = sh("git", ["log", base, "-1", "--format=%h %cI", "--fixed-strings", `--grep=Merge ${branch} (closes ${ref(issue)})`], project.root);
    return found ? notReopened(tracker, issue, found) : undefined;
  };

  /**
   * A branch an earlier run left with no commit ahead of the base (a crashed attempt, a remainder whose work already
   * merged) is cut from the base's tip again, before its sandbox opens. Sandcastle checks an existing branch out as it
   * stands and the base merge in the attempt's setup is for a carried branch only, so the agent would work - count
   * tests, conflict at landing - on the tree of the run that left it. Nothing is lost: with none ahead, every commit
   * of the branch is already the base's. A branch with commits keeps its fork point (the sandbox merges the base in).
   * It runs through the host git's one writer, after `host.begin` so the `.git` check reads the new tip as the
   * pipeline's own move. A branch a worktree still holds cannot be moved (git refuses), and Sandcastle reuses that
   * worktree as it stands - the worktree a run killed before its sandboxes closed leaves. Such a worktree under
   * `.sandcastle/worktrees/` with nothing uncommitted is moved with its branch (a fast-forward: none ahead, so git
   * refuses rather than lose anything), keeping its installed dependencies; one with uncommitted or untracked
   * files, or a person's own elsewhere, is left where it is; so is one holding an ignored file the base now tracks.
   * A sandbox wrote that worktree's records, so they are held to git's own before the host runs git in it
   * (`checkRecords`): a changed one stops the run instead.
   */
  const cutFromBase = (issue: string, branch: string) => {
    const cut = () => {
      let ahead: number;
      let behind: number;
      try {
        ahead = Number(sh("git", ["rev-list", "--count", `refs/heads/${base}..refs/heads/${branch}`], project.root));
        behind = Number(sh("git", ["rev-list", "--count", `refs/heads/${branch}..refs/heads/${base}`], project.root));
      } catch {
        return; // no such branch: the sandbox cuts a new one from the base
      }
      if (ahead > 0 || behind === 0) return;
      const was = `${ref(issue)}: ${branch} had no commits ahead of ${base} and was ${behind} commit(s) behind it`;
      try {
        const kept = keptWorktreeOf(project, branch);
        // The status and the merge are host git commands in a worktree a sandbox (an earlier run's) wrote: its records
        // are held to git's own first, and a failure stops the run.
        if (kept) checkRecords(issue, kept, `before moving ${branch} in ${keptPath(project.root, kept)}`);
        if (kept && worktreeIsClean(project, kept)) {
          // worktreeIsClean leaves ignored files out; --no-overwrite-ignore makes git refuse, not overwrite, one the base now tracks.
          sh("git", ["-C", kept, "merge", "--ff-only", "--no-overwrite-ignore", `refs/heads/${base}`], project.root);
          console.log(`${was} - cut again from ${base}'s tip in its kept worktree.`);
        } else {
          // No worktree holds it, or one that is not clean or not the kit's does: git moves the branch, or refuses to.
          sh("git", ["branch", "-f", branch, `refs/heads/${base}`], project.root);
          console.log(`${was} - cut again from ${base}'s tip.`);
        }
      } catch (error) {
        if (error instanceof GuardStop) throw error;
        console.log(`${was}, but could not be cut again from ${base}'s tip (${errorLine(error)}); its sandbox opens on the old tree.`);
        return;
      }
      // Cut again, so it is forked from the base's tip now (`staleBaseParents` reads where a branch began). Its own try:
      // the branch has moved, so a failed write (a full disk) must not report it as left on the old tree.
      try {
        recordFork(project.root, branch, sh("git", ["rev-parse", `refs/heads/${base}`], project.root));
      } catch (error) {
        console.log(`${ref(issue)}: could not record where ${branch} was cut again (${errorLine(error)}); a later rewrite of ${base} is found from its merges alone.`);
      }
    };
    return host.write ? host.write(cut) : cut();
  };

  /**
   * A fresh branch (no commit of its own) brought to the base's tip once its sandbox is open, before any agent works on
   * it. `cutFromBase` cuts it before the open, but a landing that finishes during the rest of the setup is not in the tree
   * the agent gets, and `conflictBefore` after implement would then send the ticket back. The branch is checked out in the
   * sandbox's worktree by now, so the move is a fast-forward there (`merge --ff-only`: git declines rather than lose
   * anything, and the ticket goes on from the tree it has). The worktree's records are held to git's own first
   * (`checkRecords`). When it brought changed files the project's `setup` runs again in the sandbox, as a landing's merge
   * does, and a failed one throws `SetupFailed` (the attempt fails, the scheduler sends it back once): no implement on a
   * broken install. A branch with a commit of its own keeps its fork point (the base merge for a carried branch is later).
   */
  const catchUp = async (issue: string, branch: string, box: { worktreePath: string; exec(command: string): Promise<{ stdout: string }> }) => {
    const move = (): string | undefined => {
      let ahead: number;
      let behind: number;
      try {
        ahead = Number(sh("git", ["rev-list", "--count", `refs/heads/${base}..refs/heads/${branch}`], project.root));
        behind = Number(sh("git", ["rev-list", "--count", `refs/heads/${branch}..refs/heads/${base}`], project.root));
      } catch {
        return undefined;
      }
      if (ahead > 0 || !(behind > 0)) return undefined;
      const was = `${ref(issue)}: ${branch} had no commits ahead of ${base} and was ${behind} commit(s) behind it when its sandbox opened`;
      checkRecords(issue, box.worktreePath, `before moving ${branch} in ${keptPath(project.root, box.worktreePath)}`);
      let before: string;
      try {
        before = sh("git", ["-C", box.worktreePath, "rev-parse", "HEAD"], project.root);
        sh("git", ["-C", box.worktreePath, "merge", "--ff-only", "--no-overwrite-ignore", `refs/heads/${base}`], project.root);
      } catch (error) {
        if (error instanceof GuardStop) throw error;
        console.log(`${was}, but could not be brought to ${base}'s tip (${errorLine(error)}); it goes on from the tree it has.`);
        return undefined;
      }
      console.log(`${was} - brought to ${base}'s tip before implement.`);
      try {
        recordFork(project.root, branch, sh("git", ["rev-parse", `refs/heads/${base}`], project.root));
      } catch (error) {
        console.log(`${ref(issue)}: could not record where ${branch} was cut again (${errorLine(error)}); a later rewrite of ${base} is found from its merges alone.`);
      }
      try {
        return sh("git", ["-C", box.worktreePath, "diff", "--name-only", before, "HEAD"], project.root);
      } catch {
        return "";
      }
    };
    const brought = host.write ? await host.write(move) : move();
    // A dependency the landing added must be installed before the agent works, as `landInSandbox` does after its merge.
    if (brought && project.setup.length) {
      await box.exec(setupHook(project.setup));
      await assertSetup(box, project.setup, ref(issue));
    }
  };

  const addReport = (id: string, heading: string, text: string) =>
    reports.set(id, [reports.get(id), `**${heading}**\n\n${text}`].filter(Boolean).join("\n\n"));

  /** The ticket's comments now; undefined when the tracker cannot be read (a head record then keeps its last count, which at worst sends a carried branch to a full review it did not need). */
  const ticketThread = async (id: string): Promise<Ticket | undefined> => {
    try {
      return await readTicketState(tracker, id);
    } catch {
      return undefined;
    }
  };
  /** A person's comments on the ticket past the count its head record kept, by accounts that may be trusted (`personCommentsSince`). */
  const personCommentsOn = async (issue: Issue): Promise<string[]> => {
    const read = (await ticketThread(issue.id)) ?? issue;
    return personCommentsSince(read.comments ?? [], readHeads(project.root)[issue.id]?.comments, trustOf(read, trackerTokenUser(tracker, project)), readHeads(project.root)[issue.id]?.commentsAt);
  };

  // A later run skips work a branch already passed (see recordHead). A dry run's
  // work must not change what a real run skips, and a failed write never fails
  // the ticket: the cost is only that a re-run runs it in full.
  const noteHead = async (id: string, branch: string, fields: { reviewed?: string; green?: string; red?: string; unmet?: string; implSaid?: string; gates?: Gate[]; changelog?: string[]; changelogDropped?: number; changelogDroppedWhy?: string[]; changelogNone?: boolean; ungated?: string; gap?: string; crossSkipped?: string; repaired?: string[]; comments?: number; commentsAt?: string }) => {
    if (dryRun) return;
    try {
      // `comments` is given only by the full review, read just before its pass starts (`fullReview`): a person's comment
      // during the gates or a repair, or after the reviewer read the thread, then stays past the count at the next carry.
      // An agent's own comment opens with the kit's marker (`AGENT_COMMENT_MARKER`), which `personCommentsSince` skips.
      recordHead(project.root, id, { branch, ...fields }, runId);
    } catch (error) {
      console.log(`${ref(id)}: could not record its head (${String(error).split("\n")[0].slice(0, 160)}); a re-run runs it in full.`);
    }
  };

  // A test that goes red on the base mid-run goes red on every branch that has the base merged in, and each
  // one's repair pass fixed it its own way: the fixes then conflicted at landing. A gate run on the base's tip
  // answers once per tip, for every branch red on the same failure (a promise, so branches red at the same
  // moment share one run).
  const baseRuns = new Map<string, Promise<GateRun>>();
  const toldRed = new Set<string>();
  /**
   * The failing tests of `failure` when they fail on the base's tip as well, and no file of them is one the
   * branch changed; otherwise undefined and the red is the branch's own. A test whose file the output does not
   * name, a list that may be cut and a gate with no failing tests (lint, types) are the branch's own: the kit
   * cannot run one test, so it never guesses. An id that names only a file (vitest's and jest's "FAIL path", a
   * node:test file that failed to load) says nothing of which test in it failed: a branch that broke one test in
   * a file where the base has a different one red prints the same id, so that red is the base's only when the
   * gate failed the same way on both (`failureKey`).
   */
  const redOnBase = async (failure: { name: string; output: string }, branch: string, issueId: string): Promise<string[] | undefined> => {
    const tests = failingTests(failure.output);
    if (!tests.length || tests.length >= FAILING_TESTS_SHOWN) return undefined;
    const files = tests.map(failingTestFile);
    if (files.some((f) => f === undefined)) return undefined;
    // Against the merge base: a branch that merged the base in has not changed what the base did.
    const changed = new Set(sh("git", ["diff", "--no-renames", "--name-only", `${base}...${branch}`], project.root).split("\n").filter(Boolean));
    if (files.some((f) => changed.has(f!))) return undefined;
    const tip = sh("git", ["rev-parse", base], project.root);
    let running = baseRuns.get(tip);
    // A tip the landing gates (or the base check) passed has no red of its own to find: waiting for the machine's
    // one gates slot to learn that put the repair back by minutes. A run already made for it keeps its answer.
    if (!running && baseRecordedGreen?.()) return undefined;
    if (!running) {
      const asked = baseGate(issueId);
      running = asked;
      baseRuns.set(tip, asked);
      asked.then(
        // The base sandbox is cut from the base's name: a landing since the tip was read means the run gated a
        // newer commit, so it is filed under that one, and the older tip has no answer of its own.
        (r) => {
          if (!r.head || r.head === tip) return;
          if (baseRuns.get(tip) === asked) baseRuns.delete(tip);
          if (!baseRuns.has(r.head)) baseRuns.set(r.head, asked);
        },
        // A base run that could not be made is no answer: the next red asks again.
        () => baseRuns.delete(tip),
      );
    }
    // A run that could not be made is no answer, but a failed `.git` check before its sandbox closed stops the run.
    const onBase = await running.then(
      (r) => r.failures.find((f) => f.name === failure.name),
      (error) => {
        if (error instanceof GuardStop) throw error;
        return undefined;
      },
    );
    if (!onBase) return undefined;
    // The base's whole list: with five or more red there, the branch's test may be past the first five.
    const there = failingTests(onBase.output, Infinity);
    if (!tests.every((t) => there.includes(t))) return undefined;
    const fileOnly = tests.some((t) => !t.includes("::"));
    return fileOnly && failureKey(failure) !== failureKey(onBase) ? undefined : tests;
  };

  // Read once: `git --version` does not change during a run.
  let mergeTreeOk: boolean | undefined;
  /**
   * Whether `branch` still merges onto the base's tip, by git's own merge on the host as landing checks it (`landOne`):
   * the files that conflict and the tickets landed in this run that changed them, or undefined when it merges. Another
   * ticket that landed over the same lines leaves a branch whose review and gates landing would throw away - a review
   * of a doomed branch once took most of a run's lost time - so the pipeline asks before its review and again before
   * its gates. A conflict only in generated files is none (landing regenerates them), nor is a check that cannot run
   * (git older than 2.38, a git call that failed): the pipeline goes on as it did before.
   */
  const conflictBefore = (branch: string): Conflict | undefined => {
    try {
      mergeTreeOk ??= mergeTreeSupported(project.root);
      if (!mergeTreeOk) return undefined;
      const head = sh("git", ["rev-parse", branch], project.root);
      const files = [...mergeTree(project.root, sh("git", ["rev-parse", base], project.root), head).conflicted];
      if (!files.length || regensFor(files, project.generated)) return undefined;
      // The landed tickets this branch has never seen that changed a file of the conflict, as landing names them.
      const others = [...landed].filter(([, r]) => files.some((f) => r.files.includes(f)) && !isAncestor(project.root, r.commit, head)).map(([id]) => id);
      return { files, with: others };
    } catch (error) {
      // Objects a partial clone lacks: said once and kept for the closing summary, not read as a merge that is clean.
      noteMissingObjects(project.root, error);
      return undefined;
    }
  };

  // `at.juncture`: the scheduler's, awaited before each agent pass (see `juncture` below). Without it, nothing is held.
  // `at.gates`: told as the ticket is past its review and goes to its gates, which a conflicted ticket's resolve waits for.
  // `at.agent`: awaited right before a pass that needs a counted sandbox slot after the first gates (the repair, the review after it): a ticket
  // whose sandbox waited for a gates slot on an uncounted lock (`createGateSeat`) leases one again first.
  // `at.resolveWaitMs`: a sent-back ticket's wait, from its requeue to the attempt (for the tickets ahead of its resolve,
  // and for a free slot after), which came before the attempt: the first `setup` step records it as its `waitMs`. No wait for a sandbox slot is a ticket's: its worker held the
  // slot before it took the ticket (slot first).
  return async (issue: Issue, at?: { juncture(phase: string, park?: Park): Promise<void>; agent?(): Promise<void>; paused?(): boolean; gates?(): void; resolveWaitMs?: number }): Promise<Outcome> => {
    const branch = `agent/issue-${issue.id}`;
    // The ticket's own implementer, for the implement and repair passes only.
    const own = overrides.get(issue.id) ?? {};
    const implModel = own.model ?? IMPL_MODEL;
    // `IMPL_UNMET`, `IMPL_SAID` and `IMPL_CHANGELOG` are empty here: only a full review is shown the implementer's
    // unmet items, final message and changelog lines (see `implUnmetView`, `implSaidView`, `implChangelogView`).
    // `FOLLOWUPS_NAMED` is empty here too, and filled at every agent pass (`pass`) from the run's follow-up book.
    const promptArgs = { ISSUE_NUMBER: issue.id, TICKET: ref(issue.id), IMPL_UNMET: "", IMPL_SAID: "", IMPL_CHANGELOG: "", FOLLOWUPS_NAMED: "", ...tracker.promptArgs(issue.id) };
    const merge = await mergedEarlier(issue.id, branch);
    if (merge) {
      return { issue: issue.id, branch, status: "merged-earlier", commits: 0, reviewCommits: 0, repairs: 0, gates: [], head: merge };
    }
    view.claim(issue.id, issue.title);

    // Sandcastle's open runs host git in the project: `git worktree add`, whose checkout writes every file through the
    // filters `.git/config` names, or in a kit worktree it reuses (one that holds the branch or sits at its path)
    // `git status` (its origin refresh is patched out, #711). The pins hold only the filters configured at the start, so a
    // filter another sandbox planted since the last check would run on the host. A reused worktree - one kept from an
    // earlier run, or from before a pause - has its records held to git's own, then the run's `.git` check comes, the
    // last thing before every open, the first and a resume's. A failure stops the run before the sandbox opens.
    const openChecked = async (when: string) => {
      for (const kept of reusedWorktrees(project, branch)) checkRecords(issue.id, kept, `before reusing ${keptPath(project.root, kept)}`);
      await checkGit(issue.id, when);
      return open(branch);
    };

    const started = Date.now();
    addResolveWait(took, waited, issue.id, at?.resolveWaitMs);
    releaseBranchWorktree(branch, project.root);
    // From here the agent commits to the branch, and the setup may cut it from the base again: the `.git` check lets it move.
    host.begin(branch);
    // Reassigned when a pause closes the sandbox and the resume opens another on the same branch.
    let sandbox = await timed(
      issue.id,
      "setup",
      async () => {
        await cutFromBase(issue.id, branch);
        return openChecked(`before opening ${ref(issue.id)}'s sandbox`);
      },
      requeuedAs.get(issue.id),
      undefined,
      at?.resolveWaitMs,
    ).catch(async (error) => {
      // The cut goes through the host's one writer, whose `.git` check comes first: a change it finds, made before the
      // setup began, stops the run as the open's own check would, not only this ticket.
      if (error instanceof GuardStop && !tampered.has(issue.id)) tampered.set(issue.id, error);
      await host.settle(branch, `after ${ref(issue.id)}`).catch(() => {});
      throw error;
    });

    // Every agent pass goes through here: its readable log is tidied once the pass has returned, or thrown.
    // Its anonymous memory is sampled while it runs, for the agent's figure on the peaks line (src/peaks.ts).
    // Its report's `followups` are read here too, so no pass - a narrow review, a repair - can leave one unread.
    // A pass that hits the plan's usage limit, with `USAGE_PAUSE` set, does not end the ticket: the run pauses
    // until the window resets, this ticket parks like any other at a juncture (sandbox closed, branch kept), and
    // the same pass runs again in a fresh sandbox after the resume. Its time parked is `waitMs` of the step.
    let agentsRan = false;
    // `failing`: for a repair pass, the red run's test ids it was given: its follow-ups are tagged with those they name (`FollowUp.tests`).
    const pass = async (given: Parameters<typeof sandbox.run>[0], told: { failing?: readonly string[] } = {}) => {
      agentsRan = true;
      // What the ticket's earlier passes and earlier runs named, as of this pass: the review sees the implementer's lines.
      const opts = given.promptArgs && "FOLLOWUPS_NAMED" in given.promptArgs
        ? { ...given, promptArgs: { ...given.promptArgs, FOLLOWUPS_NAMED: alreadyNamedView(ctx.followUps?.namedFrom?.(issue.id) ?? [], ref) + runTicketsView(ctx.tickets?.filter((t) => t.id !== issue.id) ?? [], ctx.followUps?.namedByOthers?.(issue.id) ?? [], ref) } }
        : given;
      const phase = phaseOf(opts.name ?? "");
      const parkedBefore = parkedInStep;
      for (;;) {
        // The agent's capture of the report, ended as the pass returns or throws. Begun at each turn, so a usage-limit retry
        // (the same agent, run again) starts a fresh list of reports.
        const capture = passReport(opts.agent);
        capture?.begin();
        const logFrom = logSize(opts.logging);
        if (opts.logging?.type === "file" && typeof opts.logging.path === "string") passStarts.set(basename(opts.logging.path), logFrom);
        // An agent killed for memory ends like any killed process: the cgroup's counts say which it was, and whose limit.
        const oomBefore = await oomKills(sandbox);
        try {
          const r = await sampling(sandbox, "agent", () => sandbox.run({ ...opts, completionTimeoutSeconds: COMPLETION_TIMEOUT_SECONDS }).finally(() => capture?.finish()))
            .then((r) => {
              const facts = capture?.read();
              if (facts) ctx.reportTimings?.set(issue.id, reportTiming(facts));
              const said = saidOf(facts?.reports ?? []);
              for (const f of said.followups) ctx.followUps?.push({ ...f, from: issue.id, phase, ...testsOfRepair(phase, f, told.failing) });
              // Whether the last iteration's report came, for the holds (`noReportHold`): read from here, never from `ctx.reportTimings`
              // (per ticket, overwritten by the cross-review, and a test may give none). Never decided by throwing: a throw starts a second, editing review.
              const report: PassReport = { came: !!facts?.report, missing: facts?.missing ?? "no report" };
              return Object.assign(r, { said, report });
            });
          // The kernel kills the largest process, usually a test the agent started, not the agent: the pass goes on, and the
          // agent saw only `Killed`.
          const passOom = oomNote(oomBefore, await oomKills(sandbox), project.memory);
          if (passOom) console.log(`${ref(issue.id)}: during the ${phase} pass, ${passOom}.`);
          return parkedInStep > parkedBefore ? Object.assign(r, { waitMs: parkedInStep - parkedBefore }) : r;
        } catch (error) {
          const facts = passReport(opts.agent)?.read();
          if (facts) ctx.reportTimings?.set(issue.id, reportTiming(facts, agentFailure(error)));
          logExpansionFailure(opts.logging, error);
          const oom = oomNote(oomBefore, await oomKills(sandbox), project.memory);
          if (oom) {
            console.log(`${ref(issue.id)}: the ${phase} pass failed, ${oom}.`);
            withOom(error, oom);
          }
          // The cross-review is a second opinion that never stopped a run, so its limit is not waited out either.
          // Without a juncture there is nothing to park at, and a pass run again at once would only fail again.
          const parks = parkCount;
          const pausing = at && ctx.limitPause && phase !== "cross-review" && passHitLimit(opts.logging, logFrom) && ctx.limitPause(phase);
          if (pausing) {
            console.log(`${ref(issue.id)}: the ${phase} pass hit the plan's usage limit - the run pauses until the window resets, and the pass runs again then.`);
            await juncture(phase as TicketState, true);
            if (parkCount !== parks) {
              run.ticket(issue.id, { state: phase as TicketState, note: "running the pass again after the plan's usage window reset" });
              if (opts.logging?.type === "file" && typeof opts.logging.path === "string") markPass(opts.logging.path, runId, opts.name ?? phase);
              continue;
            }
          }
          // The time parked before the error is no work of the ticket's either.
          if (parkedInStep > parkedBefore) waited.set(issue.id, (waited.get(issue.id) ?? 0) + parkedInStep - parkedBefore);
          // After `passHitLimit` has read the log: the crash detail must not push an agent's own limit line out of its tail.
          logAgentExit(opts.logging, error);
          throw error;
        }
      }
    };

    // A paused run starts no agent pass: before each one the ticket asks the scheduler's juncture, which
    // returns at once unless a person has paused the run. Then the sandbox closes - every commit stays on the
    // branch, and Sandcastle keeps a worktree that holds uncommitted files, which is locked against a prune
    // meanwhile - and the ticket waits holding nothing (the attempt gives its slot back). On the resume a
    // fresh sandbox opens on the same branch and the pass begins from there, so the phases already done are
    // not repeated. It is called before the pass's `timed` step: the wait is not the pass's time, nor part of
    // the ticket's usual one (`waited`, as a wait for a gates slot is).
    let parkedAt = 0;
    // The sandbox was closed at a juncture and the run stopped before the resume reopened one: nothing is left to close.
    let closedWhileParked = false;
    // How often the ticket has parked: a juncture that returns with it unchanged did not park, as a run that is not paused.
    let parkCount = 0;
    // The time parked from inside an agent pass (the plan's limit), which the pass reports as the `waitMs` of its step.
    let parkedInStep = 0;
    // The sandbox's container was removed without Sandcastle's close, after a failed check: nothing is left to close.
    let removed = false;
    // Sandcastle's close runs `git status` on the host in the worktree: before it, the container is stopped and the
    // `.git` check (`check`) and the worktree's records are made (`checkBeforeClose`). A failure is the ticket's
    // `tampered` (the first one stands), which stops the run; the container is then removed without that close, the
    // worktree left as it stands (locked until the run exits, as every worktree the kit locked), and nothing is
    // returned.
    const closeSandbox = async (when: string, check: () => unknown) => {
      await settleAfter(
        () => checkBeforeClose(project, sandbox.worktreePath, when, check, sandbox.sandboxId),
        (error) => {
          removed = true;
          if (!tampered.has(issue.id)) tampered.set(issue.id, error);
        },
      );
      if (removed) return undefined;
      unlockWorktree(sandbox.worktreePath, project.root);
      return sandbox.close();
    };
    const juncture = (phase: TicketState, inPass = false) =>
      at?.juncture(phase, {
        suspend: async () => {
          const head = sh("git", ["rev-parse", "--short", branch], project.root);
          console.log(`${ref(issue.id)}: paused before ${phase} - its sandbox closes, ${branch} stays at ${head}`);
          run.ticket(issue.id, { state: "paused", note: `before ${phase} at ${head}` });
          await recordPeak(sandbox, project.root, runId);
          const when = `before closing ${ref(issue.id)}'s sandbox for the pause`;
          const closed = await closeSandbox(when, () => host.check?.(when));
          // The check failed: the ticket parks no more, and its attempt stops the run with it.
          if (removed) throw tampered.get(issue.id);
          if (closed?.preservedWorktreePath) lockWorktree(closed.preservedWorktreePath, project.root);
          parkedAt = Date.now();
          parkCount++;
          closedWhileParked = true;
        },
        resume: async () => {
          const parked = Date.now() - parkedAt;
          if (inPass) parkedInStep += parked;
          else waited.set(issue.id, (waited.get(issue.id) ?? 0) + parked);
          releaseBranchWorktree(branch, project.root);
          sandbox = await timed(issue.id, "setup", () => openChecked(`before reopening ${ref(issue.id)}'s sandbox after the pause`), `resumed before ${phase}`);
          lockWorktree(sandbox.worktreePath, project.root);
          closedWhileParked = false;
        },
      });

    try {
      // Normally already locked by the worktree hook; this covers a worktree
      // Sandcastle reused.
      lockWorktree(sandbox.worktreePath, project.root);
      await catchUp(issue.id, branch, sandbox);
      // A branch that no longer merges onto the base ends its pipeline at once: no review or gate run is spent on it,
      // and the scheduler sends it back to resolve the merge (the requeue-once rule). Never a green, which would tell
      // landing that the gates vouched for a commit they never ran on.
      const conflicted = (before: "review" | "gates", o: Pick<Outcome, "reviewCommits" | "repairs" | "idleRepairs" | "carried">): Outcome | undefined => {
        const conflict = conflictBefore(branch);
        if (!conflict) return undefined;
        console.log(`${ref(issue.id)}: ${branch} no longer merges onto ${base} (${conflictLine(conflict)}) - its ${before === "review" ? "review and gates are" : "gates are"} skipped.`);
        return { issue: issue.id, branch, status: "conflict", conflict: { ...conflict, found: before }, commits: ownCommits(base, branch, project.root), gates: [], head: sh("git", ["rev-parse", branch], project.root), ...o };
      };
      // The base tip merged into the branch in this sandbox just before its gates (#790 option b): the gates then run on a
      // tree that holds the tip, and a landing with no landing in between fast-forwards it in place on those results
      // (`landOne`'s "branch holds the base's tip" rule) with no landing gate. Only when the branch is behind. Never an
      // agent pass or a requeue: a merge that conflicts (the base moved since `conflictBefore` read it), a refused one, a
      // failed regen or a failed setup leaves the branch as it was and it is gated as it stands - the landing's own
      // precheck finds a real conflict, as it did. A failed setup is undone rather than reported as a red `setup` gate:
      // the base's dependency the install could not take is no fault of the ticket's, and the gates run on the
      // branch the ticket's own review read.
      const mergeBaseBeforeGates = async (): Promise<void> => {
        const behindNow = Number(sh("git", ["rev-list", "--count", `${branch}..${base}`], project.root));
        if (!(behindNow > 0)) return;
        const identity = hostIdentity(project.root);
        const before = (await sandbox.exec("git rev-parse HEAD")).stdout.trim();
        const pull = await sandbox.exec(`git ${identity} merge --no-edit ${shq(base)}`);
        // Setup ran on the merged tree (here, or inside `resolveGenerated`): an undo then runs it again, or the gates
        // run the branch's own tree on the base's install and a dependency the base changed reads as the ticket's red.
        let installed = false;
        const stand = async (why: string) => {
          // `--abort` refuses when no merge is in progress (a refusal before it began); the reset covers a merge that committed.
          await sandbox.exec("git merge --abort");
          await sandbox.exec(`git reset -q --hard ${shq(before)}`);
          console.log(`${ref(issue.id)}: could not merge ${base} into its branch before its gates (${why}) - undone, gated as it stands.`);
          if (!installed) return;
          for (const command of project.setup) {
            const r = await execGate(sandbox, command);
            if (r.exitCode !== 0) return console.log(`${ref(issue.id)}: setup "${command}" exited ${r.exitCode} on its own branch after the undo - the gates say what that breaks.`);
          }
        };
        if (pull.exitCode !== 0) {
          const files = (await sandbox.exec("git diff --name-only --diff-filter=U")).stdout.split("\n").filter(Boolean);
          if (!files.length || !regensFor(files, project.generated)) return stand(files.length ? `conflicts in ${files.join(", ")}` : (pull.stderr || pull.stdout).trim().split("\n").at(-1)?.slice(0, 160) || "refused");
          installed = project.setup.length > 0;
          const r = await resolveGenerated(sandbox, { files, generated: project.generated, setup: project.setup, message: `Merge ${base} into ${branch} (generated files regenerated)`, identity });
          if (!r.ok) return stand(`regenerating ${files.join(", ")} failed: ${r.reason}`);
          console.log(`${ref(issue.id)}: merged ${base} into its branch before its gates (${behindNow} behind; regenerated ${files.join(", ")} with ${r.regen.map((c) => `\`${c}\``).join(", ")}).`);
          return;
        }
        const brought = (await sandbox.exec(`git diff --name-only ${shq(before)} HEAD`)).stdout.trim();
        if (brought) {
          // A dependency the base added must be installed before the gates, as `landInSandbox` does after its merge.
          installed = project.setup.length > 0;
          for (const command of project.setup) {
            const r = await execGate(sandbox, command);
            if (r.exitCode !== 0) return stand(`setup "${command}" exited ${r.exitCode}`);
          }
        }
        console.log(`${ref(issue.id)}: merged ${base} into its branch before its gates (${behindNow} behind)`);
      };
      // A branch that merged a base since rewritten (a `pull --rebase` that flattened the landing merges into copies,
      // a reset that dropped a landing) holds commits the base no longer has under their old hashes: landed as it
      // stands it brings them back, duplicated or removed on purpose, with no review, and its recorded heads vouch
      // for them. It is re-created on the base's tip from its own commits, in the sandbox as the merge below is, and
      // its head record dropped, so the full implement, review and gates follow. A commit that does not apply holds
      // it for a person, the branch as it was. Before `carried` and the head records below read the branch.
      const rebuilt = await rebuildOnBase(sandbox, { root: project.root, base, branch, identity: hostIdentity(project.root) }).catch((error) => {
        if (error instanceof GuardStop) throw error;
        console.log(`${ref(issue.id)}: could not tell whether ${base} was rewritten under ${branch} (${errorLine(error)}); it runs as a carried branch does.`);
        return undefined;
      });
      if (rebuilt?.kind === "held") {
        const why = rewrittenNote(base, rebuilt);
        console.log(`${ref(issue.id)}: ${why} - held for a human.`);
        notes.push({ issue: issue.id, kind: "hold", text: `Sandcastle held this: ${why}.` });
        return heldResolution(issue.id, branch, why, { commits: ownCommits(base, branch, project.root), reviewCommits: 0, gates: [] });
      }
      if (rebuilt) {
        console.log(rebuiltLine(ref(issue.id), base, rebuilt));
        run.ticket(issue.id, { note: `re-created on the rewritten ${base}` });
        // A dry run's work must not change what a real run skips; the old record stands for the old tip, which the rebuilt branch no longer holds.
        if (!dryRun) forgetHead(project.root, issue.id);
      }
      // A branch kept from an earlier run (red, conflicted, crashed) forks from
      // an older base. Asked to "merge it in", an agent that found the work
      // already done said so and stopped, and the branch hit the same conflict
      // at landing run after run. So the merge is made here: a clean one needs
      // no agent, and a conflicted one stays in progress for the implementer
      // to resolve - the prompt names the files, and the gates fail until it does.
      // Inside the container, never on the host: setup has already run the
      // branch's own install scripts in there, and the shared .git (or the
      // worktree's gitdir pointer) could by now name an fsmonitor or merge
      // driver that a host git in the worktree would execute.
      const carried = Number(sh("git", ["rev-list", "--count", `${base}..${branch}`], project.root)) > 0;
      // The requeue-once state holds the first attempt's line only on a second attempt in this run.
      const requeued = requeuedAs.has(issue.id);
      // Where the carried branch's work came from, for the lines below: its first attempt (requeued), the earlier turn of this
      // run whose record wrote its head (`turnOfHead`), else an earlier run. Only a branch kept from before is looked up.
      const headTurn = !requeued && carried ? ctx.turnOfHead?.(readHeads(project.root)[issue.id]?.run) : undefined;
      const from: From = requeued || (headTurn === undefined ? false : { turn: headTurn });
      // The repair passes of the first attempt, so the outcome line counts the ticket's whole run: `repairs` below bounds one attempt's loop only.
      const earlierRepairs = requeued ? firstAttemptRepairs(results, issue.id) : 0;
      const earlierIdle = requeued ? firstAttemptIdleRepairs(results, issue.id) : 0;
      const behind = Number(sh("git", ["rev-list", "--count", `${branch}..${base}`], project.root));
      // Read before the base merge, which moves the tip. A branch at the head it
      // was reviewed and gated green on, or past it by merge commits only, needs no
      // implement or full review: only the merge and the gates stand between it and landing.
      const greenOnly = carried ? landOnlyHead(project.root, base, issue.id) : undefined;
      // A branch reviewed but never green (stopped while its gates ran) needs no implementer either:
      // the gates have not said it is wrong. A red result is the record's `red`, which this refuses.
      const reviewedOnly = carried && greenOnly === undefined ? reviewedOnlyHead(project.root, base, issue.id) : undefined;
      const greenHead = greenOnly ?? reviewedOnly;
      let landOnly = greenHead !== undefined;
      // A person's comment since the head was reviewed (the count the record kept): no reviewer has read it, so the
      // branch is land-only for the implementer and the gates, but a full review - which shows the comments - runs
      // after any merge resolution, in place of the narrow one or none at all.
      const lateComment =
        greenHead !== undefined &&
        (await personCommentsOn(issue)).length > 0;
      // A tip past the head is merge commits only (landOnlyHead): a resolution a hold left
      // on the branch was never reviewed, unless a narrow review has since recorded the tip.
      const carriedMerge = greenHead !== undefined && sh("git", ["rev-parse", branch], project.root) !== greenHead && readHeads(project.root)[issue.id]?.reviewed !== sh("git", ["rev-parse", branch], project.root);
      if (greenHead !== undefined) {
        console.log((reviewedOnly !== undefined ? reviewedCarriedLine : greenCarriedLine)(ref(issue.id), greenHead, from, lateComment));
        run.ticket(issue.id, { note: lateComment ? "land only - a comment since its review, full review" : "land only - reviewed earlier" });
      }
      let mergeConflicted = false;
      // The base commit the merge below joined, for checking the resolution against git's own
      // merge. Read from the merge itself: the landing worker can move the base between a host
      // rev-parse and the merge, and the newly landed lines would then read as strays.
      let baseTip: string | undefined;
      // A clean merge of the base into the branch: what the requeue compares with its landing gate's red (`repairFromRed`).
      let joined: { merge: string; head: string; base: string } | undefined;
      if (behind > 0 && carried) {
        const identity = hostIdentity(project.root);
        const merge = `git ${identity} merge --no-edit ${shq(base)}`;
        const pull = await sandbox.exec(merge);
        const unmerged = pull.exitCode === 0 ? "" : (await sandbox.exec("git diff --name-only --diff-filter=U")).stdout.trim();
        const files = unmerged.split("\n").filter(Boolean);
        if (unmerged && regensFor(files, project.generated)) {
          // A conflict confined to declared generated files needs no agent: regenerate them.
          const r = await resolveGenerated(sandbox, {
            files,
            generated: project.generated,
            setup: project.setup,
            message: `Merge ${base} into ${branch} (generated files regenerated)`,
            identity,
          });
          if (r.ok) {
            console.log(carriedMergeLine(ref(issue.id), base, behind, from, { files, regen: r.regen }));
          } else {
            // Back to the merge as it stood, for the implementer (or, on a green
            // branch, the resolver) to resolve.
            await sandbox.exec("git merge --abort");
            await sandbox.exec(merge);
            mergeConflicted = true;
            console.log(
              `${ref(issue.id)}: ${carriedBranch(landOnly, from, reviewedOnly !== undefined)} conflicts with ${base} in generated files (${files.join(", ")}), and regenerating failed (${r.reason}); ${landOnly ? "a resolver resolves the merge, then the gates run" : "the implementer resolves the merge"}.`,
            );
          }
        } else if (pull.exitCode === 0) {
          console.log(carriedMergeLine(ref(issue.id), base, behind, from));
          // The merge commit and the two commits it joined, read in the sandbox that made it: a base that moved
          // between a host read and the merge is then never mistaken for the tip the landing gate ran on.
          const [merge, head, joinedBase] = (await sandbox.exec("git rev-list --parents -n 1 HEAD")).stdout.trim().split(/\s+/);
          if (joinedBase) joined = { merge, head, base: joinedBase };
        }
        else if (unmerged) {
          mergeConflicted = true;
          console.log(
            landOnly
              ? `${ref(issue.id)}: ${carriedBranch(true, from, reviewedOnly !== undefined)} conflicts with ${base} (${files.join(", ")}); a resolver resolves the merge, then the gates run.`
              : `${ref(issue.id)}: ${carriedBranch(false, from)} conflicts with ${base} (${unmerged.split("\n").join(", ")}); the implementer resolves the merge.`,
          );
        }
        else {
          // Refused outright (untracked files it would overwrite, say): no
          // merge in progress, so nothing for the prompt to name.
          await sandbox.exec("git merge --abort");
          console.log(`${ref(issue.id)}: could not merge ${base} into its branch (${(pull.stderr || pull.stdout).trim().split("\n").at(-1)?.slice(0, 160)}); it may conflict at landing.`);
        }
      }
      if (mergeConflicted) {
        const head = await sandbox.exec("git rev-parse -q --verify MERGE_HEAD");
        if (head.exitCode === 0) {
          // Read inside the sandbox, after the branch's own setup ran there: trusted only when the
          // host finds it on the base's history. Otherwise the resolution has nothing sound to be
          // checked against, so the full implement and review take the branch.
          const tip = head.stdout.trim();
          try {
            sh("git", ["merge-base", "--is-ancestor", tip, `refs/heads/${base}`], project.root);
            baseTip = tip;
          } catch {
            console.log(`${ref(issue.id)}: the merge in its sandbox names ${tip.slice(0, 12)}, which is not on ${base} - the full implement and review run.`);
            landOnly = false;
          }
        }
      }
      // A conflicted merge on a branch that is already reviewed and green needs
      // only the merge resolved, not the issue implemented again: a short prompt
      // on the same sandbox. A resolver that leaves the merge in progress could
      // not resolve it without changing what the ticket does, so the full
      // implementer takes the branch, as it does for any carried branch.
      // The cleanly merged files the resolver said it had to change, and why (`strayNamesOf`).
      let resolverSaid: NamedStray[] = [];
      // The stray changes among them that `strayChanges` found, which the review is shown.
      let namedStrays: NamedStray[] = [];
      if (landOnly && mergeConflicted) {
        await juncture("resolve");
        const resolver = await timed(issue.id, "resolve", () => {
          const logging = agentLogging(project, issue.id, `resolve-${issue.id}`, runId);
          return pass({
            name: `resolve-${issue.id}`,
            logging,
            agent: resolveAgent(own),
            promptFile: prompts.resolve,
            promptArgs: usedArgs(prompts.resolve, promptArgs),
            maxIterations: project.repair.maxIterations ?? 4,
            idleTimeoutSeconds: project.repair.idleTimeoutSeconds ?? 2400,
          });
        },
          "resolving the base merge",
          () => implModel,
        ).catch((error) => {
          if (hitLimit(project.root, issue.id)) throw error;
          console.log(`${ref(issue.id)}: the resolver failed (${String(error).slice(0, 120)}).`);
        });
        resolverSaid = strayNamesOf(resolver?.stdout ?? "");
        if ((await sandbox.exec("git rev-parse -q --verify MERGE_HEAD")).exitCode === 0) {
          console.log(`${ref(issue.id)}: the merge is still unresolved - the full implement and review run.`);
          landOnly = false;
        }
      }
      if (landOnly && mergeConflicted && greenHead !== undefined && baseTip !== undefined) {
        // A resolution may touch only what git could not merge itself: a change to another path
        // the base had changed can drop another ticket's landed lines with every gate green.
        const stray = strayChanges(project.root, { ours: greenHead, theirs: baseTip, resolved: sh("git", ["rev-parse", branch], project.root), generated: project.generated });
        // A change the resolver named, with its reason, goes on to the narrow review (which is shown it) and the gates;
        // one it did not name is held, as before.
        const { named, unnamed } = splitStrays(stray ?? [], resolverSaid);
        namedStrays = named;
        if (unnamed.length) {
          const why = strayNote(unnamed, named.map((n) => n.path));
          // No `files` on the record: the report reads them as a protected-path hold ("changes X") and would hide this note.
          console.log(`${ref(issue.id)}: the ${why} - held for a human.`);
          notes.push({ issue: issue.id, kind: "hold", text: `Sandcastle held this: ${why}.` });
          // `held` from the first write: the kit held a finished, green resolution, the agent handed nothing back.
          return heldResolution(issue.id, branch, why, {
            commits: ownCommits(base, branch, project.root),
            reviewCommits: requeued ? firstAttemptReviewCommits(results, issue.id) : 0,
            repairs: earlierRepairs,
            idleRepairs: earlierIdle,
            gates: readHeads(project.root)[issue.id]?.gates ?? [],
          });
        }
        if (named.length) console.log(`${ref(issue.id)}: the resolver changed ${named.map((n) => n.path).join(", ")}, which merged cleanly, and said why - the review and the gates see it.`);
      }
      // Review passes run on the same warm sandbox and branch. Their commits
      // ride the same gates as the implementer's, so a review that breaks the
      // build cannot merge either. Log names keep `-review-` for status.sh.
      const reviewRun = (name: string, promptFile = prompts.review, args: Record<string, string> = promptArgs) => (agent: Parameters<typeof sandbox.run>[0]["agent"]) =>
        pass({
          name,
          logging: agentLogging(project, issue.id, name, runId),
          agent,
          promptFile,
          promptArgs: usedArgs(promptFile, args),
          maxIterations: project.review.maxIterations ?? 3,
          idleTimeoutSeconds: project.review.idleTimeoutSeconds ?? 2400,
        });
      // The narrow review, as after a repair: only what is new since `since`, which
      // is a base merge and its conflict resolution. No cross-review. A review that
      // throws behaves as the full one does.
      const narrowReview = async (since: string, note: string, strays: NamedStray[] = []) => {
        await juncture("review");
        let narrowModel: string | undefined;
        return timed(
          issue.id,
          "review",
          () => {
            return reviewWithFallback(ref(issue.id), (agent, model) => {
              narrowModel = model;
              return reviewRun(`review-${issue.id}`, prompts.remerge, { ...promptArgs, REVIEW_BASE: since, MERGE_STRAYS: namedStraysView(strays) })(agent);
            });
          },
          note,
          () => narrowModel,
        );
      };
      // A land-only re-run keeps the first attempt's review commits on its branch: `commits` counts them, so `reviewCommits` does.
      let reviewCommits = landOnly && requeued ? firstAttemptReviewCommits(results, issue.id) : 0;
      // A pass's own commits, counted as `commits` is (no merges): a pass's commit list includes the
      // base commits its merge brought in, which read as `commits=1 (review=14)`.
      const ownNow = () => ownCommits(base, branch, project.root);
      // A pass that returned without a valid report holds the ticket (`noReportHold`): the branch is kept, nothing lands, and the
      // caller returns this before it records `reviewed` or what the agents said, so a ticket whose labels are moved by hand
      // does not land on the next run with no review (`reviewedOnlyHead`).
      const holdNoReport = (who: "implementer" | "reviewer", r: { report: PassReport; stdout: string }, carried: Pick<Outcome, "reviewCommits" | "gates"> & Partial<Pick<Outcome, "repairs" | "idleRepairs">>): Outcome | undefined => {
        const hold = noReportHold(ref(issue.id), issue.id, who, r.report, tracker.agentsWrite ? undefined : tags(r.stdout ?? "").report);
        if (!hold) return undefined;
        console.log(hold.log);
        notes.push({ issue: issue.id, kind: "hold", text: hold.note });
        return heldResolution(issue.id, branch, hold.heldNote, { commits: ownNow(), ...carried });
      };
      // The same commits by name, for the merge comment: `ownList()` ahead of a pass, `noteReviewed(before)` after it.
      let reviewLog = landOnly && requeued ? firstAttemptReviewLog(results, issue.id) : [];
      const ownList = () => ownCommitList(base, branch, project.root);
      const noteReviewed = (before: string[]) => {
        reviewLog = [...reviewLog, ...reviewCommitLines(before, base, branch, project.root, project.land === "squash")];
      };
      // What reviewers said no gate exercises; read whether or not the tracker lets agents write.
      // A land-only branch runs no review: what its reviewers said stands from its head record, as `unmet` does.
      const ungated: string[] = landOnly ? [readHeads(project.root)[issue.id]?.ungated ?? ""].filter(Boolean) : [];
      // What reviewers said of a gap in prose and filed nowhere (`gapOf`).
      const gaps: string[] = landOnly ? [readHeads(project.root)[issue.id]?.gap ?? ""].filter(Boolean) : [];
      // The line of a cross-review skipped for Codex's plan limit (`ctx.crossReviewSkip`): a land-only branch's stands from its head record, a full review sets it afresh.
      let crossSkipped: string | undefined = landOnly ? readHeads(project.root)[issue.id]?.crossSkipped : undefined;
      // The lines of every agent's final message, only when the project asked for them. A land-only
      // branch runs no implementer or review: its lines stand from its head record, as `unmet` does.
      const changelog: string[] = landOnly ? [...(readHeads(project.root)[issue.id]?.changelog ?? [])] : [];
      const drops: ChangelogDrops = { count: landOnly ? (readHeads(project.root)[issue.id]?.changelogDropped ?? 0) : 0, why: landOnly ? [...(readHeads(project.root)[issue.id]?.changelogDroppedWhy ?? [])] : [] };
      // Whether any pass answered `none`; it counts only while no pass has given a line (see `agentsSaid`).
      let changelogSaidNone = landOnly ? !!readHeads(project.root)[issue.id]?.changelogNone : false;
      // The implementer's lines come first; a later full review that gives lines restates the branch's whole
      // set and replaces them - and the items dropped from the set it replaced - a narrow pass adds its own
      // (see addChangelog).
      const noteChangelog = (said: Said | undefined, narrow = false) => {
        if (!project.changelog || !said) return;
        if (said.changelog.none) changelogSaidNone = true;
        addChangelog(changelog, said.changelog, narrow, drops);
      };
      // What the agents knowingly left undone. The implementer's word stands only until a full
      // review has read the branch after it: the reviewer may have finished the criterion.
      // A land-only branch runs no implementer or review: what its agents said stands from its head record.
      let implUnmet = landOnly ? readHeads(project.root)[issue.id]?.unmet : undefined;
      // The implementer's final message, which a full review is shown (`implSaidView`); kept in the head
      // record like `unmet`, so a land-only or requeued attempt still has it.
      let implSaid = landOnly ? readHeads(project.root)[issue.id]?.implSaid : undefined;
      let reviewed = false;
      const unmet: string[] = [];
      // What the agents have said so far, as a head record keeps it: a branch stopped mid-gates is re-run
      // from its reviewed tip with no agent, and without this its criteria and changelog lines would be gone.
      const agentsSaid = () => {
        const left = reviewed ? unmet : [...(implUnmet ? [implUnmet] : []), ...unmet];
        return {
          unmet: left.length ? cutAtWord(joinNotes(left), UNGATED_MAX) : undefined,
          implSaid,
          changelog: changelog.length ? [...new Set(changelog)] : undefined,
          changelogDropped: drops.count || undefined,
          changelogDroppedWhy: drops.why.length ? [...drops.why] : undefined,
          changelogNone: (!changelog.length && changelogSaidNone) || undefined,
          ungated: ungated.length ? cutAtWord(joinNotes(ungated), UNGATED_MAX) : undefined,
          gap: gaps.length ? cutAtWord([...new Set(gaps)].join(" "), UNGATED_MAX) : undefined,
          crossSkipped,
        };
      };
      // The full review of the branch, as the first attempt's: the implementer's word is shown (`implSaid`), and
      // the ticket's comments, which its prompt reads. Returns the review commits it made, or `held`: the Claude review
      // returned no report, decided before the cross-review (a held branch spends no Codex pass) and before `reviewed` is recorded.
      const fullReview = async (): Promise<{ commits: number; held?: Outcome }> => {
        await juncture("review");
        // The comments the reviewer is about to read. Only this review records the count: the narrow reviews and the
        // re-review after a repair are told to leave the spec alone, so a comment before them is still unread.
        const seenThread = await ticketThread(issue.id);
        let reviewModel: string | undefined;
        const beforeReview = ownNow();
        const listBefore = ownList();
        const review = await timed(
          issue.id,
          "review",
          () => {
            return reviewWithFallback(ref(issue.id), (agent, model) => {
              reviewModel = model;
              return reviewRun(`review-${issue.id}`, prompts.review, { ...promptArgs, IMPL_UNMET: implUnmetView(implUnmet), IMPL_SAID: implSaidView(implSaid), IMPL_CHANGELOG: implChangelogView(changelog), MERGE_STRAYS: namedStraysView(namedStrays, "full") })(agent);
            });
          },
          undefined,
          () => reviewModel,
        );
        const held = holdNoReport("reviewer", review, { reviewCommits: reviewCommits + ownNow() - beforeReview, gates: landOnly ? readHeads(project.root)[issue.id]?.gates ?? [] : [], repairs: earlierRepairs, idleRepairs: earlierIdle });
        if (held) return { commits: ownNow() - beforeReview, held };
        if (CROSS_REVIEW) await juncture("cross-review");
        // Asked after the juncture: a pause there may have lasted until Codex's window reset. The cross-review is a second
        // opinion, so a spent Codex plan skips it and the ticket lands with one opinion fewer, said here and in the summary.
        const skipWords = CROSS_REVIEW ? ctx.crossReviewSkip?.() : undefined;
        crossSkipped = skipWords;
        if (skipWords) console.log(`${ref(issue.id)}: ${skipWords}`);
        const cross = CROSS_REVIEW && !skipWords
          ? await timed(
              issue.id,
              "cross-review",
              () => {
                return crossReview(ref(issue.id), reviewRun(`review-codex-${issue.id}`, prompts.review, { ...promptArgs, IMPL_UNMET: implUnmetView(implUnmet), IMPL_SAID: implSaidView(implSaid), IMPL_CHANGELOG: implChangelogView(changelog), MERGE_STRAYS: namedStraysView(namedStrays, "full") }));
              },
              undefined,
              () => CROSS_REVIEW_MODEL,
            )
          : undefined;
        await noteHead(issue.id, branch, { reviewed: sh("git", ["rev-parse", branch], project.root), ...(seenThread ? seenComments(seenThread) : {}) });
        reviewed = true;
        for (const [r, isCross] of [[review, false], [cross, true]] as const) {
          const u = r?.said.ungated;
          if (u) ungated.push(u);
          const g = r && reviewGap(r, isCross);
          if (g) gaps.push(g);
          noteChangelog(r?.said);
          const m = r?.said.unmet;
          if (m) unmet.push(m);
        }
        await noteHead(issue.id, branch, agentsSaid());
        if (!tracker.agentsWrite) {
          for (const [who, r] of [["Reviewer", review], ["Cross-reviewer", cross]] as const) {
            const said = r && tags(r.stdout).report;
            if (said) addReport(issue.id, who, said);
          }
        }
        noteReviewed(listBefore);
        return { commits: ownNow() - beforeReview };
      };
      if (landOnly && lateComment) {
        // A person commented after the review: the resolver (if the merge conflicted) worked from the old spec, and a clean
        // merge would land it unread. The full review reads the comments and the whole branch, the resolution included;
        // what the earlier reviews left (`ungated`, `gaps`) is theirs to restate.
        console.log(`${ref(issue.id)}: a comment since its review${mergeConflicted ? ", merge resolved" : ""} - full review.`);
        ungated.length = 0;
        gaps.length = 0;
        const full = await fullReview();
        if (full.held) return full.held;
        reviewCommits += full.commits;
      } else if (landOnly && (mergeConflicted || carriedMerge) && greenHead !== undefined) {
        // The resolver finished the merge on a branch reviewed and green at greenHead, or the branch
        // carries a merge from an earlier run that no review has read: nobody has seen its
        // resolution. A clean land-only merge of the base needs no review.
        console.log(`${ref(issue.id)}: ${mergeConflicted ? "conflict resolved" : "merge carried from an earlier run"} - reviewing the resolution only.`);
        const beforeResolved = ownNow();
        const listResolved = ownList();
        const resolved = await narrowReview(greenHead, "after conflict resolution", namedStrays);
        const heldResolved = holdNoReport("reviewer", resolved, { reviewCommits: reviewCommits + ownNow() - beforeResolved, gates: readHeads(project.root)[issue.id]?.gates ?? [], repairs: earlierRepairs, idleRepairs: earlierIdle });
        if (heldResolved) return heldResolved;
        await noteHead(issue.id, branch, { reviewed: sh("git", ["rev-parse", branch], project.root) });
        reviewCommits += ownNow() - beforeResolved;
        noteReviewed(listResolved);
        noteChangelog(resolved.said, true);
        const said = tracker.agentsWrite ? undefined : tags(resolved.stdout).report;
        if (said) addReport(issue.id, "Reviewer (after conflict resolution)", said);
        const u = resolved.said.unmet;
        if (u) unmet.push(u);
        await noteHead(issue.id, branch, agentsSaid());
      }
      if (!landOnly) {
        await juncture("implement");
        const impl = await timed(issue.id, "implement", () => {
          const logging = agentLogging(project, issue.id, `impl-${issue.id}`, runId);
          return pass({
            name: `impl-${issue.id}`,
            logging,
            agent: implAgent(own),
            promptFile: prompts.implement,
            promptArgs: usedArgs(prompts.implement, promptArgs),
            maxIterations: project.implement.maxIterations ?? 8,
            idleTimeoutSeconds: project.implement.idleTimeoutSeconds ?? 2400,
          });
        },
          undefined,
          () => implModel,
        );

        if (!tracker.agentsWrite) {
          const { blocked, report } = tags(impl.stdout);
          if (blocked) {
            notes.push({ issue: issue.id, kind: "hold", text: `Sandcastle could not finish this.\n\n${blocked}` });
            return { issue: issue.id, branch, status: "nochange", commits: 0, reviewCommits: 0, repairs: earlierRepairs, idleRepairs: earlierIdle, gates: [] };
          }
          if (report) addReport(issue.id, "Implementer", report);
        }
        noteChangelog(impl.said);
        implUnmet = impl.said.unmet;
        implSaid = implementerSaidOf(impl.stdout);

        // `impl.commits` counts what THIS run added, which is zero in two very
        // different cases: the agent found nothing to do, and the agent found the
        // work already done on the branch from an earlier run. Only the first is
        // `nochange`. How far the branch is ahead of the base tells them apart -
        // without it, a branch whose review died could never be reviewed by
        // re-running the issue: it came straight back as `nochange` with the work
        // still standing, unreviewed and unmerged.
        const branchCommits = Number(sh("git", ["rev-list", "--count", `${base}..${branch}`], project.root));
        if (impl.commits.length === 0 && branchCommits === 0) {
          // Nothing lands for a nochange, so nothing else would carry the report.
          return { issue: issue.id, branch, status: "nochange", commits: 0, reviewCommits: 0, repairs: earlierRepairs, idleRepairs: earlierIdle, gates: [] };
        }

        // The branch has commits and the implementer's unmet criteria are unknown: held, not reviewed or gated. After the hand-back
        // and `nochange` above, so a tracker-writing agent's hand-back gets no second, wrong message and a refused commit keeps its kept worktree.
        const heldImpl = holdNoReport("implementer", impl, { reviewCommits: 0, gates: [], repairs: earlierRepairs, idleRepairs: earlierIdle });
        if (heldImpl) return heldImpl;

        const beforeReview = conflicted("review", { reviewCommits: 0, repairs: earlierRepairs, idleRepairs: earlierIdle, carried });
        if (beforeReview) return beforeReview;

        // Only a base merge since the last completed review: review the merge, not the branch.
        const since = narrowReviewBase(project.root, base, issue.id);
        // A red-gate retry can reuse its review too: no new cross-review ran to replace the earlier skip.
        if (since !== undefined) crossSkipped = readHeads(project.root)[issue.id]?.crossSkipped;
        if (since !== undefined && since === sh("git", ["rev-parse", branch], project.root)) {
          console.log(`${ref(issue.id)}: nothing new since its review at ${since.slice(0, 7)} - no review; the gates decide.`);
        } else if (since !== undefined) {
          console.log(`${ref(issue.id)}: only a base merge since its review at ${since.slice(0, 7)} - reviewing the merge only.`);
          const beforeMerged = ownNow();
          const listMerged = ownList();
          const merged = await narrowReview(since, "after base merge");
          const heldMerged = holdNoReport("reviewer", merged, { reviewCommits: ownNow() - beforeMerged, gates: [], repairs: earlierRepairs, idleRepairs: earlierIdle });
          if (heldMerged) return heldMerged;
          await noteHead(issue.id, branch, { reviewed: sh("git", ["rev-parse", branch], project.root) });
          reviewCommits = ownNow() - beforeMerged;
          noteReviewed(listMerged);
          noteChangelog(merged.said, true);
          const said = tracker.agentsWrite ? undefined : tags(merged.stdout).report;
          if (said) addReport(issue.id, "Reviewer (after base merge)", said);
          const u = merged.said.unmet;
          if (u) unmet.push(u);
          await noteHead(issue.id, branch, agentsSaid());
        } else {
          const full = await fullReview();
          if (full.held) return full.held;
          reviewCommits = full.commits;
        }
      }

      // What the agents needed before any gate: `memory.peak` cannot be reset, so after a gate it is the gate's.
      // A land-only re-run gives one only when a narrow review ran in this sandbox (after a resolve, or for a carried merge).
      if (agentsRan) await agentBaseline(sandbox);

      const beforeGates = conflicted("gates", { reviewCommits, repairs: earlierRepairs, idleRepairs: earlierIdle, carried });
      if (beforeGates) return beforeGates;

      // Gates are checked here, in the orchestrator. No agent gets to tell us
      // they passed - `exitCode` is returned rather than thrown.
      // A requeue after a red landing gate, on a base that has not moved and a branch no agent has touched since
      // the merge: that merge is the tree the landing gate ran, so a gate run would return the same red. No full
      // gate run, then. A landing that already re-ran its red gate (`rerun`) leaves nothing to re-run: the repair
      // starts from its output. Otherwise the red gate is re-run once below (the gates before it passed on this tree
      // in the landing's sandbox), and the repair starts from the landing gate's own output when it is red again.
      const redAtLanding = requeued && joined && sh("git", ["rev-parse", branch], project.root) === joined.merge ? repairFromRed(reds.get(issue.id), joined) : undefined;
      reds.delete(issue.id);
      // Past its review: a conflicted ticket's resolve that shares its files waits for it from here (the scheduler's `ahead`).
      at?.gates?.();
      let gated: GateRun;
      if (redAtLanding) {
        const name = redAtLanding.failure.name;
        console.log(
          `${ref(issue.id)}: ${base} has not moved since ${name} went red at landing - ` +
            (redAtLanding.rerun
              ? `it went red twice there (re-run included); no gate run, the repair starts from that output.`
              : ctx.regate && repair > 0 ? `no full gate run; ${name} is re-run first, and a repair starts only if it is red again.` : "no gate run; the repair starts from that output."),
        );
        gated = { gates: redAtLanding.gates, failure: redAtLanding.failure, failures: [redAtLanding.failure] };
      } else {
        await mergeBaseBeforeGates();
        // The wait for the gates slot can take many minutes at `maxGates: 1`, and the base moves in it: once the slot is granted
        // the branch is checked and merged again, before the first gate. A conflict stops the run before any gate ran.
        let stopped: Outcome | undefined;
        gated = await timed(issue.id, "gates", () =>
          gate(sandbox, issue.id, !!ctx.regate && repair > 0, async () => {
            // The base has not moved past the branch: nothing changed since the check above, and no git call beyond the count.
            if (!(Number(sh("git", ["rev-list", "--count", `${branch}..${base}`], project.root)) > 0)) return true;
            stopped = conflicted("gates", { reviewCommits, repairs: earlierRepairs, idleRepairs: earlierIdle, carried });
            if (stopped) return false;
            await mergeBaseBeforeGates();
            return true;
          }),
        );
        if (stopped) return stopped;
      }
      // Recorded now, not at the end: a run stopped during the repair that follows would otherwise leave
      // the tip looking reviewed with no gate result, and a re-run would only gate it again.
      if (gated.failure) await noteHead(issue.id, branch, { red: sh("git", ["rev-parse", branch], project.root) });
      // The forced red is named as such everywhere it shows: "ruff red" for a
      // gate that passed sent a reader looking for a ruff failure.
      let forced = false;
      if (testRedGate && !gated.failure) {
        forced = true;
        const g = project.gates[0];
        const failure = {
          name: g.name,
          command: g.command,
          exitCode: 1,
          output:
            "SANDCASTLE_TEST_RED_GATE=1: the orchestrator counted this gate run as red to test the repair pass. " +
            "The gate itself passed. Run the gates to confirm; if they are green there is nothing to fix, so commit nothing.",
        };
        gated = { gates: [{ name: g.name, pass: false }], failure, failures: [failure] };
      }

      // A red gate is often one type error or one broken test away from green,
      // and the sandbox is still warm. Repair commits ride the same gates and
      // the same protected-path check, and a green repaired branch is reviewed
      // again (below). Not after a timeout (124): a hung gate leaves nothing
      // to repair from and would hang again.
      //
      // `attempts` passes, plus up to two more while each one turns up a
      // failure no earlier pass saw: a gate that stops at its first failure
      // (`pytest -x`) showed a repair one test, hid a second, and a branch one
      // line from green stayed unmerged. The same failure twice stops it.
      const attempts = repair;
      // An attempt's first red, before the base check and the fix board are asked, is run again once from the red gate
      // on: a test that timed out because the machine was busy would otherwise cost a whole repair pass that finds
      // nothing to fix, and the gates after the red one never ran on this tree. Not after a timeout (never repaired),
      // not the forced red (it exists to exercise the repair pass), and never after a repair pass or a fix board merge:
      // this runs before the loop, and only once.
      const first = gated.failure;
      const redAt = first ? gated.gates.findIndex((g) => g.name === first.name) : -1;
      // The red runs of the gate so far, before the one `gated` holds: the first red, then a red re-run's.
      const earlier: Failure[] = [];
      // Set by a third run, wherever it ran: in the gates slot of the run that went red, or by `regate` below.
      let threeRuns: { red: Failure; note: string } | undefined;
      if (gated.rerunOf) {
        // The gate port ran the re-run inside the slot of the run that went red (`rerunOnRed`).
        // With a third run (`thirdOnDisjoint`) the chain holds all three: the first red, then the re-run's, then `gated` itself.
        const secondRun = gated.rerunOf.rerunOf ? gated.rerunOf : undefined;
        const firstRun = secondRun?.rerunOf ?? gated.rerunOf;
        if (firstRun.failure) earlier.push(firstRun.failure);
        if (secondRun?.failure) {
          earlier.push(secondRun.failure);
          console.log(`${ref(issue.id)}: ${secondRun.failure.name} red on different tests from the first red - a flake each time, gating once more with no repair pass`);
          if (!gated.failure) console.log(`${ref(issue.id)}: ${secondRun.failure.name} red twice on different tests, then green on a third run - a flake, no repair pass`);
          // The note says the gate ran three times: only true when the third run went red on that same gate.
          else if (gated.failure.name === secondRun.failure.name) threeRuns = { red: gated.failure, note: threeRunsNote(gated.failure.name, [...earlier, gated.failure]) };
        } else if (!gated.failure) console.log(`${ref(issue.id)}: ${firstRun.failure?.name ?? "a gate"} red, then green on a re-run - a flake, no repair pass`);
      } else if (ctx.regate && first && first.exitCode !== 124 && !forced && attempts > 0 && redAt >= 0 && !redAtLanding?.rerun) {
        const again = ctx.regate;
        const rerun = await timed(issue.id, "gates", () => again(sandbox, issue.id, first.name));
        earlier.push(first);
        // The passes before the red gate, then the re-run's: still a prefix of the configured gates (`gateResultLines`).
        gated = { ...rerun, gates: [...gated.gates.slice(0, redAt), ...rerun.gates] };
        if (!gated.failure) console.log(`${ref(issue.id)}: ${first.name} red, then green on a re-run - a flake, no repair pass`);
      }
      // A re-run that went red on tests the first red did not name is another flake, not a failure to repair: the gate
      // runs a third time. Red again, on any tests, goes to repair with all three runs' tests named; unreadable test
      // ids (a lint or type gate) keep the re-run's result as it was. Only the same gate: a re-run that passed the red
      // gate and went red on a later one (which never ran before) is a first red there, not a flake.
      const second = gated.failure;
      if (ctx.regate && second && earlier.length === 1 && earlier[0].name === second.name && second.exitCode !== 124 && disjointReds(earlier[0], second)) {
        const again = ctx.regate;
        const secondAt = gated.gates.findIndex((g) => g.name === second.name);
        console.log(`${ref(issue.id)}: ${second.name} red on different tests from the first red - a flake each time, gating once more with no repair pass`);
        const third = await timed(issue.id, "gates", () => again(sandbox, issue.id, second.name));
        earlier.push(second);
        gated = { ...third, gates: [...gated.gates.slice(0, Math.max(0, secondAt)), ...third.gates] };
        if (!gated.failure) console.log(`${ref(issue.id)}: ${second.name} red twice on different tests, then green on a third run - a flake, no repair pass`);
        // The note says the gate ran three times: only true when the third run went red on that same gate.
        else if (gated.failure.name === second.name) threeRuns = { red: gated.failure, note: threeRunsNote(gated.failure.name, [...earlier, gated.failure]) };
      }
      // A red that only the machine's load made (every failure a test timeout, high machine-wide CPU pressure over the
      // pass) has nothing for a repair pass to fix: the gate runs once more instead. Once per attempt, never inside the
      // repair loop, where a red is the repair's. With no high reading (or no reading) the flow above stands.
      let loadRed = false;
      // The tests the load-made red named: timeouts of a busy machine, never recorded as flaked.
      const loadTests = new Set<string>();
      if (gated.failure && !forced && attempts > 0 && loadMade(gated)) {
        const loaded = gated;
        for (const f of loaded.failures) for (const t of wholeTests(f)) loadTests.add(t);
        console.log(`${ref(issue.id)}: ${gated.failure.name} red on test timeouts under machine load (CPU pressure ${gated.cpuMachineMean}%${gated.cpuEstimate ? ", an estimate from the load average" : ""}) - no repair pass, gating once more`);
        at?.gates?.();
        // From the red gate on, as the flake re-run above does: the gates before it passed on this tree and may be a
        // build or an e2e run that takes minutes. Without `regate`, or with the red gate not among the results, a full run.
        const loadAt = loaded.gates.findIndex((g) => g.name === loaded.failure?.name);
        const again = ctx.regate;
        if (again && loaded.failure && loadAt >= 0) {
          const from = loaded.failure.name;
          const rerun = await timed(issue.id, "gates", () => again(sandbox, issue.id, from));
          gated = { ...rerun, gates: [...loaded.gates.slice(0, loadAt), ...rerun.gates] };
        } else gated = await timed(issue.id, "gates", () => gate(sandbox, issue.id));
        if (!gated.failure) console.log(`${ref(issue.id)}: ${loaded.failure?.name ?? "a gate"} red under machine load, then green on a re-gate - no repair pass`);
        else if (loadMade(gated)) {
          loadRed = true;
          console.log(`${ref(issue.id)}: ${gated.failure.name} red on test timeouts under machine load again - no repair pass, left red; run it again when the machine is quiet`);
        }
      }
      // Kept on the ticket's record whatever follows (a repair may still fail): these went red and then green.
      const flaked = earlier.length ? flakedTests([...earlier, ...(gated.failure ? [gated.failure] : [])], !gated.failure).filter((t) => !loadTests.has(t)) : [];
      let preRepair = sh("git", ["rev-parse", branch], project.root);
      const seen = new Set<string>();
      // The failures this ticket has already waited a fix for: a second wait on one would never end the loop's own repair.
      const waitedFor = new Set<string>();
      let repairs = 0;
      // Passes that left the branch where it was: the repairer judged the red a flake, or could do nothing.
      let idle = 0;
      // Whether the pass before committed: only then is a new failure an effect of the repair worth the extra pass.
      let lastCommitted = true;
      // The last pass committed nothing and said the red is outside the branch: one gate run, then no more passes.
      let outside: { line: string; tests: string[]; by?: string } | undefined;
      // Another ticket's repair already judged these very tests outside its branch (the fix board): no pass here, the
      // verdict is that ticket's. Never for a forced red, which is the same text on every ticket and no test's failure.
      const judgedElsewhere = (failure: Failure) => {
        const found = forced ? undefined : fixes.outsideFor(wholeTests(failure));
        if (!found || found.by === issue.id) return false;
        outside = { line: found.line, tests: found.tests, by: found.by };
        console.log(`${ref(issue.id)}: ${failure.name} red on the tests ${ref(found.by)}'s repair judged outside its branch - no repair pass`);
        return true;
      };
      for (
        let red = gated.failure;
        red && !loadRed && red.exitCode !== 124 && attempts > 0 && repairs < attempts + 2 && (repairs < attempts || (lastCommitted && !seen.has(failureKey(red))));
        red = gated.failure
      ) {
        const failure = red;
        const onBase = await redOnBase(failure, branch, issue.id).catch((error) => {
          if (error instanceof GuardStop) tampered.set(issue.id, error);
          throw error;
        });
        if (onBase) {
          const fresh = onBase.filter((t) => !toldRed.has(t));
          for (const t of fresh) {
            toldRed.add(t);
            console.log(`base went red mid-run: ${t}`);
          }
          if (fresh.length) baseWentRed(fresh);
          break;
        }
        const key = failureKey(failure);
        // Before the fix board is consulted: a ticket parked here claims nothing, so no other ticket waits for its fix through the pause.
        await juncture("repair");
        if (judgedElsewhere(failure)) break;
        // Another ticket is already repairing this failure: its landing is the fix, so wait for it, merge
        // the new base and gate again. A forced red is the same text on every ticket and waits for none.
        const asked = forced || waitedFor.has(key) ? undefined : fixes.fixing(key, issue.id);
        // A fix whose landing this branch already holds (it started after) is no news: merging the moved base
        // would gate the same failure again, one gate run for nothing. The red is this ticket's own. A landing
        // with no commit on record, or one git cannot place, is not known to be in the branch: it merges as before.
        const fixing = asked?.landed && asked.commit && isAncestor(project.root, asked.commit, branch) ? undefined : asked;
        if (fixing) {
          const fixer = fixing.by;
          waitedFor.add(key);
          // A fix already on the base is merged without a wait, so no note: it would stay on the ticket's card.
          if (!fixing.landed) {
            const tests = failingTests(failure.output);
            const line = `waiting for ${ref(fixer)}'s fix to ${tests.length ? tests.join(", ") : `the ${failure.name} gate`}`;
            console.log(`${ref(issue.id)}: ${line}`);
            run.ticket(issue.id, { note: line });
          }
          // Not landed (it failed, gave up or was held): nothing to wait for, the repair is this ticket's own.
          // The wait is another ticket's work, like a slot wait: in its usual time, it would inflate every later estimate.
          const asked = Date.now();
          const fixLanded = await fixes.wait(issue.id, fixer, at?.paused);
          waited.set(issue.id, (waited.get(issue.id) ?? 0) + Date.now() - asked);
          // The wait ended because the run is paused, and the fixer may be parked and unable to land until the
          // resume: this ticket parks too (the loop's juncture, above, closes its sandbox and gives its slot back),
          // then asks the board again - the fixer may have landed meanwhile, and the fix is merged as usual.
          if (!fixLanded && at?.paused?.()) {
            waitedFor.delete(key);
            continue;
          }
          // The fixer ended red and landed nothing, perhaps with a verdict that this red is outside its branch.
          if (!fixLanded && judgedElsewhere(failure)) break;
          if (fixLanded) {
            // A merge that conflicts is left for the repair, as the carried branch's is at landing.
            const before = (await sandbox.exec("git rev-parse HEAD")).stdout.trim();
            const pull = await sandbox.exec(`git ${hostIdentity(project.root)} merge --no-edit ${shq(base)}`);
            if (pull.exitCode !== 0) await sandbox.exec("git merge --abort");
            else if ((await sandbox.exec("git rev-parse HEAD")).stdout.trim() !== before) {
              console.log(`${ref(issue.id)}: ${ref(fixer)} landed - merged ${base} into its branch, gating again`);
              // The merge is the base's lines, not repair commits: the review after a repair reads from here,
              // unless this ticket repaired before it waited - those commits still get their review.
              if (!repairs) preRepair = sh("git", ["rev-parse", branch], project.root);
              at?.gates?.();
              gated = await timed(issue.id, "gates", () => gate(sandbox, issue.id));
              continue;
            }
          }
        }
        if (!forced) fixes.claim(key, issue.id);
        // A slot of the limit again, after the fix board's wait: no agent pass runs outside `maxSandboxes`.
        await at?.agent?.();
        // Check after both waits (the fix board and the counted slot): a host change during either must stop the run
        // before the repairer reads it as the red's cause and files an "environmental" follow-up.
        await checkGit(issue.id, `before repairing ${ref(issue.id)}`);
        seen.add(key);
        repairs++;
        const why = forced ? "test red gate" : `${failure.name} red`;
        console.log(
          `${ref(issue.id)}: ${forced ? `test red gate (SANDCASTLE_TEST_RED_GATE; ${failure.name} passed)` : why} - repair pass ${repairs}`,
        );
        forced = false;
        const beforePass = sh("git", ["rev-parse", branch], project.root);
        let verdict: ReturnType<typeof repairVerdict>;
        // A repair that dies (idle timeout, agent exit) leaves the branch red,
        // not the issue crashed: the gate results stay in the report. A spent
        // allowance still has to stop the queue, so that one is rethrown.
        const fixed = await timed(issue.id, "repair", () => {
          const logging = agentLogging(project, issue.id, `repair-${issue.id}`, runId);
          return pass({
            name: `repair-${issue.id}`,
            logging,
            agent: implAgent(own),
            promptFile: prompts.repair,
            promptArgs: usedArgs(prompts.repair, {
              ...promptArgs,
              GATE_NAME: failure.name,
              GATE_COMMAND: failure.command,
              // What the pass runs after a commit instead of the gate's full command, which the gate that follows it runs.
              GATE_RERUN: repairCheck(project, failure, failure === threeRuns?.red ? earlier : []).text,
              // Only for the third run's own red: a later one is what a repair or a merged fix left, not a flake.
              GATE_OUTPUT: (failure === threeRuns?.red ? threeRuns.note : "") + fence(failure.output),
            }),
            maxIterations: project.repair.maxIterations ?? 4,
            idleTimeoutSeconds: project.repair.idleTimeoutSeconds ?? 2400,
          }, { failing: wholeTests(failure) });
        },
          `${why} - pass ${repairs}`,
          () => implModel,
        ).then(
          (fixedRun) => {
            const said = tracker.agentsWrite ? undefined : tags(fixedRun.stdout).report;
            if (said) addReport(issue.id, "Repair", said);
            verdict = repairVerdict(fixedRun.stdout, wholeTests(failure));
            return true;
          },
          (error) => {
            if (hitLimit(project.root, issue.id)) throw error;
            console.log(`${ref(issue.id)}: repair pass failed (${String(error).slice(0, 120)}); leaving the branch red.`);
            return false;
          },
        );
        lastCommitted = sh("git", ["rev-parse", branch], project.root) !== beforePass;
        if (!lastCommitted) idle++;
        if (!fixed) break;
        // A tag on a pass that committed is ignored: the commits are the repair, and they are gated as ever.
        outside = verdict && !lastCommitted ? verdict : undefined;
        if (outside) fixes.judgedOutside(issue.id, outside);
        at?.gates?.();
        gated = await timed(issue.id, "gates", () => gate(sandbox, issue.id));
        if (outside) {
          console.log(`${ref(issue.id)}: the repair judged the red outside this branch${outside.line ? ` (${outside.line})` : ""} - one gate run, no further repair pass`);
          break;
        }
      }
      // Remembered across attempts and runs: a repair fixes what the gate named, often a file the ticket's
      // `Touches:` line has no reason to list, so landing leaves what only these commits changed out of its overrun.
      if (repairs) {
        const earlier = readHeads(project.root)[issue.id];
        const made = sh("git", ["rev-list", "--no-merges", `${preRepair}..${branch}`], project.root).split("\n").filter(Boolean);
        if (made.length) await noteHead(issue.id, branch, { repaired: [...new Set([...(earlier?.branch === branch ? (earlier.repaired ?? []) : []), ...made])] });
      }

      // A repair works against a red gate, and the easy way to green is to
      // weaken the test - which the gate then passes. The prompt forbids it,
      // but a rule is not a check: a green branch whose repair committed gets
      // the review pass again, on the repair commits. Its own commits are
      // gated once more; a red there is final, with no second repair loop.
      let unreviewed = false;
      if (!gated.failure && sh("git", ["rev-parse", branch], project.root) !== preRepair) {
        // A review that dies leaves the branch held, not the ticket crashed:
        // like a failed repair, only a spent allowance stops the queue.
        await juncture("review");
        await at?.agent?.();
        let afterModel: string | undefined;
        const beforeAfter = ownNow();
        const listAfter = ownList();
        const after = await timed(
          issue.id,
          "review",
          () => {
            return reviewWithFallback(ref(issue.id), (agent, model) => {
              afterModel = model;
              return reviewRun(`review-${issue.id}`, prompts.rereview, { ...promptArgs, REPAIR_BASE: preRepair })(agent);
            });
          },
          "after repair",
          () => afterModel,
        ).catch((error) => {
          if (hitLimit(project.root, issue.id)) throw error;
          console.log(`${ref(issue.id)}: the review after repair failed (${String(error).slice(0, 120)}); holding the branch for a human.`);
          unreviewed = true;
          return undefined;
        });
        const heldAfter = after && holdNoReport("reviewer", after, { reviewCommits: reviewCommits + ownNow() - beforeAfter, repairs: earlierRepairs + repairs - idle, idleRepairs: earlierIdle + idle, gates: gated.gates });
        if (heldAfter) return heldAfter;
        if (after) {
          await noteHead(issue.id, branch, { reviewed: sh("git", ["rev-parse", branch], project.root) });
          reviewCommits += ownNow() - beforeAfter;
          noteReviewed(listAfter);
          const u = after.said.ungated;
          if (u) ungated.push(u);
          const g = gapOf(after.stdout, after.said);
          if (g) gaps.push(g);
          noteChangelog(after.said, true);
          const m = after.said.unmet;
          if (m) unmet.push(m);
          await noteHead(issue.id, branch, agentsSaid());
          const said = tracker.agentsWrite ? undefined : tags(after.stdout).report;
          if (said) addReport(issue.id, "Reviewer (after repair)", said);
          if (after.commits.length) {
            at?.gates?.();
            gated = await timed(issue.id, "gates", () => gate(sandbox, issue.id));
          }
        }
      }

      const head = sh("git", ["rev-parse", branch], project.root);
      const { unmet: unmetNote, implSaid: implSaidNote, changelog: changelogNote, changelogNone: changelogNoneNote, ungated: ungatedNote, gap: gapNote, crossSkipped: crossSkippedNote } = agentsSaid();
      // `unmet` written even when undefined, so a green head with every criterion met drops an earlier one.
      if (!gated.failure && !unreviewed) await noteHead(issue.id, branch, { green: head, red: undefined, unmet: unmetNote, implSaid: implSaidNote, gates: gated.gates, changelog: changelogNote, changelogDropped: drops.count || undefined, changelogDroppedWhy: drops.why.length ? [...drops.why] : undefined, changelogNone: changelogNoneNote, ungated: ungatedNote, gap: gapNote, crossSkipped: crossSkippedNote });
      // A red result is told apart from a stop mid-gates, which records none: only the second re-runs from its review.
      else if (gated.failure) await noteHead(issue.id, branch, { red: head });
      return {
        issue: issue.id,
        branch,
        status: gated.failure ? "gate-failed" : "green",
        // Branch total, so a re-run of an already-implemented branch does not
        // report 0 commits while shipping its work. Without the kit's base merge-ins.
        commits: ownCommits(base, branch, project.root),
        reviewCommits,
        ...(reviewLog.length ? { reviewLog } : {}),
        repairs: earlierRepairs + repairs - idle,
        idleRepairs: earlierIdle + idle,
        ...(outside && { outside }),
        ...(loadRed && { loadRed: true as const }),
        gates: gated.gates,
        failing: gated.failure ? failingTests(gated.failure.output) : undefined,
        ...(flaked.length ? { flaked } : {}),
        head,
        carried,
        unreviewed,
        ungated: ungatedNote,
        gap: gapNote,
        crossSkipped: crossSkippedNote,
        changelog: changelogNote,
        changelogDropped: drops.count || undefined,
        changelogDroppedWhy: drops.why.length ? [...drops.why] : undefined,
        changelogNone: changelogNoneNote,
        unmet: unmetNote,
      };
    } finally {
      // Added up: a requeued ticket's second pipeline is more time on it, not a replacement.
      took.set(issue.id, (took.get(issue.id) ?? 0) + Date.now() - started);
      // A pause's close whose check failed removed the container (`removed`): the run stops, and nothing is left here.
      if (!removed && !closedWhileParked) {
        // The sandbox's peak memory, for `sandcastle size`: last read before it closes.
        await recordPeak(sandbox, project.root, runId);
        // The `.git` check is the settle's, before the close; a failure stops the run, and the pipeline keeps its own
        // result, or its own error. Sandcastle keeps a worktree with uncommitted files rather than lose them. Say so,
        // or it lingers unexplained in .sandcastle/worktrees/.
        const closed = await closeSandbox(`after ${ref(issue.id)}`, () => host.settle(branch, `after ${ref(issue.id)}`));
        if (closed?.preservedWorktreePath) keptWorktrees.push({ issue: issue.id, path: closed.preservedWorktreePath });
      } else if (!removed) {
        // A ticket parked by a pause when the run stopped closed its sandbox at the juncture, and keeps its lock like a
        // ticket whose run was killed while paused: the next run's resume releases it. A failed check stops the run.
        await settleAfter(
          () => host.settle(branch, `after ${ref(issue.id)}`),
          (error) => {
            if (!tampered.has(issue.id)) tampered.set(issue.id, error);
          },
        );
      }
    }
  };
};

let unlockOnExit = false;
// What the run's exit does about its scratch worktrees (`removeOwnScratchOnExit`): the turn in progress sets it, with its
// `.git` check as it stands, and the one exit listener runs it. `guardStopped`: a guard stop leaves them for a person.
let exitScratch: (() => void) | undefined;
let guardStopped = false;

// The kit this process loaded, read on the first turn: a later turn of an autonomy run runs the same code, so
// a kit pulled mid-run must not be named by it.
let kitAtStart: string | undefined;

/**
 * The start line's head. The note on a capped worker count sits before the models and the colon, so it does not read as
 * the first item of the ticket list: it says which setting holds the sandbox cap, and that gate passes (which leave the
 * worker count) run beside the workers on their own slots. `cap` is set only when the pool cut the workers below CONCURRENCY.
 */
export const startHeadLine = (a: {
  tickets: number;
  dependants: number;
  parked: number;
  workers: number;
  dryRun: boolean;
  models: string;
  cap?: { concurrency: number; pool: { value: number; source: "env" | "config" | "default"; name: string }; beside: boolean; gateSlots: number };
}) => {
  const note = a.cap
    ? ` (CONCURRENCY=${a.cap.concurrency}, but ${landingSlotNote(a.cap.pool.value, a.cap.beside, a.cap.pool)}; gate passes run beside them on ${a.cap.gateSlots} gate ${a.cap.gateSlots === 1 ? "slot" : "slots"})`
    : "";
  return `${a.tickets} ticket(s)${a.dependants ? ` (${a.dependants} start as their blockers land)` : ""}${a.parked ? ` (${a.parked} wait for a file git cannot merge)` : ""}, up to ${a.workers} at a time${a.dryRun ? " [DRY RUN]" : ""}${note} - ${a.models}:`;
};

/**
 * False when the queue was empty or all of it waiting: nothing ran, so there is no turn to follow.
 * `turn.docker` is the start's one `docker info` reading, which the first turn takes over from the
 * runtime check (cli.ts); a turn handed none reads its own.
 */
export const burndown = async (project: Project, turn?: TurnOptions): Promise<boolean> => {
  try {
    guardStopped = false;
    return await burndownTurn(project, turn);
  } catch (error) {
    // The base gates' own stop (a `.git` change) reaches here without `stopLanding`.
    if (error instanceof GuardStop) guardStopped = true;
    throw error;
  } finally {
    // The run's one load pause outlives the turn; the turn's hold and its record's listener do not, a throw included.
    setLoadHold(undefined);
    turn?.loadPause?.listen(undefined);
    // Never said after the turn: a later turn of the run sets it again, unless it was said (`TurnOptions.psi`).
    onNoPsi(undefined);
  }
};

/** What `sandcastle run` hands each turn. `loadPause` is the run's one hold for the machine's CPU pressure, absent when `LOAD_PAUSE` is off. */
// `psi`: the run's own, across its turns: whether the no-PSI line was said.
// `runStart`: when the person started the run (ms), the same for every turn: a later turn's own start would let an outsider's edit made during an earlier turn through.
// `startLines`: the run's own too, the start lines its turns said, by name (`sayStart`): a later turn says one again only when it changed.
type PsiState = { told: boolean };
type TurnOptions = { settings: ResolvedSettings; turn: number; psi?: PsiState; startLines?: Map<string, string>; runStart?: number; loadPause?: LoadPause; docker?: () => string | undefined; clock?: StartClock; acceptGitConfig?: boolean; scope?: { list: string; ids?: Set<string> }; forceBaseGates?: boolean };

const burndownTurn = async (project: Project, turn?: TurnOptions): Promise<boolean> => {
  // The first turn takes the clock `sandcastle run` started; a later turn counts only its own steps.
  const clock = turn?.clock ?? startClock();
  // The start lines this turn left out because an earlier turn said them (`sayStart`), told once after the last.
  const memo = turn?.startLines;
  let skipped = 0;
  const DRY_RUN = process.env.DRY_RUN === "1";
  // This turn's record and summary name a merge-check gap only when this turn's own checks hit it: the note is module state, and a drain runs every turn in one process.
  resetMergeCheckGap();
  // A test of the repair path itself. An agent that can read a gate makes it
  // pass before it exits, so a live run almost never reaches a repair; this
  // counts each ticket's first gate run as red, with an output that says so.
  // Off without repair passes: a forced red nobody repairs would only hold
  // good work back.
  // The turn's own settings, so the record it writes and what the run does cannot differ.
  const settings = turn?.settings ?? resolveSettings({ env: process.env, project, machine: machineSettings() });
  configureAttribution(settings.attribution);
  const TEST_RED_GATE = process.env.SANDCASTLE_TEST_RED_GATE === "1" && settings.repair > 0;
  // Four by default, not one-per-issue. Twelve at once saturated a 15-core
  // machine to load 33 and starved a vitest run into a false gate failure -
  // good work withheld by resource contention rather than by a defect.
  const CONCURRENCY = settings.concurrency.asked;
  const base = project.baseBranch;

  // Fail before spending a single container.
  const notify = notifyCommand();
  disableHostGitHooks();
  disableHostGitGc();
  // The lock, and what a killed run's sandboxes left working stopped, before anything reads or pins the shared `.git`:
  // a container still alive could write it between the baseline check and the reap, past both the refusal and the pins.
  clock.step("lock and reap");
  holdAndReap(project);
  clock.step("git baseline");
  // Then, before the pins take the config as it is: a key an earlier, killed run's sandbox planted is refused, not pinned.
  const gitConfig = assertGitConfigBaseline(project, "sandcastle run", turn?.acceptGitConfig);
  pinHostGitConfig(project.root);
  assertCleanBase(project);
  recordGitConfigStart(project, gitConfig);
  // The shared `.git` as the run starts, under its lock and with nothing a killed run left running: the base gates'
  // sandbox, the run's first, opens behind a check against it (the run's own fingerprint is taken once that sandbox
  // has closed). Sandcastle's open runs host git in the project, and the image build and preflight come between.
  const atStart = gitFingerprint(project);
  const replaceNote = replaceRefsWarning(atStart);
  if (replaceNote) console.log(replaceNote);
  // A held branch merged by hand leaves its backup entry behind: only a landing drops one. One deleted by hand
  // unmerged keeps its entry, the only copy of that work, until `clean --all`.
  const swept = pruneBackup(project);
  if (swept.length) console.log(`Dropped the backup of ${swept.length} branch(es) that no longer need one: ${swept.join(", ")}.`);

  // The work list lives in the tracker (GitHub labels, or ticket files), never
  // in an agent's context. Named tickets are checked on the host, so a typo or
  // a closed ticket fails here and not inside a sandbox that has already
  // installed its dependencies.
  clock.step("queue read");
  const tracker = makeTracker(project);
  const ref = tracker.ref;
  // Read once, here, so a token the account of which cannot be told is said at the start (`tokenUserOf`).
  trackerTokenUser(tracker, project);
  const named = namedTicketsFromEnv();
  if (named.note) console.log(named.note);
  const queued: Issue[] = named.list ? namedTickets(tracker, named.list) : tracker.queued();
  if (queued.length === 0) {
    console.log(`No ${project.label} tickets. Queue drained.`);
    return false;
  }

  // An issue whose blocker is still open waits - including a blocker in this
  // same run, which cannot be on base before landing, so the dependent would
  // branch without it. It starts in this run once its last blocker has landed
  // and closed (`dependants`, below). Blockers are GitHub issues
  // and, if the project configures them, Linear issues and task files
  // (blockers.ts); one that cannot be read counts as open.
  // `waiting` covers the whole queue, not only the named tickets, so a later turn still records the dependants.
  // A run whose operator named tickets (`turn.scope`, the first turn's list, kept across every turn) covers only
  // those: a queued ticket they left out is not listed, recorded or reported, and a later turn's list is no wider.
  const scope = turn?.scope ? (turn.scope.ids ??= scopeIds(tracker, turn.scope.list, queued)) : undefined;
  const whole = named.list ? wholeQueue(tracker, queued, scope) : queued;
  clock.step("blocker reads");
  const wholeOpen = await openOnQueue(project, tracker, whole);
  const held = new Map<string, { ticket: Issue; on: Blocker[] }>(queued.flatMap((i) => (wholeOpen.has(i.id) ? [[i.id, { ticket: i, on: wholeOpen.get(i.id)! }] as const] : [])));
  const waiting = [...wholeOpen].map(([id, on]) => ({ issue: id, on: on.map(refLabel) }));
  // A comment is not read as a blocker; say so where the run would start the issue.
  for (const f of await commentOnlyBlocks(project, tracker, queued.map((t) => ({ ...t, queued: true })), TRACKER_READ_MS)) console.log(`  warning: ${commentBlockLine(f)}`);
  // A blocker that can never close (missing, a cycle) holds its ticket for good; an unnamed Linear key lets it start.
  // The whole queue's ids, so a blocker queued outside the named tickets is not called "not queued".
  for (const line of await blockerProblems(project, tracker, queued, new Set(whole.map((t) => t.id)), TRACKER_READ_MS)) console.log(`  warning: ${line}`);
  // A ticket others wait for starts first; otherwise the tracker's order
  // holds. The two blockers of seven waiting tickets once ran last of thirty,
  // so a run stopped early would have left all seven stuck for another run.
  // (Their dependants start in this run, as the blocker lands.)
  clock.step();
  const unblocks = (i: Issue) => waiting.filter((w) => w.on.includes(ref(i.id))).length;
  const ready = queued.filter((i) => !waiting.some((w) => w.issue === i.id)).sort((a, b) => unblocks(b) - unblocks(a));
  // A file git cannot merge (a lockfile, a generated file, a minified blob) conflicts at landing
  // whatever the order, so one ticket at a time has it in flight; the others wait for that one to
  // land or leave the run. Files git can merge never hold a ticket: landing and the requeue resolve
  // them, and the start says which tickets will meet. A dry run lands nothing, so it holds nothing.
  // The scheduler decides all of it, here, before the run is recorded.
  const laterOverrides = new Map<string, ReturnType<typeof ticketOverride>>();
  // Every attempt and every landing goes through the scheduler: a bounded fan-out (a sliding pool,
  // not a batch barrier, inside the machine-wide sandbox limit), one landing worker beside it, a
  // first conflict or red sent back once, the file hold, and the release of what waits, as each ticket ends.
  clock.step("schedule");
  const schedule = createSchedule<Issue, Outcome, Outcome, Blocker>({
    tickets: ready,
    files: DRY_RUN ? undefined : { of: (t) => ticketFiles(project, t), refresh: (t, files) => refreshFiles(project, t, files) },
    // A held ticket that also waits on something outside this run is the next run's. A dry run
    // lands nothing, so it releases nothing.
    blockers: { held: [...held.values()], ticketOf: blockerTicket, unread: (b) => b.state === "unreadable", ...(DRY_RUN ? {} : { open: openBlockersNow(project, tracker, queued.map((i) => i.id)) }) },
    // Before the run is recorded, the image checked or any sandbox started: a bad label on a ticket
    // that starts now costs nothing. A waiting ticket's label is checked when it is released (it
    // holds that ticket, never the run), but its model is still read now, for the preflight.
    checkLabel: (i) => {
      try {
        laterOverrides.set(i.id, ticketOverride(ref(i.id), i.labels ?? []));
      } catch (error) {
        if (!(error instanceof OperatorError)) throw error;
        return error.message;
      }
    },
  });
  clock.step();
  const sharesLog = join(project.root, ".sandcastle/logs/file-shares.log");
  let sharesHeaded = false;
  // Filled by the ticket list below, which already says a file hold; `holds.start` then does not say it again.
  const listed = new Set<string>();
  const holds = createHoldRecord({
    waiting,
    ref,
    listed,
    say: (line) => console.log(line),
    log: (line) => {
      mkdirSync(dirname(sharesLog), { recursive: true });
      // The log is appended to across runs: without a header no pair could be told from another turn's.
      if (!sharesHeaded) appendFileSync(sharesLog, `--- ${new Date().toISOString()}, run pid ${process.pid} ---\n`);
      sharesHeaded = true;
      appendFileSync(sharesLog, `${line}\n`);
    },
  });
  const candidates = schedule.start.map((c) => c.ticket);
  const issues = schedule.start.flatMap((c) => (c.wait ? [] : [c.ticket]));
  const dependants = schedule.start.flatMap((c) => (c.wait === "blockers" ? [c.ticket] : []));
  const parked = schedule.start.flatMap((c) => (c.file ? [{ ticket: c.ticket, wait: c.file }] : []));
  // `order` in run.json: the place in the start list; a released or requeued ticket is given an earlier one when it is (`createHoldRecord`).
  const order = new Map(candidates.map((t, at) => [t.id, at] as const));
  // `inRun`: tickets whose plan line already names their blockers; a line of their own here said it twice.
  const sayWaits = (inRun = new Set<string>()) => {
    for (const w of waiting) if (!inRun.has(w.issue)) console.log(`  ${ref(w.issue)} waits for ${w.on.join(", ")} to close`);
  };
  if (issues.length === 0) {
    sayWaits();
    holds.start(schedule.start);
    console.log("Every queued ticket is waiting on another. Nothing to start.");
    return false;
  }
  const overrides = new Map([...issues.map((i) => [i.id, ticketOverride(ref(i.id), i.labels ?? [])] as const), ...laterOverrides]);
  // Resolved once here: the image, the start lines and run.json all name the same versions.
  clock.step("versions");
  const versions = await resolveVersions(project);
  clock.step();
  kitAtStart ??= kitVersion();

  // A dry run lands nothing, so it needs no sandbox slot for it.
  const workers = pipelineWorkers(CONCURRENCY, candidates.length, limit("sandboxes"), !DRY_RUN);
  const capped = workers < Math.min(CONCURRENCY, candidates.length);
  // Another live run shares the pool: read before the header, whose note on the kept slot says only what applies to this run.
  clock.step("other runs");
  const others = otherRuns();
  const split = others.length ? splitAtStart(workers, others) : undefined;
  // The ticket list and the plan lines below are not the other runs' reads: they count toward `others`.
  clock.step();
  // "up to": another project's live run can cut this run's share below it, which the split line under the
  // ticket list and the estimate give; a bare "2 at a time" above "this run's share is 1" read as two stories.
  console.log(
    startHeadLine({
      tickets: candidates.length,
      dependants: dependants.length,
      parked: parked.length,
      workers,
      dryRun: DRY_RUN,
      models: MODELS_LINE,
      cap: capped ? { concurrency: CONCURRENCY, pool: limitWithSource("sandboxes", process.env, machineSettings()), beside: split !== undefined, gateSlots: limit("gates") } : undefined,
    }),
  );
  for (const i of candidates) {
    const o = overrides.get(i.id) ?? {};
    const own = implementNote(o);
    const later = parked.find((p) => p.ticket.id === i.id);
    const blockers = waiting.find((w) => w.issue === i.id)?.on.join(", ") || "a blocker";
    if (later) listed.add(i.id);
    console.log(`  ${ref(i.id)} ${i.title}${own}${dependants.includes(i) ? ` - waits for ${blockers} in this run` : later ? ` - ${fileWaitNote(ref, later.wait)}` : ""}`);
  }
  // A Touches line naming a path the kit always holds: the work is still wanted and runs, only its merge is a
  // person's. Said now, since the reason was otherwise news only at the end of the run.
  for (const line of protectedPlanLines(project, candidates, ref)) console.log(`  ${line}`);
  // After the header, with the ticket list and the shared-file lines: they are indented under it.
  sayWaits(new Set(dependants.map((d) => d.id)));
  holds.start(schedule.start);
  // Asked before the run (cli.ts), and said on every turn's start lines too: a run that bills API credits is never silent.
  const spend = projectApiKeySpend(project);
  if (spend) console.log(red(runApiKeyLine(spend)));
  skipped += sayStart(memo, "versions", versionsLine(versions, kitAtStart)) ? 0 : 1;
  // Where a setting came from, when the clone's own file set one: the run's models and levels differ from the committed config's.
  const localLine = localConfigLine(project);
  if (localLine) skipped += sayStart(memo, "local", localLine) ? 0 : 1;
  // Before any sandbox: every one this turn opens takes a CPU limit by its kind, so agents' own full-suite
  // runs cannot crowd out each other and the gates beside them, nor starve the landing, base and verify
  // gates, which run one at a time and set the run's end (`gateProject` below opens those).
  // One `docker info` for both this and the pool warning below; on Linux docker not answering stops the run here, before anything is recorded or started.
  clock.step("docker info");
  const info = turnDockerInfo(turn?.docker ?? readDockerInfo);
  clock.step();
  const pool = { concurrency: settings.concurrency.effective, maxGates: limit("gates") };
  const ticketCpus = sandboxCpus(project, "ticket", pool, () => info);
  const gateCpus = sandboxCpus(project, "gate", pool, () => info);
  skipped += sayStart(memo, "cpus", cpusLine(project, ticketCpus, gateCpus)) ? 0 : 1;
  // One limit for both kinds of sandbox: a gate runs in a ticket's sandbox too, so the gate's figure sets both.
  const memory = sandboxMemory(project, () => info);
  const memoryBytes: number | false = memory.bytes ?? false;
  skipped += sayStart(memo, "memory", memoryLine(memory)) ? 0 : 1;
  // Said at the first reading, as no sandbox is open yet: early in the run, with the base gates.
  onNoPsi(() => console.log("Memory pressure: the sandboxes' kernel has no PSI (no /sys/fs/cgroup/memory.pressure), so none is recorded this run; the closing summary and `sandcastle size` show none, which is not the same as no pressure."), turn?.psi);
  // The project as the gate-only sandboxes see it; `project` from here is a ticket's.
  let gateProject = { ...project, cpus: gateCpus, memory: memoryBytes, memoryFrom: memory.from };
  project = { ...project, cpus: ticketCpus, memory: memoryBytes, memoryFrom: memory.from };
  // The measured anonymous memory says the pool is larger than the VM fits: said here, where the run's cost is read, and not only in doctor.
  for (const line of poolWarningsNow(() => info)) console.log(`warning: ${line}`);
  // Another live run shares the pool: say how it is split, before the estimate that divides by this run's share.
  clock.step("other runs");
  const neighbours = others.map((m) => {
    const found = recordOfRun(m.pid);
    const name = m.project || found?.record.orchestrator;
    return { project: name, root: found?.root, pid: m.pid, registered: m.registered, held: m.held, demand: m.demand, wait: found && name ? firstSlotWait({ root: found.root, name } as Project, found.record) : undefined };
  });
  for (const line of startLines(split ?? { share: workers, free: limit("sandboxes") }, neighbours, !DRY_RUN, project.name, project.root)) console.log(line);
  clock.step("carried branches");
  // Carried branches, read before any agent touches them: a land-only or narrowly reviewed one is dearer than a fresh ticket's landing,
  // so the estimate and the timings say so; one that gets a full review is priced as a fresh ticket (`carriedKindAtStart`).
  const carriedKinds = new Map(candidates.map((i) => [i.id, carriedKindAtStart(project.root, project.baseBranch, i, trackerTokenUser(tracker, project))] as const));
  const carriedAtStart = new Set(candidates.filter((i) => carriedKinds.get(i.id) === "carried").map((i) => i.id));
  const unreviewedAtStart = new Set(candidates.filter((i) => carriedKinds.get(i.id) === "unreviewed").map((i) => i.id));
  // A remainder: re-run for what an earlier "part of" merge left, so its work is mostly on the base already and it costs less than a fresh ticket.
  const remainderAtStart = new Set(candidates.filter((i) => isRemainder(project.root, project.baseBranch, i.id)).map((i) => i.id));
  // Sandboxes at once: the estimate's divisor, and the status view's guess at when landing starts. Beside another run the share is the tickets' whole: the pool's one landing slot is outside it.
  clock.step();
  const slots = estimateSlots(workers, split);
  // The path count of each ticket's `Touches:` line (0 with none): the estimate prices a ticket by its size, and each timings line records it for later runs.
  const touchPaths = new Map(candidates.map((i) => [i.id, parseTouches(i.body ?? "").length]));
  // The length of each ticket's body: with the path count it sizes the ticket (`sizeOf`, src/run.ts), and each timings line records it.
  const bodyChars = new Map(candidates.map((i) => [i.id, (i.body ?? "").length]));
  clock.step("blocker chain");
  const chainIds = blockerChain(project, tracker, candidates);
  clock.step("estimate");
  const rough = priceRun(
    project, candidates.length, slots, chainIds.length,
    candidates.map((i) => overrides.get(i.id)?.model ?? IMPL_MODEL),
    { gateSlots: limit("gates"), carried: candidates.map((i) => carriedAtStart.has(i.id)), remainder: candidates.map((i) => remainderAtStart.has(i.id)), unreviewed: candidates.map((i) => unreviewedAtStart.has(i.id)), touches: candidates.map((i) => touchPaths.get(i.id) ?? 0), bodyChars: candidates.map((i) => bodyChars.get(i.id) ?? 0), beside: split ? estimateBeside(neighbours, project.name, project.root) : undefined, chainAt: chainIds.flatMap((id) => { const at = candidates.findIndex((c) => c.id === id); return at < 0 ? [] : [at]; }) },
  );
  if (rough) console.log(rough.text);
  console.log(`Machine-wide: ${usage()}`);
  clock.step("keep awake");
  skipped += sayStart(memo, "keep awake", `Keep awake: ${await keepAwake()}`) ? 0 : 1;
  clock.step();
  skipped += sayStart(memo, "base", baseIsTheRunsLine(project.baseBranch)) ? 0 : 1;
  if (TEST_RED_GATE) {
    console.log(
      "SANDCASTLE_TEST_RED_GATE=1: each ticket's first gate run counts as red, to test the repair pass. " +
        "Each ticket pays for a repair agent and another full gate run - a test switch, not for real runs.",
    );
  } else if (process.env.SANDCASTLE_TEST_RED_GATE === "1") console.log("SANDCASTLE_TEST_RED_GATE=1 ignored: repair.attempts is 0.");

  // The run is on record and on screen before anything slow starts: a cold
  // image check, preflight and base gates took over three minutes with no
  // view at all, and the chosen issues looked like the rest of the queue.
  // `tickets` is where the status view reads each ticket's state from; a
  // held-back one says whether this run can reach it.
  // Notes are short: the view's activity column is about 30 characters in an 80-column pane.
  const inRun = new Set(candidates.map((c) => c.id));
  // Typed as entries, so `Object.fromEntries` cannot widen a misspelt state to `any`.
  const startTickets: [string, TicketRecord][] = [
    ...issues.map((i): [string, TicketRecord] => [i.id, { state: "queued", order: order.get(i.id), since: Math.floor(Date.now() / 1000), title: i.title }]),
    // `order` too: the place it has until it is released.
    ...dependants.map((i): [string, TicketRecord] => [i.id, { state: "blocked", order: order.get(i.id), note: blockedNote(held.get(i.id)!.on, inRun), title: i.title }]),
    // Waiting for a file git cannot merge: starts when the ticket that has it lands or leaves the run.
    ...parked.map((p): [string, TicketRecord] => [p.ticket.id, { state: "blocked", order: order.get(p.ticket.id), note: fileWaitNote(ref, p.wait), title: p.ticket.title }]),
    // Waiting, but not this turn's to run (a later turn's tickets): on record all the same.
    ...[...wholeOpen]
      .filter(([id]) => !candidates.some((c) => c.id === id))
      .map(([id, on]): [string, TicketRecord] => [id, { state: "blocked", note: blockedNote(on, inRun), title: whole.find((q) => q.id === id)?.title }]),
  ];
  clock.step("run record");
  const run = recordRun(project, {
    issues: candidates.map((i) => i.id),
    dryRun: DRY_RUN,
    versions: { kit: kitAtStart, claude: versions.claude, codex: versions.codex },
    waiting,
    stage: "starting",
    concurrency: slots,
    load: { concurrency: slots, tickets: candidates.length },
    // The line printed above, as figures: history.jsonl then holds the estimate beside what the turn took.
    ...(rough ? { estimate: rough.figures } : {}),
    ...(turn ? { settings: settingsGroup(turn.settings, turn.turn, usageReadingLost()) } : {}),
    // The run's running total across its turns, not this turn's: every turn's record carries it (`LOAD_PAUSE`).
    ...(turn?.loadPause ? { loadPause: loadRecord({ heldMs: turn.loadPause.heldMs(), gaveUp: turn.loadPause.gaveUp() }) } : {}),
    typical: typicalTimes(project, [], slots),
    tickets: Object.fromEntries(startTickets),
  }, notify && ((r) => runNotify(notify, project.name, r)));
  // The machine-wide list of live runs (the Herdr tab bar, the Claude Code mod), Herdr or not.
  registerRun(project.root);
  // And the machine pool's: the live runs split its sandbox slots by what each one wants. One slot
  // until the scheduler tells its own demand, for the base gates that come first.
  joinPool(project.name, CONCURRENCY, 1);
  clock.step();
  // The time held below the slots it asked for by another live run, and the time a worker waited for a sandbox slot
  // (set once `slotWaits` exists): the closing summary names both when the run took far longer than its estimate.
  const shared = createSharedMeter();
  let sandboxWaitedMs = () => 0;
  // The time the run spent paused (a person's `sandcastle pause`, or a usage pause), told by the pause handling as each pause ends.
  let pausedMs = 0;
  const lostTimes = (): RunRecord => {
    const sharedMs = shared.ms();
    const sandboxWaitMs = Math.round(sandboxWaitedMs());
    return { ...(sharedMs > 0 ? { sharedMs } : {}), ...(sandboxWaitMs > 0 ? { sandboxWaitMs } : {}), ...(pausedMs > 0 ? { pausedMs } : {}) };
  };
  // The ticket slots the run could use, over the time its tickets work at full demand: the record keeps their mean, not the start's share, which moves.
  const load = createLoadMeter(slots);
  run.finishWith(() => {
    const concurrency = load.mean();
    return { concurrency, load: { concurrency, tickets: candidates.length }, ...lostTimes() };
  });
  // The run record's live values (not settings): what the run wants and its share of the pool now.
  // The share moves as other runs begin and end, so it is read again as well as on a demand change.
  let shown: { demand: number; share: number; cap?: number } = { demand: -1, share: -1 };
  let shownLost: RunRecord = {};
  const poolValues = () => {
    // A finished record is the next turn's to replace: a timer writing to it would undo that.
    if (run.finished) return clearInterval(poolWatch);
    const mine = myShare();
    if (!mine) return;
    // As at the start: beside another run the share is the tickets' whole; alone, the machine limit and the workers bound it.
    // At every look, not only on a change: another run beginning or ending moves that with this run's share unchanged.
    // Counted only while the run asks for all the slots its startable tickets can use: the base gates (one slot) and the tail
    // where the last tickets finish are bound by demand, and would pull the figure down to what the run asked for, not what it ran at.
    load.sample(estimateSlots(workers, otherRuns().length ? { share: mine.share } : undefined), mine.demand >= Math.min(CONCURRENCY, issues.length));
    shared.sample(sharedBelowAsk(mine, otherRuns().length));
    // The live figures of a run that is not finished yet (a killed run never writes the end's): rewritten as they grow, so a partial summary has them.
    const lost = lostTimes();
    if (lost.sharedMs !== shownLost.sharedMs || lost.sandboxWaitMs !== shownLost.sandboxWaitMs || lost.pausedMs !== shownLost.pausedMs) {
      shownLost = lost;
      run.update(lost);
    }
    if (mine.demand === shown.demand && mine.share === shown.share && mine.cap === shown.cap) return;
    // `cap` is set by `sandcastle cap` from outside: a lifted one is written as absent, which drops it from the record.
    shown = { demand: mine.demand, share: mine.share, cap: mine.cap };
    run.update(shown);
  };
  const poolWatch: ReturnType<typeof setInterval> = setInterval(poolValues, 5000);
  poolWatch.unref();
  poolValues();
  // Released on any exit, Ctrl-C included, so the clean-up command Sandcastle
  // prints for a kept worktree works as printed.
  // Once per process: each turn of an autonomy run would add another listener.
  // Before the run lock's earlier listener too: another run must not start while scratch removal still writes git.
  // The removal unlocks the worktrees it takes, and `unlockAll` then finds the rest.
  if (!unlockOnExit) process.prependListener("exit", () => exitScratch?.());
  if (!unlockOnExit) process.on("exit", unlockAll);
  unlockOnExit = true;
  // The base gates' sandbox, the run's first, is checked against the start's reading; `host` takes over once it exists.
  let exitFingerprint: Fingerprint = atStart;
  exitScratch = () => void removeOwnScratchOnExit(project, (when) => assertGitUnchanged(project, exitFingerprint, when), guardStopped);
  // Inside Herdr, the run's own tab: the status view and, with `herdr.panes: "all"`, one pane per
  // concurrent sandbox, reporting each one's phase. Otherwise (or with the
  // view off) the status view opens beside the caller. Inside Herdr a run
  // with no status view does not start: nobody would see it.
  clock.step("status view");
  const view = openSandboxView(project, workers, ref, run.tickets, sandboxPanes(project), run.usage, run.paused, run.retried);
  const statusPane = view.status ?? openStatusPane(project);
  const viewHost = terminalHost().kind;
  if (!statusPane && viewHost === "herdr1") {
    throw new OperatorError("Could not open the status view in Herdr - nothing was started. Check `herdr pane list`, or run `sandcastle status` yourself.");
  }
  if (!statusPane && viewHost === "core") {
    throw new OperatorError("Could not open the status view in herdr-core - nothing was started. Check `hc ls`, or run `sandcastle status` yourself.");
  }
  if (statusPane) skipped += sayStart(memo, "status view", viewHost === "core" ? coreStatusLine(project.root, statusPane) : `Status view: pane ${statusPane}${view.tab ? ` (tab ${view.tab})` : ""}`) ? 0 : 1;
  // A statement of its own, not part of the line above: a start with no pane still says where its time went. `startTook`, as `took` below is the tickets' times.
  const startTook = clock.line();
  if (startTook) console.log(startTook);

  // Every step is timed into logs/timings.jsonl, so how long a project's
  // issues take - and where the time goes - is on record rather than guessed.
  // Steps before the agents are issue 0. The same map drives the heartbeat.
  const runId = run.startedAt;
  const timings = join(project.root, ".sandcastle/logs/timings.jsonl");
  const active = new Map<string, { phase: string; since: number }>();
  // The heartbeat's other tickets in flight: a landing (its step, once it says one) and a sent-back ticket's wait to resolve (since it was told).
  const landing = new Map<string, { phase?: string; since: number }>();
  const resolving = new Map<string, { since: number; for: string[] }>();
  // A green ticket from the ledger's ready mark until its landing begins or it leaves the run: in neither `active` nor `landing`, it would read as finished.
  const queuedToLand = new Map<string, number>();
  const took = new Map<string, number>();
  // Whether the last agent pass of each issue's step had its report (`reportTiming`), left by the pass and taken by its step's timings line.
  const reportTimings = new Map<string, ReportTiming>();
  // Each issue's waits for a gates slot or another's fix, inside `took` but not part of its usual time.
  const waited = new Map<string, number>();
  // The run's own count of tokens (`createTokenCount`), settled against the usage watch, which is made below.
  const count = createTokenCount(run, (issue) => usageWatch?.settle(issue));
  const spent = count.spent;
  const keptWorktrees: { issue: string; path: string }[] = [];
  // Tracked files a gate rewrote, named once for the run however many worktrees it was gated in.
  const gateRewrites = new Set<string>();
  // Each issue's step, and when it started, go to run.json's tickets: the
  // status view cannot tell a gate run from the review before it by the logs
  // alone, and a log's age is how long since its last line, not how long the
  // issue has been at this step.
  const timed = async <T>(issue: string, phase: TicketState | Stage, fn: () => Promise<T> | T, note?: string, model?: () => string | undefined, queuedMs?: number): Promise<T> => {
    const since = Date.now();
    active.set(issue, { phase, since });
    if (issue) {
      if (!isTicketState(phase)) throw new Error(`"${phase}" is a step of the run, not a state of ticket ${issue}`);
      // The record first: the view's workspace count reads it.
      run.ticket(issue, { state: phase, ...firstStart(run.tickets()[issue], phase, since), ...(note ? { note } : {}) });
      view.phase(issue, phase);
    } else run.update({ stage: phase });
    let ok = false;
    let tokens: Tokens | undefined;
    let counted = false;
    let gateTimes: Record<string, number> | undefined;
    let peakMib: number | undefined;
    let pressure: ReturnType<typeof pressureOf>;
    let cpu: ReturnType<typeof cpuOf>;
    let red: string[] | undefined;
    let times: ReturnType<typeof stepTimes> | undefined;
    let ended: unknown;
    try {
      const result = await fn();
      ended = result;
      times = stepTimes(Date.now() - since, result);
      // Only the wait inside the step is in `took`; the slot wait before it never was (see `withQueued`).
      if (issue && times.waitMs) waited.set(issue, (waited.get(issue) ?? 0) + times.waitMs);
      // The hold for the machine's CPU pressure is out of the usual time as a slot wait is.
      if (issue && times.loadHeldMs) waited.set(issue, (waited.get(issue) ?? 0) + times.loadHeldMs);
      times = withQueued(times, queuedMs);
      tokens = runTokens(result);
      gateTimes = gateMs(result);
      peakMib = peakOf(result);
      pressure = pressureOf(result);
      cpu = cpuOf(result);
      red = gateRed(result);
      // `ok` is pass/fail: a gate run with a red gate is not ok, though it ran.
      ok = !red?.length;
      if (tokens) {
        count.ended(issue, tokens);
        counted = true;
      }
      return result;
    } finally {
      // The pass is over, and its result carries its own figure (in `spent` above, with nothing in between that a
      // tick could interleave with): what its log showed stops counting as live. A pass that threw has no result, so
      // what its log showed is kept instead (`kept`, noted `incomplete`, or `unknown` with no usage in the stream), as is
      // that of a review that threw before its fallback ran, and of a cross-review that failed and was swallowed.
      // Its largest turn's context (`peakContext`) goes to the timings line and the ticket's record, even when the pass threw.
      const { peakContext, kept, note: tokensNote } = count.settled(issue, counted);
      if (issue && peakContext) run.ticket(issue, { peakContext: peakContexts(run.tickets()[issue]?.peakContext, phase, peakContext) });
      active.delete(issue);
      const reported = reportTimings.get(issue);
      reportTimings.delete(issue);
      const m = model?.();
      const line = {
        ts: new Date().toISOString(), run: runId, project: project.name, issue, phase, ...(times ?? withQueued({ ms: Date.now() - since }, queuedMs)), ok,
        ...(carriedAtStart.has(issue) ? { carried: true } : {}),
        ...(unreviewedAtStart.has(issue) ? { unreviewed: true } : {}),
        ...(remainderAtStart.has(issue) ? { remainder: true } : {}),
        ...(touchPaths.has(issue) ? { touches: touchPaths.get(issue) } : {}),
        ...(bodyChars.has(issue) ? { bodyChars: bodyChars.get(issue) } : {}),
        ...(m ? { model: m } : {}),
        ...(reported ? { report: reported } : {}),
        ...(tokens || kept ? { tokens: addTokens(tokens ?? NO_TOKENS, kept ?? NO_TOKENS) } : {}),
        ...(tokensNote ? { tokensNote } : {}),
        ...(peakContext ? { peakContext } : {}),
        ...(gateTimes ? { gates: gateTimes } : {}),
        ...(peakMib ? { peakMib } : {}),
        ...cpuFields(cpu),
        ...pressureFields(pressure),
        ...(red?.length ? { red } : {}),
      };
      // A red gate's re-run inside its slot is a line of its own after the red run's (`timingLines`).
      appendFileSync(timings, timingLines(line, ended).map((l) => JSON.stringify(l) + "\n").join(""));
    }
  };

  const image = await timed("", "image", () => ensureImage(project, false, versions));
  // The base the image was built beside: what the merges changed since, in a Dockerfile, is not in the image the verify uses.
  const startTip = sh("git", ["rev-parse", base], project.root);
  const prompts = renderPrompts(project, tracker, DRY_RUN);
  // One entry per distinct override model, naming every ticket that asks for it.
  const extraModels = [...new Set([...overrides.values()].flatMap((o) => (o.model ? [o.model] : [])))].map((model) => {
    const labelled = candidates.filter((i) => overrides.get(i.id)?.model === model).map((i) => ref(i.id));
    return { model, from: `label model:${model} on ${labelled.join(", ")}` };
  });
  try {
    await timed("", "preflight", () => preflight(project, image, extraModels, (line) => void (skipped += sayStart(memo, "preflight", line) ? 0 : 1)));
  } catch (e) {
    // The refusal is printed once, by the command; the record keeps its cause for a summary asked for later.
    recordPreflightFailure(run, e);
    throw e;
  }
  const env = credentials(project);
  // The guard's reading is the one settings field a turn may change: it is recorded as a fact beside the setting, when it is lost or back.
  let readingNoted = usageReadingLost();
  const noteReading = () => {
    if (!turn || usageReadingLost() === readingNoted) return;
    readingNoted = usageReadingLost();
    run.update({ settings: settingsGroup(turn.settings, turn.turn, readingNoted) });
  };
  const usageNote = await usageLine(env);
  noteReading();
  if (usageNote) console.log(usageNote);
  archiveFinishedLogs(project);
  // The plan's usage on screen, from the agents' own rate-limit events: one entry per provider the run
  // spends a plan of. Claude's when the run spends a subscription on a Claude model (an API key bills
  // credits no plan describes); Codex's when cross-review runs on a ChatGPT sign-in, not an API key. Until
  // a provider's first reading, its entry says it is waiting for one. After the archive above, which moves
  // finished branches' logs away: the watch reads the logs that are left.
  let usageWatch: UsageWatch | undefined;
  const passModels = [IMPL_MODEL, REVIEW_MODEL, ...[...overrides.values()].flatMap((o) => (o.model ? [o.model] : []))];
  const planUsage: PlanUsage[] = [
    ...(showsPlanUsage({ apiKey: !!spend, oauthToken: !!env.CLAUDE_CODE_OAUTH_TOKEN, models: passModels }) ? [{ provider: "claude" as const }] : []),
    ...(showsCodexUsage({ crossReview: CROSS_REVIEW, apiKey: !!env.CODEX_API_KEY, auth: CROSS_REVIEW ? readCodexAuth() : undefined }) ? [{ provider: "codex" as const }] : []),
  ];
  // `USAGE_PAUSE`: the run takes the soft pause itself when a window of Claude's plan reaches the threshold or
  // an agent hits the limit, and resumes after the window's reset; a spent Codex window skips the cross-review
  // instead (src/usage.ts, `createUsagePause`).
  const usagePause =
    settings.usagePause === undefined
      ? undefined
      : createUsagePause(settings.usagePause, {
          standing: (now) => readPause(project.root, process.pid, now),
          hold: (pause, now) => holdForUsage(project.root, process.pid, pause, now),
          // Asked only for a window the agents' readings lack: Claude Code reports the week alone in each pass, and without
          // the endpoint the pause would never see the 5-hour window run out.
          endpoint: () => usageEndpointWindows(env),
          say: (line) => console.log(line),
        });
  // `LOAD_PAUSE`: every gate pass of this turn - the base gates, a ticket's, a landing's and the verify - is held while the machine's CPU pressure is high (src/load-pause.ts).
  if (turn?.loadPause && settings.loadPause !== undefined) {
    const pause = turn.loadPause;
    pause.listen((change) => run.update({ loadPause: loadRecord(change) }));
    setLoadHold(pause.hold);
    skipped += sayStart(memo, "load pause", loadPauseLine(settings.loadPause, readMachineCpu())) ? 0 : 1;
  }
  if (settings.usagePause !== undefined) skipped += sayStart(memo, "usage pause", usagePauseLine(settings.usagePause, planUsage.map((u) => u.provider))) ? 0 : 1;
  if (planUsage.length) run.update({ usage: [...planUsage] });
  // Also without a plan to show: a ticket's tokens, as its running pass spends them, are the status view's TOKENS column.
  usageWatch = watchUsage({
    logs: join(project.root, ".sandcastle/logs"),
    run: runId,
    providers: planUsage.map((u) => u.provider),
    // A record the next turn replaced is not this watch's to write.
    finished: () => run.finished,
    tokens: { owner: logOwner, write: liveTokenWriter(run, spent, count.noteOf) },
    write: (reading) => {
      if (run.finished) return;
      planUsage[planUsage.findIndex((u) => u.provider === reading.provider)] = reading;
      run.update({ usage: [...planUsage] });
      // A pause that cannot be written is no reason to lose the reading: the next one asks again.
      try {
        usagePause?.reading([...planUsage]);
      } catch {}
    },
  });
  // Written next to the prompts; the worktree hook applies it to each sandbox.
  const { plan: lean, file: planFile } = writePlan(project);
  const kept = lean.items.filter((i) => i.kept && i.kind !== "hook").map((i) => `${i.kind}:${i.id}`);
  const dropped = lean.items.filter((i) => i.kind === "hook" && !i.kept).length;
  skipped += sayStart(
    memo,
    "lean",
    `Lean: hiding ${lean.items.filter((i) => !i.kept && i.kind !== "hook").length} item(s) the repo would load` +
      (kept.length ? `; keeping ${kept.join(", ")}` : "") +
      // The count and the list are the repo's items; Claude Code's own bundled skills are off in every sandbox (container/managed-settings.json).
      "; Claude Code's bundled skills off" +
      alwaysLoadedSegment(alwaysLoadedRules(project.root)) +
      `; ${lean.hooks.length} hook(s) kept${dropped ? `, ${dropped} dropped by lean.dropHooks` : ""} (\`sandcastle lean\` for detail).`,
  ) ? 0 : 1;
  for (const line of unmatchedLines(unmatched(project, lean))) console.log(`Lean: ${line}.`);
  // A later turn's start lines that said nothing new, told once, where the last of them would be.
  if (skipped) console.log(`(${skipped} start line(s) unchanged from an earlier turn)`);
  const refs = hiddenReferences(project.root, lean, project.lean.dropHooks);
  if (refs.length) {
    console.log(
      `Lean warning: ${refs.length} hidden or dropped item(s) are named by files the sandbox keeps (${refs.map((r) => `${r.path} <- ${r.by.slice(0, 3).join(", ")}${r.by.length > 3 ? ` +${r.by.length - 3}` : ""}`).join("; ")}). ` +
        "If a gate reads one, it fails on every branch - see `sandcastle lean`.",
    );
  }
  // A kept hook that cannot run fails on every tool call of every agent, or
  // silently guards nothing. Stop before any sandbox starts.
  const hookCheck = await timed("", "hook check", () => checkHooks(project, image, lean, hooksThatRanClean(project, image, planFile)));
  reportHookCheck(hookCheck, lean.hooks.length);
  if (hookCheck.failures.length) throw new OperatorError("A kept hook cannot run in the image - no sandbox started.");
  // The base gates' times when they ran, the verify's fallback record for a gate far slower than it was (`likelyLoad`).
  let baseGateMs: Record<string, number> | undefined;
  // `turn.forceBaseGates`: the last turn's verify was red, likely load (`mustGateBase`), so the merged base is gated again here
  // whatever SKIP_BASE_GATES says, and a base that is really red stops the drain at this check.
  if (process.env.SKIP_BASE_GATES === "1" && !turn?.forceBaseGates) console.log(`SKIP_BASE_GATES=1: the gates on ${base} are not checked first.`);
  else {
    try {
      // Checked against the start's reading before its sandbox opens; closed behind a reading of its own (`gateBase`).
      const baseGates = await timed("", "base gates", () => requireGreenBase(gateProject, image, planFile, !turn?.forceBaseGates, runId, undefined, (when) => assertGitUnchanged(project, atStart, when)));
      baseGateMs = gateMs(baseGates);
      // A measured limit killed a gate and the rerun with no limit went green: the first sandbox's peaks line says so
      // (`oomLimitMib`), so the limit is resolved again and the rest of the run takes it. `memory: undefined`, not the bytes:
      // a number reads as the config's and never reads the peaks.
      if (baseGates?.rerunWithoutLimit && project.memoryFrom === "measured") {
        const raised = sandboxMemory({ ...project, memory: undefined }, () => info);
        const raisedBytes: number | false = raised.bytes ?? false;
        sayStart(memo, "memory", memoryLine(raised));
        gateProject = { ...gateProject, memory: raisedBytes, memoryFrom: raised.from };
        project = { ...project, memory: raisedBytes, memoryFrom: raised.from };
      }
    } catch (error) {
      // The closing summary names the red gates from the record; the stage stays "base gates".
      if (error instanceof BaseRedError) run.update({ baseGates: error.baseGates });
      throw error;
    }
  }
  // What the tracker says about each ticket now, to prove a dry run left it alone.
  const before = DRY_RUN ? tracker.snapshot(issues.map((i) => i.id)) : undefined;
  // Agents label the follow-up issues they file; the sandbox token cannot create the label.
  if (tracker.kind === "github" && !DRY_RUN) ensureTriageLabel(project.tracker.triage);
  run.update({ stage: "running" });
  Object.assign(summary, { due: true, printed: false });
  // The one writer of host git, and the `.git` fingerprint whose base it moves with its own writes.
  const host = createHostGit(project, gitFingerprint(project));
  exitFingerprint = host.expected;
  // The `.git` check after a ticket's pipeline that failed, by ticket: its attempt's result carries
  // it to the scheduler as the cause that stops the run (schedule.ts), which no one else may add.
  const tampered = new Map<string, unknown>();
  // How a cause reads in the skipped tickets' notes and the closing summary.
  const stopWords = (c: StopCause): string => causeWords(c, ref);
  // What a stopped run throws: a safety stop's own error, which names what moved.
  const stopError = (c: StopCause) => ("error" in c ? c.error : new OperatorError(stopWords(c)));

  // Which gate is running, or that the run waits for a machine-wide slot, and
  // the output as it arrives - a gate run is minutes of nothing otherwise.
  // A landing's gate takes a freed gates slot before this run's ticket gates: the one landing worker sets the run's end.
  // `from`: a red gate's re-run, which starts at that gate (`gatesIn`'s own).
  // `rerunOnRed`: a ticket gate's red gate is run again once inside the same gates slot (`gatesIn`'s own).
  // A ticket's move of its sandbox slot to an uncounted lock (`createGateSeat`), by ticket: told by a ticket gate's wait for a gates slot.
  const gateWaits = new Map<string, () => void>();
  // Told as a ticket gate's gates slot is granted: the scheduler's `at.gateSlot`, which takes the ticket out of the gates limit's count.
  const gateSlots = new Map<string, () => void>();
  const runGates = async (sandbox: Parameters<typeof gatesIn>[1], id: string, what?: string, priority = false, from?: string, rerunOnRed = false, thirdOnDisjoint = false, claim?: SlotClaim, slotHook?: () => Promise<boolean>) => {
    const rerunNote = (name: string) => `# run again from ${name}: the first red gate's re-run, before ${priority ? "the landing is called red" : "any repair pass"}\n`;
    markLog(gatesLog(project, id), runId, priority ? "landing gates on the merged tree" : "ticket gates");
    // Said under the header: the section starts past the first gate, which a reader of the log would otherwise take for a lost line.
    if (from !== undefined) appendFileSync(gatesLog(project, id), rerunNote(from));
    let gateStarted = false;
    const gated = await gatesIn(project, sandbox, gatesLabel(project, ref, id, what), false, {
      wait: () => {
        // The heartbeat says a wait as a wait; the gate time is counted from the first gate (below).
        const step = active.get(id) ?? landing.get(id);
        if (step) step.phase = "gates: waiting for a gates slot";
        run.ticket(id, { note: "waiting for a gates slot" });
        // A ticket's gates only: a landing's, the base's and the verify's sandbox is a slot the run's end waits on.
        if (!priority) gateWaits.get(id)?.();
      },
      // A ticket's gates only (as `wait`): the slot is granted, before the first gate.
      // `slotHook`'s answer (the pipeline's re-check of the branch) is the gate run's: false stops it before the first gate.
      onSlot: () => {
        if (!priority) gateSlots.get(id)?.();
        return slotHook?.();
      },
      // A ticket's green run, still inside its gates slot (`GateProgress.green`): the run's landing claim is taken before the slot frees,
      // so it goes to the landing and not to the next ticket's gate. `landingPorts` is made below, before any gate runs.
      green: () => landingPorts.claim?.greenGate(id),
      // Held for the machine's CPU pressure before the pass asks for a slot (`LOAD_PAUSE`): the same words in the heartbeat and the
      // ticket's note, and a ticket's own sandbox slot and worker are freed as a wait for a gates slot frees them. The base's and
      // the verify's have no ticket; the hold's own line names them.
      loadWait: () => {
        const step = active.get(id) ?? landing.get(id);
        if (step) step.phase = "gates: waiting: machine load";
        run.ticket(id, { note: "waiting: machine load" });
        if (!priority) gateWaits.get(id)?.();
      },
      gate: (i, name) => {
        // The step's `since` is set before the wait for a gates slot: the gate time starts at the first gate.
        const step = active.get(id) ?? landing.get(id);
        if (step) {
          step.phase = "gates";
          if (i === 0) step.since = Date.now();
          // A re-run starts past the first gate: its gate time starts at the first one it runs.
          else if (from !== undefined && !gateStarted) step.since = Date.now();
        }
        gateStarted = true;
        run.ticket(id, { note: `${i + 1}/${project.gates.length} ${name}` });
      },
      // The re-run inside the slot gets the section header and note a separate run would have had.
      again: (name) => {
        markLog(gatesLog(project, id), runId, priority ? "landing gates on the merged tree" : "ticket gates");
        appendFileSync(gatesLog(project, id), rerunNote(name));
      },
      log: gatesLog(project, id),
      // A ticket's gates, in its own sandbox: the gate share while they hold the slot (a landing's sandbox has it already).
      ...(!priority && ticketCpus !== undefined && gateCpus !== undefined ? { cpus: { gate: gateCpus, ticket: ticketCpus } } : {}),
    }, priority, from, rerunOnRed, thirdOnDisjoint, claim);
    // A ticket's gates only (the landing's own red is judged against these): the first run's failures and a re-run's alike.
    // Not a requeued ticket's: its gates run on a tree the base was merged into, so a test a landed ticket broke
    // there would read as the branch's own, and a second red at landing would name no ticket.
    if (!priority && !ledger.requeuedAs.has(id)) rememberFailed(failedBefore, id, gated);
    for (const path of gated.rewrote ?? []) {
      if (gateRewrites.has(path)) continue;
      gateRewrites.add(path);
      console.log(rewroteLine(path));
      run.update({ gateRewrites: [...gateRewrites] });
    }
    return gated;
  };

  // The run's waits for a sandbox slot. One held back by the run's share or by the slot kept for landing, not only
  // by a full pool, is the run record's `waitsFor` (and `waitsForShare`, for an older view), which the status
  // view's next-to-start rows say.
  let slotWaitsFor: "share" | "landing" | undefined;
  const slotWaits = createSlotWaits((held, waitsFor) => {
    try {
      run.update({ waitsForShare: held || undefined, waitsFor });
    } catch {
      /* the record's note only: a throw here would end the wait it describes */
    }
    slotWaitsFor = held ? waitsFor : undefined;
  });
  sandboxWaitedMs = () => slotWaits.waitedMs;
  // A run is silent for as long as its agents are, which for a review can be
  // half an hour. One line every five minutes says it is alive and where, and says when the run
  // has waited for a sandbox slot longer than a typical issue takes: a stall nobody sees otherwise.
  // Sandcastle prints a `tail -f` line for every pass; a ticket keeps its first. Put back where the heartbeat stops.
  const consoleLog = console.log;
  const tailFilter = createTailFilter();
  console.log = (...args: unknown[]) => {
    if (tailFilter(format(...args))) consoleLog(...args);
  };
  const heartbeat = setInterval(() => {
    const line = heartbeatLine({
      now: Date.now(),
      clock: new Date().toTimeString().slice(0, 5),
      working: [...active].map(([n, a]) => ({ ref: ref(n), phase: a.phase, since: a.since })),
      // A landing that has not reported a step yet is merging: an entry with no step read as stuck.
      landing: [...landing].map(([n, l]) => ({ ref: ref(n), phase: l.phase ?? "merging", since: l.since })),
      resolving: [...resolving].map(([n, w]) => ({ ref: ref(n), since: w.since, for: w.for.map(ref) })),
      queued: [...queuedToLand].map(([n, since]) => ({ ref: ref(n), since })),
      slotWait: slotWaits.since,
      ...(slotWaitsFor ? { waitsFor: slotWaitsFor } : {}),
      typicalMs: typicalIssueMs(typicalTimes(project, [...took].map(([id, ms]) => ms - (waited.get(id) ?? 0)))),
    });
    if (line) console.log(line);
  }, 5 * 60_000);
  heartbeat.unref();

  // The ticket can change during a long run: closed by hand, taken out of the
  // queue (its label, or its status in a ticket file), or sent to a human.
  // Asked before a pipeline starts, so nobody's allowance goes on work already
  // called off, and again before landing, so none of it merges. A `TICKETS=`
  // ticket that never carried the label started with no status, so its status
  // is not checked.
  const withdrawal = async (id: string): Promise<{ held: boolean; reason: string } | undefined> => {
    const now = await readTicketState(tracker, id);
    const startedAs = candidates.find((i) => i.id === id)?.status;
    if (now.held) return { held: true, reason: "marked for a human during the run" };
    if (!now.open) return { held: false, reason: "ticket closed during the run" };
    if (startedAs === undefined || now.status === startedAs) return undefined;
    return { held: false, reason: now.status === undefined ? "taken out of the queue during the run" : `status changed from ${startedAs} to ${now.status} during the run` };
  };

  // -------------------------------------------------------------------------
  // Phase 1 + 2: implement, review, gate - one pipeline per issue
  // -------------------------------------------------------------------------

  // With a tracker whose agents cannot write to it (ticket files), an agent
  // ends with <report>...</report>, or <blocked>...</blocked> to hand the
  // ticket to a human; the orchestrator posts them, one at a time, after
  // landing, on the landing worker (concurrent commits to the base branch would race on its index).
  const reports = new Map<string, string>();
  // The hold notes, an agent's <blocked> or the kit's own hold: the ledger says the ticket is held, and gives it no second comment.
  const notes: Note[] = [];
  // Out-of-scope problems the agents named in their reports' `followups`: in the run record as they arrive, filed after the notes below
  // or, when the run stops before then, by the stop. A title filed by an earlier turn of this run is not listed again.
  // And what earlier runs filed from the tickets this turn runs, from the history: a repeat of one is a comment on its issue.
  const followUps = createFollowUpBook(run, {
    tracker,
    dryRun: DRY_RUN,
    triage: project.tracker.triage,
    write: (fn) => host.write(fn, trackerMade(project.root)),
    seen: filedThisRun,
    places: placesThisRun,
    byTest: testIssuesThisRun,
    exists: onBase(project.root, project.baseBranch),
    named: namedOnBase(project.root, project.baseBranch),
    earlier: filedBefore(project.root, new Set(candidates.map((c) => c.id)), (id) => tracker.isClosed(id)),
  });

  // Each ticket's red landing gate, for its requeue (`ctx.reds`).
  const reds = new Map<string, RedLanding>();
  // The test ids each ticket's own gates failed in this run: a red landing gate that fails only these is not a landed ticket's doing (`ctx.failedBefore`).
  const failedBefore = new Map<string, Set<string>>();

  const gateNames = project.gates.map((g) => g.name).join(", ");

  const slotWanted = { n: 0 };
  const landed = new Map<string, { files: string[]; commit: string; clean?: true }>();
  // Each ticket's landing time, elapsed (its wait for a gates slot included), for the closing summary's per-ticket line.
  const landingMs = new Map<string, number>();
  // Each landing's gate times, the record a red verify of the tree it gated is judged by (`likelyLoad`).
  const landingGateMs = new Map<string, Record<string, number>>();
  const ctx: LandContext = {
    project,
    tracker,
    base,
    gateNames,
    reports,
    run,
    dryRun: DRY_RUN,
    opener: sandboxOpener(gateProject, image, planFile, host.exclusive),
    greenBase: (commit, by, kind) => noteGreenCommit(gateProject, image, planFile, commit, by, kind),
    runId,
    withdrawal,
    host,
    // Named apart: a green ticket's wait read as if its branch gates had started again.
    gate: async (box, id, how, claim) => {
      const result = await timedLandingGate(timings, { run: runId, project: project.name, issue: id, carried: carriedAtStart.has(id), unreviewed: unreviewedAtStart.has(id) }, () => runGates(box, id, "landing gate", true, how?.from, how?.rerunOnRed, false, claim));
      const times = gateMs(result);
      if (times) landingGateMs.set(id, times);
      const flaked = landingFlaked(result, run.tickets()[id]?.flaked);
      if (flaked) run.ticket(id, { flaked });
      return result;
    },
    landed,
    slotWanted,
    // The heartbeat says the wait as a wait; the landing's time counts from the slot, as a gates step's from its first gate.
    slotWait: (issue, state) => {
      const step = landing.get(issue);
      if (!step) return;
      if (state === "waiting") step.phase = "waiting for a sandbox slot";
      else {
        delete step.phase;
        step.since = Date.now();
      }
    },
    reds,
    failedBefore,
    timed: (id, took, landed) => {
      // A ticket's landings add up (a requeue lands again); the summary line shows them only for a ticket that merged.
      landingMs.set(id, (landingMs.get(id) ?? 0) + took.elapsed);
      writeLandingLine(timings, { run: runId, project: project.name, issue: id, carried: carriedAtStart.has(id), unreviewed: unreviewedAtStart.has(id) }, took, { ok: didMerge(landed), kind: landed.kind });
    },
  };

  // A crash carries its ticket: the per-ticket line of a rejected pipeline would otherwise name none, nor its tokens.
  const results: (PromiseSettledResult<Outcome> & { issue?: string })[] = [];
  const uncommittedWork = (o: Outcome) => keptFor(o, keptWorktrees);
  // A requeued ticket's second pipeline replaces its first in the per-issue lines.
  const dropFirstResult = (id: string) => {
    const earlier = results.findIndex((r) => r.status === "fulfilled" && r.value.issue === id);
    if (earlier >= 0) results.splice(earlier, 1);
  };
  // What will hold a green branch for a person at landing. Said as its pipeline ends: before, a
  // human merge was news only at the end of the run. Read at the gated commit, as the landing reads it; a reader
  // that failed is named, not thrown into `bookkeep`, where the ready line was lost with it.
  const heldAtLanding = (o: Outcome): string[] => {
    if (o.status !== "green") return [];
    const tip = o.head ?? o.branch;
    const held = [...heldWords(protectedChanges(project, tip)), ...heldWords(largeFiles(project, tip))];
    if (o.unreviewed) held.push("repair not reviewed");
    return held;
  };
  // What the view and the records say about a finished pipeline. A throw here
  // (a git call, a full disk) would escape to the scheduler and cost the ticket
  // its ending: every green branch left unlanded for want of a status line.
  const bookkeep = (id: string, fn: () => void) => {
    try {
      fn();
    } catch (error) {
      console.log(`${ref(id)}: could not record its state (${String(error).split("\n")[0].slice(0, 160)}); its outcome stands.`);
    }
  };
  // What each ending is described with beyond itself: the agents' report, a kept worktree, a hold note.
  const context = (id: string): Context => {
    const kept = keptWorktrees.find((k) => k.issue === id);
    const hold = notes.some((n) => n.issue === id && n.kind === "hold");
    return { base, gateNames, report: reports.get(id), dryRun: DRY_RUN, ...(kept && { kept: keptPath(project.root, kept.path) }), ...(hold && { hold: "note" as const }) };
  };
  // Every ending and requeue the scheduler tells, recorded in the ledger's words: the state, the outcome and the view's word.
  const ledger = createLedger({ run, outcomes: outcomesFile(project, runId), view, retried: (id) => run.retried().has(id), context, bookkeep, dropFirst: dropFirstResult, ref, say: (line) => console.log(line) });
  // The line a requeued ticket's second attempt's setup carries.
  const { requeuedAs } = ledger;
  const baseRed: string[] = [];
  // Who is repairing which failure: the scheduler's endings (`tell`) tell a waiting ticket whether the fix landed.
  // A landing left waiting for a sandbox slot may be waiting for the very slots the waiters hold (the run's
  // share shrank, a cap): they stop waiting and repair, so no wait outlasts the landing it waits for.
  // Each ticket's seat while its attempt runs (`createGateSeat`), for the fix board's `stuck`.
  const seats = new Map<string, ReturnType<typeof createGateSeat>>();
  const fixes = createFixBoard(() => slotWanted.n > 0, undefined, (id) => ctx.landed.get(id)?.commit, fixWaitStuck(seats));
  const pipeline = createPipeline({
    project,
    tracker,
    runId,
    turnOfHead: (headRun) => (turn ? turnOfHead(project.root, { startedAt: run.startedAt, pid: process.pid, orchestrator: project.name, settings: { turn: turn.turn } }, headRun) : undefined),
    dryRun: DRY_RUN,
    repair: settings.repair,
    testRedGate: TEST_RED_GATE,
    prompts,
    overrides,
    // A setup step that failed throws `SetupFailed` inside the open, so the open's clean-up removes what it made: the attempt
    // is lost, and the scheduler sends the ticket back once (src/schedule.ts).
    open: (branch) => openOrAbandon(project, branch, () => createSandbox({ branch, baseBranch: base, ...sandboxConfig(project, image, planFile, "ticket") }).then((s) => assertSetup(s, project.setup, branch)), host.exclusive),
    gate: (box, id, rerunOnRed, onSlot) => runGates(box, id, undefined, false, undefined, rerunOnRed, rerunOnRed, undefined, onSlot),
    regate: (box, id, from) => runGates(box, id, undefined, false, from),
    baseGate: (id) =>
      timedGate(BASE_RED, timings, { run: runId, project: project.name, issue: id, carried: carriedAtStart.has(id), unreviewed: unreviewedAtStart.has(id) }, () =>
        gateBase(gateProject, image, planFile, "base-red", false, runId, false, true, (when) => host.check(when), undefined, host.exclusive),
      ).then((r) => {
        // The wait for the gates slot is inside the ticket's time but not its usual time, as a gates step's is.
        if (r.waitMs || r.loadHeldMs) waited.set(id, (waited.get(id) ?? 0) + (r.waitMs ?? 0) + (r.loadHeldMs ?? 0));
        return r;
      }),
    baseRecordedGreen: () => baseRecordedGreen(gateProject, image, planFile),
    baseWentRed: (tests) => {
      baseRed.push(...tests);
      run.update({ baseRed: [...baseRed] });
    },
    timed,
    run,
    view,
    host,
    requeuedAs,
    results,
    reds,
    landed: ctx.landed,
    fixes,
    reports,
    notes,
    followUps,
    tickets: candidates,
    reportTimings,
    took,
    waited,
    ...(usagePause
      ? {
          crossReviewSkip: () => {
            const spent = usagePause.crossReviewSpent();
            return spent && crossReviewSkippedWords(spent);
          },
          limitPause: () => {
            try {
              // The pass's last readings are in its log already: the newest of them says which window ran out, not the one up to 15 s old.
              usageWatch?.poll(true);
              // Claude's only: a pass that hit its limit is never the cross-review (it is skipped, above), and Codex's windows never pause the run.
              return usagePause.limit([...planUsage], "claude");
            } catch {
              // A pause that cannot be written leaves the limit to stop the run, as it does without the setting.
              return false;
            }
          },
        }
      : {}),
    keptWorktrees,
    tampered,
  });

  // A sandbox slot of the machine pool, for a worker's next ticket (the schedule's `slot`) or a ticket's own after a
  // pause. A landing that waits for a slot goes first (`slotTurn`). `giveUp` ends a wait that is no longer wanted.
  // `keep`: beside another run, while a landing is near, the tickets never take the pool's last free slot, which is any run's landing's, as
  // `pipelineWorkers` leaves one of the machine's for a run alone. A dry run lands nothing, but keeps off that slot too:
  // it is the pool's, so a dry run's ticket taking it held a real run's landing back.
  const sandboxSlot = async (label: string, giveUp: () => boolean): Promise<SlotLease | undefined> => {
    await slotTurn(slotWanted);
    const wait = slotWaits.begin();
    try {
      return await leaseSlot("sandboxes", `${project.name} ${label}`, wait.onWait, undefined, giveUp, false, true);
    } finally {
      wait.end();
    }
  };
  // One attempt of a ticket (schedule.ts runs it), in the sandbox slot its worker leased (`slot`): the usage check and
  // the tracker's word before it, then its pipeline.
  const attempt = async (issue: Issue, { last, juncture, paused, gates, gateWait, gateSlot, retake, resolveWaitMs, slot }: { last(): boolean; juncture(phase: string, park?: Park): Promise<void>; paused(): boolean; gates(): void; gateWait(): boolean; gateSlot(): void; retake(): Promise<{ slot?: SlotLease } | undefined>; resolveWaitMs?: number; slot?: SlotLease }): Promise<Attempted<Outcome, Outcome>> => {
    // The ticket's sandbox slot, which it gives back while it waits out a pause and takes again on the resume.
    // A wait for one ends when the run is paused (false): the ticket then waits at its start for the resume.
    let lease: SlotLease | undefined = slot;
    // While it only waits for a gates slot the ticket's sandbox sits on an uncounted lock and its worker is free (`createGateSeat`);
    // a slot it takes again then goes through the scheduler's `retake`, as a worker's does.
    const seat = createGateSeat({ gateWait, retake, uncount: (l) => uncountSlot(l, `${project.name} ${ref(issue.id)} gates`), room: () => uncountRoom() });
    seats.set(issue.id, seat);
    const take = async () => {
      if (seat.off) {
        const retaken = await seat.retake();
        if (!retaken) return false;
        lease = retaken.slot;
        return true;
      }
      lease = await sandboxSlot(ref(issue.id), paused);
      return lease !== undefined;
    };
    const give = () => {
      lease?.release();
      lease = undefined;
      seat.release();
    };
    // Right before an agent pass after the gates: a counted slot, asked again after a pause if the run is paused meanwhile.
    const counted = async () => {
      while (seat.off && !(await take())) await juncture("start", { suspend: async () => {}, resume: async () => {} });
    };
    // The first wait for a gates slot of a ticket gate (the heartbeat's wait callback): move the slot off the count.
    gateWaits.set(issue.id, () => {
      if (lease && seat.move(lease)) lease = undefined;
      // Already off with no lease to move (a wait after the gates slot was granted): the scheduler counts it as a waiter again.
      else seat.waitAgain();
    });
    // The gates slot is granted (`GateProgress.onSlot`): the ticket leaves the run's off-count places while its gates run.
    gateSlots.set(issue.id, gateSlot);
    // At its start the ticket gives the slot back for a pause and takes one only once it goes on (below).
    const start: Park = { suspend: async () => give(), resume: async () => {} };
    await pausing.waitOutPause(usagePause !== undefined, paused, (phase) => juncture(phase, start));
    const line = await usageStop(env, undefined, () => planUsage.find((u) => u.provider === "claude"));
    noteReading();
    if (line) return { kind: "not begun", why: { kind: "usage limit", line } };
    // A tracker that cannot be read is no reason to skip: the check before landing asks again.
    const called = await (async () => {
      try {
        return await withdrawal(issue.id);
      } catch {
        return undefined;
      }
    })();
    if (called) return { kind: "not begun", why: { kind: "withdrawn", reason: called.reason } };
    // At every pipeline's start and only there (landing asks `withdrawal` alone): an outsider's edit after the label.
    const outsider = await outsiderEdit(tracker, issue.id, turn?.runStart ?? Date.parse(runId));
    if (outsider?.kind === "unread") {
      console.log(`${ref(issue.id)}: ${outsider.why}.`);
      return { kind: "not begun", why: { kind: "unchecked", reason: outsider.why } };
    }
    const parkable = (park?: Park): Park => ({
      suspend: async () => {
        await park?.suspend();
        give();
      },
      resume: async () => {
        // Paused again while it waits for the slot: it parks again, as a ticket at its start does.
        while (!(await take())) await juncture("start", { suspend: async () => {}, resume: async () => {} });
        await park?.resume();
      },
    });
    const result = await (async () => {
      try {
        // Held for a person before it takes a slot or runs an agent: the pipeline's ending is the kit's own hold.
        if (outsider?.kind === "held") {
          console.log(`${ref(issue.id)}: ${outsider.why} - held for a human.`);
          notes.push({ issue: issue.id, kind: "hold", text: outsider.note });
          const branch = `agent/issue-${issue.id}`;
          // A fresh ticket has no branch yet: no commits to count.
          const commits = (() => {
            try {
              return ownCommits(base, branch, project.root);
            } catch {
              return 0;
            }
          })();
          return heldResolution(issue.id, branch, outsider.why, { commits, reviewCommits: 0, gates: [] });
        }
        // A pause gives the slot back and waits; the ticket then leases its own, in the time parked. Its worker's slot
        // was gone too when the run was paused as the attempt began.
        for (await juncture("start", start); !lease; await juncture("start", start)) await take();
        return await pipeline(issue, { juncture: (phase, park) => juncture(phase, parkable(park)), agent: counted, paused, gates, resolveWaitMs });
      } finally {
        give();
        gateWaits.delete(issue.id);
        gateSlots.delete(issue.id);
        seats.delete(issue.id);
      }
    })().then(
      (value) => ({ status: "fulfilled", value }) as const,
      (reason: unknown) => ({ status: "rejected", reason }) as const,
    );
    const check = tampered.has(issue.id) ? { error: tampered.get(issue.id) } : undefined;
    tampered.delete(issue.id);
    // Parked by a pause when the run stopped: not a crash. The schedule ends it as parked, its record still `paused`.
    if (result.status === "rejected" && result.reason instanceof StoppedWhileParked) {
      bookkeep(issue.id, () => view.finish(issue.id, "stopped", true));
      return attempted(issue.id, result, check);
    }
    // Its ending arrives complete: an agent's hand-back is read now, not patched in after the schedule.
    const ended = result.status === "fulfilled" ? { ...result, value: await handBack(result.value, tracker, { uncommitted: uncommittedWork(result.value) !== undefined, dryRun: DRY_RUN }) } : result;
    // A requeued ticket's second pipeline replaces its first in the per-issue lines.
    dropFirstResult(issue.id);
    results.push(ended.status === "rejected" ? { ...ended, issue: issue.id } : ended);
    // The state it ends on is the ledger's, as the scheduler tells the ending; written here are the
    // facts of the pipeline, and a green branch's wait for landing.
    if (ended.status === "fulfilled") {
      const value = ended.value;
      const report = attempted(issue.id, ended, check);
      bookkeep(issue.id, () => {
        run.ticket(issue.id, {
          commits: value.commits,
          minutes: Math.round((took.get(issue.id) ?? 0) / 60_000),
          ...count.fields(issue.id),
          ...(value.failing?.length ? { failing: value.failing } : {}),
          ...(value.flaked?.length ? { flaked: value.flaked } : {}),
          ...(value.outside?.tests.length ? { flaky: value.outside.tests } : {}),
          ...(value.ungated ? { ungated: value.ungated } : {}),
          ...(value.gap ? { gap: value.gap } : {}),
          ...(value.crossSkipped ? { crossSkipped: value.crossSkipped } : {}),
          ...(value.changelog?.length ? { changelog: value.changelog } : {}),
          ...(value.changelogDropped ? { changelogDropped: value.changelogDropped } : {}),
          ...(value.changelogNone ? { changelogNone: true } : {}),
          ...(value.changelogDroppedWhy?.length ? { changelogDroppedWhy: value.changelogDroppedWhy } : {}),
          ...(value.unmet ? { unmet: value.unmet } : {}),
        });
        run.update({ typical: typicalTimes(project, [...took].map(([id, ms]) => ms - (waited.get(id) ?? 0)), slots) });
        // With nothing left to start, the pane closes: five panes each
        // frozen on a finished agent's summary read as five stuck sandboxes.
        // A stopped run starts nothing, whatever is still queued or parked.
        const word = report.kind === "stopped" ? "stopped" : uncommittedWork(value) ? "uncommitted" : finishWord(value);
        view.finish(issue.id, word, check !== undefined || last());
      });
      // Its outcome now, not only at its landing: a branch waiting for landing had none for this run.
      if (report.kind === "green") {
        queuedToLand.set(issue.id, Date.now());
        bookkeep(issue.id, () => ledger.ready(issue.id, value, heldAtLanding(value)));
      }
      // To the landing worker as it ends, not when the slowest pipeline does.
      return report;
    }
    let limited: { resets?: string } | undefined;
    bookkeep(issue.id, () => {
      // Kept open even at the end of the queue: a crash is for a human to read.
      view.finish(issue.id, "crashed");
      limited = planLimit(project.root, issue.id);
    });
    // A pipeline that crashed on its own keeps its own error; a failed check after it stops the run all the same.
    return attempted(issue.id, ended, check, limited);
  };

  const pausing = createPauseHandling({
    record: (paused) => run.update({ paused }),
    pausedFor: (ms) => {
      pausedMs = ms;
      run.update({ pausedMs });
    },
    say: (line) => console.log(line),
    ref,
    releaseAwake,
    holdAwake,
    refresh: () => view.refresh(),
  });
  // The landing worker's ports, with each landing in flight on the heartbeat's list.
  const landingPorts = landingWork(ctx);
  const landings: typeof landingPorts = {
    ...landingPorts,
    land: async (o, behind) => {
      queuedToLand.delete(o.issue);
      landing.set(o.issue, { since: Date.now() });
      try {
        return await landingPorts.land(o, behind);
      } finally {
        landing.delete(o.issue);
      }
    },
  };
  const tell = (c: Change<Outcome, Outcome, Blocker>) => {
    fixes.told(c);
    // Its wait is over and it queues for a free slot: the heartbeat names no ticket that has landed, as the record's note does not.
    if (c.kind === "resolve queued" && resolving.has(c.id)) resolving.set(c.id, { since: resolving.get(c.id)!.since, for: [] });
    switch (c.kind) {
      case "landing":
        // Only the run line: the next landing writes it again.
        run.update({ stage: `landing ${c.at}/${c.of}` });
        return;
      case "setup problem":
        // Said as it holds: the tickets in flight go on printing, and each would read as a run that still starts more.
        run.update({ setupProblem: c.line });
        console.log(`\nSTOPPED starting tickets: ${causeWords({ kind: "setup problem", line: c.line }, ref)}. Tickets already running finish.`);
        return view.refresh();
      case "requeued":
        // Written before the ticket is queued again, with the line its second pipeline's setup carries.
        ledger.tell(c);
        return holds.tell(run, c);
      case "resolve waits":
        // The heartbeat's wait counts from the first telling; each telling keeps its list, which the heartbeat names.
        resolving.set(c.id, { since: resolving.get(c.id)?.since ?? Date.now(), for: c.for });
        return holds.tell(run, c);
      case "resolve queued":
        return holds.tell(run, c);
      case "resolve starts":
        resolving.delete(c.id);
        return holds.tell(run, c);
      case "ended":
        // A wait the run's stop cut short is told no "resolve starts".
        resolving.delete(c.id);
        queuedToLand.delete(c.id);
        // Its label refuses it, found as it would have started: that ticket only, never the run.
        if (c.ending.kind === "not begun" && c.ending.why.kind === "refused label") console.log(`  ${c.ending.why.reason}`);
        // How each ticket's part in the run ended: the ledger records it.
        return ledger.tell(c);
      case "stopped landing": {
        // Said as the stop first holds, not at the run's end: the run goes on printing `working` lines
        // for tickets in flight, and a person would read each as a run that still lands.
        const error = stopError(c.cause);
        run.update({ stopped: String((error as Error).message ?? error), stoppedWhat: guardWords(error).what });
        console.log(stoppedLine(c.cause, ref));
        return view.refresh();
      }
      case "demand":
        // Before the pipelines ask for their slots, so the share they are held to is worked out from it.
        setDemand(c.n);
        return poolValues();
      case "landing near":
        // The pool keeps its last free slot idle for a landing only while a live run says one is near.
        return setLandingNear(c.near);
      case "paused":
      case "resumed":
      case "pause stopped":
        return pausing.told(c);
      case "blocked":
        return bookkeep(c.id, () => run.ticket(c.id, { note: blockedNote(c.on, new Set(c.inFlight), new Set(c.landed), new Map(c.ended.map((id) => [id, ledger.endedAs(id)]))) }));
      case "unreleased":
        console.log(`${ref(c.id)}: could not start the tickets that wait for it (${errorLine(c.error)}); they wait for the next run.`);
        return;
      default:
        return holds.tell(run, c);
    }
  };

  // Files the follow-ups still unfiled and says what each became. Where the shared .git changed, `unsafe` says
  // why nothing is written to the tracker (a ticket file is a commit on that base): they stay in the record to file by hand.
  const fileTheFollowUps = async (unsafe?: string) => {
    const filed = await followUps.file(unsafe);
    // One line for the set, and the record says it once for the summary: the reason is the same for each.
    const withheld = unsafe !== undefined ? filed.filter((f) => !f.id && f.failed === unsafe) : [];
    if (withheld.length) {
      run.update({ followUpsWithheld: unsafe });
      console.log(`${withheld.length === 1 ? "1 follow-up was" : `${withheld.length} follow-ups were`} not filed: ${unsafe}. ${withheld.length === 1 ? "It is" : "They are"} listed in the summary to file by hand.`);
    }
    for (const f of filed) {
      if (withheld.includes(f)) continue;
      console.log(
        f.id
          ? `${ref(f.from)}: filed ${ref(f.id)} for triage - ${f.title}`
          : f.failed
            ? `${ref(f.from)}: could not file a follow-up (${f.failed}): ${f.title}`
            : `[dry run] would file for triage, from ${ref(f.from)}: ${f.title}`,
      );
    }
  };

  // The run stops: the summary still prints, headed by why - a stack trace was all a
  // stopped run left, and its report then said "Run finished". The agents' follow-ups are filed first, or
  // (`safety`: the shared .git changed) left in the record to file by hand, so the summary lists them either way.
  const stopLanding = async (error: unknown, safety: boolean): Promise<never> => {
    const why = String((error as Error).message ?? error);
    // A merge check that could not run before the stop is named in this summary too: the run's end never comes.
    const mergeUnchecked = mergeCheckGap();
    run.update({ stopped: why, paused: undefined, ...(mergeUnchecked && { mergeUnchecked }) });
    // The cause in a few words, for the summary's next step: only a guard stop has one.
    if (safety) run.update({ stoppedWhat: guardWords(error).what });
    if (safety) guardStopped = true;
    try {
      await fileTheFollowUps(safety ? `${guardWords(error).what}, so nothing more was written to the tracker` : undefined);
    } catch (e) {
      // Whatever went wrong here must not replace the reason the run stopped.
      console.log(`Could not file the agents' follow-ups: ${errorLine(e)}`);
    }
    console.log(`\n${await closingReport(project)}\n`);
    // The summary holds the stop's message: the CLI printing it again on exit made it twice.
    throw reportedError(error);
  };

  const { endings, stop } = await schedule
    .run({ workers, concurrency: CONCURRENCY, slot: (wanted) => sandboxSlot("next ticket", () => !wanted()), landingWaits: () => slotWanted.n > 0, gateWaiters: limit("gates"), attempt, ...landings, tell, pause: { read: () => (usagePause ? usagePause.source.read() : readPause(project.root, process.pid)) } })
    .catch(async (error: unknown) => {
      clearInterval(heartbeat);
      console.log = consoleLog;
      // A pause still open at the stop is closed first, so its time is in the summary the stop prints.
      await pausing.end();
      usageWatch?.stop();
      // A write the host git refused is a safety stop as it happens; a `.git` change the scheduler's own state
      // would have named is lost with its rejection, and the writer's check refuses such a write by itself.
      return stopLanding(error, host.failed !== undefined);
    });
  clearInterval(heartbeat);
  console.log = consoleLog;
  // A run whose last ticket landed while it was paused goes on to its verify and summary: not paused any more, and awake.
  await pausing.end();
  // The last reading is in the record before the closing summary reads it.
  usageWatch?.stop();
  // The cause the closing summary names: the most severe, a `.git` change before a limit.
  const headline = stop.headline;
  const stopLine = headline && stopWords(headline);
  // The tickets the pipelines took in, and the ones of them no attempt began for.
  const entered = [...endings.values()].filter((e) => e.kind !== "waiting" && !(e.kind === "not begun" && e.why.kind === "refused label"));
  const notStarted = entered.filter((e) => e.kind === "not begun").length;
  // The tickets the stop left unstarted, recorded in the run's last words.
  ledger.close(endings, stopLine);
  // A safety stop (a `.git` change, after a pipeline or under the landing worker, or a refused
  // write) landed nothing more: the run stops, headed by the most severe of them.
  if (stop.landsNothing && headline) await stopLanding(stopError(headline), true);

  // What landing decided, for the closing notification and the verify, from the ledger's entries.
  const { merged, regenerated, notLanded, needsHuman, withdrawn } = accountLanding(ledger.entries.values());

  // Whatever the agents said about a ticket that did not land (red gate,
  // conflict, nothing to change) would otherwise live only in an archived log.
  // The ledger has the words, and none for a ticket with a hold note: it gets that note.
  const comments = [...ledger.entries.values()].flatMap(({ id, said }) => (said.tracker?.kind === "comment" ? [{ issue: id, kind: "comment" as const, text: said.tracker.text }] : []));
  // Through the landing worker's writer: a ticket-file tracker commits each one on the base branch.
  for (const n of [...notes, ...comments]) {
    if (DRY_RUN) console.log(`[dry run] would ${n.kind === "hold" ? "hold for a human" : "comment on"} ${ref(n.issue)}: ${n.text.slice(0, 120)}`);
    else {
      try {
        await host.write(() => (n.kind === "hold" ? tracker.hold(n.issue, n.text) : tracker.comment(n.issue, n.text)), trackerMade(project.root));
      } catch (error) {
        console.log(`Could not update ${ref(n.issue)}: ${errorLine(error)}`);
      }
    }
  }
  // Through the same writer, after the run's own tickets: a ticket file is a commit on the base branch.
  await fileTheFollowUps();
  // A note refused by the writer's `.git` check: the verify would start a container and run git on the host.
  if (stop.landsNothing) await stopLanding(stopError(stop.headline!), true);

  // -------------------------------------------------------------------------
  // Phase 4: the gates on the merged base branch. Each branch was gated on its
  // own; together they can still be red.
  // -------------------------------------------------------------------------

  let verify: Gate[] | undefined;
  let verifySkipped: { commit: string; by?: string; kind: ProofKind } | undefined;
  let newDockerfiles: string[] = [];
  let verifyFailingTests: ReturnType<typeof verifyFailing> | undefined;
  let verifyTreeOf: string | undefined;
  let verifyCleanTreeOf: string | undefined;
  let verifyLoad = false;
  let verifyNotRun: string | undefined;
  const verifyDue = verifyPlan(gateProject, image, planFile, merged.length, regenerated);
  if (verifyDue.due) {
    // Verify is proof that the merged base is green in a clean gate-only sandbox: a landing merged in a sandbox, the base
    // check or an earlier verify may have gated exactly this tip, and the green-base record says so. A fast-forward's
    // ticket gates ran in the agent's own sandbox, so they are no proof, one ticket's included (it names no tip after a
    // failed note: then it runs).
    verifySkipped = verifyDue.skipped;
    let gated: { gates: Gate[]; failures: GateRun["failures"] } = { gates: [], failures: [] };
    // The skip is said once, in the closing summary.
    if (!verifySkipped) {
      // The scheduler told its last demand, 0: the verify's own sandbox is one slot.
      setDemand(1);
      // Red once is run again, the second result kept: a load flake beside other runs' suites is not a red base.
      try {
        gated = await timed("", "verify", () => rerunRedVerify((fresh) => verifyBase(gateProject, image, planFile, runId, (when) => host.check(when), host.exclusive, fresh), (line) => console.log(line))).finally(() => setDemand(0));
      } catch (error) {
        // A guard's refusal still stops the run. A sandbox that would not open (Sandcastle's worktree timeout behind a
        // hung fetch, a slow container start) left the merged base ungated: the summary must still print and say so,
        // where the error used to escape and end the run with a stack trace and no summary.
        if (error instanceof OperatorError && !(error instanceof SlowStartError)) throw error;
        verifyNotRun = errorLine(error);
        console.log(`verify could not run: ${verifyNotRun}`);
      }
    }
    verify = gated.gates;
    const verifyRed = verifyFailing(gated.failures);
    verifyFailingTests = verifyRed;
    newDockerfiles = changedDockerfiles(project, startTip, base);
    // A red verify on a tree a landing's own gates passed is red for its sandbox, not for the tickets meeting.
    if (verify.some((g) => !g.pass)) {
      const same = landingOfTree(project.root, `refs/heads/${base}`, landed, project.tracker.kind === "files" ? project.tracker.dir : undefined);
      // A tree a landing sandbox gated was green in a clean sandbox already: no sandbox difference, a flaky test.
      if (same && landed.get(same)?.clean) verifyCleanTreeOf = ref(same);
      else if (same) verifyTreeOf = ref(same);
      // Timeouts alone, or a gate far slower than it was: the run was loaded, whatever tree it gated. Judged against the
      // gates of the landing that gated this tree, else the run's base gates.
      const timingsText = () => {
        try {
          return readFileSync(timings, "utf8");
        } catch {
          return "";
        }
      };
      // With no base gates this turn, each gate's typical time from earlier runs' green base gates and verifies stands in.
      verifyLoad = likelyLoad(gated.failures, gated.gates, { ...(baseGateMs ?? typicalGateMs(timingsText(), project)), ...(same && landed.get(same)?.clean ? landingGateMs.get(same) : undefined) });
    }
    // A red merged base said "do not push" with nothing to read: its full output is in the verify log (`verifyBase`
    // streamed it as the gates ran). A skipped verify ran nothing: a log an earlier run left would read as this one's.
    if (verifySkipped) rmSync(join(project.root, VERIFY_LOG), { force: true });
    if (gated.failures.length) {
      // The last lines are often an assertion dump and the package manager's exit: the failing tests' names come first.
      if (verifyRed.tests.length) console.log(`\n--- verify failing tests: ${verifyRed.tests.join(", ")}${verifyRed.more ? ", and more" : ""}`);
      for (const f of gated.failures) console.log(`\n--- verify ${f.name} (${exitWords(f)}), last lines:\n${f.output.split("\n").slice(-15).join("\n")}`);
      console.log(`Full output: ${VERIFY_LOG}`);
    }
  }
  const mergeUnchecked = mergeCheckGap();
  run.update({ stage: "report", ...(mergeUnchecked && { mergeUnchecked }) });

  // -------------------------------------------------------------------------
  // Report
  // -------------------------------------------------------------------------

  // The detail, one line per issue, for an engineer. The closing summary
  // after it says what to do next (report.ts). The word is each ticket's final
  // state: "shipped" once sat on every branch, held ones included.
  console.log("\n--- per ticket ---");
  const final = run.tickets();
  const tokenCost = (id: string) => {
    const note = count.noteOf(id);
    return spent.has(id) || note ? `  tokens ${spent.has(id) ? tokenLine(spent.get(id)!) : "unknown"}${note ? ` (${tokensNoteWords(note)})` : ""}` : "";
  };
  for (const r of results) {
    if (r.status === "rejected") {
      const cost = r.issue ? tokenCost(r.issue) : "";
      console.log(`  ${r.issue ? `${ref(r.issue)} ` : ""}CRASHED  ${String(r.reason).split("\n")[0].slice(0, 200)}${cost}`);
      continue;
    }
    const o = r.value;
    const state = final[o.issue]?.state === "red" ? "gate red" : (final[o.issue]?.state ?? o.status);
    const repaired = repairWords(o);
    const time = ticketTime(took.get(o.issue), waited.get(o.issue), final[o.issue]?.state === "merged" ? landingMs.get(o.issue) : undefined);
    const cost = tokenCost(o.issue);
    console.log(`  ${ref(o.issue)} ${state.padEnd(10)} commits=${o.commits} (review=${o.reviewCommits})${repaired} ${gateLine(o.gates)}${time}  ${o.branch}${cost}`);
  }
  const total = [...spent.values()].reduce(addTokens, NO_TOKENS);
  const totalNote = count.runNote();
  if (spent.size || totalNote) console.log(`  all agents: tokens ${spent.size ? tokenLine(total) : "unknown"}${totalNote ? ` (${tokensNoteWords(totalNote)})` : ""} (per phase in .sandcastle/logs/timings.jsonl)`);
  console.log("  logs: .sandcastle/logs/agent-issue-<id>-*.log (a merged branch's logs move to logs/archive/ at the next run or `sandcastle clean`)");
  if (stopLine) console.log(`\nSTOPPED EARLY: ${stopLine}; ${notStarted} queued ticket(s) were not started.`);
  let dryRunCheck: string | undefined;
  if (before) {
    const after = tracker.snapshot([...before.keys()].filter((k) => k !== LATEST_ISSUE));
    const changed = [...before].filter(([n, was]) => after.get(n) !== was);
    dryRunCheck = changed.length
      ? `DRY RUN BREACHED: ${changed.map(([n, was]) => `${ref(n)} ${was} -> ${after.get(n)}`).join("; ")} - an agent wrote to the tracker.`
      : `dry run held: ${[...before.keys()].filter((k) => k !== LATEST_ISSUE).length} ticket(s) unchanged in the tracker.`;
  }
  run.update({
    verify: verifyNotRun ? { green: false, line: "not run", image, notRun: verifyNotRun } : verify ? { green: verify.every((g) => g.pass), line: gateLine(verify), image, ...(verifyFailingTests?.tests.length ? { failing: verifyFailingTests.tests, ...(verifyFailingTests.more ? { failingMore: true } : {}) } : {}), ...(verifySkipped ? { skipped: verifySkipped } : {}), ...(verifyTreeOf ? { gatedTree: verifyTreeOf } : {}), ...(verifyCleanTreeOf ? { cleanTree: verifyCleanTreeOf } : {}), ...(verifyLoad ? { likelyLoad: true } : {}), ...(newDockerfiles.length ? { dockerfiles: newDockerfiles } : {}) } : null,
    keptWorktrees,
    ...(gateRewrites.size ? { gateRewrites: [...gateRewrites] } : {}),
    dryRunCheck,
  });
  console.log(`\n${await closingReport(project, turn && { level: turn.settings.autonomy, turn: turn.turn })}\n`);
  view.close(
    `merged ${merged.length}` +
      (notLanded ? `, not landed ${notLanded}` : "") +
      (needsHuman ? `, needs a human ${needsHuman}` : "") +
      (withdrawn ? `, withdrawn ${withdrawn}` : "") +
      ` of ${entered.length}`,
  );
  return true;
};
