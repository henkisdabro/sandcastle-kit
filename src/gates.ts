// The project's gates, run by the orchestrator in a sandbox - never
// self-reported by an agent - and the check that they are green on the base
// branch before any agent starts.
//
// A gate that is red on the base commit is red on every branch, whatever the
// agent writes: an image too old for a test, a hook lean.dropHooks removed
// that a test expects. A run on such a base spends allowance on every issue
// and merges nothing, and its repair passes cannot help. So a run first gates
// the base commit in the image, and stops if anything is red.

import { createHash } from "node:crypto";
import { createSandbox } from "@ai-hero/sandcastle";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { HookTest, Project } from "./config.ts";
import { assertGitUnchanged, checkBeforeClose, type Exclusive, gitFingerprint, GuardStop, openOrAbandon, protectedAmong } from "./guard.ts";
import { type Hook, hooksPathLines, hooksPathOutside, hostHooks } from "./lean.ts";
import { type MachineCpu, type PassReadings, cpuFields, cpuHigh, cpuOf, peakOf, pressureFields, pressureOf, recordPeak, samplePeak, sampling } from "./peaks.ts";
import { type SlotClaim, withExtraSlot, withSlot } from "./pool.ts";
import { EXEC_TAIL_CHARS, forgetFork, memoryText, oomAtOwnLimit, oomKills, oomNote, sandboxConfig, sandcastleVersion, setupFailure, sh, withContainerCpus } from "./sandbox.ts";
import { execGate, GATE_TIMEOUT_SECONDS, KIT_CREDENTIALS, unlockWorktree, withheldFromGates } from "./worktree-lock.ts";
import { OperatorError } from "./errors.ts";
import { localStamp } from "./stamp.ts";
import { shq } from "./generated.ts";

// `timedOut`: exit 124 from the gate's time bound, which reads as a bare exit code otherwise.
export type Gate = { name: string; pass: boolean; ms?: number; timedOut?: boolean };
// `output` is clipped (`clip`). `tests`: the failing-test ids of the gate's whole output, before the clip; unset when
// either stream may have been cut by the sandbox's exec tail, and on a Failure built elsewhere (`wholeTests`).
// `rerun`: set when the gate's in-slot re-run was the gate's `rerun` command and went red on the same gate. The fields above
// are then the first full run's (so the repair's stop rule, the fix board and the red-on-base check compare a full run
// with a full run), and `rerun` holds the command the targeted run ran and its own failing tests (unset when its output
// may have been cut). Flake judging and the landing's readers read those tests, not the first run's (`wholeTests`).
// `oom`: the sandbox's memory limit killed a process while the gate ran (`oomNote`), said wherever the exit status is.
// `oomAtLimit`: that kill was the container's own limit (`oomAtOwnLimit`), not the VM's. Set from the cgroup's counts, never read back
// from the words of `oom`: the base gates' one rerun with no limit (`requireGreenBase`) goes by it.
export type Failure = { name: string; command: string; exitCode: number; output: string; tests?: string[]; rerun?: { command: string; tests?: string[] }; oom?: string; oomAtLimit?: true };

/** A red gate's exit as the gate lines say it: `exit 137, out of memory: ...` when the sandbox's limit killed a process in it. */
export const exitWords = (f: Pick<Failure, "exitCode" | "oom">) => `exit ${f.exitCode}${f.oom ? `, ${f.oom}` : ""}`;
// `waitMs`: how long the run waited for a machine-wide gates slot before its first gate started; a base run
// (`gateBase`) adds its wait for a machine-wide sandbox slot.
// `loadHeldMs`: how long the run held this pass for the machine's CPU pressure (`LOAD_PAUSE`, src/load-pause.ts) before it asked for
// a gates slot; never part of `waitMs`, which is the slot wait alone. Absent at 0.
// `peakMib`: the sandbox's peak memory so far, read after the pass (src/peaks.ts); absent where the kernel gives none.
// `pressureSome`, `pressureFull`: the highest memory pressure (`avg10`, percent) read in the sandbox while this pass ran; absent at 0 or where the kernel gives none.
// `cpuSome`, `cpuSomeMean`: the sandbox cgroup's CPU pressure (`some` `avg10`), highest and mean of this pass, recorded and never judged;
// `cpuMachine`, `cpuMachineMean`: the machine-wide one the host read (`readMachineCpu`), highest and mean - the mean is the judged figure
// (`cpuHigh`); `cpuEstimate` when those are the macOS load-average estimate. Each is absent at 0 or where no reading was taken.
// `head`: the commit the run gated, read in its sandbox: a base run's (`gateBase`), as the base's name can move between asking and
// gating; a ticket run's (`runGates`), the head `rememberFailed` keeps each failed test by.
// `rewrote`: the tracked files the gates changed in the worktree, which were put back.
export type GateRun = {
  gates: Gate[];
  failure?: Failure;
  failures: Failure[];
  waitMs?: number;
  loadHeldMs?: number;
  peakMib?: number;
  pressureSome?: number;
  pressureFull?: number;
  cpuSome?: number;
  cpuSomeMean?: number;
  cpuMachine?: number;
  cpuMachineMean?: number;
  cpuEstimate?: true;
  head?: string;
  rewrote?: string[];
  /**
   * Set when `runGates` ran the red gate again inside the same slot (`rerunOnRed`): the run that went red, and its `ms`, the
   * time it held the slot. This result is the re-run's, its `gates` the passes before the red gate and then the re-run's.
   * With a third run (`thirdOnDisjoint`) the runs chain: this result is the third run's, its `rerunOf` the re-run (with its
   * `ms`) and that one's `rerunOf` the first red run, which holds the `waitMs`.
   */
  rerunOf?: GateRun & { ms?: number };
};

// Start and end of a gate's output: the first compiler error is at the top,
// the test summary at the bottom, and a whole log would swamp the prompt.
export const clip = (text: string, head = 8_000, tail = 24_000) =>
  text.length <= head + tail
    ? text
    : `${text.slice(0, head)}\n[... ${text.length - head - tail} characters cut ...]\n${text.slice(-tail)}`;

/**
 * What a gate run tells its caller as it goes. A gate run takes minutes and
 * writes no agent log, so without this the status view could not tell one
 * waiting for a machine-wide slot from one halfway through its test suite.
 */
export type GateProgress = {
  /** No gates slot was free; the run waits for one. */
  wait?: () => void;
  /** The run holds this pass for the machine's CPU pressure (`LOAD_PAUSE`) before it asks for a gates slot; called once, when the hold begins. */
  loadWait?: () => void;
  /**
   * The gates slot was granted: called once per grant, inside the slot, before the load-hold line is written and before the
   * first gate runs - also for a run that starts from a later gate (`from`), which `gate(0)` never reports. Awaited, and its
   * answer decides whether the gates run: `false` stops the run, which runs no gate, gives the slot back and returns a `GateRun`
   * with no gates and no failures (never a green run, which has a gate per configured gate). Nothing or `true`
   * goes on, as a hook that only notifies always has (any other value is no answer; a promise is awaited).
   */
  onSlot?: () => unknown;
  /**
   * A ticket's gate run (`priority` false) ended green, called inside the gates slot before it is released: the run's landing claim
   * is taken while no other ticket gate can see the slot free (`RunClaim.greenGate`, `src/pool.ts`). Not called for a red run, a run
   * the caller stopped (`onSlot` false), a run that threw, or a base, verify or landing gate.
   */
  green?: () => void;
  /** Gate `index` (0-based) starts. */
  gate?: (index: number, name: string) => void;
  /** Each gate's output is appended here as it arrives. */
  log?: string;
  /** The run went red and starts again from gate `name` in the same slot (`runGates`' `rerunOnRed`): the caller's section header for it. */
  again?: (name: string) => void;
  /**
   * A ticket's gates (`priority` false) run in the ticket's own sandbox, created at the ticket share of the CPUs: while
   * they hold the gates slot its container is raised to `gate`, the gate share, and set back to `ticket` when the slot
   * is released (`withContainerCpus`). Unset for a gate-only sandbox, which has the gate share from its start.
   */
  cpus?: { gate: number; ticket: number };
  /** The machine-wide CPU pressure reader a pass samples with (`sampling`'s `readMachine`); `readMachineCpu` by default, a test injects its own. */
  machineCpu?: () => MachineCpu | undefined | Promise<MachineCpu | undefined>;
  /** How often a pass is sampled (`sampling`'s `everyMs`); 10 s by default, a test shortens it rather than wait out two readings. */
  sampleEveryMs?: number;
};

// One decimal under 10 s: gates average a few seconds, and "green in 0s" says
// nothing. The cut-off at 9.95 s stops 9.96 s printing as "10.0s".
export const seconds = (ms: number) => (ms < 9_950 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`);

type Dirty = Map<string, string>;

// The worktree's changed paths with their status, or undefined when git cannot say (the sandbox died): a gate
// run never fails for want of this bookkeeping.
const dirtyPaths = async (sandbox: Parameters<typeof execGate>[0]): Promise<Dirty | undefined> => {
  try {
    const r = await sandbox.exec("git status --porcelain -z --no-renames --untracked-files=all");
    if (r.exitCode !== 0) return undefined;
    return new Map(r.stdout.split("\0").filter((e) => e.length > 3).map((e) => [e.slice(3), e.slice(0, 2)]));
  } catch {
    return undefined;
  }
};

// The commit a pass gated, or undefined when git cannot say or the answer is no commit id (a fake sandbox's): a ticket's
// failed tests are kept or dropped by the head they went red on (`rememberFailed`), and a run with none counts as the same head.
const headOf = async (sandbox: Parameters<typeof execGate>[0]): Promise<string | undefined> => {
  try {
    const r = await sandbox.exec("git rev-parse HEAD");
    const head = r.exitCode === 0 ? r.stdout.trim() : "";
    return /^[0-9a-f]{40,64}$/.test(head) ? head : undefined;
  } catch {
    return undefined;
  }
};

// Sandcastle keeps a dirty worktree, and its branch, at close: a gate that rewrites a tracked file (a build that
// regenerates a checked-in one) or leaves a build behind would leak both. So the paths the gates changed are
// put back; whatever was dirty before them is the agent's, and stays. Returns the tracked files restored.
const restoreGateChanges = async (sandbox: Parameters<typeof execGate>[0], before: Dirty | undefined): Promise<string[]> => {
  if (!before) return [];
  const after = await dirtyPaths(sandbox);
  if (!after) return [];
  const changed = [...after].filter(([path]) => !before.has(path));
  const added = changed.filter(([, status]) => status[0] === "A").map(([path]) => path);
  const untracked = changed.filter(([, status]) => status === "??").map(([path]) => path);
  const tracked = changed.filter(([, status]) => status !== "??" && status[0] !== "A").map(([path]) => path);
  // In chunks: a build can leave thousands of files, more than one command line takes.
  const chunks = (paths: string[]) => {
    const out: string[][] = [[]];
    let size = 0;
    for (const p of paths) {
      if (size > 30_000) {
        out.push([]);
        size = 0;
      }
      out[out.length - 1].push(shq(p));
      size += p.length + 3;
    }
    return out.filter((c) => c.length);
  };
  try {
    for (const c of chunks(tracked)) await sandbox.exec(`git checkout HEAD -- ${c.join(" ")}`);
    for (const c of chunks(added)) await sandbox.exec(`git rm -qf -- ${c.join(" ")}`);
    for (const c of chunks(untracked)) await sandbox.exec(`git clean -fdq -- ${c.join(" ")}`);
  } catch {
    /* the gate's verdict stands; the sandbox's close reports a worktree that stays dirty */
  }
  return [...tracked, ...added];
};

// The run's hold for the machine's CPU pressure (`createLoadPause(...).hold`), set by `burndown()` for a turn and cleared when it ends:
// module state, as every gate pass of a run - a ticket's, a landing's, the base's and the verify's - goes through `runGates`.
// `sandcastle gates` and `sandcastle land` set none and are never held.
type LoadHold = (label: string, onHold?: () => void) => Promise<void>;
let loadHold: LoadHold | undefined;
export const setLoadHold = (hold: LoadHold | undefined) => {
  loadHold = hold;
};

/**
 * A gate's `rerun` template filled from the failing tests of the runs given (each run's tests, unset when its output may
 * be cut), or undefined for its full command: no template, a run's tests unset, no test at all (a lint or type gate), or
 * `{files}` with an id that names no file. The one filler of the in-slot re-run and of the repair prompt's command.
 */
export const fillRerun = (template: string | undefined, runs: (string[] | undefined)[]): string | undefined => {
  if (!template || runs.some((tests) => tests === undefined)) return undefined;
  const ids = [...new Set(runs.flatMap((tests) => tests ?? []))];
  if (!ids.length) return undefined;
  let files: string[] | undefined;
  if (template.includes("{files}")) {
    const named = ids.map(failingTestFile);
    if (named.some((f) => f === undefined)) return undefined;
    files = [...new Set(named as string[])];
  }
  return template.replaceAll("{tests}", () => ids.map(shq).join(" ")).replaceAll("{files}", () => (files ?? []).map(shq).join(" "));
};

/**
 * What a repair pass runs after a commit in place of the red gate's full command (the orchestrator runs every gate once the
 * pass exits), as the text of the repair prompt's `{{GATE_RERUN}}`. `reds` are the gate's earlier red runs when `failure` is
 * a third run's, so the command names every run's tests. In order: the gate's `rerun` template filled from the failing
 * tests; else, for a gate whose failing tests are readable, their files by the runner the gate command names; else (lint, a
 * build, the typecheck gate, an e2e gate with unreadable ids) the gate's own command. `command` is the filled one, if any.
 */
export const repairCheck = (project: Pick<Project, "gates">, failure: Failure, reds: Failure[] = []): { text: string; command?: string } => {
  const template = project.gates.find((g) => g.name === failure.name)?.rerun;
  const runs = [...reds, failure].map((f) => {
    const ids = wholeTests(f);
    return ids.length ? ids : undefined;
  });
  const command = fillRerun(template, runs);
  if (command) return { command, text: `the failing tests, with the gate's targeted command:\n\n  \`\`\`\n  ${command}\n  \`\`\`` };
  if (runs.every((ids) => ids !== undefined)) return { text: `the failing tests' files, by the test runner \`${failure.command}\` names, not the whole command` };
  return { text: `this gate's own command, \`${failure.command}\`: its failure is not a list of tests` };
};

// In order. A branch stops at the first red gate - its repair pass is fed
// that one's output, and the rest would only cost time. `all` runs every
// gate, for a report that says which of them are red, not just the first.
// `priority` is for the gates the run's end waits on - a landing's, the base check's, the verify's: when a
// machine-wide gates slot frees, they take it before the same run's ticket gates (`withSlot` in src/pool.ts).
// `claim`: a landing's claim on the pool (`claimSlot`), which its priority wait spends - and no other wait's.
// `from` names the gate to start at, the first by default: a red gate's re-run (`PipelineContext.regate`) goes on
// from the red one, in config order, since the gates before it already passed on this tree. The log and the
// progress keep the configured numbering (`gate 2/3`), and a name that is no gate starts at the first.
export const runGates = async (project: Project, sandbox: Parameters<typeof execGate>[0] & { sandboxId?: string }, label: string, all = false, progress: GateProgress = {}, priority = false, from?: string, rerunOnRed = false, thirdOnDisjoint = false, claim?: SlotClaim): Promise<GateRun> => {
  // Held for the machine's CPU pressure before the pass asks for its gates slot, so the hold is no part of the slot wait.
  let held = false;
  const heldSince = Date.now();
  await loadHold?.(label, () => {
    held = true;
    progress.loadWait?.();
  });
  const loadHeldMs = held ? Math.max(1, Date.now() - heldSince) : 0;
  const loaded = loadHeldMs ? { loadHeldMs } : {};
  const asked = Date.now();
  const startAt = (name?: string) => Math.max(0, project.gates.findIndex((g) => g.name === name));
  const log = progress.log;
  // One pass over the gates from `start`, in a slot the caller holds.
  // The red gates of runs of a gate's `rerun` command in this call: such a run's failure is settled into the first full
  // run's (`settle`) unless it timed out.
  const targetedReds = new WeakSet<Failure>();
  // `targeted`: the filled `rerun` command, run in place of the gate at `start` (the red one).
  const pass = async (start: number, targeted?: string): Promise<GateRun> => {
    const gates: Gate[] = [];
    const failures: Failure[] = [];
    const before = await dirtyPaths(sandbox);
    const head = await headOf(sandbox);
    // A gate that needed a credentials-file key (a private-registry install, say) goes red once the key stops at the
    // host (#996), and its own output rarely says why; the log names the keys kept back. Names only, never a value.
    // gateEnv refuses the agents' credentials (src/config.ts), so the line offers it only for the others.
    const kept = withheldFromGates().sort();
    const passable = kept.filter((k) => !KIT_CREDENTIALS.includes(k));
    const agents = kept.filter((k) => KIT_CREDENTIALS.includes(k));
    if (log && kept.length) {
      const parts = [
        ...(passable.length ? [`(list a key in gateEnv to pass it): ${passable.join(", ")}`] : []),
        ...(agents.length ? [`the agents' credentials, never passed: ${agents.join(", ")}`] : []),
      ];
      appendFileSync(log, `\n# withheld from the gates ${parts.join("; ")}\n`);
    }
    // A gate killed for memory exits 137 like any SIGKILL: the cgroup's counts say which it was, read after each gate so a
    // kill is told only to the gate it happened in.
    let oomAt = await oomKills(sandbox);
    // The sandbox's anonymous memory while the gates run (src/peaks.ts): after them, the test workers are gone.
    const pressure: PassReadings = {};
    await sampling(sandbox, "gate", async () => {
      for (const [i, g] of project.gates.entries()) {
        if (i < start) continue;
        progress.gate?.(i, g.name);
        const command = targeted !== undefined && i === start ? targeted : g.command;
        if (log) appendFileSync(log, `\n$ ${command}   # ${command === g.command ? "" : "re-runs the failing tests of "}gate ${i + 1}/${project.gates.length}: ${g.name}, ${localStamp()}\n`);
        const since = Date.now();
        // Every stdout line the tail was offered, with its separator: more than the tail returned means it dropped some.
        let seen = 0;
        let lines = 0;
        const r = await execGate(sandbox, command, log ? { onLine: (line) => { seen += line.length + (lines++ > 0 ? 1 : 0); appendFileSync(log, stripVTControlCharacters(line) + "\n"); } } : undefined);
        const ms = Date.now() - since;
        const timedOut = r.exitCode === 124;
        const timeout = `timed out after ${GATE_TIMEOUT_SECONDS / 60} min`;
        // With `onLine` set the sandbox streams stdout alone and returns stderr apart, so a log written only
        // from `onLine` has none of it - and a test runner prints its failures there. Not `2>&1` on the command:
        // the failure output's order would change for logged gates only, and `redOnBase` compares failure keys
        // between a branch and the base.
        if (log && r.stderr) {
          const stderr = stripVTControlCharacters(r.stderr);
          appendFileSync(log, `# stderr of ${g.name} (at most its last 8 MiB):\n${stderr.endsWith("\n") ? stderr : stderr + "\n"}`);
        }
        const oomNow = await oomKills(sandbox);
        const oom = r.exitCode === 0 ? undefined : oomNote(oomAt, oomNow, project.memory);
        const atLimit = r.exitCode !== 0 && oomAtOwnLimit(oomAt, oomNow);
        oomAt = oomNow;
        if (log) appendFileSync(log, `# ${g.name} ${r.exitCode === 0 ? "green" : timedOut ? `RED (${timeout})` : `RED (${exitWords({ exitCode: r.exitCode, oom })})`} in ${seconds(ms)}\n`);
        gates.push({ name: g.name, pass: r.exitCode === 0, ms, ...(timedOut ? { timedOut } : {}) });
        if (r.exitCode === 0) continue;
        // Without the colour codes a test runner prints into a pipe (vitest does, with no TTY and no TERM): the repair
        // prompt, `failureKey` and `failingTests` read plain text. The gates log is stripped as it is written, too: a
        // `grep "Test Files"` over colour-coded lines misses or garbles them.
        // The OOM line last, where the repair prompt's and the console's tail of the output shows it.
        const whole = stripVTControlCharacters([...(timedOut ? [`The gate ${timeout} and was stopped; its output so far:`] : []), r.stdout, r.stderr, ...(oom ? [`[sandcastle] ${oom}`] : [])].filter(Boolean).join("\n")).trim();
        // The exec tail reports no drop. Stdout's items are whole lines, so one very long line can evict most of the
        // cap and leave far less than half of it: stdout is cut when the lines `onLine` saw add up to more than came
        // back. Stderr's items are pipe chunks of at most 64 KiB, so after a drop more than half of the cap remains:
        // a stream over half may have been cut, and a test missing from it is not known to be green. (Stdout keeps
        // the half rule too: with no log there is no `onLine` to count by.)
        const mayBeCut = seen > r.stdout.length || r.stdout.length > EXEC_TAIL_CHARS / 2 || r.stderr.length > EXEC_TAIL_CHARS / 2;
        const failure: Failure = { name: g.name, command, exitCode: r.exitCode, output: clip(whole), ...(mayBeCut ? {} : { tests: failingTests(whole, Infinity) }), ...(oom ? { oom } : {}), ...(atLimit ? { oomAtLimit: true as const } : {}) };
        if (command !== g.command) targetedReds.add(failure);
        failures.push(failure);
        // A timed-out gate may still be running in this container (or Docker
        // may not be answering): a later gate would run beside it, or wait out
        // its own timeout too.
        if (!all || r.exitCode === 124) break;
      }
    }, pressure, progress.machineCpu, progress.sampleEveryMs);
    const peakMib = await samplePeak(sandbox);
    const rewrote = await restoreGateChanges(sandbox, before);
    return { gates, failure: failures[0], failures, ...(head ? { head } : {}), ...(peakMib !== undefined ? { peakMib } : {}), ...pressureFields(pressure), ...cpuFields(pressure), ...(rewrote.length ? { rewrote } : {}) };
  };
  const filled = (name: string, runs: (string[] | undefined)[]): string | undefined => fillRerun(project.gates.find((g) => g.name === name)?.rerun, runs);
  // A red run of the `rerun` command stands for the first full run's failure, with the targeted run's command and tests
  // alongside (`Failure.rerun`). A targeted run that timed out keeps its own failure: no repair or third run follows it.
  const settle = (run: GateRun, first: Failure): GateRun => {
    const swap = (f: Failure): Failure => (targetedReds.has(f) && f.exitCode !== 124 ? { ...first, rerun: { command: f.command, ...(f.tests ? { tests: f.tests } : {}) } } : f);
    const failures = run.failures.map(swap);
    return { ...run, failure: failures[0], failures };
  };
  // A ticket's green run (`priority` false) tells its caller while the slot is still held: the run's landing claim is taken before
  // another ticket gate can see the slot free, so it goes to that landing. A red run (the failure the run ends on) says nothing.
  const done = (run: GateRun): GateRun => {
    if (!priority && !run.failure && !run.failures.length) progress.green?.();
    return run;
  };
  return await withSlot("gates", label, () => withContainerCpus(sandbox, progress.cpus, async (): Promise<GateRun> => {
    const waitMs = Date.now() - asked;
    const go = await progress.onSlot?.();
    // Said in the log, not only in the timings: the gate lines below are stamped when the gate starts, so a
    // wait reads as a gap between the section's header and its first gate.
    if (log && loadHeldMs >= 1000) appendFileSync(log, `# held ${Math.round(loadHeldMs / 1000)}s for machine load\n`);
    if (log && waitMs >= 1000) appendFileSync(log, `# waited ${Math.round(waitMs / 1000)}s for a gates slot\n`);
    // The caller said stop once the slot was held (a branch the base moved onto while it waited now conflicts): no gate runs on it.
    if (go === false) {
      if (log) appendFileSync(log, "# stopped by the caller once the gates slot was granted: no gate ran\n");
      return { gates: [], failures: [], waitMs, ...loaded };
    }
    const began = Date.now();
    const first = await pass(startAt(from));
    const firstMs = Date.now() - began;
    const red = first.failure;
    const redAt = red ? first.gates.findIndex((g) => g.name === red.name) : -1;
    // The red gate's one re-run (`PipelineContext.regate`) is inside this slot: a second `withSlot` would queue behind
    // every other run's gates again, minutes for a re-run meant to find out whether the machine was only busy. The
    // wait is the first run's, so the re-run records none. Not after a timeout, which is never re-run or repaired.
    if (!rerunOnRed || !red || red.exitCode === 124 || redAt < 0) return done({ ...first, waitMs, ...loaded });
    progress.again?.(red.name);
    const rerunBegan = Date.now();
    const rerun = settle(await pass(startAt(red.name), filled(red.name, [red.tests])), red);
    const rerunMs = Date.now() - rerunBegan;
    const second = rerun.failure;
    // The third run, for a ticket's own gates (`thirdOnDisjoint`): the re-run is red on the same gate, not a timeout, on
    // tests the first red did not name (`PipelineContext.gate`). Run here, in the lease this run holds - the pipeline's
    // `regate` would queue behind every other run's gates again, the wait that the re-run in the slot was made to remove.
    if (thirdOnDisjoint && second && second.name === red.name && second.exitCode !== 124 && disjointReds(red, second)) {
      progress.again?.(second.name);
      const third = settle(await pass(startAt(second.name), filled(second.name, [red.tests, second.rerun ? second.rerun.tests : second.tests])), red);
      const rewrote = [...new Set([...(first.rewrote ?? []), ...(rerun.rewrote ?? []), ...(third.rewrote ?? [])])];
      // The chain: the third run's result, then the re-run (with its `ms`), then the first red run (with the wait).
      return done({ ...third, gates: [...first.gates.slice(0, redAt), ...third.gates], waitMs, ...loaded, rerunOf: { ...rerun, ms: rerunMs, rerunOf: { ...first, waitMs, ms: firstMs } }, ...(rewrote.length ? { rewrote } : {}) });
    }
    // The passes before the red gate, then the re-run's: still a prefix of the configured gates (`gateResultLines`).
    // A file the first run's gates rewrote is reported too: the re-run starts at the red gate, so the gate that
    // rewrote it may not run again, and the run's `gateRewrites` line would lose it.
    const rewrote = [...new Set([...(first.rewrote ?? []), ...(rerun.rewrote ?? [])])];
    return done({ ...rerun, gates: [...first.gates.slice(0, redAt), ...rerun.gates], waitMs, ...loaded, rerunOf: { ...first, waitMs, ms: firstMs }, ...(rewrote.length ? { rewrote } : {}) });
  }), progress.wait, undefined, priority, false, undefined, claim);
};

// ---------------------------------------------------------------------------
// Hook tests. A guard that never ran and a guard that allowed everything look
// the same in an agent's log, and a hook whose module is missing exits 1,
// which Claude Code treats as a non-blocking error: the guard fails open.
// So each configured test hands the kept PreToolUse hooks a made-up tool call
// on stdin, exactly as Claude Code would, after setup has installed what they
// import. Blocking is exit 2 or a JSON deny; the call itself never happens.
// ---------------------------------------------------------------------------

type Exec = { exec(cmd: string, options?: { stdin?: string }): Promise<{ exitCode: number; stdout: string; stderr: string }> };
// `clean`: the commands of the hooks that ran to a verdict in this test - exit 0, or a block - and did not error. A
// test that passes says nothing of a guard whose own error it ignored (a block test passes when any guard blocks), so
// only these are vouched for.
export type HookTestResult = { name: string; pass: boolean; detail: string; clean: string[] };

// Claude Code's matcher: empty or `*` takes every tool, anything else is a
// regex over the whole tool name (`Write|Edit`).
const matches = (matcher: string, tool: string) => {
  if (matcher === "" || matcher === "*") return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(tool);
  } catch {
    return matcher === tool;
  }
};

const blocked = (r: { exitCode: number; stdout: string }) => {
  if (r.exitCode === 2) return true;
  try {
    const out = JSON.parse(r.stdout.trim().split("\n").pop() ?? "");
    return out?.hookSpecificOutput?.permissionDecision === "deny" || out?.decision === "block" || out?.decision === "deny";
  } catch {
    return false;
  }
};

export const runHookTests = async (tests: HookTest[], hooks: Hook[], sandbox: Exec): Promise<HookTestResult[]> => {
  if (!tests.length) return [];
  const cwd = (await sandbox.exec("pwd")).stdout.trim();
  const results: HookTestResult[] = [];
  for (const t of tests) {
    const guards = hooks.filter((h) => h.event === "PreToolUse" && matches(h.matcher, t.tool));
    if (!guards.length) {
      results.push({ name: t.name, pass: false, detail: `no kept PreToolUse hook matches ${t.tool}`, clean: [] });
      continue;
    }
    const stdin = JSON.stringify({
      session_id: "sandcastle-hook-test", transcript_path: "", cwd, permission_mode: "bypassPermissions",
      hook_event_name: "PreToolUse", tool_name: t.tool, tool_input: t.input,
    });
    const blockers: string[] = [];
    const errors: string[] = [];
    const clean: string[] = [];
    for (const h of guards) {
      const cmd = `CLAUDE_PROJECT_DIR='${cwd}' timeout 60 sh -c '${h.command.replace(/'/g, "'\\''")}'`;
      const r = await sandbox.exec(cmd, { stdin });
      if (blocked(r) || r.exitCode === 0) clean.push(h.command);
      if (blocked(r)) blockers.push(h.command);
      else if (r.exitCode !== 0) errors.push(`${h.command.slice(0, 60)} exited ${r.exitCode}: ${(r.stderr || r.stdout).trim().split("\n").slice(-2).join(" ").slice(0, 200)}`);
    }
    // An allow that got through because a guard crashed is not an allow: the
    // guard is dead (it fails open) and errors on every tool call of every agent.
    const pass = t.expect === "block" ? blockers.length > 0 : blockers.length === 0 && errors.length === 0;
    const detail = pass
      ? t.expect === "block" ? `blocked by ${blockers[0].slice(0, 70)}` : `allowed by all ${guards.length} matching hook(s)`
      : t.expect === "block"
        ? `none of ${guards.length} matching hook(s) blocked it${errors.length ? ` - errors (a guard that errors fails open): ${errors.join("; ")}` : ""}`
        : blockers.length
          ? `blocked by ${blockers.map((b) => b.slice(0, 70)).join(", ")}`
          : `a matching hook errored (a guard that errors fails open): ${errors.join("; ")}`;
    results.push({ name: t.name, pass, detail, clean: pass ? clean : [] });
  }
  return results;
};

// ---------------------------------------------------------------------------
// Git hook probe. A repo's commit hooks run on every agent commit in the
// sandbox, and a hook that needs a tool the image lacks refuses all of them
// after the whole implementation has been paid for. So the base check runs the
// hooks the way a commit would, without committing: `git hook run` resolves
// core.hooksPath and .git/hooks itself, the index is clean so the hook sees an
// empty change, and nothing in the repo is written (the message file is a temp
// file). A hook that is absent or not executable counts as none, as for git.
// POSIX sh only: it runs in the image and, in the test, on the host.
// ---------------------------------------------------------------------------

export const GIT_HOOK_PROBE = String.raw`
v=$(git --version 2>/dev/null)
set -- $(printf '%s\n' "$v" | sed -n 's/^git version \([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2/p')
if [ -n "$1" ] && { [ "$1" -lt 2 ] || { [ "$1" -eq 2 ] && [ "$2" -lt 36 ]; }; }; then
  echo "@@unsupported $v"
  exit 0
fi
msg=$(mktemp) || exit 0
trap 'rm -f "$msg"' EXIT
echo "chore: sandcastle git hook probe" > "$msg"
for name in pre-commit commit-msg; do
  file=$(git rev-parse --git-path "hooks/$name")
  if [ ! -x "$file" ]; then
    echo "@@hook $name none"
    continue
  fi
  if [ "$name" = commit-msg ]; then
    out=$(git hook run --ignore-missing "$name" -- "$msg" 2>&1)
  else
    out=$(git hook run --ignore-missing "$name" 2>&1)
  fi
  if [ $? -eq 0 ]; then
    echo "@@hook $name pass"
  else
    echo "@@hook $name fail"
    printf '%s\n' "$out"
    exit 0
  fi
done
exit 0
`;

export type GitHooks = {
  hooks: { name: string; status: "pass" | "none" | "fail" }[];
  /** The refused hook's output, when one was. */
  failure?: { name: string; output: string };
  /** Why the hooks were not checked: the image's git has no `git hook run`, or the probe could not run. */
  unchecked?: string;
};

export const parseGitHookProbe = (stdout: string): GitHooks => {
  const lines = stdout.split("\n");
  const unsupported = lines.find((l) => l.startsWith("@@unsupported "));
  if (unsupported) return { hooks: [], unchecked: `git ${unsupported.slice("@@unsupported git version ".length).trim()} in the image has no \`git hook run\`` };
  const hooks: GitHooks["hooks"] = [];
  let failure: GitHooks["failure"];
  for (const [i, line] of lines.entries()) {
    const m = /^@@hook (\S+) (pass|none|fail)$/.exec(line);
    if (!m) continue;
    const status = m[2] as "pass" | "none" | "fail";
    hooks.push({ name: m[1], status });
    if (status === "fail") failure = { name: m[1], output: lines.slice(i + 1).join("\n").trim() };
  }
  return { hooks, ...(failure ? { failure } : {}) };
};

export const runGitHookProbe = async (sandbox: Parameters<typeof execGate>[0]): Promise<GitHooks> => {
  const r = await execGate(sandbox, GIT_HOOK_PROBE);
  // A probe that could not run at all (the sandbox died) is not a refused hook.
  if (r.exitCode !== 0) return { hooks: [], unchecked: `the probe exited ${r.exitCode}` };
  return parseGitHookProbe(r.stdout);
};

/** The base check's lines for a `core.hooksPath` that does not exist inside a sandbox (`hooksPathOutside`); none when it does. */
export const hooksPathWarning = (root: string): string[] => {
  const value = hooksPathOutside(root);
  return value ? hooksPathLines(value, root).map((l, i) => (i ? `    ${l}` : `  WARNING: ${l}`)) : [];
};

/**
 * The base check's lines for commit hooks the host has (`hostHooks`) that the sandbox's probe found none of; none when
 * there is no such hook. From Sandcastle 0.13.0 a sandbox's `.git/config` and `.git/hooks` are read-only, so an
 * installer in `setup` (husky 9 exits 0 without setting `core.hooksPath`; `pre-commit install`, `lefthook install`,
 * `git lfs install --local` fail) installs nothing, and a hooks directory git ignores (husky's `.husky/_`) is not in
 * the worktree: agent commits then run no hooks, with nothing red. The kit copies no hooks in; it says so.
 */
export const hooksMissingWarning = (root: string, g: GitHooks): string[] => {
  const none = new Set(g.hooks.filter((h) => h.status === "none").map((h) => h.name));
  const missing = hostHooks(root, [...none]);
  if (!missing.length) return [];
  return [
    `  WARNING: git hook${missing.length > 1 ? "s" : ""} ${missing.join(", ")} run${missing.length > 1 ? "" : "s"} on the host but not in the sandbox: agent commits there run no hooks, and nothing fails to say so.`,
    "    Cause: a sandbox cannot write its .git/config or .git/hooks, so a hook installer in the project's `setup` (husky, `pre-commit install`, `lefthook install`) installs nothing there, and a hooks directory git ignores (husky's `.husky/_`) is not in the worktree.",
    "    -> Install the hooks on the host only - in `.git/hooks`, or a tracked directory that `core.hooksPath` names (such as `.githooks`) - and drop the installer from `setup`.",
  ];
};

export const gitHooksLine = (g: GitHooks) =>
  g.unchecked !== undefined ? `git hooks: not checked (${g.unchecked})` : `git hooks: ${g.hooks.map((h) => `${h.name}=${h.status}`).join(" ")}`;

// Every gate on the tip of the base branch, in a throwaway sandbox set up
// exactly as an agent's is (image, setup, lean plan). `hookTests` also runs
// the project's hook tests there, against the plan's kept hooks, and probes
// the repo's git commit hooks.
// `withGates` false runs only those hook checks, for a base a landing's or verify's gates already passed.
// `runId` is the run these gates belong to, which the sandbox's peak is filed under.
// `ownSlot` false runs it in the sandbox slot the caller holds: a ticket's pipeline that waits on
// the answer, its own sandbox idle, would otherwise wait for a slot it holds itself - for ever
// with a pool of one slot, or with every slot of the run's cap held by tickets red on one test.
// `check` is the `.git` check of the run around it (`HostGit.check`), made before the sandbox opens and before it closes.
// `beforeOpen` is the one made before it opens, when that is another (the base gates at a run's start, below).
// `exclusive` is the run's host git mutex (`HostGit.exclusive`), which the sandbox's worktree add and its clean-up run in (`openOrAbandon`).
// `log` is where the gates stream their output, a ticket gates log's layout (`runGates`' `progress.log`).
export const gateBase = (project: Project, image: string, planFile: string, label: string, hookTests = false, runId?: string, ownSlot = true, withGates = true, check?: (when: string) => unknown, beforeOpen = check, exclusive?: Exclusive, log?: string) => {
  // The wait for a machine-wide sandbox slot is `waitMs` too, as a ticket's and a landing's is: a run that verified
  // while another held the machine's sandboxes would otherwise put that wait into the estimate's verify step.
  const asked = Date.now();
  const gated = async () => {
    const slotWaitMs = Date.now() - asked;
    const branch = `sandcastle/${label.replace(/\W+/g, "-")}-${Date.now()}`;
    // Sandcastle's open runs host git in the project - `git worktree add`, whose checkout writes every file through the
    // filters `.git/config` names - and the pins hold only those configured at the start: a filter another sandbox
    // planted since the last check would run on the host. Checked last thing before it, after the wait for a slot; a
    // failure throws with nothing opened.
    await beforeOpen?.(`before opening the ${label} sandbox`);
    const sandbox = await openOrAbandon(project, branch, () => createSandbox({ branch, baseBranch: project.baseBranch, ...sandboxConfig(project, image, planFile, "gate") }), exclusive);
    // With no run's check (the base gates at a run's start, when none of its sandboxes ran yet), a reading of its own,
    // taken once the sandbox is open, for the check before it closes: git may write the repo's config as it adds a
    // worktree (`worktree.useRelativePaths`), so the reading `beforeOpen` compared with would read that as a change.
    const own = check ? undefined : gitFingerprint(project);
    // The close never runs after a failed check, so the throwaway worktree and its branch (no work in either) stay on
    // disk; the stop says so, with the step that removes them, instead of leaving them unnamed.
    const leftBehind = (error: unknown): never => {
      if (!(error instanceof GuardStop)) throw error;
      const left = relative(project.root, sandbox.worktreePath) || sandbox.worktreePath;
      throw new GuardStop(
        `${error.message} The ${label} sandbox's worktree (${left}) and branch (${branch}) are left behind and hold no work: \`sandcastle clean\` removes them once the stop is dealt with.`,
        { what: error.what, detail: error.detail },
        { cause: error },
      );
    };
    const checkGit = (when: string) => (own ? assertGitUnchanged(project, own, when) : check?.(when));
    try {
      // Before the gates, which may leave the worktree anywhere: the sandbox was cut from the base's name, so a
      // landing after the caller read the tip is in here, and the run is that commit's, not the one asked about.
      const head = (await sandbox.exec("git rev-parse HEAD")).stdout.trim() || undefined;
      // The base and verify gates end a run's wait for them; the mid-run check (`ownSlot` false) is a ticket's, run in its slot.
      // A setup step that failed (`setupFailure`) is a red `setup` gate, and no gate runs on a half-set-up sandbox.
      const setup = await setupFailure(sandbox, project.setup);
      const run: GateRun = setup
        ? { gates: [{ name: "setup", pass: false }], failure: setup, failures: [setup], waitMs: 0 }
        : withGates ? await runGates(project, sandbox, `${project.name} ${label}`, true, { log }, ownSlot) : { gates: [], failure: undefined, failures: [], waitMs: 0 };
      // Red on the base, whoever asked: a green record of it (a landing's, the verify's) would have the next
      // turn skip the check on a base known to be red - a flaky test passes once and fails the next time.
      if (run.failures.length || run.gates.some((g) => !g.pass)) noteBaseResult(project.root, "", false);
      const hooks = (JSON.parse(readFileSync(planFile, "utf8")) as { hooks: Hook[] }).hooks;
      return {
        ...run,
        waitMs: slotWaitMs + (run.waitMs ?? 0),
        head,
        // Not after a failed setup: a hook that needs what setup installs would fail, and a hook manager setup never
        // installed would read as `none` and send the person after the wrong cause (`hooksMissingWarning`).
        hookTests: hookTests && !setup ? await runHookTests(project.hookTests, hooks, sandbox) : [],
        gitHooks: hookTests && !setup ? await runGitHookProbe(sandbox) : undefined,
      };
    } finally {
      await recordPeak(sandbox, project.root, runId);
      // Sandcastle's close keeps a worktree with any uncommitted file, and a gate or a hook test leaves one: the
      // kept worktree and its branch would outlive the run, unnamed.
      try {
        await sandbox.exec("git reset -q --hard && git clean -fdq");
      } catch {
        /* closing still has to happen */
      }
      // Sandcastle's close runs `git status` on the host in the worktree: the container is stopped, and the `.git`
      // check and the worktree's records made, before it. A failure throws with the container removed, the worktree
      // and its branch left for a person.
      const when = `before closing the ${label} sandbox`;
      await checkBeforeClose(project, sandbox.worktreePath, when, () => checkGit(when), sandbox.sandboxId).catch(leftBehind);
      unlockWorktree(sandbox.worktreePath);
      await sandbox.close();
      try {
        sh("git", ["branch", "-D", branch]);
        forgetFork(project.root, branch);
      } catch {
        /* never created */
      }
    }
  };
  // In the caller's slot the sandbox is still a sandbox: an extra slot, never waited for, shows it to other runs.
  return ownSlot ? withSlot("sandboxes", `${project.name} ${label}`, gated) : withExtraSlot("sandboxes", `${project.name} ${label}`, gated);
};

// What the closing summary says of a tracked file a gate rewrote, once per path for the run.
export const rewroteLine = (path: string) =>
  `A gate rewrote ${path} and it was put back, so no worktree stays dirty. Add it to .gitignore, or list it under \`generated\` in the project config, so the gate stops rewriting a tracked file.`;

export const gateLine = (gates: Gate[]) => gates.map((g) => `${g.name}=${g.pass ? "pass" : g.timedOut ? "TIMEOUT" : "FAIL"}`).join(" ");

// One line per gate result with the command that ran, in full: a gate that
// reached the network went green unnoticed because only its name and verdict
// were printed. runGates stops early, so `results` is a prefix of `configured`
// and the command is found by position.
// A failed setup step (`setupFailure`) is a red `setup` result of its own, ahead of every gate: its command is the step's.
export const gateResultLines = (configured: { name: string; command: string }[], results: Gate[], failure?: Failure): string[] =>
  results.length === 1 && failure?.name === "setup" && results[0].name === "setup" && !results[0].pass
    ? [`  FAIL  setup  $ ${failure.command}`]
    : results.map((g, i) => `  ${g.pass ? "pass" : g.timedOut ? "TIMEOUT" : "FAIL"}  ${g.name}  $ ${configured[i]?.command ?? ""}`);

// Where gate time goes, per gate. A slow gate runs on every branch, its
// repair passes and the base check, so it is the first place to look when
// sandboxes take long - and the one test runner is usually most of it.
export const gateMs = (result: unknown): Record<string, number> | undefined => {
  const gates = (result as { gates?: Gate[] } | undefined)?.gates;
  const timed = (Array.isArray(gates) ? gates : []).filter((g) => typeof g.ms === "number");
  return timed.length ? Object.fromEntries(timed.map((g) => [g.name, g.ms!])) : undefined;
};
// The failing tests a red gate names, for the closing summary: pytest's
// "FAILED path::test", vitest's and jest's "FAIL path", node:test's TAP
// "not ok N - name" and spec "✖ name (1.2ms)", Go's "--- FAIL: TestName" and
// cargo's "test path::name ... FAILED". Three branches red on the same test
// once read as three separate mysteries; named, they group. Matched line by
// line so a bare "FAIL" line (Go prints one) cannot borrow the next line's word.
// ESLint ends a red lint gate with "✖ N problems (...)": not a test, and two
// lint-red branches would otherwise read as one failing test. oxlint's report
// ("x rule(...): msg", "! rule(...): msg", "Found N warnings and M errors.")
// and its agent report ("path:line:col: error rule(...): msg") match none of
// the patterns as they are (test/failing-tests.test.ts holds both), so a red
// gate of either linter names no test and stays the branch's own.
// node:test's spec reporter ends a red run with a "✖ failing tests:" summary
// that puts "test at <path>:<line>:<col>" above each failing leaf test, so its
// ids there are "path::name", like pytest's, and the base-red check can tell
// whose red it is. The summary is the whole list: the body's "✖" lines before
// it also name the describe suites and parents of a failed test, which are
// not tests. Pairs go by position, never by name, as one name can fail in two
// files. Without the summary (TAP, a summary cut off, Node 20 and 22's TAP
// default with its absolute "location:" paths) the ids name no file, and the
// red stays the branch's own.
const SPEC_FAILED = /^\s*✖ (?!failing tests:|\d+ problems? \()(.+?)(?: \([\d.]+m?s\))?$/;
// vitest's workspace projects put a label after FAIL: "|web|" without colour, a bare "web" badge with it; a project
// named after a scoped package is "@acme/web". The label is skipped,
// a bare word only when a file follows that is not a duration: Go's "FAIL<TAB>mymod<TAB>0.004s" is a package, and
// its "0.004s" would pass for a file.
const FAIL_LINE = /^\s*FAIL\s+(?:\|[^|\s]+\|\s+|(?=(?:@[^\s/]+\/)?[^\s/.]+\s+(?!\d+(?:\.\d+)?m?s(?:\s|$))[^\s/][^\s]*\.[A-Za-z0-9]+(?:\s|$))(?:@[^\s/]+\/)?[^\s/.]+\s+)?(\S+)/;
const FAILING_TEST_LINE = [
  /^(?:FAILED|ERROR)\s+(\S+)/,
  FAIL_LINE,
  /^\s*not ok \d+ - (.+?)(?:\s+#.*)?$/,
  SPEC_FAILED,
  /^\s*--- FAIL: (\S+)/,
  /^test (\S+) \.\.\. FAILED$/,
];
/** True when a single output line is a failing-test match (the patterns `failingTests` reads). */
export const namesFailingTest = (line: string) => FAILING_TEST_LINE.some((re) => re.test(line));
/** How many failing tests `failingTests` names by default: a list this long may have been cut, so it is not the whole set. */
export const FAILING_TESTS_SHOWN = 5;
const SPEC_SUMMARY = /^✖ failing tests:$/;
const SPEC_LOCATION = /^test at (.+):\d+:\d+$/;
const CLIPPED = /^\[\.\.\. \d+ characters cut \.\.\.\]$/;
const idsOf = (line: string) => FAILING_TEST_LINE.map((re) => re.exec(line)?.[1]).filter((id): id is string => id !== undefined);
// `limit`: the base-red check reads the base's whole list (Infinity): a branch's test sixth on it is still the base's.
export const failingTests = (output: string, limit = FAILING_TESTS_SHOWN) => {
  // A runner colours its output when it has no TTY and no NO_COLOR (vitest does), which hides its FAIL lines.
  const lines = stripVTControlCharacters(output).split("\n").map((line) => line.replace(/\r$/, ""));
  const header = lines.findIndex((line) => SPEC_SUMMARY.test(line));
  // A summary `clip` cut through is not the whole list: a test it lost could be the branch's own.
  const summary = header >= 0 && lines.slice(header).some((line) => CLIPPED.test(line)) ? -1 : header;
  if (summary < 0) return [...new Set(lines.flatMap(idsOf))].slice(0, limit);
  const before = lines.slice(0, summary).flatMap((line) => (SPEC_FAILED.test(line) ? [] : idsOf(line)));
  const listed: string[] = [];
  let at: string | undefined;
  for (const line of lines.slice(summary + 1)) {
    const name = line.startsWith("✖ ") ? SPEC_FAILED.exec(line)?.[1] : undefined;
    // A file that failed to load is listed under its own path, which is the id.
    if (name !== undefined) listed.push(at === undefined || name === at ? name : `${at}::${name}`);
    at = SPEC_LOCATION.exec(line)?.[1];
  }
  return [...new Set([...before, ...listed])].slice(0, limit);
};

/**
 * The failing tests of one red run, for judging a flake: never from a clipped output, where a test missing from the
 * list may only be in the part that was cut. `tests` when `runGates` read them from the whole output; else the
 * output's own when it holds no clip marker (a Failure built elsewhere: a setup failure, a forced red); else none,
 * which the readers below treat as unreadable.
 */
export const wholeTests = (f: Failure): string[] =>
  f.rerun ? f.rerun.tests ?? [] : f.tests ?? (f.output.split("\n").some((line) => CLIPPED.test(line)) ? [] : failingTests(f.output, Infinity));

/**
 * Whether a red re-run failed on tests the first red did not name at all: a flake each time, so the gate is run once
 * more rather than repaired. Both lists must be readable (a gate with no test ids, lint or types, says nothing about
 * flakiness) and share no test.
 */
export const disjointReds = (first: Failure, rerun: Failure) => {
  const a = wholeTests(first);
  const b = wholeTests(rerun);
  return a.length > 0 && b.length > 0 && !a.some((t) => b.includes(t));
};

/**
 * The test ids that went red on one run of a gate and were green on a later one, from the red runs in order and
 * whether the last run was green. A run whose red names no tests hides what a later run did with the ones before
 * it, so the ids before an unreadable red are left out: only what is known is kept.
 */
export const flakedTests = (reds: Failure[], greenAfter: boolean) => {
  const runs = reds.map(wholeTests);
  const flaked: string[] = [];
  for (const [i, ids] of runs.entries()) {
    const later = runs.slice(i + 1);
    if (!greenAfter && !later.length) continue;
    if (later.some((l) => l.length === 0)) continue;
    for (const id of ids) if (!later.some((l) => l.includes(id)) && !flaked.includes(id)) flaked.push(id);
  }
  return flaked;
};

/**
 * A landing gate's tests that went red on its run and green on the re-run inside the same slot, added to `kept` (the
 * ticket's `flaked` so far, its entries first, each id once). Undefined when the result is no red-then-green: green with no
 * re-run, a re-run that is red too, or a port that ran no re-run.
 */
export const landingFlaked = (result: GateRun, kept: string[] | undefined): string[] | undefined => {
  const red = result.rerunOf?.failure;
  if (!red || result.failure) return undefined;
  return [...new Set([...(kept ?? []), ...flakedTests([red], true)])];
};

/** The three runs' failing tests, for the repair prompt: a gate red on different tests in its first two runs, then red again. */
export const threeRunsNote = (name: string, reds: Failure[]) => {
  const cap = 20;
  const lines = reds.map((f, i) => {
    const ids = wholeTests(f);
    // A third red with no readable test ids (a crash, a load failure) still gets its line, said as such.
    if (!ids.length) return `- run ${i + 1}: no test ids in its output`;
    return `- run ${i + 1}: ${ids.slice(0, cap).join(", ")}${ids.length > cap ? `, and ${ids.length - cap} more` : ""}`;
  });
  const last = reds[reds.length - 1];
  const below = last?.rerun ? "the first run's (the gate's full command), not the third run's, which ran only the failing tests" : "the third run's only";
  return `The ${name} gate ran three times: its first two runs went red on different tests, and the third went red too, so the output below is ${below}. The failing tests of each run:\n${lines.join("\n")}\n\n`;
};

/**
 * The failing tests across a red run's gates, for the end-of-run verify's excerpt and summary: at most
 * `FAILING_TESTS_SHOWN` names, and `more` when the output named others. Each gate is read whole first: a list
 * cut at the limit inside `failingTests` could not say there were more. The ids are the uncut ones (`wholeTests`): a
 * clipped output no longer shows a test its `tests` hold.
 */
export const verifyFailing = (failures: GateRun["failures"]) => {
  const all = [...new Set(failures.flatMap(wholeTests))];
  return { tests: all.slice(0, FAILING_TESTS_SHOWN), more: all.length > FAILING_TESTS_SHOWN };
};

// A test runner's own timeout wording: vitest's "Test timed out in 30000ms", jest's "Exceeded timeout of 5000 ms for a
// test", node:test's "test timed out after 30000ms", and `claude plugin test`'s "Error: timed out after 20000 ms" on a line
// of its own. Nothing else counts: a gate's own timeout (exit 124, "timed out after N min") is a hang.
const TEST_TIMEOUT = /Test timed out in \d|Exceeded timeout of \d|test timed out after \d|^\s*(?:Error: )?timed out after \d+ ?ms\b/i;
/** A gate that ran this many times its recorded time was slowed by load, not changed by the merge (`likelyLoad`). */
export const LOAD_FACTOR = 3;

// jest's "● suite › name" heads each failing test's error under the file's one FAIL line.
const JEST_TEST = /^\s*● (?!Console$)/;

/**
 * Whether every failing test a gate's output names failed by timing out: each one's own lines, from its failing-test
 * line to the next, hold a timeout line. Counting timeout lines against tests read one timeout beside an assertion
 * as all timeouts, as node:test's spec reporter and vitest print each failure's error twice (node:test's "failing
 * tests:" summary, vitest's arrow under the test and its "Failed Tests"). Only node:test's summary is read when it
 * is there: its body also names the parents of a failed test, whose error is no timeout. jest's tests are its "●"
 * lines, not the file's FAIL line above them. Output that names no test counts on any timeout line.
 */
export const onlyTimeouts = (output: string) => {
  const lines = stripVTControlCharacters(output).split("\n").map((line) => line.replace(/\r$/, ""));
  const summary = lines.findIndex((line) => SPEC_SUMMARY.test(line));
  const read = summary >= 0 ? lines.slice(summary + 1) : lines;
  const head = read.some((line) => JEST_TEST.test(line)) ? (line: string) => JEST_TEST.test(line) : namesFailingTest;
  const starts = read.flatMap((line, i) => (head(line) ? [i] : []));
  if (!starts.length) return read.some((line) => TEST_TIMEOUT.test(line));
  return starts.every((start, k) => read.slice(start, starts[k + 1] ?? read.length).some((line) => TEST_TIMEOUT.test(line)));
};

/**
 * Whether a red verify is likely the machine's load: every failure is a test timeout (`onlyTimeouts`, for every red
 * gate), or a red gate ran `LOAD_FACTOR` times its recorded time. `recorded` is the gates' ms from the landing that
 * gated this tree, else the run's base gates; a gate with no record is judged by its timeouts only.
 */
export const likelyLoad = (failures: GateRun["failures"], gates: Gate[], recorded: Record<string, number> = {}): boolean => {
  const timeouts = failures.length > 0 && failures.every((f) => onlyTimeouts(f.output));
  const red = new Set([...failures.map((f) => f.name), ...gates.filter((g) => !g.pass).map((g) => g.name)]);
  const slow = gates.some((g) => red.has(g.name) && typeof g.ms === "number" && typeof recorded[g.name] === "number" && recorded[g.name] > 0 && g.ms >= LOAD_FACTOR * recorded[g.name]);
  return timeouts || slow;
};

/**
 * Whether a ticket gate's red is the machine's load: at least one failure, every failure a test timeout (`onlyTimeouts`),
 * none of them a gate's own time bound (exit 124: a hang, which never gets a re-gate as it never gets a repair), and the
 * pass read high machine-wide CPU pressure (`cpuHigh`). Judged on the run itself: in a `rerunOf` chain, the last run's.
 */
export const loadMade = (run: GateRun): boolean =>
  run.failures.length > 0 && run.failures.every((f) => f.exitCode !== 124 && onlyTimeouts(f.output)) && cpuHigh(run);

/**
 * The failing tests of a landing's red failure, at most `limit`: the targeted re-run's own when the failure carries one
 * (`Failure.rerun`; none when its output may have been cut), else the output's.
 */
export const redTests = (f: Failure, limit = FAILING_TESTS_SHOWN): string[] =>
  f.rerun ? (f.rerun.tests ?? []).slice(0, limit) : failingTests(f.output, limit);

/**
 * The failure text a landing blames files by (`redSubject`): the output, or for a failure that carries a targeted re-run
 * (`Failure.rerun`) one failure line per test that run named, so a test only the first run named blames nothing.
 */
export const redEvidence = (f: Failure): string => (f.rerun ? (f.rerun.tests ?? []).map((t) => `FAILED ${t}`).join("\n") : f.output);

/**
 * The file a failing test's id names, or undefined when it names none. pytest's "path::test",
 * vitest's and jest's "FAIL path" and node:test's summary "path::name" do; node:test's bare "name",
 * Go's "TestName" and cargo's "mod::name" do not, and a guess from a test's title would call a
 * branch's own red the base's. Relative paths inside the repo only: one through "../" is not the repo's.
 */
export const failingTestFile = (id: string) => {
  const file = id.split("::")[0].replace(/^\.\//, "");
  return /^[^\s/][^\s]*\.[A-Za-z0-9]+$/.test(file) && !file.split("/").includes("..") ? file : undefined;
};

// The red gates of a result, or undefined for a step that is not a gate run.
// A timings line once said `ok: true` for a red gate run, because `ok` meant
// only that the step did not throw; anything reading it for pass/fail was wrong.
export const gateRed = (result: unknown): string[] | undefined => {
  const gates = (result as { gates?: Gate[] } | undefined)?.gates;
  return Array.isArray(gates) ? gates.filter((g) => !g.pass).map((g) => g.name) : undefined;
};

/**
 * A gate step's timings lines: one, or for a run that re-ran its red gate inside its slot (`rerunOf`), the red run's
 * line and then the re-run's, as two separate runs wrote them. One line for both read as a single green pass: the
 * ticket card lost the red run, and the closing summary the memory pressure read while it went red. A third run in the
 * same slot (`rerunOf.rerunOf`) is a line of its own, oldest first. The wait is the first run's, and each later line has
 * only its own gates; the lines' `ms` sum to the step's. Every line after the first carries `rerun: true`, so a reader can
 * tell a re-run from a requeued ticket's second pass, which is no re-run.
 */
export const timingLines = <L extends { ms: number; waitMs?: number; loadHeldMs?: number }>(line: L, result: unknown): Record<string, unknown>[] => {
  const r = result as GateRun | undefined;
  if (!r?.rerunOf || !Array.isArray(r.gates)) return [line];
  // The earlier runs, oldest first, then the result itself.
  const runs: (GateRun & { ms?: number })[] = [];
  for (let run: (GateRun & { ms?: number }) | undefined = r.rerunOf; run; run = run.rerunOf) runs.unshift(run);
  if (runs.some((run) => typeof run.ms !== "number")) return [line];
  const { waitMs, loadHeldMs, ...rest } = line;
  // The later runs' figures, which an earlier run's line must not carry: absent there unless that run has its own.
  const { gates: _gates, peakMib: _peak, pressureSome: _some, pressureFull: _full, cpuSome: _cs, cpuSomeMean: _csm, cpuMachine: _cm, cpuMachineMean: _cmm, cpuEstimate: _ce, red: _red, ...common } = rest as Record<string, unknown>;
  let left = line.ms;
  // Undefined values are left out of the line by `JSON.stringify`.
  const lines: Record<string, unknown>[] = runs.map((run, i) => {
    const ms = Math.min(Math.max(0, Math.round(run.ms!)), left);
    left -= ms;
    const redGates = gateRed(run);
    return { ...common, ms, ...(i === 0 && waitMs ? { waitMs } : {}), ...(i === 0 && loadHeldMs ? { loadHeldMs } : {}), ...(i > 0 ? { rerun: true } : {}), ok: false, gates: gateMs(run), peakMib: peakOf(run), ...pressureFields(pressureOf(run)), ...cpuFields(cpuOf(run)), red: redGates?.length ? redGates : undefined };
  });
  // The result's own gates: from the red gate on, the passes before it are the first run's.
  const first = runs[0];
  const redAt = first.failure ? first.gates.findIndex((g) => g.name === first.failure!.name) : -1;
  return [...lines, { ...rest, ms: left, rerun: true, gates: gateMs({ gates: r.gates.slice(Math.max(0, redAt)) }) }];
};

/**
 * The `ms`, `waitMs` and `loadHeldMs` of a step's timings line, given its elapsed time. A gate run's slot wait is
 * `waitMs`, not part of `ms`: a ticket that queued behind others for a slot once recorded the queue
 * as gate time, which `typicalTimes`, the status view's "twice the usual" age and the estimate read. Its hold for the
 * machine's CPU pressure (`LOAD_PAUSE`) is `loadHeldMs`, out of `ms` the same way and never part of `waitMs`.
 */
export const stepTimes = (elapsed: number, result: unknown): { ms: number; waitMs?: number; loadHeldMs?: number } => {
  const r = result as { waitMs?: unknown; loadHeldMs?: unknown } | undefined;
  const waitMs = typeof r?.waitMs === "number" && r.waitMs > 0 ? Math.min(Math.round(r.waitMs), elapsed) : 0;
  const loadHeldMs = typeof r?.loadHeldMs === "number" && r.loadHeldMs > 0 ? Math.min(Math.round(r.loadHeldMs), elapsed - waitMs) : 0;
  return { ms: elapsed - waitMs - loadHeldMs, ...(waitMs ? { waitMs } : {}), ...(loadHeldMs ? { loadHeldMs } : {}) };
};

/**
 * A step's times with a wait that came before it began added to `waitMs`: a sent-back ticket waits for the
 * tickets ahead of its resolve before its `setup` step starts, so `elapsed` never held that wait, and a wait
 * left off the setup line showed nowhere at all.
 */
export const withQueued = <T extends { ms: number; waitMs?: number }>(times: T, queued: number | undefined): T => {
  const q = typeof queued === "number" && queued > 0 ? Math.round(queued) : 0;
  return q ? { ...times, waitMs: (times.waitMs ?? 0) + q } : times;
};
/**
 * The phase of a landing gate's timings line (a tree merged in the landing worker's sandbox). Apart from
 * `gates`, a ticket's own passes: landings run one after another on one worker, so they are summed on
 * their own, and are no part of a ticket's pipeline time.
 */
export const LANDING_GATES = "landing gates";

/**
 * The phase of a landing's own timings line: one per landing that reached its merge, whatever it ended in (a
 * fast-forward, a conflict, a red tree). Its `ms` is the landing less its slot wait, which is `waitMs`; the landing
 * gates it ran are lines of their own (`LANDING_GATES`) and are in its `ms` too, so a sum of a ticket's
 * time leaves this line out, as it leaves out the landing gates, or it counts them twice.
 */
export const LANDING = "landing";

/**
 * Appends a landing's timings line (`LANDING`): `elapsed` is the landing's whole time, `slotWaitMs` how long it waited
 * for a machine-wide sandbox slot (0 for a fast-forward, which takes none, and for a conflict found on the host
 * before one), `result` the kind of ending `landOne` returned. Without it a landing that waited minutes for a slot
 * and then found a conflict ran no gate and left no line at all.
 */
export const writeLandingLine = (
  timings: string, who: { run: string; project: string; issue: string; carried?: boolean; unreviewed?: boolean }, took: { elapsed: number; slotWaitMs: number }, result: { ok: boolean; kind: string },
) => {
  const line = {
    ts: new Date().toISOString(), run: who.run, project: who.project, issue: who.issue, phase: LANDING, ...stepTimes(took.elapsed, { waitMs: took.slotWaitMs }), ok: result.ok, result: result.kind,
    ...(who.carried ? { carried: true } : {}),
    ...(who.unreviewed ? { unreviewed: true } : {}),
  };
  appendFileSync(timings, JSON.stringify(line) + "\n");
};

/**
 * The phase of the timings line for the gate run on the base's tip that a ticket's red asked for (`redOnBase`). Apart
 * from `gates`, a ticket's own passes: it is the run's check of the base, which a ticket waits on.
 */
export const BASE_RED = "base-red";

/**
 * Runs a landing gate and appends its timings line (`LANDING_GATES`, the slot wait out of `ms` as in
 * `stepTimes`) to `timings`, whether it came back red or threw. Not the run's `timed`: that writes the
 * ticket's state, and a ticket landing already holds the landing stage `landOne` wrote.
 */
export const timedLandingGate = <T>(
  timings: string, who: { run: string; project: string; issue: string; carried?: boolean; unreviewed?: boolean }, fn: () => Promise<T>,
): Promise<T> => timedGate(LANDING_GATES, timings, who, fn);

/**
 * `timedLandingGate` for any phase: a gate run that is no state of its ticket (the landing's, the base check a red
 * gate asks for - `BASE_RED`) still leaves its line, so the time it took is on record.
 */
export const timedGate = async <T>(
  phase: string, timings: string, who: { run: string; project: string; issue: string; carried?: boolean; unreviewed?: boolean }, fn: () => Promise<T>,
): Promise<T> => {
  const since = Date.now();
  let result: T | undefined;
  let done = false;
  try {
    result = await fn();
    done = true;
    return result;
  } finally {
    const red = done ? gateRed(result) : undefined;
    const gateTimes = done ? gateMs(result) : undefined;
    const peakMib = done ? peakOf(result) : undefined;
    const pressure = done ? pressureFields(pressureOf(result)) : {};
    const cpu = done ? cpuFields(cpuOf(result)) : {};
    const line = {
      ts: new Date().toISOString(), run: who.run, project: who.project, issue: who.issue, phase, ...stepTimes(Date.now() - since, result), ok: done && !red?.length,
      ...(who.carried ? { carried: true } : {}),
      ...(who.unreviewed ? { unreviewed: true } : {}),
      ...(gateTimes ? { gates: gateTimes } : {}),
      ...(peakMib ? { peakMib } : {}),
      ...cpu,
      ...pressure,
      ...(red?.length ? { red } : {}),
    };
    // A landing gate re-run inside its slot is a line of its own after the red run's (`timingLines`).
    appendFileSync(timings, timingLines(line, result).map((l) => JSON.stringify(l) + "\n").join(""));
  }
};

const gateTimeLine =(gates: Gate[]) =>
  [...gates].filter((g) => g.ms !== undefined).sort((a, b) => b.ms! - a.ms!).map((g) => `${g.name} ${seconds(g.ms!)}`).join(", ");

/**
 * Refuses a base branch that names no commit yet (a fresh `git init` with a config): every later step resolves it
 * with `git rev-parse`, which died with a Node stack trace. An OperatorError, so the CLI prints the cause and the fix.
 */
export const assertBaseHasCommit = (project: Pick<Project, "root" | "baseBranch">) => {
  try {
    sh("git", ["rev-parse", "--verify", "--quiet", `${project.baseBranch}^{commit}`], project.root);
  } catch {
    throw new OperatorError(`NOT STARTED: the base branch ${project.baseBranch} has no commit yet. Commit something on ${project.baseBranch} first (or set baseBranch in .sandcastle/config.ts to the branch you work on).`);
  }
};

// A green result holds for as long as nothing it depended on changes: the
// base commit, the image, the config that shapes a sandbox, and the Sandcastle
// that opens it (a new version may mount, or make read-only, what a gate's setup writes).
// `commit` is the one a gate ran on, when that is not what the base names now.
export const baseKey = (project: Project, image: string, planFile: string, commit = sh("git", ["rev-parse", project.baseBranch]), engine = sandcastleVersion()) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        commit,
        engine,
        image,
        project.gates,
        project.setup,
        project.mounts,
        project.hookTests,
        readFileSync(planFile, "utf8"),
      ]),
    )
    .digest("hex");

const baseRecord = (root: string) => join(root, ".sandcastle/.run/base-gates.json");

// Whether the base was green at exactly this key. An unreadable record is a miss.
export const baseCacheHit = (root: string, key: string) => {
  try {
    return JSON.parse(readFileSync(baseRecord(root), "utf8")).key === key;
  } catch {
    return false;
  }
};

// Whether the record at this key also covers the hook tests and the git-hook probe, which only the base check runs.
// A record without the field (an older kit's) covers the gates alone.
const hooksCovered = (root: string, key: string) => {
  try {
    const record = JSON.parse(readFileSync(baseRecord(root), "utf8"));
    return record.key === key && record.hooks === true;
  } catch {
    return false;
  }
};

// A green result is recorded; a red one removes the record. A gate that
// depends on the clock or the network can go red at the same key `sandcastle
// gates` was green at, and a record left behind would have the next run skip
// the check and fan agents out on a base known to be red.
// `hooks` says the green result covered the hook tests and the git-hook probe as well as the gates: only the base check
// runs them, so a landing's or verify's record (gates alone) leaves the next base check its hook checks, which a
// commit that changed a hook file would otherwise have skipped - unless `noteGreenCommit` finds the record before it
// covered them and no file they read changed.
// `run` is this process: a skip says "gated this run" only for a record this run wrote. Not the run record's
// `startedAt`, which every autonomy turn writes afresh, so a drain turn never knew its own run's verify.
const THIS_RUN = `${process.pid}@${Math.round(Date.now() - process.uptime() * 1000)}`;
// `proof` is the commit that result is of, whose gates proved it (a ticket's `#427`, "the base check", "verify") and
// where they ran (`kind`): the end-of-run verify says it when it skips for this record, and a record without one is an
// older kit's. A `ticket-sandbox` proof is a fast-forward's: the ticket's own gates, in the sandbox its agent worked in
// (its git identity, its caches), which a clean gate-only sandbox may not reproduce - so the verify never trusts it.
export type ProofKind = "ticket-sandbox" | "landing-sandbox" | "base" | "verify";
export type GreenProof = { commit: string; by: string; kind: ProofKind };
// `hookRuns` are the commands of the kept hooks that ran cleanly in a passing hook test (`HookTestResult.clean`), which the
// lean hook check reads to drop its unseen-import warning. They travel with `hooks`: a record that covers the hook tests
// keeps the list of the record it covers (same key) or is handed the carried one, and a record that does not has none.
export const noteBaseResult = (root: string, key: string, green: boolean, hooks = false, proof?: GreenProof, hookRuns?: string[]) => {
  const file = baseRecord(root);
  if (!green) return rmSync(file, { force: true });
  // The key names the commit, so the hook files: a gates-only result at the key a base check recorded in full says nothing less.
  const covered = hooks || hooksCovered(root, key);
  const runs = !covered ? [] : (hookRuns ?? (hooksCovered(root, key) ? recordedHookRuns(root) : []));
  mkdirSync(join(root, ".sandcastle/.run"), { recursive: true });
  writeFileSync(file, JSON.stringify({ key, at: new Date().toISOString(), run: THIS_RUN, hooks: covered, hookRuns: runs, ...(proof ? { commit: proof.commit, by: proof.by, kind: proof.kind } : {}) }) + "\n");
};

const recordedHookRuns = (root: string): string[] => {
  try {
    const runs = JSON.parse(readFileSync(baseRecord(root), "utf8")).hookRuns;
    return Array.isArray(runs) ? runs.filter((c): c is string => typeof c === "string") : [];
  } catch {
    return [];
  }
};

const recordedRun = (root: string): string | undefined => {
  try {
    return JSON.parse(readFileSync(baseRecord(root), "utf8")).run;
  } catch {
    return undefined;
  }
};

// A package manifest or lockfile, by name: the project's setup (a `pnpm install`) reads one, and the sandbox the hook
// checks run in is set up from it, so a change to one re-checks the hooks as a change to a hook file does.
const MANIFEST = /^(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|pyproject\.toml|poetry\.lock|uv\.lock|pdm\.lock|Pipfile(\.lock)?|requirements[^/]*\.txt|setup\.(py|cfg)|Cargo\.(toml|lock)|go\.(mod|sum|work)|Gemfile(\.lock)?|composer\.(json|lock)|mix\.(exs|lock)|pom\.xml|build\.gradle(\.kts)?|gradle\.lockfile|[^/]*\.csproj|packages\.lock\.json|deno\.(json|jsonc|lock))$/;

// Whether any file changed between two commits is one the hook tests or the git-hook probe read: the hooks directory
// (`core.hooksPath`, `.husky`, `.git-hooks`, the default protected set), the files the lean plan's kept hooks run, the
// package manifests and lockfiles, and `protectedPaths`. A conservative list, not a trace: anything it does not name
// but a hook reads is a miss the maintainer chose to accept. A diff that cannot be read says yes.
export const hookInputsChanged = (project: Project, planFile: string, from: string, to: string): boolean => {
  let changed: string[];
  try {
    // Raw names, a rename as its delete and its add: a hook moved out of `.husky/` or a non-ASCII hook file is still seen.
    changed = sh("git", ["-c", "core.quotePath=false", "diff", "--name-only", "--no-renames", "-z", from, to], project.root).split("\0").filter(Boolean);
  } catch {
    return true;
  }
  const dirs = [".husky/", ".git-hooks/"];
  try {
    // `--local`: the host's own hooks are switched off through the environment, which a plain read would answer with.
    const configured = sh("git", ["config", "--local", "--get", "core.hooksPath"], project.root);
    const rel = isAbsolute(configured) ? relative(project.root, configured) : posix.normalize(configured);
    if (configured && rel && !rel.startsWith("..") && !isAbsolute(rel)) dirs.push(`${rel.replace(/\/+$/, "")}/`);
  } catch {
    // no core.hooksPath set
  }
  let commands: string[] = [];
  try {
    commands = (JSON.parse(readFileSync(planFile, "utf8")) as { hooks?: Hook[] }).hooks?.map((h) => h.command) ?? [];
  } catch {
    return true;
  }
  return changed.some(
    (f) => dirs.some((d) => f.startsWith(d)) || MANIFEST.test(posix.basename(f)) || protectedAmong(project, [f]).length > 0 || commands.some((c) => c.includes(f)),
  );
};

/**
 * A commit the run's own gates passed on - a landing's merge, which the base now names - is the green
 * base the next turn's check would otherwise gate again, in the one gate slot, minutes later.
 * The record covers the hook tests and the git-hook probe too (so the next check opens no base sandbox) only when
 * the record before it did, at a commit it names, on this image and config, and nothing the hook checks read changed
 * since (`hookInputsChanged`). Anything else - no earlier record, an older kit's without a commit - re-checks.
 * `kind` has no default: a caller that forgot it would otherwise be trusted to skip the verify (`greenProofOfBase`).
 */
export const noteGreenCommit = (project: Project, image: string, planFile: string, commit: string, by: string, kind: ProofKind) => {
  const hooks = hookRecordHolds(project, image, planFile, commit);
  noteBaseResult(project.root, baseKey(project, image, planFile, commit), true, hooks, { commit, by, kind }, hooks ? recordedHookRuns(project.root) : []);
};

// Whether the record on disk covers the hook tests and the git-hook probe at a commit it names, on this image and
// config, with nothing they read changed from that commit to `commit`. No record, or an unreadable one: no.
const hookRecordHolds = (project: Project, image: string, planFile: string, commit: string): boolean => {
  try {
    const prev = JSON.parse(readFileSync(baseRecord(project.root), "utf8"));
    return (
      prev.hooks === true &&
      typeof prev.commit === "string" &&
      prev.key === baseKey(project, image, planFile, prev.commit) &&
      !hookInputsChanged(project, planFile, prev.commit, commit)
    );
  } catch {
    return false;
  }
};

/**
 * The commands of the kept hooks that ran cleanly in a passing hook test, from the base check's record - for the lean
 * hook check, which prints before the base gates and so before this run's hook tests. The record counts at the base's
 * tip when it covers the hook tests there (`hookRecordHolds`): a commit that changed a hook file, a manifest or a
 * lockfile, another image or another plan leaves none, and the check warns as it did.
 */
export const hooksThatRanClean = (project: Project, image: string, planFile: string): string[] => {
  try {
    return hookRecordHolds(project, image, planFile, sh("git", ["rev-parse", project.baseBranch], project.root)) ? recordedHookRuns(project.root) : [];
  } catch {
    return [];
  }
};

/**
 * Whether the green-base record already proves the base's tip on this image and plan: the commit, whose gates ran on
 * it (`by`) and where (`kind`). The end-of-run verify is proof that the merged base is green in a clean gate-only
 * sandbox, so it is skipped when this answers, and only for a proof from one: a landing merged in a landing sandbox,
 * the base check or an earlier verify. A fast-forward's proof (`ticket-sandbox`: the ticket's own gates, run in the
 * sandbox its agent worked in) and a record from an older kit (no `kind`) leave the verify to run, as does a missing
 * record or one at another commit (a landing's failed note is swallowed). The next turn's base check reads the record
 * with `baseCacheHit`, whatever its kind. The key is the record's own test, as the base check's is.
 */
export const greenProofOfBase = (project: Project, image: string, planFile: string): { commit: string; by?: string; kind: ProofKind } | undefined => {
  const commit = sh("git", ["rev-parse", project.baseBranch], project.root);
  if (!baseCacheHit(project.root, baseKey(project, image, planFile, commit))) return undefined;
  try {
    const record = JSON.parse(readFileSync(baseRecord(project.root), "utf8"));
    const kind = record.kind;
    if (kind !== "landing-sandbox" && kind !== "base" && kind !== "verify") return undefined;
    return { commit, ...(typeof record.by === "string" && record.by ? { by: record.by } : {}), kind };
  } catch {
    return undefined;
  }
};

/**
 * Whether the green-base record holds the base's tip on this image and plan, whatever its kind: the gates passed on
 * this commit already (a landing's, the base check's, a fast-forwarded ticket's own), so a gate run on it again would
 * answer the same. The key is the record's own test, as the base check's is (`baseCacheHit`).
 */
export const baseRecordedGreen = (project: Project, image: string, planFile: string): boolean =>
  baseCacheHit(project.root, baseKey(project, image, planFile, sh("git", ["rev-parse", project.baseBranch], project.root)));

/**
 * What the end-of-run verify does: `due` when at least one ticket merged (or a merge regenerated files), and
 * `skipped` when the green-base record already holds a gate-only proof of the tip (`greenProofOfBase`). A run that
 * landed one ticket as a fast-forward records a `ticket-sandbox` proof, which is none, so its verify runs: nothing
 * else would gate that tip in a clean sandbox, and the next turn's base check reads the record of any kind.
 */
export const verifyPlan = (project: Project, image: string, planFile: string, merged: number, regenerated: number): { due: boolean; skipped?: ReturnType<typeof greenProofOfBase> } => {
  if (merged === 0 && regenerated === 0) return { due: false };
  const skipped = greenProofOfBase(project, image, planFile);
  return skipped ? { due: true, skipped } : { due: true };
};

/**
 * The gates on the merged base at the end of a run (`gateBase`, no hook tests). What they say of the
 * commit they ran on is the base's record, as the base check's own result is: green is the next
 * turn's skip, red removes a record that would skip a base known to be red.
 */
export const verifyBase = async (project: Project, image: string, planFile: string, runId?: string, check?: (when: string) => unknown, exclusive?: Exclusive, fresh = true) => {
  // Streamed as a ticket's gates log is, unclipped: the test summary sits at the end of a runner's stdout, where a
  // clipped excerpt cuts, and the per-gate times and the slot wait are what tell a load-made red. This run's log
  // replaces an earlier one, which would read as this run's result; a re-run (`fresh` false) appends, so the first
  // red it was run for stays to compare with.
  const log = join(project.root, VERIFY_LOG);
  if (fresh) rmSync(log, { force: true });
  mkdirSync(dirname(log), { recursive: true });
  // The section header `markLog` (src/run.ts) writes, which this file cannot import: run.ts imports it.
  appendFileSync(log, `\n# gates on the merged ${project.baseBranch} at ${sh("git", ["rev-parse", "--short", project.baseBranch], project.root)} - run ${runId ?? "none"}, ${localStamp()}\n`);
  const gated = await gateBase(project, image, planFile, "verify", false, runId, true, true, check, undefined, exclusive, log);
  appendFileSync(log, `# verify: ${gateLine(gated.gates)}\n`);
  const green = !gated.failures.length && gated.gates.every((g) => g.pass);
  // The commit the sandbox was cut from, not the base's name: a landing since would be a commit nobody gated.
  if (green && gated.head) noteGreenCommit(project, image, planFile, gated.head, "verify", "verify");
  else noteBaseResult(project.root, "", false);
  return gated;
};

/**
 * The end-of-run verify, run again once when it is red and the second result kept, as a ticket's first red gate and a
 * landing's are: a test that timed out beside other runs' suites would otherwise stop the drain and tell the operator
 * not to push. The second run takes its own gates slot, so the first has freed its own before it starts.
 */
export const rerunRedVerify = async <R extends { gates: Gate[]; failures: GateRun["failures"] }>(run: (fresh: boolean) => Promise<R>, say: (line: string) => void): Promise<R> => {
  const first = await run(true);
  if (!first.failures.length && first.gates.every((g) => g.pass)) return first;
  say(`verify red (${gateLine(first.gates)}) - re-running it once`);
  const second = await run(false);
  say(!second.failures.length && second.gates.every((g) => g.pass) ? "verify red, then green on a re-run - a flake" : "verify red again on the re-run");
  return second;
};

/** Red on the base before any agent ran. Carries each gate's verdict so the run record, and the closing summary, can name the red ones. */
export class BaseRedError extends OperatorError {
  readonly baseGates: { gate: string; ok: boolean }[];
  constructor(message: string, baseGates: { gate: string; ok: boolean }[]) {
    super(message);
    this.baseGates = baseGates;
  }
}

/** Where the verify (the gates on the merged base at the end of a run) streams its output (`verifyBase`). */
export const VERIFY_LOG = ".sandcastle/logs/verify-gates.log";

/**
 * The Dockerfiles a run's merges changed between `from` and `to` (commits on the base): the kit's base and
 * agents images (`docker/base.Dockerfile`, `docker/agents.Dockerfile`) and the project's own layer (the
 * config's `dockerfile`). The run's image is built before the first landing, so the verify gates the merged
 * tree on an image without them; the closing summary says so. A path git cannot place is no change: nothing here may fail a run that has landed.
 */
export const changedDockerfiles = (project: Pick<Project, "root" | "dockerfile">, from: string, to: string): string[] => {
  const watched = ["docker/base.Dockerfile", "docker/agents.Dockerfile", ...(project.dockerfile ? [project.dockerfile] : [])].map((d) => posix.normalize(d));
  try {
    const changed = new Set(sh("git", ["diff", "--no-renames", "--name-only", from, to], project.root).split("\n").filter(Boolean).map((l) => posix.normalize(l)));
    return [...new Set(watched.filter((d) => changed.has(d)))];
  } catch {
    return [];
  }
};

/**
 * Writes each red gate's full output to `log` (the base gates), or removes it when every gate passed: a log
 * left by an earlier red run would read as this run's result. Returns whether it wrote one.
 */
export const writeGateLog = (log: string, header: string, failures: GateRun["failures"], extra = ""): boolean => {
  if (!failures.length && !extra) {
    rmSync(log, { force: true });
    return false;
  }
  mkdirSync(dirname(log), { recursive: true });
  writeFileSync(log, `${header}\n\n` + failures.map((f) => `===== ${f.name}: ${f.command} (${exitWords(f)})\n${f.output}\n`).join("\n") + extra);
  return true;
};

/**
 * Gates the base branch and throws if any gate is red, with each red gate's
 * output in the log. `cached` skips the check when the same base, image and
 * config were green before. `check` is the `.git` check before its sandbox opens and before it closes, and
 * `beforeOpen` the one before it opens when that is another (`gateBase`).
 */
export const requireGreenBase = async (project: Project, image: string, planFile: string, cached = true, runId?: string, check?: (when: string) => unknown, beforeOpen = check) => {
  assertBaseHasCommit(project);
  const log = join(project.root, ".sandcastle/logs/base-gates.log");
  const key = baseKey(project, image, planFile);
  const base = project.baseBranch;
  // Before the probe's line, and before the cached return: a path no sandbox has reads there as `none`, which is also
  // what a project with no hooks reads, so the base check says why.
  for (const line of hooksPathWarning(project.root)) console.log(line);
  // A landing's or verify's green record covers the gates, and the hook tests and the git-hook probe only when
  // `noteGreenCommit` carried them over from the record before it.
  const gatesGreen = cached && baseCacheHit(project.root, key);
  if (gatesGreen) {
    const commit = sh("git", ["rev-parse", "--short", base]);
    const seen = recordedRun(project.root) === THIS_RUN ? `green at ${commit} already (gated this run)` : "green at this commit and image before";
    if (hooksCovered(project.root, key)) {
      console.log(`Gates on ${base}: ${seen} - not re-run.`);
      return;
    }
    console.log(`Gates on ${base}: ${seen} - gates not re-run; running the hook tests and the git-hook probe in a sandbox, before any agent starts ...`);
  } else console.log(`Gates on ${base}: running every gate on the base commit in a sandbox, before any agent starts ...`);
  let run = await gateBase(project, image, planFile, "base-gates", true, runId, true, !gatesGreen, check, beforeOpen);
  const say = (r: typeof run) => {
    console.log(`Gates on ${base}: ${gateLine(r.gates)}`);
    for (const line of gateResultLines(project.gates, r.gates, r.failure)) console.log(line);
    // None for a setup that failed: no gate ran.
    if (r.gates.some((g) => typeof g.ms === "number")) console.log(`  time per gate, slowest first: ${gateTimeLine(r.gates)}`);
  };
  if (!gatesGreen) say(run);
  // A gate killed at a limit the kit measured itself (`memoryFrom`) is the kit's mistake, not the base's: it runs once more with no
  // limit, and what it measured then is read from the peaks line the first sandbox left (`oomLimitMib`). A limit the person set is
  // theirs, so the red stands. A cached green ran no gate, so it has no kill to answer.
  let rerunWithoutLimit = false;
  if (!gatesGreen && project.memoryFrom === "measured" && typeof project.memory === "number" && run.failures.some((f) => f.oomAtLimit)) {
    console.log(`Gates on ${base}: killed out of memory at the measured ${memoryText(project.memory)} limit - running them once more with no memory limit ...`);
    run = await gateBase({ ...project, memory: false }, image, planFile, "base-gates", true, runId, true, true, check, beforeOpen);
    say(run);
    rerunWithoutLimit = true;
  }
  for (const t of run.hookTests) console.log(`  hook test ${t.pass ? "pass" : "FAIL"}  ${t.name} - ${t.detail}`);
  if (run.gitHooks) console.log(`  ${gitHooksLine(run.gitHooks)}`);
  for (const line of run.gitHooks ? hooksMissingWarning(project.root, run.gitHooks) : []) console.log(line);
  const redHooks = run.hookTests.filter((t) => !t.pass);
  const gitHook = run.gitHooks?.failure;
  const green = !run.failures.length && !redHooks.length && !gitHook;
  // A hook test that ran every hook of this run passed when `green` (a red one removes the record).
  const hookRuns = [...new Set(run.hookTests.flatMap((t) => t.clean))];
  noteBaseResult(project.root, key, green, true, { commit: sh("git", ["rev-parse", base]), by: "the base check", kind: "base" }, hookRuns);
  const commit = sh("git", ["rev-parse", "--short", base]);
  writeGateLog(
    log,
    `# base gates on ${base} at ${commit}, ${new Date().toISOString()}: ${gatesGreen ? "gates green on record, not re-run" : gateLine(run.gates)}` +
      (redHooks.length ? ` hook-tests=${redHooks.length}-FAIL` : "") +
      (gitHook ? ` git-hook=${gitHook.name}-FAIL` : ""),
    run.failures,
    redHooks.map((t) => `===== hook test ${t.name}\n${t.detail}\n`).join("\n") + (gitHook ? `===== git hook ${gitHook.name}\n${gitHook.output}\n` : ""),
  );
  // For the run's "base gates" timings line, as verify's carries them: per-gate times, the slot wait
  // (out of `ms`) and the sandbox's peak and memory pressure.
  if (green) return { gates: run.gates, waitMs: run.waitMs, ...(rerunWithoutLimit ? { rerunWithoutLimit: true as const } : {}), ...(run.loadHeldMs ? { loadHeldMs: run.loadHeldMs } : {}), ...(run.peakMib !== undefined ? { peakMib: run.peakMib } : {}), ...pressureFields(pressureOf(run)), ...cpuFields(cpuOf(run)) };
  for (const f of run.failures) {
    console.log(`\n--- ${f.name} (${exitWords(f)}), last lines:\n${f.output.split("\n").slice(-15).join("\n")}`);
  }
  if (gitHook) {
    console.log(`\nGit hook ${gitHook.name} fails in the sandbox - every agent commit would be refused:\n${gitHook.output.split("\n").slice(-15).join("\n")}`);
    console.log("Add what it needs to the project's Dockerfile (the kit's docs/setup.md: Dockerfile), then `sandcastle gates` again.");
  }
  const red = [...run.failures.map((f) => f.name), ...redHooks.map((t) => `hook test "${t.name}"`), ...(gitHook ? [`git hook ${gitHook.name}`] : [])];
  throw new BaseRedError(
    `Red on ${base} before any agent ran: ${red.join(", ")}. Every branch would fail the same way, ` +
      `so no sandbox started. The cause is on ${base} itself - its code, or the image, setup, lean plan or a hook - not in a ticket: full output in ` +
      `.sandcastle/logs/base-gates.log. Fix it, then \`sandcastle gates\` to check (SKIP_BASE_GATES=1 runs anyway).`,
    [...run.gates.map((g) => ({ gate: g.name, ok: g.pass })), ...redHooks.map((t) => ({ gate: `hook test "${t.name}"`, ok: false })), ...(gitHook ? [{ gate: `git hook ${gitHook.name}`, ok: false }] : [])],
  );
};

// What a red gate said, less the numbers that differ between two runs of the
// same failure (durations, counts, ports). A repair that turns up a different
// failure has made progress; one that leaves the same failure has not.
// A gate whose message says neither word ("the export count says 12, but ...")
// is keyed by all it said: keyed by nothing, two different failures read as
// the same one and the repair loop stopped a pass early.
export const failureKey = (f: { name: string; output: string }) => {
  const lines = f.output.split("\n").map((l) => l.trim()).filter(Boolean);
  const said = lines.filter((l) => /fail|error/i.test(l));
  return `${f.name}\n${(said.length ? said : lines.slice(-20)).map((l) => l.replace(/\d+/g, "N")).join("\n")}`;
};
