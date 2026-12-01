// Autonomy levels: how many turns (runs) one `sandcastle run` may make, which tickets a
// further turn would take, and the level-1 question. The loop itself is in cli.ts.
import { createInterface } from "node:readline/promises";
import { UNCHECKED_NOTE, type OutcomeEntry, type RunRecord } from "../mod/hooks/run-record.ts";
import { CheckoutRefusal, OperatorError } from "./errors.ts";
import type { Facts } from "./report.ts";
// From figures.ts, not run.ts: the status view imports this module, and must not load the run's modules.
import { hhmm, spanOf, tokenBrief } from "./figures.ts";
import type { Ticket, Tracker } from "./tracker.ts";

/** `drain`: turns until the queue is drained or a stop condition holds, never more than DRAIN_CAP. */
export type Level = 0 | 1 | 2 | 3 | "drain";

/** The backstop for `drain`: a queue that still has work after this many turns needs a person. */
export const DRAIN_CAP = 20;

const parse = (value: string): Level | undefined => (/^[0-3]$/.test(value) ? (Number(value) as Level) : value === "drain" ? "drain" : undefined);

/** 0 (default: one turn, no question), 1 (ask after every turn), 2 or 3 (the most turns), `drain` (until drained). `env` wins over `config`. */
export const autonomyLevel = (env: string | undefined, config: unknown): Level => {
  const fromEnv = env?.trim();
  if (fromEnv) {
    const level = parse(fromEnv);
    if (level === undefined) throw new OperatorError(`AUTONOMY_LEVEL=${fromEnv} - expected 0, 1, 2, 3 or drain.`);
    return level;
  }
  if (config === undefined) return 0;
  const level = typeof config === "number" || config === "drain" ? parse(String(config)) : undefined;
  if (level === undefined) throw new OperatorError(`autonomy: ${String(config)} in .sandcastle/config.ts - expected 0, 1, 2, 3 or "drain".`);
  return level;
};

/** `partial`: merged tickets with a criterion left undone, still queued, whose remainder an agent can do. */
/** `unlanded`: green branches whose landing did not happen (a sandbox that would not open, a branch that moved); the next turn lands the recorded head. */
export type Rerun = { conflicted: string[]; unblocked: string[]; partial?: string[]; unlanded?: string[]; unchecked?: string[] };

/** The note of a ticket whose outsider-edit read failed (#893); it lives in the run record's module, which the views read, and is re-exported here. */
export { UNCHECKED_NOTE };

/**
 * What `saidOf` (src/burndown.ts) puts in front of the note of a report's `unmet` items when one has `who: "person"`: the agent's explicit
 * word that the remainder needs a person, which survives into the run record's `unmet` for the report and
 * the status view to read. It reads naturally where the note is printed, and holds the word "person".
 */
export const PERSON_MARK = "needs a person: ";

/**
 * Whether an `unmet` note says the remainder is a person's to do or decide ("is the maintainer's decision",
 * "needs a deploy", "access I don't have", a file "agents may not edit"): another run would spend an agent on
 * work only a person can do, so the ticket is not re-runnable. The agent's explicit marker (`PERSON_MARK`)
 * counts first; the words are the fallback for a note written without it. Read from the agent's own words, so it
 * errs towards a person looking: a false hit costs one manual `sandcastle run`, a miss costs an agent run
 * that comes back with the same question. The status view calls this function for its "needs a person" note, so a change here changes it too.
 */
export const needsDecision = (unmet: string): boolean =>
  unmet.includes(PERSON_MARK) ||
  /\b(decisions?|decides?|decided|maintainers?|humans?|person|people|up to (you|them)|sign[- ]?off|not allowed|access I (don['’]t|do not) have|can(not|['’]t)[^.;]*from (here|this sandbox)|needs? (a |an |the )?(deploy[a-z]*|production|dashboard|login|pushed (PR|pull request))|agents? may not (edit|touch|change|modify))\b/i.test(unmet);

/**
 * The exit code a run's last turn earns on its own: 1 when the merged base was re-gated and is red, whatever the
 * autonomy level, else undefined (the process's code stays as it is). The summary says "do not push", and
 * `sandcastle wait` hands the code to a harness that reads only that.
 */
export const redBaseExit = (facts: Pick<Facts, "verify"> | undefined): 1 | undefined => (facts?.verify?.green === false ? 1 : undefined);

/**
 * Whether the turn's verify was red and judged likely load: the drain goes on past it, and the turn that follows runs its
 * base gates uncached before any agent starts, so a base that is really red stops the drain there.
 */
export const mustGateBase = (facts: Pick<Facts, "verify"> | undefined): boolean => facts?.verify?.green === false && facts.verify.likelyLoad === true && !facts.verify.notRun;

/** Why no further turn should follow a turn, or undefined when one may: the cause `drain` prints. */
export const noRerunCause = (facts: Facts): string | undefined => {
  if (facts.dryRun) return "the run was a dry run";
  if (facts.stopped) return `the run stopped (${facts.stopped})`;
  // Red twice, and judged the machine's load (`likelyLoad`): not a reason to stop. The next turn gates the base first (`mustGateBase`).
  if (facts.verify?.green === false && !(facts.verify.likelyLoad === true && !facts.verify.notRun)) return facts.verify.notRun ? "the merged base could not be re-gated" : "the merged base is red";
  // A usage limit leaves no `stopped`, only skipped tickets whose note names it.
  const skipped = Object.values(facts.tickets).find((t) => t.state === "skipped" && t.note !== UNCHECKED_NOTE);
  if (skipped) return `the run stopped early (${skipped.note?.replace(/^not started: /, "") || "tickets were not started"})`;
  return undefined;
};

/**
 * What happens to the remainder of a partly-done ticket, as the tracker comment and the report say it:
 * the next run picks it up, unless the agent's own `unmet` note says it needs a person.
 */
export const remainderNote = (unmet: string, run = "run"): string =>
  needsDecision(unmet)
    ? "The agent's note says the remainder needs a person: do or decide it and close the ticket, or move it to the hold label so a run does not spend an agent on it."
    : `The next ${run} picks up the remainder.`;

/** Merged partly done, still in the queue, and the remainder is not a person's to do or decide: the next run takes it. */
export const partialRerunnable = (facts: Facts): string[] =>
  (facts.partial ?? []).filter((id) => facts.tickets[id]?.state === "merged" && !!facts.tickets[id].unmet && !needsDecision(facts.tickets[id].unmet!));

/**
 * What a further turn would take, or undefined when none should follow: a dry run changed
 * nothing, a stopped run or one that hit a usage limit should not be restarted by itself, and
 * a red base is not built on. An "uncommitted" ticket is not counted: its commit was refused,
 * and another turn would only repeat the refusal until a person fixes the cause.
 */
export const rerunnable = (facts: Facts): Rerun | undefined => {
  if (noRerunCause(facts)) return undefined;
  const tickets = Object.entries(facts.tickets);
  const unchecked = tickets.filter(([, t]) => t.state === "skipped" && t.note === UNCHECKED_NOTE).map(([id]) => id);
  return {
    conflicted: tickets.filter(([, t]) => t.state === "conflict").map(([id]) => id),
    unblocked: facts.runnable,
    partial: partialRerunnable(facts),
    unlanded: tickets.filter(([, t]) => t.state === "not landed").map(([id]) => id),
    ...(unchecked.length && { unchecked }),
  };
};

/** The most turns a level allows, or undefined for level 1, which asks after every turn and has no cap. */
export const turnCap = (level: Level): number | undefined => (level === 0 ? 1 : level === 1 ? undefined : level === "drain" ? DRAIN_CAP : level);

/** `turn` is the number of the turn that just ended (1-based). */
export const nextTurn = (level: Level, turn: number, again: Rerun | undefined): "stop" | "ask" | "run" | "cap" => {
  if (!again || level === 0 || again.conflicted.length + again.unblocked.length + (again.partial?.length ?? 0) + (again.unlanded?.length ?? 0) + (again.unchecked?.length ?? 0) === 0) return "stop";
  if (level === 1) return "ask";
  return turn < turnCap(level)! ? "run" : "cap";
};

/** The last turn's line when tickets could still run again: the ids' own command, and the bare one, as the freed tickets are in the queue anyway. */
export const capLine = (level: Exclude<Level, 0 | 1>, ids: string[], list: string): string => {
  const turns = level === "drain" ? DRAIN_CAP : level;
  return (
    `Autonomy level ${level}: ${turns} turn(s) done, the cap; ${ids.length} ticket(s) can still run again - ${list}. ` +
    `\`sandcastle run ${ids.join(" ")}\` runs them, or \`sandcastle run\` takes the whole queue.`
  );
};

/** What one `drain` turn did, for deciding whether another is worth taking. */
export type DrainTurn = {
  /** Tickets this turn merged. */
  landed: number;
  /** Tickets this turn's landings freed that the turn before did not already have free. */
  released: string[];
  /** Tickets whose outcome from this turn is a merge conflict (outcomes.json). */
  conflicted: string[];
  /** Tickets this turn merged partly done and left queued. */
  partial?: string[];
  /** Green branches this turn did not land. */
  unlanded?: string[];
};

/**
 * The cause to stop `drain` on after a turn, or undefined to go on: the same ticket conflicting
 * in two turns running (a third try would conflict the same way), the same ticket left partly done
 * in two turns running, or a turn that landed and released nothing (the next would start from the same queue).
 */
export const drainStop = (turn: DrainTurn, earlier: DrainTurn | undefined, ref: (id: string) => string = (id) => id): string | undefined => {
  const again = earlier ? turn.conflicted.filter((id) => earlier.conflicted.includes(id)) : [];
  if (again.length) return `${again.map(ref).join(", ")} conflicted in two turns running`;
  // A third try would leave the same remainder: the agents do not see it as theirs to finish.
  const partly = earlier?.partial ? (turn.partial ?? []).filter((id) => earlier.partial!.includes(id)) : [];
  if (partly.length) return `${partly.map(ref).join(", ")} left partly done in two turns running`;
  const unlanded = earlier?.unlanded ? (turn.unlanded ?? []).filter((id) => earlier.unlanded!.includes(id)) : [];
  if (unlanded.length) return `${unlanded.map(ref).join(", ")} failed to land in two turns running`;
  if (turn.landed === 0 && turn.released.length === 0) return NO_PROGRESS;
  return undefined;
};

/** `drainStop`'s last cause, named so the loop can tell it from the others: it is about re-running the same tickets, not about new work. */
export const NO_PROGRESS = "no progress: the turn landed nothing and released nothing";

/** The tickets a run recorded as a merge conflict, by id: outcomes.json keeps one entry per ticket, with the run that wrote it. */
export const conflictedIn = (outcomes: Record<string, OutcomeEntry>, run: string): string[] =>
  Object.entries(outcomes)
    .filter(([, o]) => o?.run === run && o.kind === "conflict")
    .map(([id]) => id);

/** The most tickets a drain line writes out; the rest are counted. */
const DRAIN_REFS = 20;

/**
 * The drain's end line. With the run's figures (`DrainEnd`'s optional fields, absent from an older run's record) it gives
 * the whole run - its span, the tickets landed and the tokens - so nobody adds the turns' summaries by hand; each part
 * is left out when its figure is not there.
 */
export const drainLine = (turns: number, landed: number, cause: string, whole: Partial<Omit<DrainEnd, "turns" | "landed" | "cause">> = {}): string => {
  const when = whole.started && whole.ended && Number.isFinite(Date.parse(whole.started)) && Number.isFinite(Date.parse(whole.ended));
  const ids = whole.ids ?? [];
  const shown = ids.slice(0, DRAIN_REFS).map((id) => `#${id}`).join(" ");
  const refs = ids.length ? ` (${shown}${ids.length > DRAIN_REFS ? ` and ${ids.length - DRAIN_REFS} more` : ""})` : "";
  return [
    `Drain: ${turns} turn${turns === 1 ? "" : "s"}`,
    ...(when ? [`${hhmm(whole.started!)} to ${hhmm(whole.ended!)} (${spanOf(Date.parse(whole.ended!) - Date.parse(whole.started!))})`] : []),
    `${landed} landed${refs}`,
    ...(whole.tokens ? [`tokens ${tokenBrief(whole.tokens)}`] : []),
    `stopped because ${cause}`,
  ].join(", ");
};

/** The most files a refused turn's cause names; the rest are counted. */
const CAUSE_FILES = 5;

/**
 * Why a later turn of the run could not start, as the drain's cause: the checkout refused it (`CheckoutRefusal`: a dirty
 * tree, the wrong branch, git's leftovers), which ends the run as the turn before it did. Anything else - the `.git`
 * guard, the git config baseline, a bad label - is a safety stop and gives no cause, so the caller rethrows it.
 */
export const turnRefusedCause = (error: unknown, turn: number): string | undefined => {
  if (!(error instanceof CheckoutRefusal)) return undefined;
  const shown = error.files.slice(0, CAUSE_FILES);
  const more = error.files.length - shown.length;
  const files = shown.length ? ` (${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""})` : "";
  return `turn ${turn} could not start: ${error.reason}${files}`;
};

/** What a run that made more than one turn records of its end (the run record's `drain`). */
export type DrainEnd = NonNullable<RunRecord["drain"]>;

/**
 * The line a run's end says of its turns: a drain's `Drain:` line, whatever stopped it; at another level only a later
 * turn that could not start, as its cause (`Turn 2 could not start: ...`). The loop prints it and the closing summary
 * shows it from the record, so both read the same.
 */
export const turnsEndLine = (level: Level | undefined, end: DrainEnd): string =>
  level === "drain" ? drainLine(end.turns, end.landed, end.cause, end) : end.cause.charAt(0).toUpperCase() + end.cause.slice(1);

/**
 * The tickets the queue holds now that no turn of the run had and no blocker outside them holds back: queued
 * after the run started, so a turn (which takes the last turn's re-runnable tickets, and late ones only into the slots
 * they leave free) did not take them. `held` maps each late ticket an open blocker holds to the ids of its open blockers
 * (a blocker that cannot be read is an id no late ticket has), which a bare `sandcastle run` would not start either.
 * A held ticket whose blockers are all among the tickets returned joins them, in a chain until nothing changes: the
 * turn names it, so `burndown` holds it as a dependant and starts it when its blocker lands. Queue order, whatever order
 * they joined in. `scope` is a named run's own tickets: one the operator left out is not late for it. `limit`: the most
 * unheld tickets taken, the first in queue order (a re-run turn's free slots, `topUpSlots`); their dependants join them
 * uncounted, as each starts in the slot its blocker's landing frees. Unreadable queue: none, as the lines are a courtesy
 * and a follow-on turn needs a reading.
 */
export const lateTickets = async (
  tracker: Tracker,
  inRun: ReadonlySet<string>,
  held: (queue: Ticket[]) => Promise<ReadonlyMap<string, readonly string[]>>,
  scope?: ReadonlySet<string>,
  limit = Infinity,
): Promise<Ticket[]> => {
  if (limit <= 0) return [];
  try {
    const late = tracker.queued(false).filter((t) => !inRun.has(t.id) && (!scope || scope.has(t.id)));
    if (late.length === 0) return [];
    const blockers = await held(late);
    const taken = new Set(late.filter((t) => !blockers.has(t.id)).slice(0, limit).map((t) => t.id));
    // No turn without an unheld ticket: a held one waits for a blocker nothing in this turn lands.
    if (taken.size === 0) return [];
    for (let grew = true; grew; ) {
      grew = false;
      for (const t of late) {
        const on = blockers.get(t.id);
        if (taken.has(t.id) || !on || on.length === 0 || !on.every((b) => taken.has(b))) continue;
        taken.add(t.id);
        grew = true;
      }
    }
    return late.filter((t) => taken.has(t.id));
  } catch {
    return [];
  }
};

/** The closing lines for the late tickets a follow-on turn did not take (a stop, the cap or the one-follow-on limit): the next `sandcastle run` does. */
export const lateQueueLines = async (
  tracker: Tracker,
  inRun: ReadonlySet<string>,
  held: (queue: Ticket[]) => Promise<ReadonlyMap<string, readonly string[]>>,
  scope?: ReadonlySet<string>,
): Promise<string[]> => (await lateTickets(tracker, inRun, held, scope)).map((t) => `${tracker.ref(t.id)} was queued after this run started: \`sandcastle run\` takes it`);

/**
 * How the loop would end: a `stop` (a cause that ends the run), nothing left to run again, the level's
 * own turn cap, or `no progress` (a drain turn that re-ran the same tickets to no avail). `undefined`:
 * it goes on (a further turn, or the level-1 question).
 */
export type LoopEnd = "stop" | "nothing left" | "cap" | "no progress";

/** `after` is `afterTurn`'s answer for the turn that just ended. */
export const endOf = (after: ReturnType<typeof afterTurn>): LoopEnd | undefined =>
  !after ? "stop" : after.verdict === "stop" ? "nothing left" : after.verdict === "cap" ? "cap" : undefined;

/** A drain stop's cause as the loop's end: only the no-progress stop leaves room for new work. */
export const endOfDrainStop = (cause: string): LoopEnd => (cause === NO_PROGRESS ? "no progress" : "stop");

/**
 * Whether the run takes one more turn for the tickets queued while it was live. At `2`, `3` and `drain`
 * only, when the loop would end with nothing left to run again, at the level's cap or on the drain's no-progress stop
 * (never on a stop that ends the run); under the `DRAIN_CAP` of all turns. `drain` may repeat; `2` and `3` take
 * one per run (`followedOn`), even past the level's own cap, since the run keeps that count, not the turn number.
 * `turn` is the number of the turn that just ended.
 */
export const followOnTurn = (a: { level: Level; turn: number; end: LoopEnd | undefined; late: readonly string[]; followedOn: boolean }): boolean => {
  if (a.level === 0 || a.level === 1) return false;
  if (a.end === undefined || a.end === "stop" || a.late.length === 0) return false;
  if (a.turn >= DRAIN_CAP) return false;
  return a.level === "drain" || !a.followedOn;
};

/**
 * How many late tickets a re-run turn tops up with: the run's effective concurrency less the turn's re-runs, at `2`, `3` and
 * `drain`, the levels that take late tickets; never at `0` or `1` (level 1 asks about the re-runs only). A turn is first for
 * finishing what the last one left, so the re-runs always run, and second for using the slots they leave free.
 */
export const topUpSlots = (level: Level, effective: number, reruns: number): number =>
  level === 0 || level === 1 ? 0 : Math.max(0, effective - reruns);

/**
 * What a drain turn did, for `drainStop` and the next turn's comparison (`drain.last`), judged on the turn's re-runs alone:
 * a top-up ticket (`topUp`, the late tickets the turn took into its free slots) never counts, so a stuck re-run cannot hide
 * behind new work landing. A top-up ticket that fails is re-runnable next turn like any other, and is compared from then on.
 * `before` is the last turn's released tickets, which a ticket still free now does not count as progress again.
 */
export const drainTurnOf = (a: { facts: Pick<Facts, "tickets">; left: Rerun; conflicted: string[]; before: readonly string[]; topUp: ReadonlySet<string> }): DrainTurn => {
  const own = (id: string) => !a.topUp.has(id);
  return {
    landed: Object.entries(a.facts.tickets).filter(([id, t]) => t.state === "merged" && own(id)).length,
    released: a.left.unblocked.filter((id) => !a.before.includes(id) && own(id)),
    conflicted: a.conflicted.filter(own),
    partial: (a.left.partial ?? []).filter(own),
    unlanded: (a.left.unlanded ?? []).filter(own),
  };
};

/**
 * The line a re-run turn at `2`, `3` or `drain` starts with: the re-runs (`list`, `rerunList`'s), and the late tickets it tops
 * its free slots up with, when it takes any, as a group of their own.
 */
export const rerunStartLine = (level: Exclude<Level, 0 | 1>, turn: number, list: string, topUp: readonly string[]): string => {
  const of = `turn ${turn} of ${level === "drain" ? `at most ${DRAIN_CAP}` : level}`;
  return topUp.length
    ? `Autonomy level ${level}: running again (${of}): re-running ${list}; topping up with ${topUp.join(", ")}, queued after this run started.`
    : `Autonomy level ${level}: running again (${of}) for ${list}.`;
};

export const rerunList = (again: Rerun, ref: (id: string) => string): string => {
  const all = [...again.conflicted, ...again.unblocked, ...(again.partial ?? []), ...(again.unlanded ?? []), ...(again.unchecked ?? [])].map(ref).join(", ");
  const parts = [
    again.conflicted.length ? `conflicted: ${again.conflicted.map(ref).join(", ")}` : "",
    again.unblocked.length ? `unblocked: ${again.unblocked.map(ref).join(", ")}` : "",
    again.partial?.length ? `partly done: ${again.partial.map(ref).join(", ")}` : "",
    again.unlanded?.length ? `not landed: ${again.unlanded.map(ref).join(", ")}` : "",
    again.unchecked?.length ? `not checked: ${again.unchecked.map(ref).join(", ")}` : "",
  ].filter(Boolean);
  return `${all} (${parts.join("; ")})`;
};

/** Whether the tracker still has the ticket open; unreadable counts as closed, so a re-run never names it. */
export const stillOpen = (tracker: Tracker) => (id: string): boolean => {
  try {
    return tracker.get(id).open;
  } catch {
    return false;
  }
};

/**
 * What the loop does after a turn, from that turn's facts: the tickets a further turn would take
 * (`open` drops one closed by hand, which would make the TICKETS path throw) and the verdict. The
 * loop in cli.ts and the turn's own closing summary both ask, so the summary never says the
 * operator's next step is something the loop is about to do.
 */
export const afterTurn = (facts: Facts, level: Level, turn: number, open: (id: string) => boolean) => {
  const again = rerunnable(facts);
  if (!again) return undefined;
  const left: Rerun = { conflicted: again.conflicted.filter(open), unblocked: again.unblocked.filter(open), partial: (again.partial ?? []).filter(open), unlanded: (again.unlanded ?? []).filter(open), unchecked: (again.unchecked ?? []).filter(open) };
  return { left, ids: [...left.conflicted, ...left.unblocked, ...left.partial!, ...left.unlanded!, ...left.unchecked!], verdict: nextTurn(level, turn, left) };
};

/** undefined without reading when the input is not a terminal: a pipe, CI or `nohup` never blocks. Default No. */
export const confirm = async (
  question: string,
  input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  /** The answer to a bare Enter. */
  byDefault = false,
): Promise<boolean | undefined> => {
  if (input.isTTY !== true) return undefined;
  const rl = createInterface({ input, output });
  try {
    const answer = (await rl.question(question)).trim();
    return answer ? /^y/i.test(answer) : byDefault;
  } catch (error) {
    // Ctrl-C at the question is a no, not a stack trace.
    if ((error as Error).name !== "AbortError") throw error;
    output.write("\n");
    return false;
  } finally {
    rl.close();
  }
};
