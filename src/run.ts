// Everything around a run that is not the pipeline itself: preconditions,
// preflight, prompts, the run record, the log archive and the status pane.

import { type ChildProcess, execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { IterationUsage, LoggingOption } from "@ai-hero/sandcastle";
import { CROSS_REVIEW, CROSS_REVIEW_MODEL, IMPL_MODEL, MODELS_LINE, REVIEW_MODEL } from "./agents.ts";
import type { Project } from "./config.ts";
import { assertBaseHasCommit, type Gate, LANDING, LANDING_GATES } from "./gates.ts";
import { refOf, type Tracker } from "./tracker.ts";
import { herdr, herdrJson, runsStatus, STATUS_COMMAND, statusPaneRecord } from "./herdr.ts";
import { coreMiss, terminalHost } from "./terminal-host.ts";
import { openCoreStatus, RUN_INSTANCE } from "./herdr-core.ts";
import { credentials, credentialSource, KIT, machineSettings, MAX_OUTPUT, sh, staleBaseParents } from "./sandbox.ts";
import { protectedPathsNote } from "./guard.ts";
import { CheckoutRefusal, OperatorError, promptExpansionLine } from "./errors.ts";
import { localStamp } from "./stamp.ts";
import { k, tokenBrief } from "./figures.ts";
import { redact } from "./worktree-lock.ts";
import { commandOf } from "./live-runs.ts";
import { liveness } from "../mod/hooks/run-live.ts";
import type { Settled } from "./usage.ts";
import { GROUPS, isOutcomeKind, type Outcome, type OutcomeEntry, type RunEstimate, type RunRecord, retriedNextTurn, sessionId, type TicketRecord } from "../mod/hooks/run-record.ts";

// How the run was ended, for the record `recordRun` writes at its exit: a SIGINT of a detached
// run is `sandcastle stop`'s, one in a terminal is Ctrl-C; a SIGTERM or SIGHUP is named as it is.
let endedBy: string | undefined;

// Node's default action on SIGHUP, SIGINT and SIGTERM ends the process without
// running exit handlers, so a closed pane or a Ctrl-C lost the end line, run.json's
// finishedAt and the lock releases. The library handles only SIGINT and SIGTERM, and
// only while a sandbox is live: while it listens, leave the teardown to it (a SIGHUP
// is handed over as a SIGTERM); otherwise run the exit handlers once and die by the signal.
// Not `process.exit`: on Node 24 it can deadlock joining V8's platform workers (a concurrent
// Sparkplug or Maglev compile waits for a GC the main thread never runs), after which no signal
// reaches JS again and only SIGKILL ends the process (nodejs/node#66171, open). A signal the
// process re-raises on itself, with its default action back, is ended by the kernel with no join,
// and the shell still sees 129, 130 or 143.
// A detached run (`--detach`) has no terminal to hang up, and a SIGHUP it still gets (the
// shell that started it closing, on a system that sends one to the session) must not end it:
// it stops on `sandcastle stop`, which is a SIGINT.
export const exitOnSignal = () => {
  const mapped = { SIGHUP: "SIGTERM", SIGINT: "SIGINT", SIGTERM: "SIGTERM" } as const;
  const detached = process.env.SANDCASTLE_DETACHED === "1";
  for (const sig of Object.keys(mapped) as (keyof typeof mapped)[]) {
    if (detached && sig === "SIGHUP") {
      process.on(sig, () => {});
      continue;
    }
    const onSignal = () => {
      // Before the library's teardown can end the process: its exit still writes the record.
      // `sandcastle stop` sends SIGINT to any live run: in a terminal it cannot be told from Ctrl-C.
      endedBy ??= sig === "SIGINT" ? (detached ? "sandcastle stop" : "Ctrl-C or `sandcastle stop`") : sig;
      if (process.listenerCount(mapped[sig]) > 1) {
        if (sig === "SIGHUP") process.emit("SIGTERM", "SIGTERM");
        return;
      }
      const code = 128 + osConstants.signals[sig];
      process.exitCode = code;
      process.emit("exit", code);
      // With no listener left Node restores the signal's default action, which ends the process.
      process.removeAllListeners(sig);
      process.kill(process.pid, sig);
    };
    process.on(sig, onSignal);
  }
};

// Lines the library prints that are untrue or off-script for a kit run, reworded.
// Agent branches are never pushed, so its "Could not fetch from origin" showed on
// every resumed branch and read as a network fault; and a kept worktree is the
// kit's to clean, which a hand-run `git worktree remove` bypasses.
const REWORDED: [RegExp, string][] = [
  [/^Could not fetch from origin \(reusing worktree at (.+) as-is, branch '(.+)'\)$/, "Resuming branch '$2' in its kept worktree ($1)"],
  // A scratch worktree (`sandcastle-base-gates-<time>`, a verify's) holds no branch's work and no run resumes it: a stop
  // while one was open once promised the next run would. The run removes its own on exit (`removeOwnScratchOnExit`), but
  // this line comes before that exit's `.git` check and its git calls, either of which can leave one: the exit names it then.
  [/^( *)To clean up: git worktree remove --force .*\/sandcastle-[^/]+$/, "$1To clean up: the run removes this throwaway worktree on exit, or names it for `sandcastle clean` if it cannot"],
  [/^( *)To clean up: git worktree remove --force .+$/, "$1To clean up: `sandcastle clean` - or leave it, and the next `sandcastle run` resumes it"],
];
export const reword = (line: string) => REWORDED.reduce((l, [re, to]) => l.replace(re, to), line);
export const rewordLibraryLines = () => {
  for (const method of ["log", "error"] as const) {
    const write = console[method].bind(console);
    console[method] = (...args: unknown[]) => write(...args.map((a) => (typeof a === "string" ? a.split("\n").map(reword).join("\n") : a)));
  }
};

// ---------------------------------------------------------------------------
// `sandcastle run` arguments - aliases for the TICKETS, DRY_RUN and CONCURRENCY
// variables, which stay the one mechanism. Anything else is refused: a
// silently ignored `run 12 14` burned down the whole queue.
// ---------------------------------------------------------------------------

/**
 * The tickets the environment names: `TICKETS`, or `ISSUES` as the older name it replaced. When
 * both are set `TICKETS` wins, and `note` says so - the run prints it once, so a stale `ISSUES`
 * in a shell profile is not mistaken for the list in use.
 */
export const namedTicketsFromEnv = (env: NodeJS.ProcessEnv = process.env): { list?: string; note?: string } => {
  if (env.TICKETS && env.ISSUES) return { list: env.TICKETS, note: "TICKETS and ISSUES are both set; using TICKETS (ISSUES is the older name)." };
  const list = env.TICKETS || env.ISSUES;
  return list ? { list } : {};
};

const RUN_USAGE = "Usage: sandcastle run [TICKET ...] [--dry] [--concurrency N] [--detach] [--api-key] [--accept-git-config]";

// `detach`, `apiKey` and `acceptGitConfig` are only present when asked for, so the common result keeps its shape.
export const parseRunArgs = (args: string[]): { issues?: string[]; dry: boolean; concurrency?: number; detach?: true; apiKey?: true; acceptGitConfig?: true } => {
  const out: { issues?: string[]; dry: boolean; concurrency?: number; detach?: true; apiKey?: true; acceptGitConfig?: true } = { dry: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--dry") out.dry = true;
    else if (arg === "--detach") out.detach = true;
    else if (arg === "--api-key") out.apiKey = true;
    else if (arg === "--accept-git-config") out.acceptGitConfig = true;
    else if (arg === "--concurrency") {
      const n = args[++i];
      if (n === undefined || !/^[1-9]\d*$/.test(n)) throw new OperatorError(`--concurrency needs a whole number of 1 or more. ${RUN_USAGE}`);
      out.concurrency = Number(n);
    } else if (arg.startsWith("-")) throw new OperatorError(`Unknown argument "${arg}" for sandcastle run. ${RUN_USAGE}`);
    // Ticket-file ids are slugs, so an id is not required to be numeric.
    else (out.issues ??= []).push(arg);
  }
  return out;
};

// ---------------------------------------------------------------------------
// Keep awake - a machine that idles to sleep freezes every sandbox mid-turn,
// and an unattended run is the one nobody is there to wake. On by default;
// KEEP_AWAKE=0 for one run, or "keepAwake": false in the machine's
// config.json, leaves it to the energy settings. It is a machine setting, not
// a project one: a committed config.ts would decide it for every teammate's
// laptop. The helper is tied to this process's pid, so it ends with the run
// even when the run is killed. A closed laptop lid still sleeps.
// ---------------------------------------------------------------------------

// How long the inhibitor must survive to count as on. `-h` alone passes where the real call fails
// at once (systemd with no system bus, as in WSL without systemd or a container; BusyBox's tail
// with no --pid), so the start line said on for an inhibitor already gone. Short, as it holds up
// the run's start.
const KEEP_AWAKE_SETTLE_MS = 250;

// The latest inhibitor this process started, if it is still held, and whether a pause let it go.
let inhibitor: ChildProcess | undefined;
// The inhibitor still settling (its first KEEP_AWAKE_SETTLE_MS), so a release in that window ends it too.
let settling: { child: ChildProcess; released: boolean } | undefined;
let released = false;

/**
 * A start line a later turn of the same run says only when it differs from the one an earlier turn said under
 * the same `key`: the versions, the CPU limit and the pauses are the same in turns 2-4 and push each turn's ticket
 * list and estimate away from its summary. `memo` is the run's (`TurnOptions.startLines`); with none, a single turn
 * with no loop, every line is printed. Returns whether it printed, so the turn can count what it left out.
 */
export const sayStart = (memo: Map<string, string> | undefined, key: string, line: string, print: (line: string) => void = console.log): boolean => {
  if (memo?.get(key) === line) return false;
  memo?.set(key, line);
  print(line);
  return true;
};

/**
 * The start line that tells the operator the base is the run's. The guard cannot tell a person's
 * commit on the base from a sandbox's, so one made mid-run stops the run (pipelines in flight
 * finish, nothing more lands) and the tokens spent on them buy nothing until a re-run. Worktrees share
 * `.git/config`, and a person told to use another worktree gave a branch an upstream there and
 * stopped a drain run (#451): the guard reads the file by key now and lets that one through, so the
 * line says what still stops it.
 */
export const baseIsTheRunsLine = (base: string) =>
  `Do not commit, pull or merge on ${base} in this checkout until the run ends (use another worktree): the guard cannot tell your commit from a sandbox's, and stops the run. Worktrees share .git/config: an upstream for your own branch there (\`git worktree add\` from a remote branch, \`git push -u\`, \`gh pr create\`) is fine, but any other change to it stops the run - a remote, a hook path, an include, or an upstream on ${base} or an agent/issue-* branch.`;

/**
 * Whether this machine is WSL: Linux with `WSL_DISTRO_NAME` set or "microsoft" in the kernel's
 * release string. Under WSL, Windows decides when the PC sleeps, so an inhibitor inside the Linux VM
 * can never keep it awake. Pure over its inputs, so a test gives each.
 */
export const isWsl = (platform: string, env: Record<string, string | undefined>, osrelease: () => string): boolean =>
  platform === "linux" && ((env.WSL_DISTRO_NAME ?? "") !== "" || /microsoft/i.test(osrelease()));

const readOsrelease = (): string => {
  try {
    return readFileSync("/proc/sys/kernel/osrelease", "utf8");
  } catch {
    return "";
  }
};

// The answer a failure or WSL gave this process, so each later turn neither probes the helper nor
// starts it to wait out the settle and fail the same way. "not found" is not kept: the helper may be
// installed between turns.
let remembered: string | undefined;

/** Forgets the remembered keep-awake answer (for tests: the state is the module's). */
export const resetKeepAwake = () => {
  remembered = undefined;
};

export const keepAwake = async (opts?: { wsl?: boolean }): Promise<string> => {
  if ((process.env.KEEP_AWAKE ?? (machineSettings().keepAwake === false ? "0" : "1")) === "0") {
    return "off - the machine's energy settings apply";
  }
  if (remembered !== undefined) return remembered;
  if (opts?.wsl ?? isWsl(process.platform, process.env, readOsrelease)) {
    return (remembered = "off - under WSL, Windows decides when the PC sleeps: keep it awake in Windows' power settings");
  }
  const pid = String(process.pid);
  const [cmd, args] =
    process.platform === "darwin"
      ? ["caffeinate", ["-i", "-w", pid]]
      : ["systemd-inhibit", ["--what=idle:sleep", "--who=sandcastle", "--why=sandcastle run", "tail", `--pid=${pid}`, "-f", "/dev/null"]];
  if (spawnSync(cmd, ["-h"], { stdio: "ignore" }).error) return `off - ${cmd} not found`;
  // Each turn of a multi-turn run asks again: one inhibitor already holding is the answer, or a later
  // release would end only the newest and the machine would never sleep while paused.
  if (inhibitor && inhibitor.exitCode === null && inhibitor.signalCode === null) return `on (${cmd})`;
  const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
  const attempt = { child, released: false };
  settling = attempt;
  // The helper's own words say why it failed (a polkit refusal, no system bus): the first non-empty line.
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { if (stderr.length < 4096) stderr += chunk; });
  child.stderr?.on("error", () => {});
  const ended = new Promise<boolean>((resolve) => {
    child.on("error", () => resolve(true));
    // "close", not "exit": the stderr has been read to its end by then.
    child.on("close", () => resolve(true));
  });
  child.unref();
  (child.stderr as unknown as { unref?: () => void } | null)?.unref?.();
  let timer: NodeJS.Timeout | undefined;
  const settled = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), KEEP_AWAKE_SETTLE_MS); });
  const failed = await Promise.race([ended, settled]);
  clearTimeout(timer);
  if (settling === attempt) settling = undefined;
  if (!failed && !attempt.released) {
    inhibitor = child;
    released = false;
    // Nothing reads it from here on; a pipe nobody drains must not hold the helper up.
    child.stderr?.destroy();
    return `on (${cmd})`;
  }
  const cause = stderr.split("\n").map((l) => l.trim()).find((l) => l !== "");
  const answer = cause ? `off - ${cmd} failed: ${cause}` : `off - ${cmd} failed`;
  // A pause deliberately stopped this helper; caching that as a failure would disable the resume.
  if (!attempt.released) remembered = answer;
  return answer;
};

/**
 * A paused run with nothing in flight lets the machine sleep: the inhibitor ends. Nothing when none
 * is held (keep-awake was off, or already released).
 */
export const releaseAwake = () => {
  if (settling) {
    settling.released = true;
    settling.child.kill();
    settling = undefined;
    released = true;
  }
  if (!inhibitor) return;
  inhibitor.kill();
  inhibitor = undefined;
  released = true;
};

/** Holds the machine awake again when a pause released it, as a resume does. Nothing otherwise. */
export const holdAwake = async (opts?: { wsl?: boolean }) => {
  if (released) await keepAwake(opts);
};

// Porcelain lines (`XY path`) of everything staged, unstaged or untracked. Not sh(): its trim
// would eat the first line's leading status column.
export const dirtyFiles = (root: string): string[] =>
  execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8", maxBuffer: MAX_OUTPUT })
    .split("\n")
    .filter(Boolean);

// What an earlier git left half-done in the repo: a lock file no git process holds any more, or a merge
// that was never finished or aborted. `git status` prints nothing for either, so the tree looks clean,
// yet every merge into it then fails: the lock refuses the index write, and MERGE_HEAD makes git say
// "commit your changes before you merge", which names the branch and not the repo.
export const gitLeftovers = (root: string): { file: string; what: string }[] => {
  const found: { file: string; what: string }[] = [];
  for (const [name, what] of [
    ["index.lock", "a lock file git left behind"],
    ["MERGE_HEAD", "a merge that was never finished or aborted"],
  ] as const) {
    // `--git-path` is relative to the working directory, and follows a linked worktree's own git directory.
    const file = resolve(root, sh("git", ["rev-parse", "--git-path", name], root));
    if (existsSync(file)) found.push({ file, what });
  }
  return found;
};

// What to do about each leftover, in order: the lock first, as `git merge --abort` needs the index lock too.
// Only the files that are there: with a lock and no MERGE_HEAD, `git merge --abort` says there is no merge to abort.
export const leftoverSteps = (left: { file: string; what: string }[]) =>
  `Once no git process is running, ${left.map((l) => (l.file.endsWith("index.lock") ? `remove ${l.file}` : "run `git merge --abort`")).join(", then ")}, then run again.`;

// The files under .sandcastle/ the kit reads from the project or from a branch. Untracked, one would be
// missing on main and in every worktree, so it refuses a start like any other dirty file.
const KIT_READS = [".sandcastle/config.ts", ".sandcastle/rules.md", ".sandcastle/Dockerfile", ".sandcastle/.gitignore"];

// What of `dirtyFiles` refuses a start. An untracked path strictly under .sandcastle/ passes: every landing is
// held from that directory (a default protected path), so no merge writes there and an untracked file cannot
// clash with one. A tracked change there, the directory untracked as a whole (`?? .sandcastle/`), and an
// untracked file the kit reads (KIT_READS, plus the config's `rules` and `dockerfile` paths in `reads`) still refuse.
// Porcelain paths are relative to the repository root: in a project below it (`?? sub/.sandcastle/x`) nothing
// matches and the line refuses, which is safe. A quoted path (git quotes unusual characters) refuses as well,
// so nothing passes on a misread.
export const blockingDirtyFiles = (lines: string[], reads: string[] = []): string[] => {
  const kept = new Set([...KIT_READS, ...reads.map((r) => posix.normalize(r.replaceAll("\\", "/")))]);
  return lines.filter((l) => {
    if (!l.startsWith("?? ")) return true;
    const path = l.slice(3);
    if (!path.startsWith(".sandcastle/") || path === ".sandcastle/" || path.startsWith('"')) return true;
    // git prints a wholly untracked directory once (`?? .sandcastle/prompts/`): it refuses when a file the kit reads is inside it.
    return path.endsWith("/") ? [...kept].some((k) => k.startsWith(path)) : kept.has(path);
  });
};

// Every merge lands in the primary checkout, so it has to be clean and on the base branch.
// An OperatorError, so the CLI prints a message: a stack trace read as a kit bug, and
// without the file list the operator had to run git status to find a stray lockfile. A CheckoutRefusal
// (the base with no commit aside, which `assertBaseHasCommit` shares), so a later autonomy turn can tell
// a busy checkout from a safety stop and end the run as the turn before it did.
export const assertCleanBase = (project: Project) => {
  // First: a leftover lock or merge makes the files below read as dirty or clean for no reason a person can see.
  const left = gitLeftovers(project.root);
  if (left.length > 0) {
    throw new CheckoutRefusal(
      `NOT STARTED: git left something half-done in this repo, and every landing would fail on it:\n${left.map((l) => `  ${l.file} (${l.what})`).join("\n")}\n${leftoverSteps(left)}`,
      "git left something half-done",
      left.map((l) => relative(project.root, l.file)),
    );
  }
  // Before the dirty files and the branch name: on a branch with no commit git cannot name the branch either.
  // Only for such a checkout: a base that is missing while another branch is checked out is the wrong-branch refusal below.
  let born = true;
  try {
    sh("git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], project.root);
  } catch {
    born = false;
  }
  if (!born) assertBaseHasCommit(project);
  const all = dirtyFiles(project.root);
  const dirty = blockingDirtyFiles(all, [project.rules, project.dockerfile].filter((r): r is string => typeof r === "string"));
  if (dirty.length > 0) {
    const shown = dirty.slice(0, 10).map((l) => `  ${l}`);
    if (dirty.length > 10) shown.push(`  ... and ${dirty.length - 10} more`);
    throw new CheckoutRefusal(
      `NOT STARTED: the working tree is dirty. The run merges into it - commit or stash first.\n${shown.join("\n")}`,
      "the working tree is dirty",
      // `git status --porcelain`'s two status letters and a space, then the path.
      dirty.map((l) => l.slice(3)),
    );
  }
  const passed = all.filter((l) => !dirty.includes(l)).map((l) => l.slice(3));
  if (passed.length > 0) {
    console.log(`Untracked under .sandcastle/, left as they are (no landing writes there): ${passed.slice(0, 5).join(", ")}${passed.length > 5 ? `, and ${passed.length - 5} more` : ""}`);
  }
  const branch = sh("git", ["rev-parse", "--abbrev-ref", "HEAD"], project.root);
  if (branch !== project.baseBranch) {
    throw new CheckoutRefusal(
      `NOT STARTED: expected to be on ${project.baseBranch}, found ${branch}. If ${branch} is your base branch, set baseBranch: "${branch}" in .sandcastle/config.ts.`,
      `not on ${project.baseBranch} (found ${branch})`,
    );
  }
};

// ---------------------------------------------------------------------------
// Preflight - one short reply from every model, before any sandbox exists.
// A spent Max plan allowance, a model the image's Claude Code is too old for,
// or an expired token otherwise surfaces mid-run as a misleading error, after
// the implementation has already been paid for. SKIP_PREFLIGHT=1 skips it.
// ---------------------------------------------------------------------------

const ask = (cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) =>
  new Promise<{ ok: boolean; out: string; stdout: string }>((resolve) => {
    const child = execFile(
      cmd, args, { ...opts, encoding: "utf8", timeout: 180_000 },
      (error, stdout, stderr) => {
        if (!error) return resolve({ ok: true, out: stdout, stdout });
        resolve({ ok: false, out: `${stdout ?? ""}${stderr ?? ""}`.trim() || error.message, stdout: stdout ?? "" });
      },
    );
    // execFile has no stdio option: close the piped stdin so nothing waits on input (codex exec reads it).
    child.stdin?.end();
  });

// What a failed preflight says. Every model rejecting a bad token returns the same reply, so one line
// names them all; a reply that looks like an auth rejection also names the credential's key and file
// (never the value), since finding a stale token cost a field report about ten tool calls.
const AUTH_REJECTION = /\b401\b|authenticat|invalid.*(api.key|token)|oauth|400 \(no body\)/i;

// What Codex's own CLI prints when the host's ChatGPT login is stale or rotated away ("refresh token was already used").
const CODEX_LOGIN = /refresh token|could not be refreshed|log ?in again|sign in again|not logged in|\b401\b/i;

/**
 * A failed `codex exec` probe's output as one reason: its tracing lines (an ISO time first) dropped, a line it printed
 * twice kept once, the last three left, so the 300-character cut never falls on a repeat or a log line.
 */
export const codexReply = (out: string): string => {
  const lines = out.split("\n").map((l) => l.trim()).filter((l) => l && !/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(l));
  return [...new Set(lines)].slice(-3).join(" ").slice(0, 300);
};

export const preflightFailure = (
  failures: { model: string; reply: string }[],
  credential: { key: string; file: string } | undefined,
  codexModel?: string,
): string => {
  const same = failures.every((f) => f.reply === failures[0]!.reply);
  const lines = same
    ? [`${failures.map((f) => f.model).join(", ")}: ${failures[0]!.reply}`]
    : failures.map((f) => `${f.model}: ${f.reply}`);
  if (same && credential && AUTH_REJECTION.test(failures[0]!.reply)) {
    lines.push(
      `The credential was likely rejected: ${credential.key} from ${credential.file}. ` +
        `Make a new one (\`claude setup-token\` for a subscription) and replace that value in ${credential.file}.`,
    );
  }
  // The Codex probe runs on the host's ChatGPT login, so its fix is a new login there, not a token file.
  if (codexModel && failures.some((f) => f.model === codexModel && CODEX_LOGIN.test(f.reply))) {
    lines.push("The host's Codex login was likely rejected: sign in again on this machine (`codex logout && codex login`), or run without CROSS_REVIEW.");
  }
  return `NOT STARTED: Preflight failed - no sandbox started:\n  ${lines.join("\n  ")}`;
};

/**
 * A refused preflight's message into the run record, before `burndown()` rethrows it: the command prints the text once,
 * and an agent closing the run later had no way to learn the cause from the record. Never throws: a record that cannot
 * be written must not hide the refusal.
 */
export const recordPreflightFailure = (record: { update: (fields: RunRecord) => void }, error: unknown): void => {
  const message = error instanceof Error ? error.message : String(error);
  try {
    record.update({ preflightFailure: message });
  } catch {
    // The refusal itself still reaches the caller.
  }
};

// `extra` is a model only some tickets ask for (a label), with where it came from.
// `say`: where the ok line goes. A run's later turn passes `sayStart`, so the line the first turn printed is not printed again.
export const preflight = async (project: Project, image: string, extra: { model: string; from: string }[] = [], say: (line: string) => void = console.log) => {
  // Before any probe, and with preflight skipped too: without Codex on the host every ticket's
  // cross-review failed one by one, and preflight said only "spawn codex ENOENT" after the Claude probes.
  if (CROSS_REVIEW && spawnSync("codex", ["--version"], { stdio: "ignore" }).error) {
    throw new OperatorError("CROSS_REVIEW=1 needs the Codex CLI on this machine: `npm install -g @openai/codex && codex login` - or run without CROSS_REVIEW.");
  }
  if (process.env.SKIP_PREFLIGHT === "1") return;
  const env = credentials(project);
  type Failure = { model: string; reply: string } | undefined;
  // Every model is asked at once; failures are read back in this array's order, not completion order,
  // so the message is the same on every run.
  const probes: Promise<Failure>[] = [...new Set([IMPL_MODEL, REVIEW_MODEL, ...extra.map((e) => e.model)])].map(async (model): Promise<Failure> => {
    const r = await ask(
      "docker",
      [
        "run", "--rm", ...Object.keys(env).flatMap((k) => ["-e", k]),
        "--entrypoint", "/home/agent/.local/bin/claude", image,
        "--print", "--model", model, "--effort", "low", "--output-format", "json", "-p", "Reply OK",
      ],
      { env: { ...process.env, ...env } },
    );
    let reply: { is_error?: boolean; result?: string } = {};
    try {
      // stdout alone: on an unknown model the CLI also writes a `[claude-code:unrecognized_model]`
      // line to stderr, and parsing the two together printed the whole JSON as the reason.
      reply = JSON.parse(r.stdout);
    } catch {
      /* not JSON - the raw output is the reason */
    }
    // A model only a label names is reported with the ticket that asked for it.
    const from = model === IMPL_MODEL || model === REVIEW_MODEL ? undefined : extra.find((e) => e.model === model)?.from;
    return !r.ok || reply.is_error !== false
      ? { model: from ? `${model} (${from})` : model, reply: (reply.result ?? r.out).slice(0, 300) }
      : undefined;
  });
  if (CROSS_REVIEW) {
    // On the HOST, not in the image: it proves the host's ChatGPT login works. It refreshes that login only inside
    // Codex's own 5-minute window before the access token expires, so the sandboxes' copies do not rely on it:
    // they carry no refresh token at all (see `codexSandboxAuth` in src/sandbox.ts).
    probes.push(
      ask(
        "codex",
        ["exec", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config", "-m", CROSS_REVIEW_MODEL, "Reply OK"],
        { cwd: tmpdir() },
      ).then((r) => (r.ok ? undefined : { model: CROSS_REVIEW_MODEL, reply: codexReply(r.out) })),
    );
  }
  const failures = (await Promise.all(probes)).filter((f): f is { model: string; reply: string } => f !== undefined);
  if (failures.length) {
    // The hint names the Claude credential; a Codex reply comes from the host's ChatGPT login, not that file.
    const claudeOnly = failures.every((f) => f.model !== CROSS_REVIEW_MODEL);
    throw new OperatorError(preflightFailure(failures, claudeOnly ? credentialSource(project) : undefined, CROSS_REVIEW ? CROSS_REVIEW_MODEL : undefined));
  }
  say(`Preflight ok: ${MODELS_LINE}`);
};

// ---------------------------------------------------------------------------
// Prompts: the kit's templates with the project's gates, label and rules
// filled in, written where Sandcastle reads them. Sandcastle's own
// placeholders ({{ISSUE_NUMBER}}, {{TICKET}}, {{SOURCE_BRANCH}}, ...) are left for it.
// ---------------------------------------------------------------------------

// A log is named agent-issue-<id>-<phase>-<id>.log, so the id appears twice and
// the repeat tells a ticket called "code-review-01" from phase "review". Logs
// from hand-suffixed branches (agent-issue-12-closeout-impl-...) fall back
// to the first phase word.
export const logOwner = (name: string) =>
  name.match(/^agent-issue-(.+)-(?:impl|resolve|review-codex|review|repair|gates)-\1\.(?:log|jsonl)$/)?.[1] ??
  name.match(/^agent-issue-([a-z0-9][a-z0-9-]*?)-(?:impl|resolve|review|repair|gates)-/)?.[1];

/** Where the orchestrator writes an issue's gate output as it runs; named like an agent log so it is archived with them. */
export const gatesLog = (project: Project, id: string) => join(project.root, `.sandcastle/logs/agent-issue-${id}-gates-${id}.log`);

/** The log Sandcastle writes for branch `agent/issue-<id>` and run name `name`; it mirrors Sandcastle's own filename sanitising. */
export const agentLog = (project: Project, id: string, name: string) =>
  join(project.root, ".sandcastle/logs", `agent-issue-${id}-${name.toLowerCase().replace(/[^a-z0-9_.-]/g, "-")}.log`);

/**
 * Sandcastle prints `  tail -f <log>` for every agent pass with file logging: a ticket's implement, review and repair
 * passes each print one, 143 lines in a 66-ticket run. The filter lets a ticket's first through and drops its later ones
 * (a line with its ANSI styling removed, `agent-issue-<id>-<pass>-<id>.log`); every other line passes.
 */
export const createTailFilter = (): ((line: string) => boolean) => {
  const seen = new Set<string>();
  return (line) => {
    const id = stripVTControlCharacters(line).match(/^ {2}tail -f (?:\S*\/)?agent-issue-(.+)-[^/]+-\1\.log$/)?.[1];
    if (id === undefined) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  };
};

/** The sidecar that keeps an agent pass's raw stream beside its readable log. */
export const rawLog = (log: string) => log.replace(/\.log$/, ".jsonl");

/**
 * Sandcastle's `logging` option for one agent pass: the readable log goes where it always did, and every raw
 * stdout line the agent printed (tool calls and results its parser drops) is appended to the `.jsonl` sidecar.
 */
/**
 * Starts a pass in an agent log's raw sidecar: the usage watch counts each marker's lines as one pass. A JSON marker,
 * not markLog's "# run" line, so the sidecar stays valid JSONL. A pass run again in the same log (after a usage-limit
 * pause) marks again, or the watch reads both runs as the one pass its result covers and drops the first one's spend.
 */
export const markPass = (log: string, runId: string, name: string) =>
  appendFileSync(rawLog(log), JSON.stringify({ sandcastle: "run", run: runId, name, at: new Date().toISOString() }) + "\n");

export const agentLogging = (project: Project, id: string, name: string, runId: string): LoggingOption => {
  const log = agentLog(project, id, name);
  markLog(log, runId);
  const raw = rawLog(log);
  markPass(log, runId, name);
  return {
    type: "file",
    path: log,
    onAgentStreamEvent: (event) => {
      if (event.type !== "raw") return;
      try {
        appendFileSync(raw, event.line + "\n");
        // The library's parser drops every tool result, so a failed call left no trace in the readable log.
        const failure = toolFailureLine(event.line);
        if (failure) appendFileSync(log, failure + "\n");
      } catch {
        // A full disk must not fail an agent pass; the library swallows a throwing callback too.
      }
    },
  };
};

/**
 * The line a pass that died expanding its prompt leaves at the end of its readable log, which otherwise stops at
 * "Expanding shell expressions" with no error: `! error: <cleaned line>`, the form a failed tool call takes there.
 * Nothing for any other error (an agent's own log already ends with its cause) and for a pass with no file log.
 */
export const logExpansionFailure = (logging: LoggingOption | undefined, error: unknown): void => {
  const line = promptExpansionLine(error);
  if (line === undefined || logging?.type !== "file" || typeof logging.path !== "string") return;
  try {
    appendFileSync(logging.path, `! error: ${line}\n`);
  } catch {
    // A full disk must not hide the crash itself.
  }
};

/** The most lines of an agent process's output `logAgentExit` keeps: the end of it is where the cause is. */
const AGENT_EXIT_LINES = 40;

/**
 * What a pass whose agent process exited non-zero leaves at the end of its readable log, which otherwise stops at
 * "Agent started": `! error: <agent> exited with code N`, then the process's output (Sandcastle's error message, the
 * stderr after its first line), redacted, indented two spaces, the last 40 non-empty lines with a cut line before
 * them. Nothing for any other error and for a pass with no file log. Called after `passHitLimit` has read the log, so
 * an agent's own usage-limit line is never pushed out of the lines that check reads.
 */
export const logAgentExit = (logging: LoggingOption | undefined, error: unknown): void => {
  // A prompt expansion's "Command `...` exited with code N:" (empty stderr) is `logExpansionFailure`'s line, not twice.
  if (logging?.type !== "file" || typeof logging.path !== "string" || promptExpansionLine(error) !== undefined) return;
  const text = (error instanceof Error ? error.message : String(error)).replace(/^\(FiberFailure\)\s*/, "").replace(/^\w*Error:\s*/, "");
  const [first, ...rest] = text.split("\n");
  if (!/exited with code \d+:\s*$/.test(first)) return;
  const detail = rest.map((l) => redact(l).trimEnd()).filter((l) => l.trim());
  const kept = detail.slice(-AGENT_EXIT_LINES);
  const cut = detail.length - kept.length;
  const lines = [`! error: ${first.replace(/:\s*$/, "")}`, ...(cut ? [`  [... ${cut} lines cut ...]`] : []), ...kept.map((l) => `  ${l}`)];
  try {
    appendFileSync(logging.path, lines.join("\n") + "\n");
  } catch {
    // A full disk must not hide the crash itself.
  }
};

/**
 * `! error: <first line>` (or `! exit N: <first line>` for a command's non-zero exit) for each failed tool
 * result in one raw stream line, else undefined. A result is failed when it says `is_error`, as a call to a
 * tool that does not exist does, or when its text opens with Claude Code's `Exit code N`.
 */
export const toolFailureLine = (line: string): string | undefined => {
  if (!line.includes("tool_result")) return undefined;
  let event: { type?: string; message?: { content?: unknown } };
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  const content = event.message?.content;
  if (event.type !== "user" || !Array.isArray(content)) return undefined;
  const lines: string[] = [];
  for (const part of content as { type?: string; is_error?: boolean; content?: unknown }[]) {
    if (part?.type !== "tool_result") continue;
    const body = typeof part.content === "string"
      ? part.content
      : Array.isArray(part.content) ? part.content.map((c: { text?: unknown }) => (typeof c?.text === "string" ? c.text : "")).join("\n") : "";
    const code = body.match(/^\s*Exit code (-?\d+)/)?.[1];
    if (!part.is_error && (code === undefined || code === "0")) continue;
    // Claude Code wraps its own refusals in a <tool_use_error> tag, and a failed command's output follows its
    // `Exit code N` line: the first line that says something is the one to show.
    const said = body.replace(/<\/?tool_use_error>/g, "").split("\n").map((l) => l.trim()).filter((l) => l !== "");
    const text = (code === undefined ? said[0] : said[0]?.replace(/^Exit code -?\d+\s*:?\s*/, "") || said[1]) ?? "";
    lines.push(`! ${code === undefined || code === "0" ? "error" : `exit ${code}`}${text ? `: ${text.slice(0, 300)}` : ""}`);
  }
  return lines.length ? lines.join("\n") : undefined;
};

/** A line `toolFailureLine` wrote. It quotes a tool's output, so a check of what the library or the agent said skips it. */
export const isToolFailureLine = (line: string) => /^! (error|exit -?\d+)(: |$)/.test(line);

// What a spent plan allowance leaves at the end of an agent's log.
// Claude Code's own line reads "You've hit your session limit · resets 2:10pm (UTC)" (or "weekly limit", "Opus limit").
const LIMIT = /out of usage credits|usage limit|limit reached|hit your [\w' ]{0,30}limit/i;

/** Whether a readable log ends saying the plan allowance is spent. Not a failed tool's line: a test or a file can say "usage limit". */
export const logSaysLimit = (text: string) =>
  LIMIT.test(text.split("\n").filter((l) => !isToolFailureLine(l)).slice(-8).join("\n"));

/**
 * When the plan's window resets, as the log's limit line says it ("resets 2:10pm (UTC)" -> "2:10pm (UTC)"), or undefined
 * when the log ends with no such line. Read from the same tail as `logSaysLimit`, the last one winning.
 */
export const limitResets = (text: string): string | undefined => {
  const tail = text.split("\n").filter((l) => !isToolFailureLine(l)).slice(-8);
  for (const line of tail.reverse()) {
    if (!LIMIT.test(line)) continue;
    const when = /\bresets?\s+(?:at\s+)?(.+?)\s*$/i.exec(line)?.[1];
    if (when) return when.slice(0, 60);
  }
  return undefined;
};

export { localStamp };

/**
 * Separates one run's output from the last in a log that accumulates across attempts and runs. `what` names the
 * kind of run ("landing gates on the merged tree"): a ticket's gates log holds several, and the header is
 * all that tells a red landing from the ticket's own gates.
 */
export const markLog = (file: string, runId: string | undefined, what?: string) => {
  mkdirSync(dirname(file), { recursive: true });
  // `sandcastle land` has no run: its section is headed by the kind alone.
  const head = [what, runId === undefined ? undefined : `run ${runId}`].filter(Boolean).join(" - ");
  appendFileSync(file, `\n# ${head}, ${localStamp()}\n`);
};

// Sandcastle warns about an argument its prompt never mentions, so each run
// gets only the ones its rendered prompt uses.
export const usedArgs = (promptFile: string, args: Record<string, string>) => {
  const text = readFileSync(promptFile, "utf8");
  return Object.fromEntries(Object.entries(args).filter(([k]) => text.includes(`{{${k}}}`)));
};

// A repair agent works against a red gate, where the easy way to green is to
// weaken the test. Its commits used to land unreviewed, trusted to the repair
// prompt's rules alone.
const AFTER_REPAIR =
  "# This is a second review, after a repair\n\n" +
  "This branch was reviewed once. Then a gate went red, and a repair agent committed the fixes below to turn it " +
  "green. Nobody has reviewed those commits. Review them now, above all for what a repair under pressure gets " +
  "wrong: a test weakened, skipped or deleted, an assertion loosened, an expected value changed to match a wrong " +
  "result, a guard removed, an error swallowed instead of fixed. Put back what should not have gone, and fix the " +
  "cause instead. The rest of the branch was reviewed already: leave it alone unless a repair commit broke it.\n\n" +
  "!`git log -p {{REPAIR_BASE}}..HEAD --format='%h %s%n%b'`\n\n";

// A re-run's only new commits can be the kit's base merge, with a conflict
// resolved inside it. `--cc` shows a merge's resolution hunks alone and
// `--first-parent` keeps the base's own commits out of the log.
const AFTER_MERGE =
  "# This is a second review, after a base merge\n\n" +
  "This branch was reviewed in full at {{REVIEW_BASE}}. Since then the only change is that `{{TARGET_BRANCH}}` was " +
  "merged into it, with any conflicts resolved inside the merge. Nobody has reviewed that resolution. Below is each " +
  "merge's combined diff, which shows only the lines that differ from both sides - the resolution. Review it for what " +
  "a hurried resolution gets wrong: one side's change dropped, both sides kept where only one belongs, a block " +
  "duplicated, a call or import left pointing at code the other side renamed or removed. The rest of the branch was " +
  "reviewed already: leave it alone unless the merge broke it.\n\n" +
  "!`git log -p --cc --first-parent {{REVIEW_BASE}}..HEAD --format='%h %s%n%b'`\n\n" +
  "{{MERGE_STRAYS}}";

// What `changelog: true` adds to the implement and review prompts: the report's `changelog` field (`judgeChangelog`, src/burndown.ts).
const CHANGELOG_ASK =
  "**Changelog lines.** This project's changelog is written from the closing summary, so do not edit the changelog file. " +
  "Say what each user-facing change belongs in it as, one item each, in the `changelog` field of your report, " +
  "each a sentence starting `Added:`, `Changed:` or `Fixed:`. Write the sentence for a reader of the " +
  // 500: CHANGELOG_MAX in src/burndown.ts, past which a line is dropped as an agent's whole message.
  "changelog, not the diff: one or two sentences under 500 characters, with no list and no chain of clauses joined by " +
  "semicolons - a longer line is dropped. " +
  "A change an existing project must act on - a new default that changes what a run does or spends, a new convention, " +
  "something `init` now writes differently, a step to run again (a setup or configure command, say) - also needs a line " +
  "starting `Upgrading:` that says what to do, as its own item. The closing summary lists it apart from the ordinary lines, " +
  "so do not fold the instruction into a `Changed:` line. Write no `Upgrading:` line when an existing project has nothing " +
  "to do: \"nothing to do\" is not a note. If this project's own rules define an upgrading or migration note, " +
  "write it in their words. ";
const CHANGELOG_IMPLEMENT = `${CHANGELOG_ASK}For a change nobody outside the code would notice, leave \`changelog\` empty: it is no line, and the ticket is listed as needing no entry.\n\n`;
// A full review that could not see the implementer's lines wrote the whole set again from the diff; it is
// shown them (per ticket, as `IMPL_UNMET` is), so it keeps the ones that hold and corrects or adds the rest.
const CHANGELOG_REVIEW =
  `${CHANGELOG_ASK}The implementer's own lines, if it gave any, are quoted just below this paragraph; none quoted means it gave ` +
  "none. If the diff shows a user-facing change you made yourself " +
  "in this review, or a line of the implementer's that would now be wrong, give the full set of lines for the whole branch - " +
  "its changes as well as yours, one line each, the implementer's lines that still hold copied as they are: your set replaces " +
  "the implementer's, so a line left out is lost, and a reworded one is not shown twice. Otherwise leave `changelog` empty, and the " +
  "implementer's lines stand. If the change needs an `Upgrading:` line and none of the implementer's lines is one, give the " +
  "full set with one in it (do not leave that to a remark in your message).\n\n{{IMPL_CHANGELOG}}";

// What a full review is shown of the implementer's changelog lines, for `IMPL_CHANGELOG`: each line quoted, and
// nothing when it gave none (the prompt says that none quoted means none given). Only a full review has the
// placeholder: a narrow review gives lines for its own changes alone and they are added to the implementer's.
export const implChangelogView = (lines: string[]): string => (lines.length ? `${lines.map((l) => `> ${l}`).join("\n")}\n\n` : "");

// A narrow review (after a repair, a base merge or a conflict resolution) sees only what it reviews, so it
// gives lines for its own changes and the orchestrator adds them (see `addChangelog`).
const CHANGELOG_NARROW =
  `${CHANGELOG_ASK}The implementer has given its own, which you cannot see, and you see only the commits above, not the ` +
  "branch. Give lines only for a user-facing change you made yourself in this review, one line each; they are added to the " +
  "implementer's, so do not restate the branch's changes. If you made none, leave `changelog` empty. If a change you made needs an " +
  "`Upgrading:` line, give it (do not leave that to a remark in your message).\n\n";

export const renderPrompts = (project: Project, tracker: Tracker, dryRun = false) => {
  const rules = project.rules
    ? `# Project rules\n\n${readFileSync(join(project.root, project.rules), "utf8").trim()}\n`
    : "";
  const out = join(project.root, ".sandcastle/.run");
  mkdirSync(out, { recursive: true });
  const paths = { implement: "", review: "", repair: "", rereview: "", remerge: "", resolve: "" };
  // `remerge` is the same prompt for a re-run whose only change since its last review is
  // the base merge: it shows the merge's resolution, not the whole branch again.
  // `rereview` is the review prompt again, for the review after a repair pass
  // committed: it names the unreviewed repair commits and what to look for in them.
  // `resolve` finishes a conflicted base merge on a branch already reviewed and green.
  for (const kind of ["implement", "review", "repair", "rereview", "remerge", "resolve"] as const) {
    // Function replacements: a `$&` or `$'` in a rule or gate is text, not a
    // replacement pattern.
    const text = readFileSync(join(KIT, `prompts/${kind === "rereview" || kind === "remerge" ? "review" : kind}.md`), "utf8")
      .replaceAll("{{KIT_AFTER_REPAIR}}", () => (kind === "rereview" ? AFTER_REPAIR : kind === "remerge" ? AFTER_MERGE : kind === "review" ? "{{MERGE_STRAYS}}" : ""))
      .replaceAll(/\{\{KIT_(LOST|TICKET_VIEW|COMMENTS_VIEW|RECORD|NOCHANGE|BLOCKED|SAY)\}\}/g, (_, k: keyof Tracker["words"]) => tracker.words[k])
      .replaceAll("{{KIT_GATES}}", () => project.gates.map((g) => g.command).join("\n"))
      .replaceAll("{{KIT_LABEL}}", () => project.label)
      .replaceAll("{{KIT_PROTECTED}}", () => (kind === "implement" ? protectedPathsNote(project, "implement") : kind === "review" || kind === "rereview" || kind === "remerge" ? protectedPathsNote(project, "review") : ""))
      .replaceAll("{{KIT_PROJECT_RULES}}", () => rules)
      .replaceAll("{{KIT_CHANGELOG}}", () => (!project.changelog ? "" : kind === "implement" ? CHANGELOG_IMPLEMENT : kind === "rereview" || kind === "remerge" ? CHANGELOG_NARROW : CHANGELOG_REVIEW))
      .replaceAll("{{KIT_DRY_RUN}}", () => (dryRun ? tracker.dryRunNote : ""));
    // Sandcastle refuses a prompt with any other {{NAME}} - but only inside
    // the sandbox, after the install. Refuse it here instead. (A literal
    // {{...}} in rules.md, e.g. a template variable, has to be reworded.)
    const allowed = new Set(["ISSUE_NUMBER", "TICKET", "TICKET_BODY", "SOURCE_BRANCH", "TARGET_BRANCH"]);
    // The orchestrator fills these for a repair pass. Sandcastle substitutes
    // in one pass, so gate output holding `{{...}}` or a shell block stays text.
    if (kind === "repair") for (const k of ["GATE_NAME", "GATE_COMMAND", "GATE_RERUN", "GATE_OUTPUT"]) allowed.add(k);
    // The implementer's unmet items, which a full review is asked to finish or restate (empty when there is none, and for a narrow review).
    // And its final message, which the same prompts hold the place of.
    if (kind === "review" || kind === "rereview" || kind === "remerge") for (const k of ["IMPL_UNMET", "IMPL_SAID"]) allowed.add(k);
    // Likewise the implementer's changelog lines, in the full review's changelog ask only (CHANGELOG_REVIEW).
    if (kind === "review") allowed.add("IMPL_CHANGELOG");
    // What is named already from the ticket, so no pass names it again: every kind that gives `followups` items (not the resolver).
    if (kind !== "resolve") allowed.add("FOLLOWUPS_NAMED");
    if (kind === "rereview") allowed.add("REPAIR_BASE");
    if (kind === "remerge") for (const k of ["REVIEW_BASE", "MERGE_STRAYS"]) allowed.add(k);
    // The full review of a carried branch whose conflicted merge a person's late comment sent there is shown the resolver's named strays
    // too (empty otherwise), through the slot the narrow reviews fill, so a project's own review prompt needs no edit.
    if (kind === "review") allowed.add("MERGE_STRAYS");
    const unknown = [...text.matchAll(/\{\{\s*([A-Za-z_]\w*)\s*\}\}/g)].map((m) => m[1]).filter((n) => !allowed.has(n));
    if (unknown.length) {
      throw new Error(`The ${kind} prompt has placeholders Sandcastle cannot fill: ${[...new Set(unknown)].map((n) => `{{${n}}}`).join(", ")} - from ${project.rules ?? "the kit template"}.`);
    }
    paths[kind] = join(out, `${kind}.md`);
    writeFileSync(paths[kind], text);
  }
  return paths;
};

// ---------------------------------------------------------------------------
// Run record - the status view reads it for its header. `pid` tells it whether the
// run is still alive; `finishedAt` is written on a clean exit.
// ---------------------------------------------------------------------------

/**
 * A run killed without its exit handler (SIGKILL, the machine going down) never wrote its history
 * line, and this record's first write replaces its `run.json`: so a record that has not finished
 * and whose process is gone is appended to history first, with the changelog lines it holds. A
 * record of a live run (another process of this project) or of this very process is left alone.
 */
const keepKilledRecord = (root: string, file: string) => {
  try {
    if (!existsSync(file)) return;
    const record = JSON.parse(readFileSync(file, "utf8"));
    if (!record || typeof record !== "object" || Array.isArray(record)) return;
    if (liveness({ record, self: process.pid }, commandOf).state !== "dead") return;
    appendFileSync(join(root, ".sandcastle/logs/history.jsonl"), JSON.stringify(record) + "\n");
  } catch {
    /* history is a convenience: an unreadable record is replaced, as it always was */
  }
};

let current: ((code: number | undefined) => void) | undefined;
let exitHooked = false;
// The open record's own update: what the run writes after its last turn's summary, into the record the exit finishes.
let currentUpdate: ((fields: RunRecord) => void) | undefined;

/**
 * Writes how a run of several turns ended (`drain`) into the open record - the last turn's, which the process's exit
 * finishes from its copy in memory, so a direct write to run.json would be overwritten. None open, or finished: nothing.
 */
export const recordDrain = (drain: NonNullable<RunRecord["drain"]>) => currentUpdate?.({ drain });

/**
 * The ticket slots a run could use, averaged over the time its tickets work at full demand: the share moves as other
 * runs begin and end, so the figure taken at the start prices later estimates as the wrong load. `sample` tells the
 * slots from now on, and whether the time from now counts (`counted`, true unless said): the base gates and the tail
 * where the last tickets finish are bound by demand, not by the share, so their duration is left out of the mean (not
 * carried as a low sample). `mean` is the time-weighted mean of the counted time up to now, rounded to a whole number of
 * at least 1 (a half rounds up), as `load.concurrency` is read; with no counted time yet, the start's slots.
 */
export const createLoadMeter = (slots: number, now: () => number = Date.now) => {
  let at = now();
  let current = slots;
  let counting = true;
  let area = 0;
  let span = 0;
  const settle = (t: number) => {
    if (counting) {
      area += current * (t - at);
      span += t - at;
    }
    at = t;
  };
  return {
    sample(n: number, counted = true) {
      settle(now());
      current = n;
      counting = counted;
    },
    mean() {
      const t = now();
      const open = counting ? t - at : 0;
      const total = span + open;
      return Math.max(1, Math.round(total > 0 ? (area + current * open) / total : slots));
    },
  };
};

export const recordRun = (project: Project, extra: RunRecord = {}, onEnd?: (run: RunRecord) => void) => {
  // Before this record's first write: finishing the old one rewrites run.json.
  current?.(0);
  const file = join(project.root, ".sandcastle/logs/run.json");
  mkdirSync(join(project.root, ".sandcastle/logs"), { recursive: true });
  keepKilledRecord(project.root, file);
  // Only the id: the session's other variables include tokens. It tells the Claude Code mod
  // whose run this is, wherever the project's root is.
  const session = sessionId(process.env.CLAUDE_CODE_SESSION_ID);
  let run: RunRecord = { orchestrator: project.name, pid: process.pid, instance: RUN_INSTANCE, ...(session ? { session } : {}), startedAt: new Date().toISOString(), models: MODELS_LINE, ...extra };
  // Written whole and renamed into place: the view reads it every few seconds,
  // and a half-written file read as no record at all, so every row fell back
  // to the guesswork the record is there to replace.
  const write = () => {
    writeFileSync(`${file}.tmp`, JSON.stringify(run, null, 2) + "\n");
    renameSync(`${file}.tmp`, file);
  };
  write();
  // One process can hold several runs (autonomy turns): a new record finishes the one before it,
  // and the single exit handler finishes the last. Each finishes once.
  let finished = false;
  let atFinish: (() => RunRecord) | undefined;
  const finish = (code: number | undefined) => {
    if (finished) return;
    finished = true;
    // Values only known at the end (the load the run really ran at); a throw must not cost the record.
    let last: RunRecord = {};
    try {
      last = atFinish?.() ?? {};
    } catch {
      /* the record keeps what it has */
    }
    run = { ...run, ...last, finishedAt: new Date().toISOString(), exitCode: code, ...(endedBy ? { stoppedBy: endedBy } : {}) };
    write();
    // run.json is overwritten by the next run, so each finished run also leaves one
    // line here. A failed append must never change the process's exit.
    try {
      appendFileSync(join(project.root, ".sandcastle/logs/history.jsonl"), JSON.stringify(run) + "\n");
    } catch {
      /* history is a convenience; the run itself already ended */
    }
    // After the history line, so a notifier that hangs or throws cannot cost the record.
    try {
      onEnd?.(run);
    } catch {
      /* a callback must not change the exit */
    }
  };
  current = finish;
  currentUpdate = (fields) => {
    if (finished) return;
    run = { ...run, ...fields };
    write();
  };
  if (!exitHooked) {
    exitHooked = true;
    process.on("exit", (code) => current?.(code));
  }
  return {
    startedAt: run.startedAt!,
    /** The record is finished: nothing writes to it any more, and a timer that did should stop. */
    get finished() {
      return finished;
    },
    /** Fields computed when the record finishes, written into run.json and its history line. */
    finishWith(fields: () => RunRecord) {
      atFinish = fields;
    },
    /** `stage` is what the status view's run line shows while the run is live. */
    update(fields: RunRecord) {
      run = { ...run, ...fields };
      write();
    },
    tickets: (): Record<string, TicketRecord> => run.tickets ?? {},
    /** A person has the run paused (`paused` in the record). */
    paused: () => run.paused !== undefined,
    /** The tickets a later autonomy turn will re-run by itself: this process is the run, so it is live. */
    retried: (): Set<string> => retriedNextTurn(run, true),
    /** The plan usage the record holds now, for the Herdr sidebar's token. */
    usage: () => run.usage,
    /** A new `state` also restarts its clock; a note alone does not. */
    ticket(id: string, fields: TicketRecord) {
      const tickets = run.tickets ?? {};
      const now = fields.state ? { since: Math.floor(Date.now() / 1000), note: null } : {};
      run = { ...run, tickets: { ...tickets, [id]: { ...tickets[id], ...now, ...fields } } };
      write();
    },
  };
};

// ---------------------------------------------------------------------------
// Typical times - how long each step of an issue usually takes in this
// project, from earlier runs' timings. The status view marks a step running
// at twice its usual time - the 75th percentile of the step, so a phase with a fast and a slow kind of run is judged by the slow one (and says so in words at three times), and estimates when landing starts: a run that is
// busy but healthy and one that is stuck looked the same for an hour.
// ---------------------------------------------------------------------------

const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : undefined);

/**
 * The timings lines `typicalTimes` and `estimate` both read: those of this
 * project's three most recent runs (the `run` field is an ISO timestamp) that
 * have a ticket line, widened to older runs, newest first, until they hold
 * `MIN_TICKETS` tickets (a `run|issue` pair) or the history ends. A project's
 * tickets change size over time, so a batch of small ones from weeks ago must
 * not set what "usual" means for the large ones now. Lines without a `run`
 * count as one run older than every run that has one. `lines` are ticket
 * lines already (an issue, not 0, and a numeric `ms`).
 */
const RECENT_RUNS = 3;
const MIN_TICKETS = 5;
export const recentWindow = <T extends { run?: unknown; issue?: unknown }>(lines: T[]): T[] => {
  const runOf = (l: T) => (typeof l.run === "string" ? l.run : "");
  const byRun = new Map<string, T[]>();
  for (const l of lines) byRun.set(runOf(l), [...(byRun.get(runOf(l)) ?? []), l]);
  const newestFirst = [...byRun.keys()].sort().reverse();
  const picked: T[] = [];
  const tickets = new Set<string>();
  for (const [i, run] of newestFirst.entries()) {
    if (i >= RECENT_RUNS && tickets.size >= MIN_TICKETS) break;
    for (const l of byRun.get(run)!) {
      picked.push(l);
      tickets.add(`${run}|${l.issue}`);
    }
  }
  return picked;
};

/**
 * Each run's effective concurrency (`load.concurrency` of its `history.jsonl` line), by the run's `startedAt`, which a timings line
 * names in `run`. A run with no recorded load is absent: its load is unknown. `estimate` and `typicalTimes` read it through here.
 */
const runLoads = (project: Project): Map<string, number> => {
  const loads = new Map<string, number>();
  try {
    for (const raw of readFileSync(join(project.root, ".sandcastle/logs/history.jsonl"), "utf8").split("\n").filter(Boolean)) {
      try {
        const r = JSON.parse(raw);
        const c = r?.load?.concurrency;
        if (typeof r?.startedAt === "string" && typeof c === "number" && Number.isFinite(c)) loads.set(r.startedAt, c);
      } catch {
        /* a line that does not parse is skipped */
      }
    }
  } catch {
    /* no history: every run's load is unknown */
  }
  return loads;
};

/** Whether a run recorded at concurrency 1 has landings that say nothing about a run at `slots`: at 1 the base never moves under a branch, so each landing is a gate-free fast-forward. */
const landsFree = (load: number | undefined, slots: number | undefined) => load === 1 && slots !== undefined && slots >= 2;

/**
 * Seconds per step (the 75th percentile of the window's steps of a phase), and `issue` for one whole issue (its own pipeline: not the landing gate, nor a landing's own line); `extra` adds this run's finished issues (ms).
 * `LANDING_GATES` is one ticket's landing gates summed, the median over the window's landings that ran gates (a fast-forward,
 * a held, red or conflicted ticket, or one from before landings were timed, is left out; so is a re-run
 * inside the landing gate's slot, marked `rerun`), and absent when the window has no landing gates.
 * With `slots` of 2 or more, a landing of a run recorded at concurrency 1 is left out too (`landsFree`): when none remains,
 * `LANDING_GATES` is the window's `gates` figure (one ticket's gate run), when there is one. Without `slots` the result is the window's alone.
 */
export const typicalTimes = (project: Project, extra: number[] = [], slots?: number) => {
  let lines: { project?: string; run?: string; issue?: unknown; phase?: string; ms?: number; ok?: boolean }[] = [];
  try {
    lines = readFileSync(join(project.root, ".sandcastle/logs/timings.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    /* no runs yet */
  }
  // Steps before the agents are issue 0 (or "" in older lines).
  const steps = recentWindow(lines.filter((l) => l.project === project.name && l.issue && String(l.issue) !== "0" && typeof l.ms === "number"));
  const byPhase = new Map<string, number[]>();
  const byIssue = new Map<string, number>();
  const landing = new Map<string, number>();
  const landed = new Set<string>();
  const notLanded = new Set<string>();
  const loads = slots === undefined ? new Map<string, number>() : runLoads(project);
  for (const l of steps) {
    const key = `${l.run}|${l.issue}`;
    const free = landsFree(loads.get(String(l.run)), slots);
    if (l.phase === LANDING_GATES) {
      if (free) continue;
      // An in-slot re-run's line (`timingLines`) is the first run's repeat: a requeued ticket's second landing has no mark.
      if ((l as { rerun?: unknown }).rerun === true) continue;
      landing.set(key, (landing.get(key) ?? 0) + l.ms!);
      continue;
    }
    // A landing's own line holds its landing gates' time already: left out, or it counts them twice. A merged one
    // does say the ticket landed. A fast-forward has no landing gates line to count; a ticket whose landings all
    // failed is dropped below, though its landing gates ran.
    if (l.phase === LANDING) {
      if (l.ok === true) landed.add(key);
      else notLanded.add(key);
      continue;
    }
    byPhase.set(l.phase!, [...(byPhase.get(l.phase!) ?? []), l.ms!]);
    byIssue.set(key, (byIssue.get(key) ?? 0) + l.ms!);
  }
  const out: Record<string, number> = {};
  // A phase can have two kinds of run (gates on a warm build cache, on a cold one): its median is the fast kind, and
  // every slow run then reads as stuck. The 75th percentile judges it against the slow kind.
  for (const [phase, ms] of byPhase) out[phase] = Math.round(percentile(ms, USUAL)! / 1000);
  const issue = median([...byIssue.values(), ...extra]);
  if (issue !== undefined) out.issue = Math.round(issue / 1000);
  for (const key of notLanded) if (!landed.has(key)) landing.delete(key);
  if (landing.size) {
    // Over the landings that ran gates: a fast-forward runs none, and counting it as 0 made the median 0 when half the
    // landings were free, so the status view's floor of "n landings times 0" said nothing. One held, red or from before
    // landings were timed has no landing to count either.
    const landMs = median([...landing.values()]);
    if (landMs !== undefined) out[LANDING_GATES] = Math.round(landMs / 1000);
  }
  if (out[LANDING_GATES] === undefined && slots !== undefined && slots >= 2 && out.gates !== undefined) {
    // No landing of a run that could have gated: the first lands free, every other one runs the gates, as the estimate prices it.
    out[LANDING_GATES] = out.gates;
  }
  return out;
};

/**
 * Each gate's typical time in ms, for a red verify's slowness check (`likelyLoad`) when this turn's base gates did not run
 * and no landing gated the tree: per gate name, the 75th percentile (`USUAL`) of its `ms` over the project's green
 * `base gates` and `verify` lines (`ok: true`, with a `gates` object) of `timings.jsonl` (`timingsText`), through the window
 * `typicalTimes` uses (`recentWindow`: the lines of a run with no ticket count a run each, so the newest three runs, widened to
 * five). Empty with no such line: only the timeouts rule then judges.
 */
export const typicalGateMs = (timingsText: string, project: Pick<Project, "name">): Record<string, number> => {
  const lines: { project?: string; run?: string; issue?: unknown; phase?: string; ok?: boolean; gates?: unknown }[] = [];
  for (const raw of timingsText.split("\n").filter(Boolean)) {
    try {
      lines.push(JSON.parse(raw));
    } catch {
      /* a line that does not parse is skipped */
    }
  }
  const proof = lines.filter((l) => l?.project === project.name && (l.phase === "base gates" || l.phase === "verify") && l.ok === true && typeof l.gates === "object" && l.gates !== null);
  const byGate = new Map<string, number[]>();
  for (const l of recentWindow(proof)) {
    for (const [name, ms] of Object.entries(l.gates as Record<string, unknown>)) {
      if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) byGate.set(name, [...(byGate.get(name) ?? []), ms]);
    }
  }
  return Object.fromEntries([...byGate].map(([name, ms]) => [name, Math.round(percentile(ms, USUAL)!)]));
};

/**
 * Seconds until the first ticket of another live run is likely to end, for the start line of a run
 * that has to wait for a slot: this project's usual time for one issue (`typicalTimes`, the history
 * the estimate reads) less each working ticket's age, a minute at least, as the status view counts
 * it. Undefined with no history or no working ticket - the line then leaves the wait out.
 */
export const firstSlotWait = (project: Project, record: RunRecord, nowMs = Date.now()): number | undefined => {
  const typical = typicalTimes(project).issue;
  if (typical === undefined) return undefined;
  // From the current attempt's start: a requeued second attempt is a pipeline of its own.
  const left = Object.values(record.tickets ?? {}).flatMap((t) => {
    const from = t.attemptStarted ?? t.started;
    return t.state && GROUPS[t.state] === "working" && t.state !== "landing" && typeof from === "number" ? [Math.max(typical - (nowMs / 1000 - from), 60)] : [];
  });
  return left.length ? Math.min(...left) : undefined;
};


/**
 * Whether ticket `id` is carried work: its branch `agent/issue-<id>` exists and is ahead of the base
 * (the branch a `heads.json` entry names, or one an earlier run left). A carried branch gets a base
 * merge, often a conflict to resolve, and a review of work it already has, so it costs more than a
 * fresh ticket; the estimate prices the two apart, and the timings lines of a carried ticket say so.
 */
export const isCarried = (root: string, base: string, id: string): boolean => {
  try {
    sh("git", ["rev-parse", "--verify", "--quiet", `refs/heads/agent/issue-${id}`], root);
    return Number(sh("git", ["rev-list", "--count", `refs/heads/${base}..refs/heads/agent/issue-${id}`], root)) > 0;
  } catch {
    return false; // no such branch, or git failed
  }
};

/**
 * What a carried branch (`isCarried`) costs at the start of a run: `carried` when a recorded head lets it skip the
 * implementer and the full review (`landOnlyHead`, `reviewedOnlyHead`: a land-only or narrowly reviewed branch), `unreviewed`
 * when it has neither, so a full review still runs. Undefined for a branch that is no carried work. The estimate prices
 * an unreviewed one as a fresh ticket, and its timings lines say `unreviewed` in place of `carried`, so the carried history stays land-only.
 */
export const carriedKind = (root: string, base: string, id: string): "carried" | "unreviewed" | undefined => {
  if (!isCarried(root, base, id)) return undefined;
  return landOnlyHead(root, base, id) !== undefined || reviewedOnlyHead(root, base, id) !== undefined ? "carried" : "unreviewed";
};

/** The nearest-rank percentile, `p` in (0, 1]; the median above takes the middle one, this the one a fraction `p` of the list is at or below. */
const percentile = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length, Math.max(1, Math.ceil(xs.length * p))) - 1];
const HIGH = 0.8;
/** The percentile of a phase's recent steps that `typicalTimes` calls its usual time. */
const USUAL = 0.75;
/** A history run is of a similar load when its concurrency is within this many of the run's; at least `LOAD_RUNS` of them price the gate times. */
const LOAD_BAND = 1;
const LOAD_RUNS = 2;
/** Tickets of one model in the window that make its own history solid; fewer are blended with all tickets. */
const SOLID_HISTORY = 5;
/** A ticket is small with a body under this many characters and at most `SMALL_PATHS` paths on its `Touches:` line. */
export const SMALL_BODY = 1000;
export const SMALL_PATHS = 2;
/** A ticket is large with a body of this many characters or more, or this many paths or more on its `Touches:` line; the rest are medium. */
export const LARGE_BODY = 2500;
export const LARGE_PATHS = 6;
/** Tickets of a size class in the window that price a run's ticket of that class; fewer fall back to the pricing without a class. */
const SIZE_HISTORY = 3;
export type TicketSize = "small" | "medium" | "large";
const SIZES: TicketSize[] = ["small", "medium", "large"];
/**
 * The size class of a ticket from the path count of its `Touches:` line (0 with none) and its body's length in characters
 * (`undefined` for a timings line from before it was recorded, which is sized by its path count alone: 1-2 paths small,
 * 3-5 medium, 6 or more large, and none unknown). A ticket with no `Touches:` line is sized by its body alone. The one
 * rule the estimate prices by and `queue --lint` reads.
 */
export const sizeOf = (paths: number, bodyChars?: number): TicketSize | undefined => {
  if (paths >= LARGE_PATHS || (bodyChars !== undefined && bodyChars >= LARGE_BODY)) return "large";
  if (bodyChars === undefined && paths === 0) return undefined;
  if (paths <= SMALL_PATHS && (bodyChars === undefined || bodyChars < SMALL_BODY)) return "small";
  return "medium";
};
/** What each class means, as the estimate's line words it: the signal it was sized by. */
export const SIZE_WORDS: Record<TicketSize, string> = {
  small: `body under ${SMALL_BODY.toLocaleString("en-US")} characters and at most ${SMALL_PATHS} Touches paths`,
  medium: "between small and large by body length and Touches paths",
  large: `body of ${LARGE_BODY.toLocaleString("en-US")} characters or more, or ${LARGE_PATHS} or more Touches paths`,
};

/**
 * A rough estimate for a run about to start, as a range: the median to the 80th percentile of the
 * tokens and time of this project's tickets in its last three runs (from timings.jsonl, see
 * `recentWindow`), summed over `tickets`, with
 * the time the tickets' summed figures divided across `slots` (floored at the slowest single ticket's figure, at the median and at the
 * high end alike), or the chain's own tickets' times one after another when that is
 * longer (`chain` is the longest in-run `Blocked by` chain's length; `detail.chainAt` says which
 * tickets, by their place in `models`, and without it each takes the average). Undefined until an earlier ticket has
 * recorded tokens, so a new project prints nothing rather than a guess. It
 * covers the tickets' own pipelines and their landings (a ticket's landing gates): the last ticket's
 * after the pipelines, and every chain link's, since a dependant starts only once its blocker has
 * landed. The base gates and verify (the `base gates` and `verify` lines of the window's runs) are
 * added to it, as they run before every ticket and after the last; the image check and preflight are not.
 * `from N ticket(s)` is how many history tickets priced the run's, not how many the window holds. A line that does not parse is skipped.
 *
 * `detail.beside` names the live runs this run's start share is split with: the line then says `at this run's share now`
 * and that it is shorter as they finish, since `slots` is the share of the first minutes and widens. Without it (a run alone) the line is as before.
 *
 * `models` is the implement model of each ticket in the run (its `model:` label, else the default):
 * each is estimated from the history of tickets that model implemented, as an Opus ticket takes
 * several times a Sonnet one. A history ticket's model is the one on its implement or repair
 * lines; lines with none (older ones) count as the default model. A model with no history falls
 * back to all of them, and the line says it is low. A model with fewer than `SOLID_HISTORY` tickets
 * is blended with all of them, and the line says so (`<model> from 2 tickets, blended`). Without `models` every ticket is estimated
 * from all of them.
 *
 * `detail.touches` is the path count of each ticket's `Touches:` line (0 with none) and `detail.bodyChars` the length of its body; a
 * timings line records the same as `touches` and `bodyChars`. `sizeOf` sorts a ticket into small, medium or large by the two (a
 * ticket with no `Touches:` line by its body alone); it is priced from the window's tickets of its size when `SIZE_HISTORY` of
 * them are there, on top of the model and carried split, else as without. A line with no `touches` (older ones) is of unknown
 * size and prices no class; one with no `bodyChars` is sized by its path count alone. The line names the signal and class of the
 * tickets priced by size, and when the run's tickets are smaller or larger than most of the window's (and no history of their
 * size could price them), that it may be high or low. Without `detail.touches` no ticket is priced by size.
 *
 * A model with fewer than `SOLID_HISTORY` tickets in the window is priced from its older tickets too (newest first, outside the
 * window, until it has that many), and the line says `priced from older runs`; only a model with no ticket anywhere is unknown.
 *
 * `detail.carried` says which tickets of the run are carried branches (`isCarried`). A carried
 * ticket is estimated from the history tickets that were carried (a `carried` field on their lines,
 * or a `resolve` pass and no implement), a fresh one from the rest, each falling back to the other
 * when it has no history of its own; a carried ticket with none says the estimate is low. A history
 * ticket implemented and requeued in its own run is a fresh sample, and its lines from the first
 * resolve on (resolve, narrow review, gates) a carried one: a carried branch's attempt is not its
 * ticket's first one.
 *
 * `detail.unreviewed` says which carried branches get a full review all the same (`carriedKind`: no recorded head lets them
 * skip it). Such a ticket is priced as a fresh one and counted apart in the line (`N to review`); a history ticket whose lines
 * say `unreviewed` is a fresh sample, so the carried history stays land-only.
 *
 * `detail.remainder` says which tickets are re-runs for what an earlier "part of" merge left (`isRemainder`; a carried one
 * is a carried branch, not this). A remainder is the third class: a `remainder` field on its lines, priced from past
 * remainders, which are no longer counted among the fresh tickets. With none in the window it is priced as a fresh ticket
 * and the line says it may be high: the partly-done work is mostly merged, so the rest costs less than a whole ticket.
 *
 * The gate and landing-gate times (not the bounds that combine them) are priced from the window's runs whose recorded `load` (the
 * run's effective concurrency, in `history.jsonl`, joined by `startedAt`) is within `LOAD_BAND` of `slots`, when `LOAD_RUNS` such
 * runs are in the window; a run with no `load` is unknown and counts only in the fallback, which prices them from all the window's
 * runs and says there is no history at this concurrency, so the estimate may be low.
 *
 * A run at concurrency 1 is of a similar load only to a run at 1 slot, and for `slots` of 2 or more its landings are no landing
 * figure (the base never moved under its branches, so each landing was a fast-forward); a pool left with no figure prices every
 * landing but the run's first as its own `gateMs`.
 *
 * `detail.gateSlots` is the machine's gates pool (`limit("gates")`): every ticket's gate passes (the
 * pre-landing `gates` lines, and the `landing gates` lines) share it, so the run takes at least their
 * summed time over those slots, and the larger of that and the sandbox-bound or chain figure sets the
 * time. Without it the gates are not modelled. The landing gates alone, summed (each ticket's, from the
 * history tickets', none for one that landed without a gate), are a floor of their own: landings run in
 * a row on the one worker, whatever the slots, so they count with or without `gateSlots`.
 */
export const priceRun = (
  project: Project, tickets: number, slots: number, chain = 0, models?: string[], detail: { carried?: boolean[]; unreviewed?: boolean[]; remainder?: boolean[]; chainAt?: number[]; gateSlots?: number; touches?: number[]; bodyChars?: number[]; beside?: string[] } = {},
): { text: string; figures: RunEstimate } | undefined => {
  let text: string;
  try {
    text = readFileSync(join(project.root, ".sandcastle/logs/timings.jsonl"), "utf8");
  } catch {
    return undefined;
  }
  type Line = { project?: string; run?: unknown; phase?: unknown; model?: unknown; issue?: unknown; ms?: unknown; carried?: unknown; unreviewed?: unknown; remainder?: unknown; touches?: unknown; bodyChars?: unknown; tokens?: { input?: number; cacheWrite?: number; cacheRead?: number; output?: number } };
  type Group = {
    ms: number; gateMs: number; landMs: number; tokened: boolean; inTokens: number; out: number; carried: boolean; model?: string;
    // The path count of the ticket's `Touches:` line, from the first line that records it; undefined for a ticket of older lines.
    touches?: number;
    // The length of the ticket's body, from the first line that records it; undefined for a ticket of older lines.
    bodyChars?: number;
    // The run it was timed in: its load, if the history knows it, says whether its gate times are this run's to borrow.
    run?: string;
    // A `remainder` field on a line: the ticket was re-run for what an earlier "part of" merge left.
    remainder?: boolean;
    // The ticket's landing merged (its `landing` line says `ok`; older lines, with no `landing` line, count by their landing gates): only such a ticket gives a landing figure.
    landed?: boolean;
    // Seen while grouping: a `carried` field on a line, a resolve pass, an implement pass.
    flagged?: boolean; resolved?: boolean; implemented?: boolean; unreviewed?: boolean;
    // A ticket implemented and requeued in the same run: what came after its first resolve, the cost of a carried branch's attempt.
    tail?: Group;
    // The history ticket a `tail` was cut from, so the line counts tickets.
    origin?: Group;
  };
  const ticketLines: Line[] = [];
  // The run's own steps before and after the tickets (issue 0): base gates hold every agent back, and verify follows the last landing.
  const stageLines: Line[] = [];
  for (const raw of text.split("\n").filter(Boolean)) {
    let l: Line;
    try {
      l = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!l || typeof l !== "object" || l.project !== project.name || typeof l.ms !== "number") continue;
    if (!l.issue || String(l.issue) === "0") {
      if (l.phase === "base gates" || l.phase === "verify") stageLines.push(l);
      continue;
    }
    ticketLines.push(l);
  }
  const window = recentWindow(ticketLines);
  // One ticket's lines are one group; the window's and the older lines' are grouped alike.
  const grouped = (ls: Line[]): Group[] => {
    const groups = new Map<string, Group>();
    // Per ticket: whether a `landing` line exists, whether it merged, and whether landing gates were timed.
    const lands = new Map<string, { line: boolean; merged: boolean; gated: boolean }>();
    for (const l of ls) {
      const key = `${l.run}|${l.issue}`;
      const land = lands.get(key) ?? { line: false, merged: false, gated: false };
      lands.set(key, land);
      // A landing's own line (`LANDING`) holds its landing gates' time, which is `landMs`: priced once, there.
      if (l.phase === LANDING) {
        land.line = true;
        if ((l as { ok?: unknown }).ok === true) land.merged = true;
        continue;
      }
      if (l.phase === LANDING_GATES) land.gated = true;
      const g = groups.get(key) ?? { ms: 0, gateMs: 0, landMs: 0, tokened: false, inTokens: 0, out: 0, carried: false, run: String(l.run) };
      // A landing gate is the landing worker's time, not the ticket's own pipeline.
      if (l.phase === LANDING_GATES) g.landMs += l.ms as number;
      else g.ms += l.ms as number;
      // A ticket's gate passes (the pre-landing `gates` lines, `waitMs` already out of `ms`): the time it holds a gates slot.
      if (l.phase === "gates") g.gateMs += l.ms as number;
      if (l.carried === true) g.flagged = true;
      if (l.unreviewed === true) g.unreviewed = true;
      if (l.remainder === true) g.remainder = true;
      if (g.bodyChars === undefined && typeof l.bodyChars === "number" && Number.isFinite(l.bodyChars) && l.bodyChars >= 0) g.bodyChars = l.bodyChars;
      if (g.touches === undefined && typeof l.touches === "number" && Number.isFinite(l.touches) && l.touches >= 0) g.touches = l.touches;
      if (l.phase === "implement") g.implemented = true;
      if (l.phase === "resolve") {
        g.resolved = true;
        g.tail ??= { ms: 0, gateMs: 0, landMs: 0, tokened: false, inTokens: 0, out: 0, carried: true, origin: g, run: g.run };
      }
      // From the first resolve on, the lines are the carried branch's attempt, which a ticket implemented in this run is requeued into.
      const t = g.tail;
      if (t) {
        if (l.phase === LANDING_GATES) t.landMs += l.ms as number;
        else t.ms += l.ms as number;
        if (l.phase === "gates") t.gateMs += l.ms as number;
        if (l.tokens && typeof l.tokens === "object") {
          t.tokened = true;
          t.inTokens += (l.tokens.input ?? 0) + (l.tokens.cacheWrite ?? 0) + (l.tokens.cacheRead ?? 0);
          t.out += l.tokens.output ?? 0;
        }
      }
      // The review lines name the reviewer's model: only the steps the implementer ran say who implemented.
      if ((l.phase === "implement" || l.phase === "repair") && typeof l.model === "string" && l.model) g.model ??= l.model;
      if (l.tokens && typeof l.tokens === "object") {
        g.tokened = true;
        g.inTokens += (l.tokens.input ?? 0) + (l.tokens.cacheWrite ?? 0) + (l.tokens.cacheRead ?? 0);
        g.out += l.tokens.output ?? 0;
      }
      groups.set(key, g);
    }
    // Carried: a branch from an earlier run (its lines say so) or one with a resolve and no implement in this run. A ticket
    // implemented and requeued in the same run is a fresh one, and its tail is a carried sample of its own: pricing a carried
    // ticket from its whole first attempt put the estimate at twice the real time.
    for (const g of groups.values()) {
      // An unreviewed carried branch got a full review: a whole ticket's figures, so a fresh sample whatever its resolve says.
      g.carried = g.unreviewed !== true && (g.flagged === true || (g.resolved === true && !g.implemented));
      if (g.carried || g.implemented !== true || !g.tail?.tokened) g.tail = undefined;
    }
    for (const [key, g] of groups) {
      const land = lands.get(key)!;
      g.landed = land.line ? land.merged : land.gated;
      if (g.tail) g.tail.landed = g.landed;
    }
    return [...groups.values()];
  };
  const inWindow = new Set(window);
  const windowGroups = grouped(window);
  // The tickets before the window, for a model it holds too few of: grouped on their own, newest run first.
  // A line with no `run` is older than every run that has one, as in `recentWindow`.
  const runKey = (g: Group) => (g.run === "undefined" ? "" : g.run ?? "");
  const olderGroups = grouped(ticketLines.filter((l) => !inWindow.has(l))).filter((g) => g.tokened).sort((x, y) => runKey(y).localeCompare(runKey(x)));
  const counted = windowGroups.filter((g) => g.tokened);
  const samples = (g: Group): Group[] => (g.tail ? [g, g.tail] : [g]);
  if (!counted.length) return undefined;
  // Gate and landing-gate times slow with the load (a full queue runs several suites at once), so they are priced from the runs
  // that ran at about this run's concurrency - within `LOAD_BAND` of `slots` - when the window holds `LOAD_RUNS` of them. The
  // history says each run's load (its line's `load`, joined by `startedAt`); a run with none is unknown, used in the fallback only.
  const loads = runLoads(project);
  const similar = new Set([...new Set(window.map((l) => String(l.run)))].filter((r) => {
    const c = loads.get(r);
    // A run at concurrency 1 landed every branch as a fast-forward: it is similar to a run at 1 slot only.
    return c !== undefined && !landsFree(c, slots) && Math.abs(c - slots) <= LOAD_BAND;
  }));
  const byLoad = similar.size >= LOAD_RUNS;
  const figures = (gs: Group[], at: (xs: number[]) => number) => {
    // This pool's tickets from a run of a similar load; one with none keeps its own, as the fallback does.
    const loaded = byLoad ? gs.filter((g) => g.run !== undefined && similar.has(g.run)) : [];
    const gates = loaded.length ? loaded : gs;
    const gateMs = at(gates.map((g) => g.gateMs));
    // A ticket's pipeline time holds its gate passes: with the gate time priced by load, each history ticket's own passes are swapped for it.
    const ms = loaded.length ? at(gs.map((g) => g.ms - g.gateMs + gateMs)) : at(gs.map((g) => g.ms));
    // At 2 slots or more the base moves under a branch, so a landing runs the gates; a run at concurrency 1 landed by fast-forward and
    // says nothing of it, and of a run with a recorded load only a merged landing is a figure. With none, every landing after the run's
    // first costs this pool's gate time.
    if (slots >= 2) {
      // A ticket of a run with no recorded load is unknown: it stays as before, whatever its landing line says.
      const landed = gates.filter((g) => {
        const load = loads.get(g.run ?? "");
        return !landsFree(load, slots) && (load === undefined || g.landed === true);
      });
      if (!landed.length) return { inTokens: at(gs.map((g) => g.inTokens)), out: at(gs.map((g) => g.out)), ms, gateMs, landMs: gateMs, firstFree: gateMs };
      return { inTokens: at(gs.map((g) => g.inTokens)), out: at(gs.map((g) => g.out)), ms, gateMs, landMs: at(landed.map((g) => g.landMs)), firstFree: 0 };
    }
    return { inTokens: at(gs.map((g) => g.inTokens)), out: at(gs.map((g) => g.out)), ms, gateMs, landMs: at(gates.map((g) => g.landMs)), firstFree: 0 };
  };
  // Each ticket of the run: the figures at the median and at the high end.
  let unknown = 0;
  let lowCarried = 0;
  let lowRemainder = 0;
  // The history tickets some ticket of the run was priced from: the line's count, not the window's.
  const pricedFrom = new Set<Group>();
  const thin = new Map<string, number>();
  // Per ticket of the run (by place): the size it was priced as, and the history tickets of that size it was priced from (0: none).
  const sizing = new Map<number, { from: number; window?: TicketSize; size: TicketSize }>();
  // A model with too few tickets in the window is topped up from older ones (newest first): the tickets it was priced from beyond the window.
  const widened = new Map<string, number>();
  const olderSet = new Set<Group>(olderGroups);
  const pricedAt = Array.from({ length: tickets }, (_, at) => {
    const carried = detail.carried?.[at] ?? false;
    // An unreviewed carried branch is priced as a fresh ticket: it is told apart only in the start line.
    const unreviewed = !carried && (detail.unreviewed?.[at] ?? false);
    const remainder = !carried && !unreviewed && (detail.remainder?.[at] ?? false);
    const model = models?.[at];
    const inModel = model === undefined ? counted : counted.filter((g) => (g.model ?? IMPL_MODEL) === model);
    const older = model === undefined || inModel.length >= SOLID_HISTORY ? [] : olderGroups.filter((g) => (g.model ?? IMPL_MODEL) === model).slice(0, SOLID_HISTORY - inModel.length);
    if (model !== undefined && older.length) widened.set(model, older.length);
    const ofModel = [...inModel, ...older];
    if (!ofModel.length) unknown++;
    else if (ofModel.length < SOLID_HISTORY && model !== undefined) thin.set(model, ofModel.length);
    const size = detail.touches?.[at] === undefined ? undefined : sizeOf(detail.touches[at], detail.bodyChars?.[at]);
    const priced = (pool: Group[]) => {
      // Three classes, a remainder first: its lines say `remainder` whatever else they hold. A remainder with no history of
      // its own is priced as a fresh ticket, which is the only class it is near; the others fall back to the whole pool.
      const classOf = (g: Group) => (g.remainder ? "remainder" : g.carried ? "carried" : "fresh");
      const own = remainder ? "remainder" : carried ? "carried" : "fresh";
      const all = pool.flatMap(samples);
      const same = all.filter((g) => classOf(g) === own);
      const fresh = remainder && !same.length ? all.filter((g) => classOf(g) === "fresh") : [];
      const base = same.length ? same : fresh.length ? fresh : pool;
      // A tail is the same ticket as its origin, so it has the origin's size.
      const sizeClass = (g: Group) => ((g.origin ?? g).touches === undefined ? undefined : sizeOf((g.origin ?? g).touches!, (g.origin ?? g).bodyChars));
      const ofSize = size === undefined ? [] : base.filter((g) => sizeClass(g) === size);
      const use = ofSize.length >= SIZE_HISTORY ? ofSize : base;
      if (size !== undefined) {
        const known = base.map(sizeClass).filter((c): c is TicketSize => c !== undefined);
        // The class most of the known tickets are of (a tie goes to the larger).
        const usual = SIZES.map((c) => [c, known.filter((k) => k === c).length] as const).reduce((a, b) => (b[1] >= a[1] ? b : a));
        sizing.set(at, {
          from: ofSize.length >= SIZE_HISTORY ? ofSize.length : 0,
          // The window's usual size, when it has any known: a run of a different one, unpriced by size, is off by it.
          window: known.length ? usual[0] : undefined,
          size,
        });
      }
      for (const g of use) pricedFrom.add(g.origin ?? g);
      return { mid: figures(use, median as (xs: number[]) => number), high: figures(use, (xs) => percentile(xs, HIGH)) };
    };
    if (carried && !(ofModel.length >= SOLID_HISTORY ? ofModel : counted).flatMap(samples).some((g) => g.carried)) lowCarried++;
    if (remainder && !(ofModel.length >= SOLID_HISTORY ? ofModel : counted).flatMap(samples).some((g) => g.remainder)) lowRemainder++;
    if (!ofModel.length || ofModel.length >= SOLID_HISTORY || model === undefined) return priced(ofModel.length ? ofModel : counted);
    // A model with a few tickets only is blended with all of them, weighted by how many it has: two dear tickets in
    // the window are not a median to price a run by, and the other models' median alone prices it as one of them.
    const own = priced(ofModel);
    const all = priced(counted);
    const w = ofModel.length / SOLID_HISTORY;
    type Figures = ReturnType<typeof figures>;
    const mix = (a: Figures, b: Figures) =>
      Object.fromEntries((Object.keys(a) as (keyof Figures)[]).map((k) => [k, w * a[k] + (1 - w) * b[k]])) as Figures;
    return { mid: mix(own.mid, all.mid), high: mix(own.high, all.high) };
  });
  // The first ticket in run order lands free (a fast-forward): what a pool priced by the gate time (`firstFree`) charges it is taken off.
  const per = pricedAt.map((p, at) => (at === 0 ? { mid: { ...p.mid, landMs: p.mid.landMs - p.mid.firstFree }, high: { ...p.high, landMs: p.high.landMs - p.high.firstFree } } : p));
  const sum = (pick: (p: (typeof per)[number]) => number) => per.reduce((n, p) => n + pick(p), 0);
  // A chain of in-run `Blocked by` runs one ticket after another, whatever the slots: its tickets' own times.
  const minutes = (pick: (p: (typeof per)[number]) => number, gate: (p: (typeof per)[number]) => number, land: (p: (typeof per)[number]) => number) => {
    // The tickets' summed figures over the slots, not whole rounds: a sixth ticket on five slots starts when the first slot
    // frees, so it is not a round of its own. No run is shorter than its slowest ticket, whatever the slots.
    // The run ends when its last ticket has landed: one landing after the pipelines.
    const serial = Math.max(sum(pick) / Math.max(slots, 1), per.reduce((n, p) => Math.max(n, pick(p)), 0)) + sum(land) / Math.max(tickets, 1);
    // A dependant starts only once its blocker has landed, so each link is its pipeline and its landing, the last one's too.
    const link = (p: (typeof per)[number]) => pick(p) + land(p);
    const chained = detail.chainAt?.length ? detail.chainAt.reduce((n, at) => n + (per[at] ? link(per[at]) : 0), 0) : chain * (sum(link) / Math.max(tickets, 1));
    // Every ticket's gate passes share the machine's gate slots, whatever the sandboxes: the run cannot finish before they have all run.
    // The landing gates take gates slots too, beside the tickets' own passes.
    const gated = detail.gateSlots && detail.gateSlots > 0 ? (sum(gate) + sum(land)) / detail.gateSlots : 0;
    // Landings go one at a time on one worker, whatever the slots: their gates in a row are a floor on the end.
    const landed = sum(land);
    return { serial, chained, gated, landed };
  };
  const midMs = minutes((p) => p.mid.ms, (p) => p.mid.gateMs, (p) => p.mid.landMs);
  const highMs = minutes((p) => p.high.ms, (p) => p.high.gateMs, (p) => p.high.landMs);
  const clock = (ms: number) => {
    const m = Math.round(ms / 60_000);
    return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
  };
  const span = (lo: number, hi: number, show: (n: number) => string) => (show(lo) === show(hi) ? show(lo) : `${show(lo)} to ${show(hi)}`);
  // Base gates and verify, from the runs the window holds: one each per run, before every ticket and after the last.
  const windowRuns = new Set(window.map((l) => String(l.run)));
  // A run that skipped its verify writes no `verify` line, as a skipped base gates pass writes a 0 ms one: so the figure is
  // one value per run that has a `base gates` line (its lines of the phase summed: a red verify run again writes two), a
  // run with none of the phase counting 0. A run with no `base gates` line (an older one) is left out of both stages.
  const gatedRuns = new Set(stageLines.filter((l) => l.phase === "base gates" && windowRuns.has(String(l.run))).map((l) => String(l.run)));
  const stage = (phase: string, at: (xs: number[]) => number) => {
    const perRun = new Map<string, number>([...gatedRuns].map((r) => [r, 0]));
    for (const l of stageLines) if (l.phase === phase && perRun.has(String(l.run))) perRun.set(String(l.run), perRun.get(String(l.run))! + (l.ms as number));
    return perRun.size ? at([...perRun.values()]) : 0;
  };
  const steps = (at: (xs: number[]) => number) => stage("base gates", at) + stage("verify", at);
  const midSteps = steps(median as (xs: number[]) => number);
  const highSteps = steps((xs) => percentile(xs, HIGH));
  const bound = (t: { serial: number; chained: number; gated: number; landed: number }) => Math.max(t.serial, t.chained, t.gated, t.landed);
  const carriedCount = detail.carried?.slice(0, tickets).filter(Boolean).length ?? 0;
  const unreviewedCount = detail.unreviewed?.slice(0, tickets).filter((u, at) => u && !detail.carried?.[at]).length ?? 0;
  const remainderCount = detail.remainder?.slice(0, tickets).filter((r, at) => r && !detail.carried?.[at] && !detail.unreviewed?.[at]).length ?? 0;
  const split = carriedCount || remainderCount || unreviewedCount
    ? ` (${[carriedCount ? `${carriedCount} carried` : "", unreviewedCount ? `${unreviewedCount} to review` : "", remainderCount ? `${remainderCount} remainder` : "", `${tickets - carriedCount - unreviewedCount - remainderCount} fresh`].filter(Boolean).join(", ")})`
    : "";
  // At a tie too: the tickets' figure ends with a landing of its own, so landings in a row as long as it still set the time.
  const landBound = highMs.landed > 0 && highMs.landed >= Math.max(highMs.serial, highMs.chained, highMs.gated);
  const gateBound = landBound
    ? " (landing gates, one after another, set the time)"
    : highMs.gated > Math.max(highMs.serial, highMs.chained, highMs.landed) ? ` (gate runs on ${detail.gateSlots} slot(s) set the time)` : "";
  // One bound sets the time, so one label: the chain is named only when neither the gates nor the landings outlast it.
  const sequence = chain > 1 && highMs.chained > highMs.serial && !gateBound ? ` (${chain} tickets in sequence)` : "";
  const olderPriced = [...pricedFrom].filter((g) => olderSet.has(g)).length;
  const sized = [...sizing.values()].filter((v) => v.from > 0);
  const off = [...sizing.values()].filter((v) => v.from === 0 && v.window !== undefined && v.window !== v.size);
  const rank = (c: TicketSize) => SIZES.indexOf(c);
  const smaller = off.filter((v) => rank(v.size) < rank(v.window!)).length;
  const larger = off.length - smaller;
  const low = [
    ...[...widened].map(([model, n]) => ` ${model} has too few tickets in the window: priced from older runs (${n} more ticket${n === 1 ? "" : "s"}).`),
    ...[...thin].map(([model, n]) => ` ${model} from ${n} ticket${n === 1 ? "" : "s"}, blended.`),
    unknown ? ` ${unknown} ticket(s) use a model with no history here; the estimate is low.` : "",
    lowCarried ? ` ${lowCarried} carried ticket(s) have no carried history here; the estimate is low.` : "",
    lowRemainder ? ` ${lowRemainder} remainder ticket(s) have no remainder history here; priced as fresh tickets, so it may be high.` : "",
    ...SIZES.flatMap((size) => {
      const n = sized.filter((v) => v.size === size).length;
      return n ? [` ${n} ticket(s) priced by size from the window's ${size} tickets (${SIZE_WORDS[size]}).`] : [];
    }),
    smaller ? ` ${smaller} ticket(s) are smaller (by body length and Touches paths) than most of the window's, with too little history of their size, so it may be high.` : "",
    larger ? ` ${larger} ticket(s) are larger (by body length and Touches paths) than most of the window's, with too little history of their size, so it may be low.` : "",
    byLoad ? "" : ` No history at ${slots} at a time (gate times are from runs of any load), so it may be low.`,
  ].join("");
  // Beside another live run `slots` is the share the run has at its start, which widens as that run's tickets finish: the line says so,
  // or it read as the load the whole run keeps (the start lines above it tell the widening).
  const share = detail.beside?.length ? `, at this run's share now, ${slots} at a time` : `, ${slots} at a time`;
  const shorter = detail.beside?.length ? `; shorter as ${detail.beside.join(" and ")} finish${detail.beside.length === 1 ? "es" : ""}` : "";
  const line =
    `Estimate (rough, from ${pricedFrom.size - olderPriced} ticket(s) in the last 3 runs${olderPriced ? ` and ${olderPriced} older` : ""}): ` +
    `about ${span(sum((p) => p.mid.inTokens), sum((p) => p.high.inTokens), k)} tokens in / ${span(sum((p) => p.mid.out), sum((p) => p.high.out), k)} out ` +
    `and ${span(bound(midMs) + midSteps, bound(highMs) + highSteps, clock)} for ${tickets} ticket(s)${split}${share}${sequence}${gateBound}${shorter}.${low}`;
  // The figures the line prints, unrounded, for the run record: a later change to the estimate is judged against the actual.
  const kept: RunEstimate = {
    ms: { mid: Math.round(bound(midMs) + midSteps), high: Math.round(bound(highMs) + highSteps) },
    tokensIn: { mid: Math.round(sum((p) => p.mid.inTokens)), high: Math.round(sum((p) => p.high.inTokens)) },
    tokensOut: { mid: Math.round(sum((p) => p.mid.out)), high: Math.round(sum((p) => p.high.out)) },
    slots,
    tickets,
  };
  return { text: line, figures: kept };
};

/** The estimate line of a run about to start (`priceRun`'s text); undefined while there is no history to price it from. */
export const estimate = (...args: Parameters<typeof priceRun>): string | undefined => priceRun(...args)?.text;

// ---------------------------------------------------------------------------
// Outcomes - what each branch's last run decided, kept across runs in
// logs/outcomes.json by branch slug. The status view shows it on the row, so
// a finished branch reads "gate red" or "dry run: would merge" rather than
// its sandbox's last log line, and a branch from an earlier run is told apart
// from this run's.
// ---------------------------------------------------------------------------

export type Outcomes = Record<string, OutcomeEntry>;

/** A missing or broken file is no outcomes; a kind outside the set (an older kit's entry, a hand edit) is dropped, so no reader takes a state from it. */
export const readOutcomes = (root: string): Outcomes => {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(root, ".sandcastle/logs/outcomes.json"), "utf8"));
  } catch {
    return {};
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).map(([id, o]) => {
      const { kind, ...rest } = (o && typeof o === "object" ? o : {}) as Record<string, unknown>;
      return [id, (isOutcomeKind(kind) ? { ...rest, kind } : rest) as OutcomeEntry];
    }),
  );
};

/** The outcome text of a ticket an agent handed back: held, like work the kit held, but with nothing to merge. */
export const HANDED_BACK = "needs a human: handed back";

/**
 * A branch the kit held for a person - at landing, or a conflict resolution it would not trust - which a
 * person has since merged by hand: its tip is on the base, so its diff is empty, as a hand-back's is.
 * Only the outcome tells the two apart, and only an ancestor check says the merge happened. The ticket
 * stays open until the push closes it. A ticket a stopped run left finished and
 * `sandcastle land` then merged counts too: `land` records its outcome `merged`, but the run record still says `stopped`.
 */
export const mergedByHand = (root: string, base: string, id: string): boolean => {
  const o = readOutcomes(root)[id];
  if (o?.kind !== "held" && o?.kind !== "stopped" && o?.kind !== "merged") return false;
  if (o.text === HANDED_BACK) return false;
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  try {
    git(["rev-parse", "--verify", "--quiet", `refs/heads/agent/issue-${id}`]);
  } catch {
    // `sandcastle clean` deletes a branch once its patches are on the base, so a merged branch has no ref
    // to check: the merge's subject on the base is the proof, as the status view takes it. A branch gone
    // with no such subject was never merged by hand, and its merge command would fail.
    try {
      return git(["log", base, "-1", "--format=%H", "--fixed-strings", `--grep=Merge agent/issue-${id} (closes ${refOf(id)})`, `--grep=Merge agent/issue-${id} (part of ${refOf(id)})`]).trim() !== "";
    } catch {
      return false;
    }
  }
  try {
    git(["merge-base", "--is-ancestor", `refs/heads/agent/issue-${id}`, `refs/heads/${base}`]);
    return true;
  } catch {
    return false;
  }
};

/**
 * A ticket merged by hand (`mergedByHand`) whose merge the kit worded "part of" it (`sandcastle land` with a
 * criterion unmet): the push does not close it, so it stays open. Only the subject says so, branch or no branch.
 * The newest of the ticket's merges decides: an earlier run's "part of" landing is followed by a merge that closes it.
 */
export const mergedPartly = (root: string, base: string, id: string): boolean => {
  const partly = `Merge agent/issue-${id} (part of ${refOf(id)})`;
  try {
    return execFileSync("git", ["log", base, "-1", "--format=%B", "--fixed-strings", `--grep=Merge agent/issue-${id} (closes ${refOf(id)})`, `--grep=${partly}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).includes(partly);
  } catch {
    return false;
  }
};

/**
 * Whether ticket `id` is a remainder: re-run for what an earlier "part of" merge (`mergedPartly`) left undone, and no
 * branch of it is ahead of the base (`isCarried`: that one is carried work). Its first attempt's work is on the base
 * already, so it costs far less than a new ticket; the estimate prices it apart, and its timings lines say `remainder`.
 */
export const isRemainder = (root: string, base: string, id: string): boolean => !isCarried(root, base, id) && mergedPartly(root, base, id);

export const recordOutcomes = (project: Project, run: string, outcomes: Record<string, Outcome>) => {
  const file = join(project.root, ".sandcastle/logs/outcomes.json");
  const all = readOutcomes(project.root);
  const at = new Date().toISOString();
  for (const [slug, o] of Object.entries(outcomes)) all[slug] = { run, kind: o.kind, ...(o.with?.length ? { with: o.with } : {}), text: o.text, at };
  writeFileSync(file, JSON.stringify(all, null, 2) + "\n");
};

// ---------------------------------------------------------------------------
// Heads - the tip each branch was last reviewed at and last ended green on,
// kept across runs in logs/heads.json by ticket id. A later run skips work a
// branch already passed when its tip still equals the record; a broken or
// missing record means no record, which runs the branch in full.
// ---------------------------------------------------------------------------

export type BranchHead = {
  branch: string;
  /** The tip after the last review pass that completed: everything up to here was reviewed. */
  reviewed?: string;
  /** The tip a pipeline ended green on, not held as unreviewed. */
  green?: string;
  /** The tip whose gates ended red: a branch reviewed at a tip that went red needs the implementer, not just a re-run of the gates. Dropped by the next review or green. */
  red?: string;
  /** The acceptance criterion the agents left undone at `green`: a later land-only run reads no agent, so without it the ticket would close. */
  unmet?: string;
  /** The implementer's final message (`implementerSaidOf`), cut at a word, which a full review is shown: carried like `unmet`, for a land-only or requeued attempt. */
  implSaid?: string;
  /** The gate results at `green`, for a ticket the kit holds after its gates: a land-only re-run runs none before it holds, and would report none. */
  gates?: Gate[];
  /** The `changelog` lines the agents gave by `green` (`changelog: true`): a later land-only run reads no agent, so without them the lines never reach a closing summary. */
  changelog?: string[];
  /** How many `changelog` items by `green` were no changelog line and were left out, carried like `changelog`. */
  changelogDropped?: number;
  /** An agent answered with an empty `changelog` and no pass gave a line, carried like `changelog`. */
  changelogNone?: boolean;
  /** Why each of those was dropped, in order (an older record has none). */
  changelogDroppedWhy?: string[];
  /** What a reviewer said no gate exercises, by `green` (its report's `ungated` items): a later land-only run reads no reviewer, so without it the "check by hand" note would not reach the closing summary. */
  ungated?: string;
  /** What a reviewer said of a gap in prose and filed nowhere, carried like `ungated`. */
  gap?: string;
  /** The line of a cross-review skipped for Codex's plan limit (`cross-review skipped - Codex 5-hour usage 98%, resets 14:05`), carried like `ungated` so a land-only run still tells the summary. */
  crossSkipped?: string;
  /** The commits a repair pass made on the branch, over every attempt: the landing leaves what only they changed out of the `Touches:` overrun. */
  repaired?: string[];
  /** The ticket's comment count read just before the last full review's pass, written with its `reviewed` (`seenComments`): a person's comment beyond it was never read by a review, so a carried branch gets the full one. */
  comments?: number;
  /** The latest creation time among those comments, when the tracker gives times (GitHub): a comment created after it is unseen even when a deleted one moved the count back (`personCommentsSince`). Absent for a ticket file and in a record from before it. */
  commentsAt?: string;
  /** run.json's startedAt of the run that wrote the record last. */
  run: string;
  at: string;
};

const headsFile = (root: string) => join(root, ".sandcastle/logs/heads.json");

export const readHeads = (root: string): Record<string, BranchHead> => {
  try {
    const all = JSON.parse(readFileSync(headsFile(root), "utf8"));
    return all && typeof all === "object" && !Array.isArray(all) ? all : {};
  } catch {
    return {};
  }
};

export const recordHead = (root: string, id: string, fields: { branch: string; reviewed?: string; green?: string; red?: string; unmet?: string; implSaid?: string; gates?: Gate[]; changelog?: string[]; changelogDropped?: number; changelogDroppedWhy?: string[]; changelogNone?: boolean; ungated?: string; gap?: string; crossSkipped?: string; repaired?: string[]; comments?: number; commentsAt?: string }, run: string): void => {
  const file = headsFile(root);
  mkdirSync(dirname(file), { recursive: true });
  const all = readHeads(root);
  // A review reads the branch afresh: a red result recorded before it is no longer the branch's state.
  const kept = "reviewed" in fields && !("red" in fields) ? { ...all[id], red: undefined } : all[id];
  all[id] = { ...kept, ...fields, run, at: new Date().toISOString() };
  // Written whole and renamed into place, as the run record is: a half-written
  // file read as no record would quietly cost a later run its skip.
  writeFileSync(`${file}.tmp`, JSON.stringify(all, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
};

/** Drops a ticket's record, so the next run implements it afresh; true when there was one. */
export const forgetHead = (root: string, id: string): boolean => {
  const all = readHeads(root);
  if (!(id in all)) return false;
  delete all[id];
  const file = headsFile(root);
  writeFileSync(`${file}.tmp`, JSON.stringify(all, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
  return true;
};

/** True when everything on `branch` since `from` is merge commits or already on `base`; throws when `from` is not in the branch's history. */
const onlyMergesSince = (root: string, base: string, branch: string, from: string): boolean => {
  // A rewritten branch: the recorded commit is no longer in its history.
  sh("git", ["merge-base", "--is-ancestor", from, branch], root);
  // Merge commits and what base already holds are not new work; anything else is.
  return Number(sh("git", ["rev-list", "--count", "--no-merges", `${from}..${branch}`, `^${base}`], root)) === 0;
};

/**
 * The recorded green head when branch agent/issue-<id> sits on it, or past it by merge commits
 * only (the kit's base merge, or a conflict resolution a hold left on the branch), and has work
 * not on base; otherwise undefined. Undefined means "run it in full": a missing or doubtful
 * record never skips work, and a branch with a commit of its own since green is new work. So is
 * a branch that merged a base since rewritten (`staleBaseParents`): its record vouches for commits the base lost.
 */
export const landOnlyHead = (root: string, base: string, id: string): string | undefined => {
  const branch = `agent/issue-${id}`;
  const record = readHeads(root)[id];
  if (!record?.green || record.branch !== branch) return undefined;
  try {
    sh("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], root);
    // A base rewritten under the branch (`staleBaseParents`): the head the gates vouched for holds commits the base no
    // longer has, so it stands for nothing - at the head itself or past it, which `onlyMergesSince` would not see.
    if (staleBaseParents(base, branch, root).length) return undefined;
    if (sh("git", ["rev-parse", branch], root) !== record.green && !onlyMergesSince(root, base, branch, record.green)) return undefined;
    // Everything already on base: a reopened ticket, which runs as today.
    return Number(sh("git", ["rev-list", "--count", `${base}..${branch}`], root)) > 0 ? record.green : undefined;
  } catch {
    return undefined; // no such branch, not an ancestor, or git failed
  }
};

/**
 * The recorded reviewed head of a branch that never recorded a green one (stopped while its
 * gates ran, say) when it sits on it, or past it by merge commits only, and has work not on base;
 * otherwise undefined. A branch whose gates went red since its review (`red`) is never one: that
 * branch needs the implementer, not another gate run. Like `landOnlyHead`, a missing or doubtful
 * record means "run it in full".
 */
export const reviewedOnlyHead = (root: string, base: string, id: string): string | undefined => {
  const branch = `agent/issue-${id}`;
  const record = readHeads(root)[id];
  if (!record?.reviewed || record.red || record.branch !== branch) return undefined;
  try {
    sh("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], root);
    if (staleBaseParents(base, branch, root).length) return undefined;
    if (sh("git", ["rev-parse", branch], root) !== record.reviewed && !onlyMergesSince(root, base, branch, record.reviewed)) return undefined;
    return Number(sh("git", ["rev-list", "--count", `${base}..${branch}`], root)) > 0 ? record.reviewed : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The recorded reviewed head when everything on branch agent/issue-<id> since it is merge
 * commits (the kit's base merge, conflict resolution inside it) or already on base; otherwise undefined.
 * Undefined means "review in full": a missing or doubtful record never narrows a review.
 */
export const narrowReviewBase = (root: string, base: string, id: string): string | undefined => {
  const branch = `agent/issue-${id}`;
  const record = readHeads(root)[id];
  if (!record?.reviewed || record.branch !== branch) return undefined;
  try {
    sh("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], root);
    if (staleBaseParents(base, branch, root).length) return undefined;
    return onlyMergesSince(root, base, branch, record.reviewed) ? record.reviewed : undefined;
  } catch {
    return undefined; // no such branch, not an ancestor, or git failed
  }
};

// ---------------------------------------------------------------------------
// Tokens. Each agent iteration reports what its process spent (agents.ts
// reads Claude's from the stream's closing line; Codex reports its own), and
// a pass is the sum of its iterations.
// ---------------------------------------------------------------------------

// `cacheWrite1h` / `cacheWrite5m`: how `cacheWrite` splits by cache TTL, when Claude's `result` line said so (a 1-hour
// write bills at 2x input, a 5-minute one at 1.25x). Absent on a Codex pass and on a timings.jsonl line an older kit wrote.
export type Tokens = { input: number; cacheWrite: number; cacheRead: number; output: number; cacheWrite1h?: number; cacheWrite5m?: number };
export const NO_TOKENS: Tokens = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/**
 * A figure's TTL split: its counts (a missing one 0), `neutral` for a figure that wrote nothing (NO_TOKENS, a Codex pass
 * with no writes), or `none` for one that wrote with no split at all - which alone drops the split from a sum, so a
 * total never claims a split it does not have.
 */
const splitOf = (t: Tokens): { h1: number; m5: number } | "neutral" | "none" => {
  const h1 = num(t.cacheWrite1h);
  const m5 = num(t.cacheWrite5m);
  if (h1 !== undefined || m5 !== undefined) return { h1: h1 ?? 0, m5: m5 ?? 0 };
  return t.cacheWrite ? "none" : "neutral";
};

export const addTokens = (a: Tokens, b: Tokens): Tokens => {
  const sum = { input: a.input + b.input, cacheWrite: a.cacheWrite + b.cacheWrite, cacheRead: a.cacheRead + b.cacheRead, output: a.output + b.output };
  const [x, y] = [splitOf(a), splitOf(b)];
  if (x === "none" || y === "none" || (x === "neutral" && y === "neutral")) return sum;
  const [p, q] = [x === "neutral" ? { h1: 0, m5: 0 } : x, y === "neutral" ? { h1: 0, m5: 0 } : y];
  return { ...sum, cacheWrite1h: p.h1 + q.h1, cacheWrite5m: p.m5 + q.m5 };
};

export const runTokens = (result: unknown): Tokens | undefined => {
  const iterations = (result as { iterations?: { usage?: IterationUsage }[] } | undefined)?.iterations;
  const usages = (Array.isArray(iterations) ? iterations : []).map((i) => i.usage).filter((u): u is IterationUsage => !!u);
  if (!usages.length) return undefined;
  return usages
    .map((u): Tokens => {
      // The split counts `resultUsage` (src/agents.ts) adds; Sandcastle passes the usage object through unchanged.
      const { cacheCreationEphemeral1hInputTokens: h1, cacheCreationEphemeral5mInputTokens: m5 } = u as { cacheCreationEphemeral1hInputTokens?: unknown; cacheCreationEphemeral5mInputTokens?: unknown };
      return {
        input: u.inputTokens,
        cacheWrite: u.cacheCreationInputTokens,
        cacheRead: u.cacheReadInputTokens,
        output: u.outputTokens,
        ...(num(h1) !== undefined ? { cacheWrite1h: num(h1) } : {}),
        ...(num(m5) !== undefined ? { cacheWrite5m: num(m5) } : {}),
      };
    })
    .reduce(addTokens, NO_TOKENS);
};

/** The cache part of a tokens line: what was read, and what was written, with its TTL when the split is known and adds up. */
const cachePart = (t: Tokens) => {
  if (!t.cacheWrite) return `${k(t.cacheRead)} read`;
  const split = splitOf(t);
  const written = `${k(t.cacheRead)} read, ${k(t.cacheWrite)} written`;
  if (typeof split === "string" || split.h1 + split.m5 !== t.cacheWrite) return written;
  if (!split.m5) return `${written} 1h`;
  if (!split.h1) return `${written} 5m`;
  return `${written}, ${k(split.h1)} of it 1h`;
};

// `in` is all input: uncached, written to the cache and read from it.
export const tokenLine = (t: Tokens) => `${k(t.input + t.cacheWrite + t.cacheRead)} in (${cachePart(t)}) / ${k(t.output)} out`;
// The status view's run line has no room for the cached share: `tokenBrief` (src/figures.ts, light, which the drain line shares).
export { tokenBrief };
/**
 * A ticket's tokens as its run record entry holds them: the `tokens` text an older reader shows, unchanged, and the
 * cache-read input count beside it, which the status view's TOKENS column turns into the share served from cache.
 */
export const ticketTokens = (t: Tokens) => ({ tokens: tokenBrief(t), cacheRead: t.cacheRead });

/**
 * A ticket's `peakContext` after a pass: the largest context of one turn in each kind of pass (`implement`, `review`,
 * `repair`), the larger of what the record holds and the pass that just ended, so a second repair pass cannot lower it.
 */
export const peakContexts = (held: Record<string, number> | undefined, phase: string, peak: number): Record<string, number> =>
  ({ ...held, [phase]: Math.max(held?.[phase] ?? 0, peak) });

/**
 * What the usage watch calls with a ticket's running pass's tokens so far: the ticket's `tokens` in the run record
 * becomes what its finished passes spent (`spent`, the run's own count of the results' figures) plus that live figure.
 * A pass that has ended is in `spent` and no longer live (`UsageWatch.settle`), so it is never in both.
 */
export const liveTokenWriter = (
  run: { finished: boolean; ticket(id: string, fields: ReturnType<typeof ticketTokens> & { tokensNote?: TokensNote }): void },
  spent: Map<string, Tokens>,
  noteOf: (issue: string) => TokensNote | undefined = () => undefined,
) =>
  (issue: string, live: Tokens) => {
    if (!run.finished) run.ticket(issue, { ...ticketTokens(addTokens(spent.get(issue) ?? NO_TOKENS, live)), tokensNote: noteOf(issue) });
  };

/**
 * How far a figure of tokens can be trusted, when an agent pass threw: `incomplete` is a figure with a thrown pass's
 * stream in it (the pass may have spent more than its stream showed), `unknown` is no figure at all because the pass
 * threw before its stream showed any usage. Never a zero.
 */
export type TokensNote = "incomplete" | "unknown";

/** How the closing summary and the per-ticket lines word a `TokensNote`. */
export const tokensNoteWords = (note: TokensNote | undefined) =>
  note === "incomplete" ? "incomplete: a pass that failed may have spent more than its log showed" : note === "unknown" ? "unknown: a pass failed before its log showed any usage" : "";

/**
 * The run's own count of the tokens each ticket's steps spent (`spent`, which `liveTokenWriter` adds the running pass's
 * figure to), written to the run record as `burndown()`'s `timed` goes. A step that returns is counted by its result's
 * figure (`ended`); an agent pass that threw has none, so `settled` keeps what the usage watch read of its stream,
 * and notes the ticket's and the run's tokens `incomplete` (or `unknown`, with nothing to count).
 */
export const createTokenCount = (
  run: { ticket(id: string, fields: TicketRecord): void; update(fields: RunRecord): void },
  settle: (issue: string) => Settled | undefined,
) => {
  const spent = new Map<string, Tokens>();
  // Tickets with an agent pass that threw: whatever they spent is a floor.
  const thrown = new Set<string>();
  const noteOf = (issue: string): TokensNote | undefined => (thrown.has(issue) ? (spent.has(issue) ? "incomplete" : "unknown") : undefined);
  const runNote = (): TokensNote | undefined => (thrown.size ? (spent.size ? "incomplete" : "unknown") : undefined);
  const write = (issue: string) => {
    const note = runNote();
    if (spent.size || note) run.update({ ...(spent.size ? { tokens: tokenBrief([...spent.values()].reduce(addTokens, NO_TOKENS)) } : {}), tokensNote: note });
    if (issue) run.ticket(issue, { ...(spent.has(issue) ? ticketTokens(spent.get(issue)!) : {}), tokensNote: noteOf(issue) });
  };
  return {
    spent,
    noteOf,
    /** The note for the run's total. */
    runNote,
    /** What a ticket's record holds of its tokens now (nothing for a ticket with neither a figure nor a note). */
    fields: (issue: string): TicketRecord => ({ ...(spent.has(issue) ? ticketTokens(spent.get(issue)!) : {}), ...(noteOf(issue) ? { tokensNote: noteOf(issue) } : {}) }),
    /** A step returned and its result carries `tokens`. */
    ended(issue: string, tokens: Tokens) {
      spent.set(issue, addTokens(spent.get(issue) ?? NO_TOKENS, tokens));
      write(issue);
    },
    /**
     * The step is over (in its `finally`): the watch stops counting the ticket's passes as live. `counted` says a result's
     * figure was added by `ended`, which covers the step's last pass; every pass before it (a review that threw, then
     * ran again with the fallback model) and every pass of a step that did not return (or whose failure the step
     * swallowed, a cross-review) is one that failed, and what its stream showed is kept. Called in the same synchronous
     * step as `ended`, so a tick never sees a pass both live and counted.
     */
    settled(issue: string, counted: boolean): { peakContext?: number; kept?: Tokens; note?: TokensNote } {
      const settledNow = issue ? settle(issue) : undefined;
      if (!settledNow) return {};
      const failed = counted ? settledNow.passes.slice(0, -1) : settledNow.passes;
      const shown = failed.flatMap((p) => (p.tokens ? [p.tokens] : []));
      const kept = shown.length ? shown.reduce(addTokens, NO_TOKENS) : undefined;
      if (failed.length) {
        thrown.add(issue);
        if (kept) spent.set(issue, addTokens(spent.get(issue) ?? NO_TOKENS, kept));
        write(issue);
      }
      return { ...(settledNow.peakContext ? { peakContext: settledNow.peakContext } : {}), ...(kept ? { kept } : {}), ...(failed.length ? { note: kept ? ("incomplete" as const) : ("unknown" as const) } : {}) };
    },
  };
};

// ---------------------------------------------------------------------------
// Log archive. A log whose branch is gone, merged, or shipped by an equivalent
// patch is history, and moving it out keeps the status view down to live
// work. Sandcastle appends each run to the same file name, so the archive
// appends too rather than overwriting an earlier run's log. The archive is
// pruned by age each time, since nothing else ever deletes from it.
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
/** Archived files older than this are deleted. */
export const ARCHIVE_KEEP_DAYS = 14;
/** The raw `.jsonl` streams are the bulk of the archive, so they go sooner; the readable `.log` stays. */
export const ARCHIVE_KEEP_RAW_DAYS = 2;

/** The cleanup's one line; both limits carry their unit, so the raw streams' "2" is read as days. */
export const prunedLine = (pruned: number): string =>
  `Deleted ${pruned} archived log(s) past their age limit (${ARCHIVE_KEEP_DAYS} days; raw .jsonl streams ${ARCHIVE_KEEP_RAW_DAYS} days).`;

/** Delete archived files past their age limit, by mtime (an append refreshes it). Returns how many went. */
export const pruneArchive = (project: Project, now = Date.now()): number => {
  const archive = join(project.root, ".sandcastle/logs/archive");
  if (!existsSync(archive)) return 0;
  let pruned = 0;
  for (const name of readdirSync(archive)) {
    const limit = name.endsWith(".jsonl") ? ARCHIVE_KEEP_RAW_DAYS : ARCHIVE_KEEP_DAYS;
    try {
      const stat = statSync(join(archive, name));
      if (!stat.isFile() || now - stat.mtimeMs <= limit * DAY_MS) continue;
      unlinkSync(join(archive, name));
      pruned++;
    } catch {
      // Gone already (another run pruning at the same moment): nothing to do.
    }
  }
  return pruned;
};

/**
 * Drops the head record of a ticket whose branch is gone and whose last write is past `ARCHIVE_KEEP_DAYS`, so `heads.json`
 * stays the size of the tickets in play. A recent merged ticket keeps its record: the closing summary and `report --changelog`
 * read a hand-landed ticket's. A record with no readable `at` stays. Returns how many went.
 */
export const pruneHeads = (project: Project, now = Date.now()): number => {
  const all = readHeads(project.root);
  let dropped = 0;
  for (const [id, head] of Object.entries(all)) {
    const at = Date.parse(head?.at);
    if (!(now - at > ARCHIVE_KEEP_DAYS * DAY_MS)) continue;
    if (typeof head.branch !== "string" || !head.branch) continue;
    try {
      sh("git", ["show-ref", "-q", "--verify", `refs/heads/${head.branch}`], project.root);
      continue; // the branch is still there
    } catch {
      // gone: the record is history
    }
    delete all[id];
    dropped++;
  }
  if (!dropped) return 0;
  const file = headsFile(project.root);
  writeFileSync(`${file}.tmp`, JSON.stringify(all, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
  return dropped;
};

/** Keeps the turns of `file-shares.log` whose `--- <time>, run pid <pid> ---` header is inside the archive window; lines before the first header predate the headers and go. Returns how many turns went. */
export const trimSharesLog = (project: Project, now = Date.now()): number => {
  const file = join(project.root, ".sandcastle/logs/file-shares.log");
  if (!existsSync(file)) return 0;
  const turns = readFileSync(file, "utf8").split(/^(?=--- )/m);
  const kept = turns.filter((turn) => {
    const at = Date.parse(/^--- ([^,\n]+),/.exec(turn)?.[1] ?? "");
    return Number.isNaN(at) ? turn.startsWith("--- ") : now - at <= ARCHIVE_KEEP_DAYS * DAY_MS;
  });
  if (kept.length === turns.length) return 0;
  writeFileSync(`${file}.tmp`, kept.join(""));
  renameSync(`${file}.tmp`, file);
  return turns.length - kept.length;
};

export const archiveFinishedLogs = (project: Project) => {
  const logs = join(project.root, ".sandcastle/logs");
  if (!existsSync(logs)) return;
  mkdirSync(join(logs, "archive"), { recursive: true });
  const finished = new Map<string, boolean>();
  const isFinished = (branch: string) => {
    try {
      sh("git", ["show-ref", "-q", "--verify", `refs/heads/${branch}`], project.root);
    } catch {
      return true; // branch deleted
    }
    return !sh("git", ["cherry", project.baseBranch, branch], project.root)
      .split("\n")
      .some((line) => line.startsWith("+"));
  };
  let moved = 0;
  for (const name of readdirSync(logs)) {
    const slug = logOwner(name);
    if (!slug) continue;
    // A kept worktree's logs are its evidence, whatever its branch says: an uncommitted ticket's branch has no commits ahead, so it reads as finished
    // while its work waits in the worktree. `sandcastle clean` removes the worktree first and archives after.
    if (existsSync(join(project.root, `.sandcastle/worktrees/agent-issue-${slug}`))) continue;
    const branch = `agent/issue-${slug}`;
    if (!finished.has(branch)) finished.set(branch, isFinished(branch));
    if (!finished.get(branch)) continue;
    appendFileSync(join(logs, "archive", name), readFileSync(join(logs, name)));
    unlinkSync(join(logs, name));
    moved++;
  }
  if (moved) console.log(`Archived ${moved} log(s) of finished branches to .sandcastle/logs/archive/.`);
  const pruned = pruneArchive(project);
  if (pruned) console.log(prunedLine(pruned));
  const heads = pruneHeads(project);
  if (heads) console.log(`Dropped ${heads} head record(s) of finished tickets past ${ARCHIVE_KEEP_DAYS} days from .sandcastle/logs/heads.json.`);
  trimSharesLog(project);
};

// ---------------------------------------------------------------------------
// Status pane. Inside Herdr, a run opens `sandcastle status` in a sibling
// pane, or reuses the one an earlier run opened. The pane id is kept in
// .sandcastle/logs/status-pane; a closed pane is simply replaced.
// ---------------------------------------------------------------------------

// The pane splits beside the calling pane, so that pane's width picks the
// direction. stdout is no guide: piped (`sandcastle run | tee run.log`), it has
// no columns at all and every pane split down.
const callerWidth = (): number | undefined => {
  const id = process.env.HERDR_PANE_ID;
  if (!id) return undefined;
  try {
    const panes = herdrJson(["pane", "layout", "--pane", id]).result.layout.panes as { pane_id: string; rect: { width: number } }[];
    return panes.find((p) => p.pane_id === id)?.rect.width;
  } catch {
    return undefined;
  }
};

export const openStatusPane = (project: Project): string | undefined => {
  const host = terminalHost();
  if (host.kind === "core") return openCoreStatus(project.root, host.terminal, { kit: KIT });
  if (host.kind !== "herdr1") {
    const miss = coreMiss();
    console.log(miss ? `Not opening a status view: ${miss}. Watch the run with \`sandcastle status\` in another terminal.` : "Not inside Herdr - watch the run with `sandcastle status` in another terminal.");
    return undefined;
  }
  const record = statusPaneRecord(project);
  const previous = existsSync(record) ? readFileSync(record, "utf8").trim() : "";
  if (previous) {
    try {
      // Open but idle (the view was stopped with Ctrl-C): restart it there.
      if (!runsStatus(previous)) herdr(["pane", "run", previous, STATUS_COMMAND]);
      return previous;
    } catch (error) {
      // Replace only a pane that is really gone. After a transient herdr
      // error the pane may be alive: opening another would show two views.
      if (!/pane_not_found/.test(String((error as { stderr?: string }).stderr ?? ""))) return previous;
      unlinkSync(record);
    }
  }
  try {
    const wide = (callerWidth() ?? process.stdout.columns ?? 0) >= 160;
    const pane = herdrJson([
      "pane", "split", "--current", "--direction", wide ? "right" : "down",
      "--cwd", project.root, "--no-focus",
    ]).result.pane.pane_id as string;
    herdr(["pane", "rename", pane, `sandcastle ${project.name}`]);
    herdr(["pane", "run", pane, STATUS_COMMAND]);
    writeFileSync(record, pane + "\n");
    return pane;
  } catch (error) {
    console.log(`Could not open the status pane (${String(error).slice(0, 160)}).`);
    return undefined;
  }
};
