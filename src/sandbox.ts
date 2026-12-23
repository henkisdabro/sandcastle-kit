// Credentials, images and the sandbox every run uses.

import { docker } from "@ai-hero/sandcastle/sandboxes/docker";
import { createHash } from "node:crypto";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv, stripVTControlCharacters } from "node:util";
import { CACHE_TTL_KEY, claudeEnv, CROSS_REVIEW } from "./agents.ts";
import { projectRepo, type Project } from "./config.ts";
import { nearest, OperatorError, SetupFailed } from "./errors.ts";
import { hostIdentityParts, shq } from "./generated.ts";
import { pinnedHooksPath } from "./hooks-path.ts";
import { commandOf, KIT_CACHE } from "./live-runs.ts";
import { kitRunning } from "../mod/hooks/run-live.ts";
import { parseOomCounts, type OomCounts } from "./peaks.ts";
import { withLock } from "./pool.ts";
import { hideFromGates, KIT_CREDENTIALS, unlockWorktree, withholdFromGates } from "./worktree-lock.ts";
import { resolveVersions, type Versions } from "./versions.ts";

export const KIT = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * The installed `@ai-hero/sandcastle`'s version (`unknown` when it is not installed: doctor says so). What a sandbox
 * does - its mounts, the agent's environment, what it makes read-only - moves with it, so a base proved green on one
 * version is proved again on the next (`baseKey`, `src/gates.ts`).
 */
export const sandcastleVersion = (kit = KIT): string => {
  try {
    return String(JSON.parse(readFileSync(join(kit, "node_modules", "@ai-hero", "sandcastle", "package.json"), "utf8")).version);
  } catch {
    return "unknown";
  }
};

/**
 * What is wrong with the installed `@ai-hero/sandcastle` for this kit, one line each (none: it is the pinned version,
 * patched). `pnpm install` applies the kit's patch (`patchedDependencies`); `npm install`, or a `git pull` with no
 * install after it, leaves a dependency that runs unpatched - a host fetch from origin on every open (#711), Sandcastle's
 * own worktree prune outside the host-git mutex, every key of `.sandcastle/.env` in every sandbox (#996) - with nothing
 * failing until a run does. Each `dist/*.js` is read, since chunk names change with every release; text it cannot find
 * is a problem named, never a crash.
 */
export const sandcastlePatchProblems = (kit = KIT): string[] => {
  const pkg = join(kit, "node_modules", "@ai-hero", "sandcastle");
  if (!existsSync(pkg)) return ["@ai-hero/sandcastle is not installed"];
  const problems: string[] = [];
  const installed = sandcastleVersion(kit);
  let pinned = "unknown";
  try {
    pinned = String(JSON.parse(readFileSync(join(kit, "package.json"), "utf8")).dependencies?.["@ai-hero/sandcastle"]);
  } catch {
    /* named below */
  }
  if (installed !== pinned) problems.push(`@ai-hero/sandcastle ${installed} is installed, the kit pins ${pinned}`);
  let texts: string[] = [];
  try {
    const dist = join(pkg, "dist");
    texts = readdirSync(dist).filter((f) => f.endsWith(".js")).map((f) => readFileSync(join(dist, f), "utf8"));
  } catch {
    return [...problems, "its dist cannot be read"];
  }
  /** The text of the function `start` begins, up to `end`, in whichever module holds it. */
  const slice = (start: string, end: string) => {
    for (const text of texts) {
      const at = text.indexOf(start);
      const to = at === -1 ? -1 : text.indexOf(end, at);
      if (to > at) return text.slice(at, to);
    }
    return undefined;
  };
  // `create` reaches its reuse path through `addOrReuseBranchWorktree`, and `createSandbox` opens with `setUpWorktreeSandbox`.
  const reuse = slice("var reuseCollidingWorktree = (", "return { path: normalize(collision.path), branch };");
  if (reuse === undefined || /fastForwardFromOrigin\s*\(/.test(reuse)) problems.push("the kit's patch is not applied: a sandbox open refreshes its branch from origin (#711)");
  const open = slice("var setUpWorktreeSandbox = (", "yield* create(");
  if (open === undefined || /pruneStale\s*\(/.test(open)) problems.push("the kit's patch is not applied: a sandbox open prunes worktrees outside the kit's lock (#711)");
  // Sandcastle merges every key of `.sandcastle/.env` into each container's env under the kit's own; the kit hands
  // each sandbox an allowlist (`sandboxEnvFor`), which a gate-only one would otherwise get past.
  const start = slice("var startSandboxOnWorktree = (", "startProviderSandbox(");
  if (start === undefined || /resolveEnv\s*\(/.test(start)) problems.push("the kit's patch is not applied: every sandbox gets every key of .sandcastle/.env (#996)");
  return problems;
};

// Everything personal - tokens, machine-wide limits - lives here, never in the
// kit's own directory, so the kit repo can be public and still in daily use.
export const USER_CONFIG = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "sandcastle-kit");

// Every key the personal config.json holds. An unknown one - a typo such as `keepawake` - was
// ignored without a word, and the setting the person meant never applied.
const MACHINE_KEYS = ["maxSandboxes", "maxGates", "keepAwake", "notify", "idleMark", "keepWarm", "updateCheck", "herdr", "attribution"];

// Machine-wide settings from USER_CONFIG/config.json; empty when there is none.
export const machineSettings = (): Record<string, unknown> => {
  const file = join(USER_CONFIG, "config.json");
  if (!existsSync(file)) return {};
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new OperatorError(`${file} is not valid JSON: ${(error as Error).message}.`);
  }
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    throw new OperatorError(`${file} is not a JSON object.`);
  }
  for (const key of Object.keys(settings)) {
    if (MACHINE_KEYS.includes(key)) continue;
    const near = nearest(key, MACHINE_KEYS);
    throw new OperatorError(`${file}: unknown key \`${key}\`${near ? ` - did you mean \`${near}\`?` : ` (the kit's docs/configuration.md -> Personal settings lists the keys)`}`);
  }
  return settings as Record<string, unknown>;
};

// stderr is captured, never passed through: a failing gh or git printed its raw line ("no git
// remotes found", "HTTP 502") above the kit's own explanation of it. It stays on the thrown
// error's `stderr` for the caller to explain.
//
// `maxBuffer` is raised from execFileSync's 1 MiB: a path list (`git diff --name-only`, `ls-tree`,
// `status`) grows with the tree, and a vendored directory or a mass rename passes 1 MiB, which
// threw ENOBUFS on a merge that was fine. The size matches the other whole-tree listings.
export const MAX_OUTPUT = 256 * 1024 * 1024;
export const sh = (cmd: string, args: string[], cwd?: string, env?: Record<string, string>) =>
  execFileSync(cmd, args, { encoding: "utf8", cwd, stdio: ["ignore", "pipe", "pipe"], maxBuffer: MAX_OUTPUT, ...(env && { env: { ...process.env, ...env } }) }).trim();

// Who git records as the committer of a sandbox's commits and the kit's merges. Only the
// committer: the operator stays the author (git leaves that to config), so ownership stays
// clear while `git log --format='%an / %cn'` tells the agents' commits from the operator's
// own. `.invalid` is a reserved top-level domain (RFC 2606), so the address can never belong
// to a person or map to a GitHub account, as a users.noreply.github.com address would.
export const AGENT_COMMITTER = {
  GIT_COMMITTER_NAME: "Sandcastle agent",
  GIT_COMMITTER_EMAIL: "agent@sandcastle.invalid",
} as const;

/**
 * The base-side parents of the merge commits in `base..branch` that the base no longer holds: the kit
 * merges the base into a carried branch on each re-run, and when the base is rewritten between runs (a
 * `git pull --rebase` that flattens the landing merges into copies, a reset that drops a landing) the
 * old base stays reachable through those merges. Everything of it the base lacks then reads as the
 * branch's own work, and landing the branch brings it back: duplicates of what landed, or a commit
 * someone removed on purpose. A parent is an ancestor of the base exactly when it is not in
 * `base..branch`, so one `rev-list` answers for every merge. `git cherry` cannot: a commit a reset
 * dropped has no copy on the base and reads as the branch's own. A branch that never merged the base is read through
 * the fork point the kit recorded when it cut it (`recordFork`). Empty for a base that only moved forward.
 */
export const staleBaseParents = (base: string, branch: string, cwd?: string): string[] => {
  const commits = sh("git", ["rev-list", "--parents", `${base}..${branch}`], cwd).split("\n").filter(Boolean).map((l) => l.split(" "));
  const unmerged = new Set(commits.map(([sha]) => sha));
  const merged = commits.flatMap(([, , ...joined]) => joined).filter((parent) => unmerged.has(parent));
  // A branch that never merged the base has no merge to read the old base from: the base tip it was cut from, recorded
  // when the kit made the branch, is one the base lost when it is no longer an ancestor of the base. `base..branch`
  // holds it only then, and only while the branch does too: a branch rebuilt by hand or cut again has dropped it.
  const fork = forkPoint(branch, cwd);
  const lost = fork && unmerged.has(fork) ? [fork] : [];
  return [...new Set([...merged, ...lost])];
};

const forksFile = (root: string) => join(root, ".sandcastle/logs/forks.json");

const readForks = (root: string): Record<string, string> => {
  try {
    const all = JSON.parse(readFileSync(forksFile(root), "utf8"));
    return all && typeof all === "object" && !Array.isArray(all) ? all : {};
  } catch {
    return {};
  }
};

const writeForks = (root: string, all: Record<string, string>) => {
  const file = forksFile(root);
  mkdirSync(dirname(file), { recursive: true });
  // Written whole and renamed into place, as the heads record is: a half-written file read as no record costs the detector its input.
  writeFileSync(`${file}.tmp`, JSON.stringify(all, null, 2) + "\n");
  renameSync(`${file}.tmp`, file);
};

/**
 * Records the base tip `branch` was cut from, in `.sandcastle/logs/forks.json` by branch name. Kept when the ticket's head
 * record is dropped (`forgetHead` is about the work's verdict, not where the branch began) and removed with the branch
 * (`forgetFork`). A branch made before the record existed has none and keeps the merge-commit detector alone.
 */
export const recordFork = (root: string, branch: string, tip: string): void => {
  const all = readForks(root);
  all[branch] = tip;
  writeForks(root, all);
};

/** Drops a branch's fork point once the branch is deleted; never throws, the record only costs a later run a stale entry. */
export const forgetFork = (root: string, branch: string): void => {
  try {
    const all = readForks(root);
    if (!(branch in all)) return;
    delete all[branch];
    writeForks(root, all);
  } catch {
    /* the entry stays; a branch cut again under the name replaces it */
  }
};

/** The recorded fork point of `branch`, if the record holds a full object name; whether the branch still holds it is `staleBaseParents`' to check. */
const forkPoint = (branch: string, cwd?: string): string | undefined => {
  const recorded = readForks(cwd ?? process.cwd())[branch];
  return typeof recorded === "string" && /^[0-9a-f]{40,64}$/.test(recorded) ? recorded : undefined;
};

/** The revisions of a branch's own commits: since the base, and not the old base a rewrite left reachable (`staleBaseParents`). */
export const ownRange = (base: string, branch: string, cwd?: string) => [`${base}..${branch}`, ...staleBaseParents(base, branch, cwd).map((parent) => `^${parent}`)];

// A branch's own commits since the base: merges are left out, because the kit
// merges the base into a carried branch on each re-run and those merge-ins are
// not the ticket's work; nor is the old base a rewrite left behind them. Only
// for reporting - "carried" and "nochange" count every commit, merge or not.
export const ownCommits = (base: string, branch: string, cwd?: string) =>
  Number(sh("git", ["rev-list", "--count", "--no-merges", ...ownRange(base, branch, cwd)], cwd));

/** The same commits, oldest first (parents before children): what a branch is rebuilt from. */
export const ownCommitList = (base: string, branch: string, cwd?: string): string[] =>
  sh("git", ["rev-list", "--reverse", "--topo-order", "--no-merges", ...ownRange(base, branch, cwd)], cwd).split("\n").filter(Boolean);

const WORKTREES = ".sandcastle/worktrees/";

/**
 * Stops the sandboxes a killed run of this project left working. Sandcastle
 * (0.20.0 on) starts a watcher process beside each container that removes it
 * once the run is gone, even by SIGKILL; a kill that takes the watcher too (a
 * service's whole process group), or a Docker that does not answer it, still
 * leaves a container whose agent spends the plan's allowance on work nobody
 * would gate or land. Call only while holding the project's run lock: then no live run owns
 * a container that mounts a worktree under the project's `.sandcastle/worktrees/` - a ticket's, or the base
 * gates' and a landing's, which a failed open leaves running too. Another project's is never touched.
 */
export const reapOrphans = (project: Project, limitMs = DOCKER_ANSWER_MS) => {
  // Docker records a bind mount's source as it was given: either spelling.
  const root = realpathSync(project.root);
  const prefixes = [...new Set([root, project.root])].map((r) => join(r, WORKTREES));
  let ids: string[];
  try {
    ids = dockerOrStop(["ps", "-q", "--filter", "name=^sandcastle-"], limitMs).split("\n").filter(Boolean);
  } catch (e) {
    if (e instanceof OperatorError) throw e;
    return; // Docker not up: nothing of ours can be running
  }
  for (const id of ids) {
    try {
      const mounts = dockerOrStop(["inspect", id, "--format", "{{range .Mounts}}{{.Source}}\n{{end}}"], limitMs).split("\n");
      // Sandcastle (0.13 on) also mounts the worktree's `.git` file read-only, listed first: the worktree is the one named.
      const worktree = mounts.find((m) => prefixes.some((p) => m.startsWith(p)) && !m.endsWith("/.git"));
      if (!worktree) continue;
      dockerOrStop(["rm", "-f", id], limitMs);
      console.log(`Stopped a sandbox a killed run left working: ${relative(worktree.startsWith(root) ? root : project.root, worktree)}`);
    } catch (e) {
      if (e instanceof OperatorError) throw e; // a daemon that stopped answering: the container may still be running
      /* gone meanwhile */
    }
  }
};

/** The two spellings of a worktree's path a container's mount may carry: as recorded, and with its links resolved. */
const spellings = (worktree: string) => {
  const paths = new Set([worktree]);
  try {
    paths.add(realpathSync(worktree));
  } catch {
    /* gone: its recorded spelling is all there is */
  }
  return paths;
};

// A sandbox container's name as Sandcastle's docker provider gives it (`sandcastle-<uuid>`): only such a name reaches a
// `docker` argument, never a flag or a filter of another shape.
const CONTAINER_NAME = /^sandcastle-[0-9a-f-]{8,64}$/;

// How long a close's or an open's `docker ps`, `inspect` or `rm` may take before the kit stops waiting, and how long a
// `docker stop` may take beyond its own grace. A daemon that is busy or hung gives no answer, and a close that waits
// for one forever hangs every pipeline behind it.
const DOCKER_ANSWER_MS = 30_000;

/**
 * Docker gave no usable answer to a question about the sandbox's container - it failed, ran out of time, or said
 * something unreadable - so whether the container still runs is not known. Not "nothing is running": the caller fails.
 */
export class DockerAnswerError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DockerAnswerError";
  }
}

// Asked while other pipelines run on: a synchronous call would hold all of them for each answer. The limit is the
// kit's own timer, not `execFile`'s: that one waits for the pipes to close, which a hung wrapper's child holds open.
// A failure carries the program's stderr on `stderr`, as `sh`'s does.
export const shAsync = (cmd: string, args: string[], limitMs: number, cwd?: string) =>
  new Promise<string>((resolve, reject) => {
    let settled = false;
    const child = execFile(cmd, args, { encoding: "utf8", maxBuffer: MAX_OUTPUT, cwd }, (error, stdout, stderr) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(Object.assign(error, { stderr }));
      else resolve(stdout.trim());
    });
    // Nothing is ever written to it, as `sh` gives its child no stdin.
    child.stdin?.end();
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(Object.assign(new Error(`${cmd} ${args[0]} gave no answer in ${+(limitMs / 1000).toFixed(1)} s`), { stderr: "" }));
    }, limitMs);
  });

// Asked at every close, while other pipelines run on.
const dockerAsync = (args: string[], limitMs = DOCKER_ANSWER_MS) => shAsync("docker", args, limitMs);

/** What Docker said of a failed call: its error output, else the error's own message. */
const saidOf = (e: unknown) => {
  const { stderr, message } = e as { stderr?: string; message?: string };
  return String(stderr ?? "").trim() || String(message ?? e);
};

/**
 * The running sandbox containers that mount `worktree`, found as `removeSandboxContainer` finds one. Throws a
 * `DockerAnswerError` when Docker does not answer `ps` (it failed, took too long, or listed something that is not an id)
 * or `inspect` of a listed container: a busy, restarting or hung daemon is not "nothing is running". Only a container
 * Docker says is gone meanwhile is skipped, and a missing `docker` program lists none.
 */
const runningContainersOf = async (worktree: string, sandboxId?: string): Promise<string[]> => {
  const paths = spellings(worktree);
  let ids: string[];
  try {
    // By its name when the handle gives one (Sandcastle 0.14.0 on): that container alone, still checked for the mount.
    ids = (await dockerAsync(["ps", "-q", "--filter", sandboxId && CONTAINER_NAME.test(sandboxId) ? `name=^${sandboxId}$` : "name=^sandcastle-"])).split("\n").filter(Boolean);
  } catch (e) {
    // No docker program at all (not installed, or not on this PATH): the kit started no container through it.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new DockerAnswerError(`docker ps: ${saidOf(e)}`, { cause: e });
  }
  const unreadable = ids.find((id) => /\s/.test(id));
  if (unreadable) throw new DockerAnswerError(`docker ps: unreadable output (${JSON.stringify(unreadable.slice(0, 80))})`);
  const found: string[] = [];
  for (const id of ids) {
    try {
      const mounts = (await dockerAsync(["inspect", id, "--format", "{{range .Mounts}}{{.Source}}\n{{end}}"])).split("\n");
      if (mounts.some((m) => paths.has(m))) found.push(id);
    } catch (e) {
      if (/no such (container|object)/i.test(saidOf(e))) continue; // gone meanwhile
      throw new DockerAnswerError(`docker inspect ${id}: ${saidOf(e)}`, { cause: e });
    }
  }
  return found;
};

// How long a close's `docker stop` lets the image's own stop signal work before Docker kills the container. The base
// image stops on SIGKILL at once; a project image with a signal of its own waits this long, not Docker's 10 s.
const STOP_GRACE_SECONDS = 3;

/**
 * Stops the container of the sandbox whose worktree is `worktree`, before the `.git` check that comes before its close
 * (guard.ts, `checkBeforeClose`): a process the sandbox left running there - an agent's background job, a server a
 * gate started - could otherwise write the shared `.git` after the check passed and before Sandcastle's close runs
 * `git status` on the host, and the kit's unlock of the worktree in between tells it when. Sandcastle's close then
 * stops the stopped container again, which Docker accepts. Returns each container still running after Docker refused
 * its stop (or gave no answer to it in time), with what Docker said: none when every stop worked or the container is
 * gone. Throws a `DockerAnswerError` when Docker cannot say what runs (`runningContainersOf`), which is no answer that
 * nothing does.
 */
export const stopSandboxContainer = async (worktree: string, sandboxId?: string): Promise<{ id: string; said: string }[]> => {
  const refused: { id: string; said: string }[] = [];
  const stop = async (ids: string[]) => {
    for (const id of ids) {
      if (refused.some((r) => r.id === id)) continue;
      try {
        await dockerAsync(["stop", "-t", String(STOP_GRACE_SECONDS), id], STOP_GRACE_SECONDS * 1000 + DOCKER_ANSWER_MS);
      } catch (e) {
        refused.push({ id, said: saidOf(e) });
      }
    }
  };
  // The handle's own container first, by its name; then any other that mounts the worktree - one an earlier open of a
  // kept worktree left when its removal failed would otherwise keep writing the shared `.git` after the check.
  if (sandboxId && CONTAINER_NAME.test(sandboxId)) await stop(await runningContainersOf(worktree, sandboxId));
  await stop(await runningContainersOf(worktree));
  if (!refused.length) return [];
  // One that stopped or went while Docker refused is no longer listed.
  const running = new Set(await runningContainersOf(worktree));
  return refused.filter((r) => running.has(r.id));
};

// The removal after a failed check runs on the failure path, where a hung daemon must not hold the run's stop.
const dockerSync = (args: string[], limitMs = DOCKER_ANSWER_MS) =>
  execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: MAX_OUTPUT, timeout: limitMs, killSignal: "SIGKILL" }).trim();

// The reap and the removal of exited containers run at a run's start and in `clean`, with the project's run lock held:
// a daemon that never answers would hang them there with nothing said. It is named instead, and the caller stops
// (a container it could not ask about may still be running), where a failed answer means Docker is down or the
// container gone.
const dockerOrStop = (args: string[], limitMs: number) => {
  try {
    return dockerSync(args, limitMs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException | undefined)?.code !== "ETIMEDOUT") throw e;
    throw new OperatorError(`docker did not answer \`docker ${args[0]}\` within ${limitMs / 1000} s - is the runtime running?`, { cause: e });
  }
};

/**
 * Removes the container of the sandbox whose worktree is `worktree`, without Sandcastle's close: that close runs
 * `git status` on the host in the worktree, which a failed `.git` check says must not run (guard.ts,
 * `checkBeforeClose`). The container is found as `reapOrphans` finds one, by its mount of the worktree, under either
 * spelling of the path. Never throws: with Docker down, or the container gone, there is nothing to remove, and the
 * process's exit removes what Sandcastle started. Returns the ids removed.
 */
export const removeSandboxContainer = (worktree: string): string[] => {
  const paths = spellings(worktree);
  let ids: string[];
  try {
    ids = dockerSync(["ps", "-aq", "--filter", "name=^sandcastle-"]).split("\n").filter(Boolean);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const id of ids) {
    try {
      const mounts = dockerSync(["inspect", id, "--format", "{{range .Mounts}}{{.Source}}\n{{end}}"]).split("\n");
      if (!mounts.some((m) => paths.has(m))) continue;
      dockerSync(["rm", "-f", id]);
      removed.push(id);
    } catch {
      /* gone meanwhile */
    }
  }
  return removed;
};

const WORKTREE_MARK = ".sandcastle/worktrees/agent-issue-";

/**
 * Removes the exited sandbox containers a run left behind (`sandcastle-<uuid>`, exit 137 after a kill):
 * running ones are reapOrphans' business. A container is ours when it mounts an agent worktree of this
 * project, or one whose directory no longer exists (a project deleted since, which nothing else will
 * ever clean up). One that mounts another project's worktree still on disk is left alone. Returns the
 * ids removed. Call only while holding the project's run lock, like reapOrphans.
 */
export const removeExitedSandboxes = (project: Project, limitMs = DOCKER_ANSWER_MS): string[] => {
  const root = realpathSync(project.root);
  const prefixes = [...new Set([root, project.root])].map((r) => join(r, WORKTREE_MARK));
  let ids: string[];
  try {
    ids = dockerOrStop(["ps", "-aq", "--filter", "status=exited", "--filter", "name=^sandcastle-"], limitMs).split("\n").filter(Boolean);
  } catch (e) {
    if (e instanceof OperatorError) throw e;
    return []; // Docker not up: nothing to remove
  }
  const removed: string[] = [];
  for (const id of ids) {
    try {
      const mounts = dockerOrStop(["inspect", id, "--format", "{{range .Mounts}}{{.Source}}\n{{end}}"], limitMs).split("\n");
      // The worktree is the mount's path up to its `agent-issue-<n>` directory, which is what may be gone.
      const worktrees = mounts.filter((m) => m.includes(WORKTREE_MARK)).map((m) => {
        const end = m.indexOf("/", m.indexOf(WORKTREE_MARK) + WORKTREE_MARK.length);
        return end === -1 ? m : m.slice(0, end);
      });
      if (!worktrees.some((w) => prefixes.some((p) => w.startsWith(p)) || !existsSync(w))) continue;
      dockerOrStop(["rm", id], limitMs);
      removed.push(id);
    } catch (e) {
      if (e instanceof OperatorError) throw e;
      /* gone meanwhile */
    }
  }
  return removed;
};

/**
 * Removes the kit's dangling images: a rebuilt image (a newer Claude Code, a changed Dockerfile) leaves
 * its predecessor untagged, and `prune` below only finds tagged ones. Only images carrying the kit's
 * label, so another project's dangling image is never touched; one still in use is refused by docker
 * and kept. Returns the ids removed.
 */
export const removeDanglingImages = (): string[] => {
  let ids: string[];
  try {
    ids = sh("docker", ["image", "ls", "-q", "--filter", "dangling=true", "--filter", `label=${KIT_LABEL}`]).split("\n").filter(Boolean);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const id of new Set(ids)) {
    try {
      sh("docker", ["image", "rm", id]);
      removed.push(id);
    } catch {
      /* in use */
    }
  }
  return removed;
};

export type CleanResult = {
  /** Exited sandbox containers that were removed (ids). */
  containers: string[];
  /** Dangling kit images that were removed (ids). */
  images: string[];
  /** Worktrees under `.sandcastle/worktrees/` that were removed. */
  worktrees: string[];
  /** Branches deleted; `unmerged` when `all` took one that still had commits off base. */
  deleted: { branch: string; unmerged: boolean }[];
  /** Agent branches kept because they hold work: `ahead` is the count of commits not on base. */
  kept: { branch: string; ahead: number }[];
  /** Worktrees left as they were because the guard refused to run git in them (`reason`), and the branch each holds. */
  left: { path: string; branch?: string; reason: string }[];
};

/** The worktrees git lists under the project's `.sandcastle/worktrees/`: the ones `sandcastle clean` removes, with the branch each has checked out. */
export const projectWorktrees = (project: Project): { path: string; branch: string | undefined }[] => {
  const underWorktrees = join(project.root, ".sandcastle/worktrees/");
  return sh("git", ["worktree", "list", "--porcelain"], project.root)
    .split("\n\n")
    .map((e) => e.split("\n"))
    .map((lines) => ({
      path: lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length),
      branch: lines.find((l) => l.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length),
    }))
    .filter((e): e is { path: string; branch: string | undefined } => !!e.path && e.path.startsWith(underWorktrees));
};

/**
 * Whether `clean` would delete this branch as finished: a base-gate or verify branch is always scratch,
 * and an agent branch is finished when every commit is on base, merged or as an equal patch. The one
 * rule `cleanProject` and the closing summary share.
 */
export const branchFinished = (project: Project, branch: string): boolean =>
  branch.startsWith("sandcastle/") || !sh("git", ["cherry", project.baseBranch, branch], project.root).split("\n").some((l) => l.startsWith("+"));

/** Whether a worktree is one of the kit's scratch ones: the base gates', a verify's, a landing's (`.sandcastle/worktrees/sandcastle-*`). A ticket's is `agent-issue-*`. */
const isScratchWorktree = (path: string) => basename(path).startsWith("sandcastle-");

/**
 * The scratch worktrees this process opened (`openOrAbandon`, guard.ts, records each as it is made), by the path git
 * lists. What a run's exit removes: never an earlier run's, which a guard stop may have left for a person.
 */
const openedScratch = new Set<string>();
export const recordScratchWorktree = (path: string): void => void openedScratch.add(path);
export const ownScratchWorktrees = (): ReadonlySet<string> => openedScratch;

/**
 * Removes the scratch worktrees under `.sandcastle/worktrees/sandcastle-*` and their `sandcastle/*` branches. They hold
 * no work and no run resumes them. Never an `agent-issue-*` worktree or an `agent/*` branch. For each worktree: its
 * container is removed, `refuse` (guard.ts, `worktreeRefusal`) is asked - one it names is left as it stands, with the
 * reason - then it is unlocked, `git worktree remove --force` and `git branch -D` run, and the branch's fork forgotten.
 * A worktree removed whose branch git would not delete is in `removed`, and its branch in `branchesLeft`, not `left`.
 * `only` limits it to those paths (a run's own, `ownScratchWorktrees`). Call with the project's run lock held, and
 * inside the host git mutex when a run's other host git is live.
 */
export const removeScratchWorktrees = (
  project: Project,
  refuse?: (worktree: string) => string | undefined,
  only?: ReadonlySet<string>,
): { removed: string[]; branches: string[]; left: { path: string; branch?: string; reason: string }[]; branchesLeft: { branch: string; reason: string }[] } => {
  const removed: string[] = [];
  const branches: string[] = [];
  const left: { path: string; branch?: string; reason: string }[] = [];
  const branchesLeft: { branch: string; reason: string }[] = [];
  for (const { path, branch } of projectWorktrees(project)) {
    if (!isScratchWorktree(path) || (only && !only.has(path))) continue;
    removeSandboxContainer(path);
    // Every git command below reads config the worktree's records name, and a sandbox can write them.
    const reason = refuse?.(path);
    if (reason) {
      left.push({ path, ...(branch ? { branch } : {}), reason });
      continue;
    }
    // `worktree remove` refuses a locked worktree (a killed run left its lock behind).
    unlockWorktree(path, project.root);
    // One failure (a stale `index.lock`, a busy directory) is left with git's reason, and the loop goes on: a throw
    // here once left every later worktree behind, and a run's exit said nothing of any of them.
    try {
      sh("git", ["worktree", "remove", "--force", path], project.root);
    } catch (error) {
      left.push({ path, ...(branch ? { branch } : {}), reason: errorLine(error) });
      continue;
    }
    removed.push(path);
    if (branch?.startsWith("sandcastle/")) {
      try {
        sh("git", ["branch", "-D", branch], project.root);
      } catch (error) {
        // The worktree is gone: naming it as left sent a person to a path that is not there.
        branchesLeft.push({ branch, reason: errorLine(error) });
        continue;
      }
      forgetFork(project.root, branch);
      branches.push(branch);
    }
  }
  return { removed, branches, left, branchesLeft };
};

/**
 * Removes the `.closing-<uuid>` directories under `.sandcastle/worktrees/`. Sandcastle (0.20.0 on) moves a worktree it
 * closes, and git's record of it, aside under that name and then deletes them, so a delete that fails or is cut short (a
 * Ctrl-C at a run's end) leaves one that git no longer lists. The library's own sweep is in the prune the kit's patch
 * switches off (#711). The run lock is held, so no close is under way. `rmSync` removes a link as a link.
 */
const removeClosingLeftovers = (project: Project): { removed: string[]; left: CleanResult["left"] } => {
  const removed: string[] = [];
  const left: CleanResult["left"] = [];
  const dir = join(project.root, WORKTREES);
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    if (!/^\.closing-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(name)) continue;
    const path = join(dir, name);
    try {
      rmSync(path, { recursive: true, force: true });
      removed.push(path);
    } catch (error) {
      left.push({ path, reason: errorLine(error) });
    }
  }
  return { removed, left };
};

/**
 * `sandcastle clean`: removes the worktrees under `.sandcastle/worktrees/` and deletes the agent
 * branches that are finished (and, with `all`, the unmerged ones too). Call only while holding
 * the project's run lock, and keep holding it until this returns: a run started meanwhile would
 * lose the worktrees it had just made. A worktree's own git lock (worktree-lock.ts) is released
 * just before that worktree is removed, never earlier and never for one outside the directory.
 * `refuse` (guard.ts, `worktreeRefusal`; a parameter because guard.ts imports this module) names why git must not run
 * in a worktree: that worktree is left as it is, with the reason, and so is its branch; the others are cleaned.
 */
export const cleanProject = (project: Project, all: boolean, refuse?: (worktree: string) => string | undefined): CleanResult => {
  const cwd = project.root;
  reapOrphans(project);
  const containers = removeExitedSandboxes(project);
  const images = removeDanglingImages();
  const scratch = removeScratchWorktrees(project, refuse);
  const worktrees: string[] = [...scratch.removed];
  const left: CleanResult["left"] = [...scratch.left];
  const deleted: CleanResult["deleted"] = scratch.branches.map((branch) => ({ branch, unmerged: false }));
  for (const { path, branch } of projectWorktrees(project)) {
    if (isScratchWorktree(path)) continue;
    // Every git command below reads config the worktree's records name, and a sandbox can write them: one the guard
    // refuses is left as it stands for a person, and the others go on. A directory already gone has nothing to read.
    const reason = refuse?.(path);
    if (reason) {
      left.push({ path, ...(branch ? { branch } : {}), reason });
      continue;
    }
    unlockWorktree(path, cwd);
    // As for scratch worktrees above: one git failure is left with its reason (its branch kept), not the end of clean.
    try {
      sh("git", ["worktree", "remove", "--force", path], cwd);
    } catch (error) {
      left.push({ path, ...(branch ? { branch } : {}), reason: errorLine(error) });
      continue;
    }
    worktrees.push(path);
  }
  const closing = removeClosingLeftovers(project);
  worktrees.push(...closing.removed);
  left.push(...closing.left);
  sh("git", ["worktree", "prune"], cwd);
  const base = project.baseBranch;
  const kept: CleanResult["kept"] = [];
  // Git refuses to delete a branch a worktree has checked out, and the worktree is not to be touched.
  const held = new Set(left.map((l) => l.branch));
  for (const branch of sh("git", ["branch", "--format=%(refname:short)", "--list", "agent/*", "sandcastle/*"], cwd).split("\n").filter(Boolean)) {
    if (held.has(branch)) continue;
    const finished = branchFinished(project, branch);
    if (finished || all) {
      sh("git", ["branch", "-D", branch], cwd);
      forgetFork(project.root, branch);
      deleted.push({ branch, unmerged: !finished });
    } else {
      kept.push({ branch, ahead: Number(sh("git", ["rev-list", "--count", `${base}..${branch}`], cwd)) });
    }
  }
  return { containers, images, worktrees, deleted, kept, left };
};

/** A failed command's own closing line (its stderr), not Node's "Command failed:" echo of the arguments - a close comment, whole. */
export const errorLine = (error: unknown) => {
  const stderr = (error as { stderr?: unknown })?.stderr;
  const said = typeof stderr === "string" ? stderr.trim().split("\n").filter(Boolean).at(-1) : undefined;
  // The message, not String(error): its "Error: " prefix reached the summary's lines. A message that is a
  // command's whole stderr (Sandcastle's WorktreeError) leads with git's progress ("Preparing worktree ..."),
  // so its fatal: or error: line, when it has one, is the cause.
  const lines = (error instanceof Error ? error.message : String(error)).split("\n");
  const line = (said ?? lines.find((l) => /^(?:fatal|error):/.test(l.trim()))?.trim() ?? lines[0]).slice(0, 160);
  // With commit signing on and its agent locked, git says only "failed to write commit object".
  const all = `${typeof stderr === "string" ? stderr : ""}\n${error instanceof Error ? error.message : String(error)}`;
  return /failed to write commit object|gpg failed to sign|signing failed|error: (?:1Password|ssh-keygen|couldn't sign)/i.test(all)
    ? `${line} - git could not sign the commit (commit.gpgsign is on): unlock your signing agent (1Password, gpg-agent), then try again`
    : line;
};

// ---------------------------------------------------------------------------
// Credentials: ~/.config/sandcastle-kit/.env for every project, then the
// project's own `.sandcastle/.env` on top, key by key.
//
// The container runs its agents with permission prompts off, so its GitHub
// token must be able to do nothing worse than the agents' job: read and
// comment on issues. A classic (ghp_) or OAuth (gho_, e.g. `gh auth token`)
// token can push, edit workflows and change repo settings, so it is refused -
// use a fine-grained token (github_pat_) with Issues read/write and Metadata
// read on the repos you run. An empty value is refused too: Sandcastle falls
// back to the host environment for empty keys, which could pull the host's
// ANTHROPIC_API_KEY into the container and bill API credits.
// ---------------------------------------------------------------------------

// Read on the host only; the sandbox's agents run unattended and never get them.
export const HOST_ONLY_KEYS = ["LINEAR_API_KEY"];

const readEnv = (file: string) => (existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {});

/** The credentials files, in the order `credentials` merges them: the user file, then the project's on top. */
const credentialFiles = (project: Project) => [join(USER_CONFIG, ".env"), join(project.root, ".sandcastle/.env")];

/**
 * Which key and file the Claude credential the sandboxes spend came from, for a message that names it
 * (never the value): the API key if set, else the OAuth token - Claude Code's own order, so with both
 * set the key named is the one billed; the project's file when it defines the key (it overrides the user file).
 */
export const credentialSource = (project: Project): { key: string; file: string } | undefined => {
  const files = credentialFiles(project);
  const [user, local] = files.map(readEnv);
  for (const key of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    if (local[key]) return { key, file: files[1] };
    if (user[key]) return { key, file: files[0] };
  }
  return undefined;
};

/**
 * An API key the sandboxes would spend: `file` is the one its value comes from (the last of `files`
 * that sets it), `files` every one that sets it (removing it means removing it from each), and
 * `oauth` the file of a `CLAUDE_CODE_OAUTH_TOKEN` beside it, which Claude Code then ignores.
 */
export type ApiKeySpend = { file: string; files: string[]; oauth?: string };

/** The API key `files` (merged key by key, later over earlier) would put in a sandbox, or undefined when none would. */
export const apiKeySpend = (files: string[]): ApiKeySpend | undefined => {
  const read = files.map((file) => ({ file, env: readEnv(file) }));
  const setting = (key: string) => read.filter((r) => r.env[key]).map((r) => r.file);
  const keyFiles = setting("ANTHROPIC_API_KEY");
  if (!keyFiles.length) return undefined;
  const oauth = setting("CLAUDE_CODE_OAUTH_TOKEN").at(-1);
  return { file: keyFiles.at(-1)!, files: keyFiles, ...(oauth ? { oauth } : {}) };
};

/** The Claude credentials of the project's two files as `credentials` merges them, with none of its checks: a read-only command needs no GitHub token or a valid shape to say what the sandboxes would spend. */
export const claudeCredentials = (project: Project): Record<string, string | undefined> => {
  const [user, local] = credentialFiles(project).map(readEnv);
  return { ANTHROPIC_API_KEY: local!.ANTHROPIC_API_KEY || user!.ANTHROPIC_API_KEY, CLAUDE_CODE_OAUTH_TOKEN: local!.CLAUDE_CODE_OAUTH_TOKEN || user!.CLAUDE_CODE_OAUTH_TOKEN };
};

/** The GH_TOKEN a run would hand the sandboxes (the project's file over the shared one), read without the checks `credentials` makes. */
export const githubToken = (project: Project): string | undefined => {
  const [user, local] = credentialFiles(project).map(readEnv);
  return local!.GH_TOKEN || user!.GH_TOKEN || undefined;
};

/**
 * The `owner/name` of the repository's GitHub remote (origin first, then any other), read from git's own config
 * with no network call; undefined when no remote is on github.com. A files tracker with none never needs GH_TOKEN.
 */
export const githubRemoteRepo = (root: string): string | undefined => {
  let out: string;
  try {
    out = execFileSync("git", ["-C", root, "remote", "-v"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
  const remotes = out.split("\n").map((line) => line.split(/\s+/)).filter((f) => f.length >= 2);
  remotes.sort((a, b) => Number(b[0] === "origin") - Number(a[0] === "origin"));
  for (const [, url] of remotes) {
    const m = /^(?:[a-z][\w+.-]*:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url!);
    if (m && /^(?:.+\.)?github\.com$/i.test(m[1]!)) return `${m[2]}/${m[3]}`;
  }
  return undefined;
};

/** `apiKeySpend` over the project's two credentials files, as `credentials` reads them. */
export const projectApiKeySpend = (project: Project) => apiKeySpend(credentialFiles(project));

// A credentials-file value to cut out of gate output: its key's name says it is a secret, or it has a token's shape -
// long, unbroken, letters with digits - and is not a URL with no credentials in it.
const secretValue = (key: string, value: string | undefined) =>
  !!value &&
  (/TOKEN|SECRET|PASS|KEY|AUTH|CRED|PRIVATE|SESSION|COOKIE/i.test(key) ||
    (value.length >= 16 && !/\s/.test(value) && /[A-Za-z]/.test(value) && /\d/.test(value) && !/^[a-z][\w+.-]*:\/\/[^@]*$/i.test(value)));

export const credentials = (project: Project): Record<string, string> => {
  const files = credentialFiles(project);
  const env: Record<string, string | undefined> = { ...readEnv(files[0]), ...readEnv(files[1]) };
  for (const k of HOST_ONLY_KEYS) delete env[k];
  // Unpatched, Sandcastle forwards every key of the project's .sandcastle/.env into the container by itself, past
  // the filter above; the kit's patch stops that (#996), and a host-only key still may not live there in case it is lost.
  const inProject = HOST_ONLY_KEYS.filter((k) => readEnv(files[1])[k]);
  if (inProject.length) throw new OperatorError(`${inProject.join(", ")} in ${files[1]} would reach the sandbox. Move it to ${files[0]}.`);
  const empty = Object.entries(env).filter(([, v]) => !v).map(([k]) => k);
  if (empty.length) throw new OperatorError(`Empty ${empty.join(", ")} in ${files.join(" or ")} - remove the line or give it a value.`);
  const missing = [
    ...(env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY ? [] : ["CLAUDE_CODE_OAUTH_TOKEN (or ANTHROPIC_API_KEY)"]),
    ...(env.GH_TOKEN || project.tracker.kind === "files" ? [] : ["GH_TOKEN"]),
  ];
  if (missing.length) throw new OperatorError(`Missing ${missing.join(", ")} in ${files[0]}. Run \`sandcastle setup\`, or \`sandcastle doctor\` to see what is set (docs/INSTALL.md covers writing it by hand).`);
  if (env.GH_TOKEN && !env.GH_TOKEN.startsWith("github_pat_") && process.env.SANDCASTLE_ALLOW_BROAD_TOKEN !== "1") {
    throw new OperatorError(
      "GH_TOKEN is not a fine-grained token (github_pat_...). Sandbox agents run unattended with " +
        "permission prompts off; a classic or OAuth token lets them push and edit workflows. Create one " +
        "at https://github.com/settings/personal-access-tokens/new with Issues read/write and Metadata " +
        "read on the repositories you run, and put it in " + files[0] + ".",
    );
  }
  // Not only the kit's own: a gate that printed a registry token put it in the gates log (#996). Not every value either:
  // `production` or a registry URL cut from gate output hid what a red gate said, wherever the word came up.
  hideFromGates(Object.entries(env).filter(([k, v]) => KIT_CREDENTIALS.includes(k) || secretValue(k, v)).map(([, v]) => v));
  const gateEnv = project.gateEnv ?? [];
  withholdFromGates(Object.keys(env).filter((k) => !gateEnv.includes(k)));
  return env as Record<string, string>;
};

/**
 * The credentials-file keys a `setup` step names that `gateEnv` does not, for doctor's warning: such a step ran with the
 * key before #996 and runs without it in a gate-only sandbox now, so an install from a private registry fails there.
 * The agents' own credentials are left out: `gateEnv` cannot name them. Read without `credentials`' checks.
 */
export const setupWithheldKeys = (project: Project): string[] => {
  const [user, local] = credentialFiles(project).map(readEnv);
  const named = (key: string) => project.setup.some((step) => new RegExp(`(^|[^A-Za-z0-9_])${key}([^A-Za-z0-9_]|$)`).test(step));
  return Object.keys({ ...user, ...local })
    .filter((k) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !HOST_ONLY_KEYS.includes(k) && !KIT_CREDENTIALS.includes(k) && !(project.gateEnv ?? []).includes(k))
    .filter(named)
    .sort();
};

/**
 * The `.env` keys a sandbox of `kind` is given (#996): an allowlist, never every key of the files. A gate-only sandbox
 * (a landing, the base and verify gates) runs the branch's code and no agent, so it gets only what `gateEnv` names - a
 * private-registry token its `setup` needs, say. A ticket's adds the agents' credentials and `agentEnv`, and keeps
 * `gateEnv`'s too: its `setup` and gates run in it as well.
 */
export const forwardedKeys = (project: Project, kind: SandboxKind): string[] => {
  const gate = project.gateEnv ?? [];
  return kind === "gate" ? [...gate] : [...new Set([...KIT_CREDENTIALS, ...(project.agentEnv ?? []), ...gate])];
};

// ---------------------------------------------------------------------------
// Images: `sandcastle-base` for everyone, `sandcastle-agents` (Claude Code and
// Codex) on it, `sandcastle-<name>` layered on the base per project, and
// `sandcastle-<name>-run` last: that layer with the agents copied in. Each tag is a
// hash of what made it, so a changed pin rebuilds exactly what depends on it
// and nothing else does - a release moves the agents' tag and the last image's.
// All build with no context (Dockerfile on stdin): a project's .sandcastle/
// holds whole worktrees, which must never be sent to the Docker daemon.
// ---------------------------------------------------------------------------

const hash = (...parts: string[]) =>
  createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 12);

const imageExists = (tag: string) => {
  try {
    sh("docker", ["image", "inspect", tag]);
    return true;
  } catch {
    return false;
  }
};

/** The label every image the kit builds carries, so `sandcastle clean` finds its dangling ones and no one else's. */
export const KIT_LABEL = "sandcastle-kit=1";

/** The `docker build` argv. `--pull` makes the daemon fetch the FROM image afresh instead of reusing its local copy. */
export const buildArgs = (tag: string, args: Record<string, string>, pull: boolean): string[] => [
  "build",
  ...(pull ? ["--pull"] : []),
  "-t", tag,
  "--label", KIT_LABEL,
  ...Object.entries(args).flatMap(([k, v]) => ["--build-arg", `${k}=${v}`]),
  "-",
];

/**
 * Reads docker's build output as it arrives and decides whether it is worth showing. BuildKit's plain
 * progress (what docker prints when its output is a pipe) says `#<n> CACHED` for a step it did not run, and
 * `#<n> DONE` or `#<n> <seconds> <output>` for one it did. A build in which every step was cached is a
 * re-tag, about 85 lines of nothing; the output is held until a step does real work, then shown from its
 * first line on. Output of any other shape (the classic builder, Podman) never shows a cached step, so it
 * is never collapsed. `FROM` steps are left out of the decision: a cached build still resolves them, with a
 * `DONE`, and a base that was really pulled makes the `RUN` steps after it real.
 */
const watchBuild = (show: (text: string) => void) => {
  const names = new Map<number, "from" | "step">();
  const partial = ["", ""];
  let held = "";
  let real = false;
  let cached = 0;
  const line = (text: string) => {
    const step = /^#(\d+) \[(?:\S+ )?\d+\/\d+\] (.*)/.exec(text);
    if (step) names.set(Number(step[1]), step[2]!.startsWith("FROM ") ? "from" : "step");
    const work = /^#(\d+) (?:DONE|ERROR|\d+\.\d+ )/.exec(text);
    if (work && names.get(Number(work[1])) === "step") real = true;
    if (/^#\d+ CACHED/.test(text)) cached++;
    if (!real) {
      held += `${text}\n`;
      return;
    }
    show(held + `${text}\n`);
    held = "";
  };
  return {
    feed: (stream: 0 | 1, chunk: string) => {
      const parts = (partial[stream] + chunk).split("\n");
      partial[stream] = parts.pop()!;
      parts.forEach(line);
    },
    // `ok`: docker exited 0. A build that failed shows everything it said.
    end: (ok: boolean) => {
      partial.filter(Boolean).forEach(line);
      const collapsed = ok && !real && cached > 0;
      if (!collapsed) show(held);
      return collapsed;
    },
  };
};

// `fix` is the next step when the build fails: docker's own output above says what broke, but not
// which file to change, and a stack trace under it buried that output.
const build = async (tag: string, dockerfile: string, args: Record<string, string>, pull: boolean, fix: string) => {
  // The start line waits for the watcher's first output: printed up front, a cached build said
  // `Building` and then that it re-tagged, two lines where one is the whole story.
  let started = false;
  const watch = watchBuild((text) => {
    if (!started) console.log(`Building ${tag} ...`);
    started = true;
    process.stderr.write(text);
  });
  const code = await new Promise<number | null>((resolve) => {
    const child = spawn("docker", buildArgs(tag, args, pull), { stdio: ["pipe", "pipe", "pipe"] });
    child.stdout.setEncoding("utf8").on("data", (d: string) => watch.feed(0, d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => watch.feed(1, d));
    child.once("error", () => resolve(null));
    // Docker may exit before reading the Dockerfile; the exit code says why.
    child.stdin.on("error", () => {});
    child.stdin.end(dockerfile);
    child.once("close", resolve);
  });
  if (watch.end(code === 0)) console.log(`Image ${tag} re-tagged from cache`);
  if (code !== 0) {
    throw new OperatorError(`Building ${tag} failed${code ? ` (docker build exited ${code})` : ""} - the step that failed is in docker's output above. ${fix}`);
  }
};

// A docker call that fails is a refusal naming what it was doing and docker's own message, not the
// stack trace of the exec error.
const dockerCall = (what: string, args: string[]) => {
  try {
    return sh("docker", args);
  } catch (e) {
    const { stderr, message } = e as { stderr?: string | Buffer; message: string };
    const said = String(stderr ?? "").trim() || message;
    throw new OperatorError(`Docker failed ${what} (docker ${args.join(" ")}): ${said}`);
  }
};

/** One small file per image tag, written by `ensureImage`: docker keeps no "last used" time, so the kit does. */
export const IMAGE_USE_DIR = join(KIT_CACHE, "image-use");

/**
 * A tag nobody has used or built for this many days may be pruned. Several checkouts of the kit, or of one
 * project, hash different Dockerfiles and so different tags: pruning every tag but its own made each
 * checkout delete the others' images, and rebuild its own at the next run.
 */
export const IMAGE_KEEP_DAYS = 14;

type Use = { at: number; pids: number[] };

const useFile = (tag: string) => join(IMAGE_USE_DIR, tag.replace(/[^A-Za-z0-9_.-]/g, "_"));

const readUse = (tag: string): Use | undefined => {
  try {
    const { at, pids } = JSON.parse(readFileSync(useFile(tag), "utf8")) as Partial<Use>;
    if (typeof at !== "number" || !Number.isFinite(at)) return undefined;
    return { at, pids: Array.isArray(pids) ? pids.filter((p) => Number.isInteger(p)) : [] };
  } catch {
    return undefined;
  }
};

const liveUsers = (pids: number[]) => pids.filter((p) => kitRunning(p, commandOf));

/**
 * Records that this process uses `tag` now, and keeps the pids of the kit processes that still run and
 * used it: a run that outlasts `IMAGE_KEEP_DAYS` keeps its image. Best effort - a cache directory that
 * cannot be written must not stop a build.
 */
const noteUse = (tag: string, now = Date.now(), user = true) => {
  try {
    mkdirSync(IMAGE_USE_DIR, { recursive: true });
    const pids = [...new Set([...liveUsers(readUse(tag)?.pids ?? []), ...(user ? [process.pid] : [])])];
    writeFileSync(useFile(tag), JSON.stringify({ at: now, pids }));
  } catch {
    /* the tag simply looks unused, and is kept for a while from the first prune that sees it */
  }
};

// A tag of the same repository that has not been used for IMAGE_KEEP_DAYS, and that no live kit process
// used, is removed once its successor is built; these images are several GB each. A tag with no use stamp
// (built before the kit kept them) starts its days at the first prune that sees it. An image a container
// still uses is left alone (docker refuses), and so is any other repository.
const prune = (repo: string, keep: string, now = Date.now()) => {
  const tags = dockerCall("listing the images of " + repo, ["image", "ls", repo, "--format", "{{.Repository}}:{{.Tag}}"]).split("\n").filter(Boolean);
  for (const t of tags.filter((t) => t !== keep && !t.endsWith(":latest"))) {
    const use = readUse(t);
    if (!use) {
      // Seen, not used: naming this process would keep the tag for as long as this run lasts.
      noteUse(t, now, false);
      continue;
    }
    if (now - use.at < IMAGE_KEEP_DAYS * 24 * 60 * 60 * 1000 || liveUsers(use.pids).length > 0) continue;
    try {
      sh("docker", ["image", "rm", t]);
      rmSync(useFile(t), { force: true });
    } catch {
      /* in use */
    }
  }
};

// The user ids every image of the kit is built with: they are part of each image's identity.
const agentIds = () => ({ AGENT_UID: sh("id", ["-u"]), AGENT_GID: sh("id", ["-g"]) });

/**
 * The base image's tag and what it builds from, in one place so doctor finds the image `ensureImage` made.
 * The agents' versions are not in it: Claude Code and Codex live in the agents image (`agentsImage`), so a
 * release leaves this tag, and the project layer's tag that hashes it, where they were.
 */
export const baseImage = () => {
  const file = readFileSync(join(KIT, "docker/base.Dockerfile"), "utf8");
  // The user ids are baked into the image, so they are part of its identity: a Dockerfile that never
  // changes still gets a new tag on a machine with other ids.
  const ids = agentIds();
  return { file, ids, tag: `sandcastle-base:${hash(file, ...Object.values(ids))}` };
};

/**
 * The agents image: Claude Code and Codex, built FROM the base and shared by every project, copied into
 * each project's image by `finalDockerfile`. A release moves this tag and nothing else. Its content does
 * not depend on the base's, so a changed base keeps it.
 */
export const agentsImage = (versions: Pick<Versions, "claude" | "codex">) => {
  const file = readFileSync(join(KIT, "docker/agents.Dockerfile"), "utf8");
  const ids = { ...agentIds(), CLAUDE_CODE_VERSION: versions.claude, CODEX_VERSION: versions.codex };
  return { file, ids, tag: `sandcastle-agents:${hash(file, ...Object.values(ids))}` };
};

/**
 * The last step of a project's image: both CLIs copied from the agents image onto `parent` (the project's
 * layer, or the base when it has none). Where they sit is what docker/agents.Dockerfile installs: Codex's
 * package and its `bin` link (a relative symlink, so it resolves in /usr/local too) and Claude Code's
 * ~/.local. A copy makes root-owned files unless told otherwise, hence `--chown` for the user's home. `USER`
 * and `PATH` are set again because the layer may have changed `USER`, and the base no longer holds the
 * `PATH` entry the CLI needs. Built from stdin like the others (no context), with the tags written into the text.
 */
const finalDockerfile = (parent: string, agents: string, ids: { AGENT_UID: string; AGENT_GID: string }) =>
  [
    `FROM ${parent}`,
    `COPY --from=${agents} /opt/codex/lib/node_modules/@openai/codex /usr/local/lib/node_modules/@openai/codex`,
    `COPY --from=${agents} /opt/codex/bin /usr/local/bin`,
    `COPY --from=${agents} --chown=${ids.AGENT_UID}:${ids.AGENT_GID} /home/agent/.local /home/agent/.local`,
    `USER ${ids.AGENT_UID}:${ids.AGENT_GID}`,
    'ENV PATH="/home/agent/.local/bin:$PATH"',
    "",
  ].join("\n");

/** The lock the build of the base, agents and project images, their prune and tag, are taken under, machine-wide. */
export const BASE_LOCK = join(KIT_CACHE, "locks", "base-image.lock");

/**
 * The image every sandbox of a project starts from, built when missing (or all of it again with `force`):
 * the base, the agents image, the project's layer on the base, and a final image that copies the agents'
 * CLIs onto the layer. `versions` is what the caller already resolved and showed; left out, they are
 * resolved here.
 */
export const ensureImage = async (project: Project, force = false, versions?: Versions): Promise<string> => {
  const { file: baseFile, ids, tag: baseTag } = baseImage();
  const agents = agentsImage(versions ?? (await resolveVersions(project)));
  // The base step, the agents image, the project layer's build and the final image are one machine-wide
  // critical section, for any base tag: projects share the images, and every project rebuilds after an
  // update. Two builds of one tag race to `docker tag` an image the other is still making, and two tags
  // (each project's Claude Code version is in the agents' tag) have each prune the other's fresh image. The
  // second waits, then finds the image built. The layer build is inside too: its `FROM` names the base tag,
  // which another project's base build would otherwise prune before the layer's `docker build` resolved it;
  // so are the agents' build (FROM the base) and the final image's (FROM the layer, COPY from the agents).
  let waited = false;
  return withLock(
    BASE_LOCK,
    `${project.name} ${baseTag}`,
    async () => {
      // The wait line alone, as a command's last line, reads as though it stopped there.
      if (waited) console.log("The other sandcastle build of the base image is done.");
      if (force || !imageExists(baseTag)) {
        // Only the base is pulled: the floating FROM tag never refreshes otherwise (the image tag hashes the
        // Dockerfile text). Every image after it builds FROM a local one, which a pull would not find.
        await build(baseTag, baseFile, ids, force, "The base image fails most often on the network (a download or `apt-get`): check it, then `sandcastle build` again.");
        prune("sandcastle-base", baseTag);
      }
      noteUse(baseTag);
      // `latest` is only the default a layer's `ARG BASE` names; builds pass the hash.
      dockerCall(`tagging ${baseTag} as sandcastle-base:latest`, ["tag", baseTag, "sandcastle-base:latest"]);

      if (force || !imageExists(agents.tag)) {
        await build(agents.tag, agents.file, { BASE: baseTag, ...agents.ids }, false, "The agents image fails most often on the network (Claude Code's installer or npm): check it, then `sandcastle build` again.");
        prune("sandcastle-agents", agents.tag);
      }
      noteUse(agents.tag);

      let parent = baseTag;
      if (project.dockerfile) {
        const layerFile = readFileSync(join(project.root, project.dockerfile), "utf8");
        const tag = `${projectRepo(project)}:${hash(baseTag, layerFile)}`;
        if (force || !imageExists(tag)) {
          await build(tag, layerFile, { BASE: baseTag }, false, `Fix ${project.dockerfile}, then \`sandcastle build\` again.`);
          prune(projectRepo(project), tag);
        }
        noteUse(tag);
        parent = tag;
      } else if (existsSync(join(project.root, ".sandcastle/Dockerfile"))) {
        // Written by hand from the template, it does nothing until the config names it.
        console.log('Not built: .sandcastle/Dockerfile - the config names no `dockerfile`. Add `dockerfile: ".sandcastle/Dockerfile"` to .sandcastle/config.ts to build it.');
      }

      // A release moves the agents' tag and leaves the parent's: this is the one image it rebuilds per project,
      // and a copy layer takes seconds. The tag hashes the whole text, which names both tags: hashing only
      // those, a kit that changed what this step copies or sets kept every project on the image without it.
      const repo = `${projectRepo(project)}-run`;
      const finalFile = finalDockerfile(parent, agents.tag, ids);
      const tag = `${repo}:${hash(finalFile)}`;
      if (force || !imageExists(tag)) {
        await build(tag, finalFile, {}, false, "This step copies Claude Code and Codex onto the project's image; `sandcastle build --force` builds every image again.");
        prune(repo, tag);
      }
      noteUse(tag);
      return tag;
    },
    (owner) => {
      waited = true;
      console.log(`Waiting for another sandcastle build of the base image${owner ? ` (pid ${owner})` : ""} to finish ...`);
    },
  );
};

// ---------------------------------------------------------------------------
// The sandbox
// ---------------------------------------------------------------------------

// The cross-family review signs in with the host's ChatGPT login. A sandbox gets a copy with the refresh token
// blanked (`codexSandboxAuth`), mounted read-only and copied in by the ready hook, so nothing in a container can
// refresh the login or write back to the host. preflight() does not refresh the host login: its probe refreshes only
// inside Codex's own 5-minute window before the access token expires, and `codex login` cannot force one. A copy that
// kept the refresh token would be spent by every sandbox that crossed that point at once (a refresh rotates the token
// server-side), leaving the host's copy stale. Blanked, a refresh attempt fails in that sandbox only.
const CODEX_AUTH = "/home/agent/.codex-host/auth.json";

// An agent's commit or merge ends by starting `git maintenance run --auto` (from git 2.29), which
// can run `git gc --auto`: a detached repack and prune in the `.git` every sandbox shares, in a
// container that may be stopped before it ends. The prompt and `git-guard.sh` forbid `git gc` by
// hand; these pairs stop git starting it on its own, as `disableHostGitGc` does for the host (the
// host's `GIT_CONFIG_*` never reach a container). Command-scope config wins over every config
// file, so a project's own `.git/config` cannot turn it back on. In the environment, not the
// image: no rebuild, and a project layer is covered too.
export const SANDBOX_GIT_MAINTENANCE_OFF = [["gc.auto", "0"], ["maintenance.auto", "false"]] as const;

/** `env` with `extra` pairs appended after any `GIT_CONFIG_*` pairs it already carries. */
const withGitConfig = (env: Record<string, string>, extra: readonly (readonly [string, string])[]): Record<string, string> => {
  const count = Number(env.GIT_CONFIG_COUNT);
  const n = Number.isInteger(count) && count >= 0 ? count : 0;
  const pairs = extra.flatMap(([key, value], i) => [
    [`GIT_CONFIG_KEY_${n + i}`, key],
    [`GIT_CONFIG_VALUE_${n + i}`, value],
  ]);
  return { ...env, ...Object.fromEntries(pairs), GIT_CONFIG_COUNT: String(n + extra.length) };
};

// The host's IANA zone name, resolved here and not read from `TZ`: macOS often has none set. A
// sandbox has no `TZ` of its own, so its commits are dated `+0000` beside the host's merges in
// local time; the base image has tzdata, so the name works without an image change. Nothing when
// the host cannot name one: the sandbox then stays on UTC as before.
export const hostTimeZone = (): string | undefined => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
};

// Claude Code's temp root inside a sandbox. Without it Claude Code uses `/tmp/claude-<uid>` and refuses that directory
// unless the running user owns it ("Temp directory /tmp/claude-1000 is owned by uid 0"). A project cloned under
// `/tmp/claude-<uid>/` has its shared `.git` mounted at that host path, so Docker creates the missing parents as root
// and every Claude pass crashes a second after it starts. A path under the agent's home is never a mount's parent.
export const CLAUDE_TMPDIR = "/home/agent/.claude-tmp";

// Not part of credentials(): doctor and the token checks read that as what the user configured.
// Every sandbox - a ticket's, a landing's, a gate-only one - is built from this through `sandboxConfig`,
// so gates run in the host's zone too, not CI's usual UTC. Of the credentials files it takes only `forwardedKeys`.
export const sandboxEnvFor = (project: Project, kind: SandboxKind): Record<string, string> => {
  const TZ = hostTimeZone();
  // A key the agent's own env sets (`claudeEnv`) stays out: Sandcastle refuses every pass whose agent and sandbox name
  // the same key, and the agent's value, exported before its command, would win anyway. So does the prompt cache TTL a
  // review or resolve pass sets (`CACHE_TTL_KEY`), even though an implement pass's env does not name it.
  const all = credentials(project);
  const env: Record<string, string> = { CLAUDE_CODE_TMPDIR: CLAUDE_TMPDIR };
  for (const key of forwardedKeys(project, kind)) if (all[key]) env[key] = all[key];
  for (const key of [...Object.keys(claudeEnv()), CACHE_TTL_KEY]) delete env[key];
  // Tickets in files with no GitHub remote: nothing in a sandbox needs GitHub, and no check at the run's start can
  // say what such a token could push to, so it stays on the host.
  if (project.tracker.kind === "files" && !githubRemoteRepo(project.root)) delete env.GH_TOKEN;
  // The project's tracked hooks path, pinned: a worktree tool may rewrite the shared `.git/config` value to its absolute
  // host form, which does not exist in a container, and command-scope config outranks the file (git 2.31+). The kit
  // writes nothing to `.git/config`; no tracked hooks path pins nothing.
  const hooks = pinnedHooksPath(project.root);
  return withGitConfig({ ...env, ...AGENT_COMMITTER, ...(TZ && { TZ }) }, [...SANDBOX_GIT_MAINTENANCE_OFF, ...(hooks ? [["core.hooksPath", hooks] as const] : [])]);
};

// Claude Code reads /etc/claude-code/managed-settings.json above user and project settings, so a
// branch's own `disableAllHooks` cannot switch the git guard off. A read-only *directory* mount
// cannot be written to, edited or removed from inside; a file mount outside the sandbox home is
// refused by Sandcastle. No image rebuild: the guard travels with the kit.
export const MANAGED_SETTINGS = "/etc/claude-code";

export const sandboxMounts = (project: Project) => [
  ...project.mounts,
  { hostPath: join(KIT, "container"), sandboxPath: MANAGED_SETTINGS, readonly: true },
  ...(CROSS_REVIEW ? [{ hostPath: codexAuthSource(), sandboxPath: CODEX_AUTH, readonly: true }] : []),
];

/**
 * The host's Codex login as a sandbox gets it: the same JSON with `tokens.refresh_token` set to `""`. The key stays
 * (Codex reads a file without it as signed out) and an empty string parses and works while the access token is
 * valid. Undefined when the file needs no rewrite - not JSON, an API-key sign-in (`tokens` null) or no
 * `tokens.refresh_token` - because it then holds no refresh token to rotate.
 */
const codexSandboxAuth = (hostText: string): string | undefined => {
  try {
    const login = JSON.parse(hostText);
    const tokens = login && typeof login === "object" ? login.tokens : undefined;
    if (!tokens || typeof tokens !== "object" || !("refresh_token" in tokens)) return undefined;
    tokens.refresh_token = "";
    return `${JSON.stringify(login, null, 2)}\n`;
  } catch {
    return undefined;
  }
};

// The run's one copy: written on the first sandbox's config, in a directory of the run's own, and removed at its
// exit so no live access token stays under the temp directory.
let codexAuthCopy: { dir: string; file: string } | undefined;
let codexExitHandler = false;

/** Removes the run's copy of the Codex login, if one was written. The run's exit handler; never throws. */
export const removeCodexAuthCopy = () => {
  const copy = codexAuthCopy;
  codexAuthCopy = undefined;
  if (!copy) return;
  try {
    rmSync(copy.dir, { recursive: true, force: true });
  } catch {
    // An exit handler has no one to tell.
  }
};

// The mounted Codex login holds tokens `credentials()` never registers, so a crashed Codex pass whose
// output echoes one would write it into the agent log and the crash note unredacted. Every string in
// the host's file, nested ones too, goes to `hideFromGates`. A file that is missing, unreadable or not JSON
// registers nothing and is mounted as before (`~/.codex/auth.json` itself, read-only).
const codexAuthSource = (): string => {
  const host = "~/.codex/auth.json";
  if (codexAuthCopy) return codexAuthCopy.file;
  let text: string;
  try {
    text = readFileSync(join(homedir(), ".codex", "auth.json"), "utf8");
    const found: string[] = [];
    const walk = (value: unknown) => {
      if (typeof value === "string") found.push(value);
      else if (value && typeof value === "object") Object.values(value).forEach(walk);
    };
    walk(JSON.parse(text));
    hideFromGates(found);
  } catch {
    // Nothing to register; the mount does not depend on it.
    return host;
  }
  const copy = codexSandboxAuth(text);
  if (copy === undefined) return host;
  // Once a refresh token was found, a failed temp write must never fall back to mounting the host's login.
  const dir = mkdtempSync(join(tmpdir(), "sandcastle-codex-"));
  const file = join(dir, "auth.json");
  codexAuthCopy = { dir, file };
  if (!codexExitHandler) process.on("exit", removeCodexAuthCopy);
  codexExitHandler = true;
  try {
    writeFileSync(file, copy, { mode: 0o600 });
    return file;
  } catch (error) {
    // A full disk can leave a partial access token on disk before writeFileSync throws.
    removeCodexAuthCopy();
    throw error;
  }
};

// Sandcastle runs the ready hooks all at once, so this one races the project's setup: written to
// git's XDG global file rather than `~/.gitconfig`, it never meets a setup step's `git config
// --global` at `~/.gitconfig.lock` (which would fail that step), and an identity the setup sets
// there still wins, being read after this file.
export const gitIdentityCommand = (root: string) => {
  const { name, email } = hostIdentityParts(root);
  const dir = "${XDG_CONFIG_HOME:-$HOME/.config}/git";
  const set = (key: string, value: string) => `git config --file "${dir}/config" ${key} ${shq(value)}`;
  return `mkdir -p "${dir}" && ${set("user.name", name)} && ${set("user.email", email)}`;
};

/** What a sandbox is for: a `ticket`'s (an agent works in it), or `gate`-only (a landing, the base and verify gates, `sandcastle gates` and `land`). */
export type SandboxKind = "ticket" | "gate";

/**
 * The CPUs a sandbox container of `kind` may use (`docker run --cpus`), or undefined for no limit.
 * An agent runs the project's whole suite in its own sandbox as often as it likes, outside
 * `maxGates`, so several suites at once starved one another and every gate beside them: a ticket's
 * sandbox gets the VM's CPUs (`docker info`'s NCPU) divided by the run's concurrency. A gate-only
 * sandbox runs one gate pass, and landings go one at a time on the one worker that sets the run's
 * end, so it gets them divided by `maxGates` instead (the passes that can run at once). Either is at least 2
 * and never more than the VM has. The project's `cpus` wins for both: a number is the limit (no
 * more than the VM has), `false` none. `docker info` failing (or reporting no NCPU) sets none
 * rather than guessing. The one rule for a run, `sandcastle gates` and `sandcastle land` alike.
 */
export const sandboxCpus = (
  project: Pick<Project, "cpus">,
  kind: SandboxKind,
  pool: { concurrency: number; maxGates: number },
  dockerInfo: () => string | undefined,
): number | undefined => {
  if (project.cpus === false) return undefined;
  let ncpu: number;
  try {
    ncpu = Number((JSON.parse(dockerInfo() ?? "{}") as { NCPU?: unknown }).NCPU);
  } catch {
    ncpu = NaN;
  }
  const known = Number.isInteger(ncpu) && ncpu >= 1;
  // `docker run --cpus` above the VM's CPUs is refused, so a config written on a larger machine
  // would stop every sandbox from starting on a smaller one.
  if (typeof project.cpus === "number") return known ? Math.min(project.cpus, ncpu) : project.cpus;
  if (!known) return undefined;
  const sharers = kind === "gate" ? pool.maxGates : pool.concurrency;
  return Math.min(ncpu, Math.max(2, Math.floor(ncpu / Math.max(1, sharers))));
};

/**
 * The sandbox's container, as `docker update` takes it, or "" when it cannot be told. The name from Sandcastle's handle
 * (0.14.0 on), given on the host: nothing inside the sandbox can change it. A handle with no name: read inside the sandbox,
 * where an agent can put its own `hostname` on PATH (one that prints another container's id would have the host change that
 * container's limits): the kernel's own file, by absolute paths, which the agent cannot change without CAP_SYS_ADMIN. Only
 * a container name or id reaches `docker update`, never a flag.
 */
const containerOf = async (sandbox: { sandboxId?: string; exec(cmd: string): Promise<{ exitCode: number; stdout: string }> }): Promise<string> => {
  if (sandbox.sandboxId && CONTAINER_NAME.test(sandbox.sandboxId)) return sandbox.sandboxId;
  try {
    const r = await sandbox.exec("/bin/cat /proc/sys/kernel/hostname");
    return r.exitCode === 0 && /^[0-9a-f]{12,64}$/.test(r.stdout.trim()) ? r.stdout.trim() : "";
  } catch {
    return "";
  }
};

/** A memory limit as the kit's lines say it: GiB to one decimal, MiB under 1 GiB (a 256 MiB limit is not "0.3 GiB"). */
export const memoryText = (bytes: number) => (bytes < 2 ** 30 ? `${Math.round(bytes / 2 ** 20)} MiB` : `${Math.round((bytes / 2 ** 30) * 10) / 10} GiB`);

// The cgroup's memory events, read through the sandbox's own exec, as the peaks are. `oom_kill` counts the processes of the
// container killed by any OOM killer, the VM's own included; `oom` rises only when the container reached its own
// `memory.max`. A kill with no rise in `oom` is the VM's: it ran out, and picked this sandbox's process.
const MEMORY_EVENTS = "/sys/fs/cgroup/memory.events";

/** The sandbox's `oom` and `oom_kill` counts so far (`OomCounts`, parsed in `peaks.ts`), or undefined where the kernel gives none (cgroup v1) or the read fails. */
export type { OomCounts };
export const oomKills = async (sandbox: { exec(cmd: string): Promise<{ exitCode: number; stdout: string }> }): Promise<OomCounts | undefined> => {
  try {
    const r = await sandbox.exec(`cat ${MEMORY_EVENTS} 2>/dev/null`);
    const text = r.exitCode === 0 ? String(r.stdout ?? "") : "";
    return parseOomCounts(text);
  } catch {
    return undefined;
  }
};

/** Whether the sandbox's own limit killed a process between two readings: `oom_kill` rose and so did `oom`. `oomNote` and the gates agree on it here. */
export const oomAtOwnLimit = (before: OomCounts | undefined, after: OomCounts | undefined): boolean => !!before && !!after && after.kills > before.kills && after.oom > before.oom;

/**
 * What a gate or pass says when the kernel killed a process of the sandbox while it ran: undefined when it did not (or
 * either reading is unknown). The sandbox's own limit, when its `oom` count rose too: raise `memory`. Else the VM's: it ran
 * out of memory for every sandbox at once, so the advice is fewer at once, never a higher limit.
 */
export const oomNote = (before: OomCounts | undefined, after: OomCounts | undefined, bytes: number | false | undefined): string | undefined => {
  if (!before || !after || after.kills <= before.kills) return undefined;
  const what = after.kills - before.kills === 1 ? "a process" : `${after.kills - before.kills} processes`;
  return oomAtOwnLimit(before, after)
    ? `out of memory: killed ${what} at the sandbox's ${bytes ? `${memoryText(bytes)} ` : ""}limit (\`memory\` in the project config sets it)`
    : `out of memory: the VM ran out and killed ${what} here (lower maxSandboxes, or give the VM more memory)`;
};

/** `error` with `oom` on its first line, where the ticket's note (`agentFailure`, which keeps that line only) reads it. */
export const withOom = (error: unknown, oom: string): unknown => {
  if (!(error instanceof Error)) return error;
  const [first, ...rest] = error.message.split("\n");
  error.message = [`${first.replace(/:\s*$/, "")} - ${oom}`, ...rest].join("\n");
  return error;
};

/**
 * Runs `run` with the sandbox's container limited to `cpus.gate`, and puts it back to `cpus.ticket` after, whatever `run`
 * did. A ticket's gates hold a gates slot, so while they run the sandbox is one of at most `maxGates` suites at once and
 * its share is the gate share, not the ticket share it was created with (`docker run --cpus` is fixed at creation).
 * The kit holds no name for the container: its short id is the container's `hostname`, read through the sandbox's own
 * exec. No limit to move (`cpus` unset, or the gate share no larger than the ticket's, which is a project's own `cpus`
 * number or a pool whose gate share is the smaller) runs it as it is. A failed read or update says one line and leaves the
 * limit as it was; it never fails `run`, and a limit that was not raised is not "put back".
 */
export const withContainerCpus = async <T>(
  sandbox: { sandboxId?: string; exec(cmd: string): Promise<{ exitCode: number; stdout: string }> },
  cpus: { gate: number; ticket: number } | undefined,
  run: () => Promise<T>,
  say: (line: string) => void = console.log,
): Promise<T> => {
  if (!cpus || !(cpus.gate > cpus.ticket)) return run();
  const set = async (id: string, n: number) => {
    try {
      await dockerAsync(["update", "--cpus", String(n), id]);
      return true;
    } catch (e) {
      say(`  could not set the sandbox's CPU limit to ${n}: ${saidOf(e).split("\n")[0]}`);
      return false;
    }
  };
  const id = await containerOf(sandbox);
  if (!id) {
    say("  could not read the sandbox's container id: its gates run at the ticket's CPU limit");
    return run();
  }
  const raised = await set(id, cpus.gate);
  try {
    return await run();
  } finally {
    if (raised) await set(id, cpus.ticket);
  }
};

/** The run's start line for the limits `sandboxCpus` chose: a ticket's sandbox, then a gate-only one when it differs. */
export const cpusLine = (project: Pick<Project, "cpus">, ticket: number | undefined, gate: number | undefined) =>
  ticket === undefined
    ? `Sandbox CPUs: no limit${project.cpus === false ? " (cpus: false)" : " (docker info gave no CPU count)"}`
    : `Sandbox CPUs: ${ticket} each${gate === undefined || gate === ticket ? "" : `, ${gate} while gates run`}${
        typeof project.cpus !== "number" ? "" : ticket < project.cpus ? ` (cpus ${project.cpus} in the project config, but the VM has ${ticket})` : " (cpus in the project config)"
      }`;

/**
 * How much of each stream an exec returns. Sandcastle keeps only the last 64 KiB of stdout and of stderr when an
 * `onLine` callback is given, and `runGates` always gives one when it has a gates log: a test gate's output passes
 * that, and the failing tests it lost were read as green. 8 MiB is a gate's whole output in practice and far below
 * V8's string limit, which the option exists for.
 */
export const EXEC_TAIL_CHARS = 8 * 1024 * 1024;

/** What every docker sandbox is built from. */
export const dockerOptions = (project: Project, image: string, kind: SandboxKind) => ({
  imageName: image,
  env: sandboxEnvFor(project, kind),
  mounts: sandboxMounts(project),
  maxOutputTailChars: EXEC_TAIL_CHARS,
  // Raw sockets only (spoofed packets, ARP tricks on the runtime's network). Not "ALL": Sandcastle itself runs
  // `mkdir -p && chown` as root in the container for the parent directory of every file mount under the home (the Codex
  // auth file with CROSS_REVIEW=1, a project's file mount), which needs CHOWN and DAC_OVERRIDE, so every open failed
  // (test/sandbox-cap-drop.test.ts).
  capDrop: ["NET_RAW"] as const,
  ...(typeof project.cpus === "number" ? { cpus: project.cpus } : {}),
  // Set at the open (`docker run --memory`, swap the same figure), beside `cpus`, so the project's `setup` steps (the
  // ready hooks) run under it. `project.memory` is bytes or false or unset by now (`loadProject`, then `burndown()` or
  // `gateOnly`); a bare byte count is a docker memory string. No `pidsLimit`: nothing measures a figure for it, and a
  // gate (a test runner, a package manager) can start many processes.
  ...(typeof project.memory === "number" ? { memory: String(project.memory) } : {}),
});

// Where the setup hook records how it ended, inside the container (each sandbox has its own /tmp).
const SETUP_STATE = "/tmp/sandcastle-setup";

/**
 * The ready hook that runs the project's `setup`, in order, and records how it ended: `done`, or `fail <step> <exit>`
 * with the failing step's output kept. Sandcastle ignores a ready hook's exit status up to 0.14.0, and a later
 * release (upstream eb8c793b) rejects `createSandbox` on it instead, so the hook always exits 0 and the kit reads the
 * record itself after the open (`assertSetup`, `setupFailure`): the same outcome on every release. A step that fails
 * stops the rest, as the `&&` chain before it did. Each step runs in a subshell of its own, as in that chain, so a `cd`
 * or an `export` in one does not reach the next; it ends on a line of its own so a step's trailing comment cannot eat
 * it. Its status is taken after it, never on the left of `||`, where POSIX shells ignore a `set -e` the step sets.
 * A step with a shell syntax error breaks the whole hook before it records anything: that reads as "did not finish".
 */
export const setupHook = (setup: readonly string[]) =>
  [
    `s=${SETUP_STATE}; rm -f "$s.status" "$s.out"`,
    ...setup.map((c, i) => `(${c}\n) >"$s.out" 2>&1; r=$?; [ "$r" -eq 0 ] || { echo "fail ${i} $r" >"$s.status"; exit 0; }`),
    `echo done >"$s.status"`,
  ].join("\n");

// How much of a failed step's output is kept: the last lines that say why, not an install's whole log.
const SETUP_TAIL_CHARS = 4000;

/** What `setupFailure` reads, in one exec: the record, then the last output lines. */
export const SETUP_READ = `cat ${SETUP_STATE}.status 2>/dev/null; echo @@output; tail -n 30 ${SETUP_STATE}.out 2>/dev/null`;

/**
 * The failed step `setupHook` recorded, from `SETUP_READ`'s output; undefined when it ended `done`. No record at all is a
 * setup that never finished (the hook was killed, or never ran): exit status -1, every step named.
 */
export const parseSetupState = (stdout: string, setup: readonly string[]): SetupFailed["failure"] | undefined => {
  const at = stdout.indexOf("@@output\n");
  const status = (at < 0 ? stdout : stdout.slice(0, at)).trim();
  // A step's colour codes and `\r` progress lines would reach the note, run.json and the status view: each line is
  // kept as a terminal would show it (after its last `\r`), and the tail clipped.
  const shown = stripVTControlCharacters(at < 0 ? "" : stdout.slice(at + "@@output\n".length))
    .split("\n")
    .map((line) => line.slice(line.replace(/\r+$/, "").lastIndexOf("\r") + 1).replace(/\r+$/, ""))
    .join("\n")
    .trim();
  const output = shown.length > SETUP_TAIL_CHARS ? `[...]${shown.slice(-SETUP_TAIL_CHARS)}` : shown;
  if (status === "done") return undefined;
  const m = /^fail (\d+) (\d+)$/.exec(status);
  if (m && setup[Number(m[1])] !== undefined) return { name: "setup", command: setup[Number(m[1])], exitCode: Number(m[2]), output };
  return { name: "setup", command: setup.join(" && "), exitCode: -1, output: output || "the setup hook left no record of how it ended" };
};

/** How the project's setup ended in this sandbox (`setupHook`); undefined when it passed, or when there is none. */
export const setupFailure = async (sandbox: { exec(command: string): Promise<{ stdout: string }> }, setup: readonly string[]) =>
  setup.length ? parseSetupState((await sandbox.exec(SETUP_READ)).stdout, setup) : undefined;

/**
 * The sandbox, once its setup passed; otherwise the failing step and its output's last lines are printed under `label`
 * and `SetupFailed` is thrown. For a ticket's open, inside `openOrAbandon`, which then removes what the open made.
 */
export const assertSetup = async <S extends { exec(command: string): Promise<{ stdout: string }> }>(sandbox: S, setup: readonly string[], label: string): Promise<S> => {
  const failure = await setupFailure(sandbox, setup);
  if (!failure) return sandbox;
  const error = new SetupFailed(failure);
  console.log(`${label}: ${error.message}${failure.output ? `; last lines:\n${failure.output.split("\n").slice(-15).join("\n")}` : ""}`);
  throw error;
};

/**
 * Sandcastle's limits the kit sets. A prompt's shell expression has 30 s in the library, less than the waits
 * `gh-retry.sh` makes to ride out a GitHub 5xx (#782).
 */
export const TIMEOUTS = { promptExpansionMs: 120_000 };

// `leanPlan` is the path of a JSON plan from lean.ts; the hook applies it to
// each fresh worktree before the agent sees it. A numeric `project.cpus` caps each container: a
// run, `sandcastle gates` and `sandcastle land` set it from `sandboxCpus` (per kind of sandbox)
// before their first sandbox, so gates.ts and land.ts take no argument for it. A numeric `project.memory` is the
// memory limit, set at the open beside `cpus`, so `setup` runs under it.
export const sandboxConfig = (project: Project, image: string, leanPlan: string, kind: SandboxKind) => ({
  sandbox: docker(dockerOptions(project, image, kind)),
  timeouts: TIMEOUTS,
  hooks: {
    host: {
      onWorktreeReady: [{ command: `"${KIT}/bin/sandcastle" lean-apply "${leanPlan}"` }],
    },
    sandbox: {
      onSandboxReady: [
        // `createSandbox` returns once every ready hook has ended, so before any gate: a test that
        // commits needs an identity in a sandbox no agent has worked in. Global config, not
        // GIT_AUTHOR_* in the environment, which would make the agent the author (see AGENT_COMMITTER).
        { command: gitIdentityCommand(project.root) },
        ...(CROSS_REVIEW
          ? [{ command: `mkdir -p ~/.codex && cp ${CODEX_AUTH} ~/.codex/auth.json` }]
          : []),
        // Sandcastle runs the ready hooks all at once, so setup's steps share one hook to keep their
        // order: pnpmStore's store-dir step raced the install, which then filled a store of its own.
        ...(project.setup.length ? [{ command: setupHook(project.setup) }] : []),
      ],
    },
  },
});
