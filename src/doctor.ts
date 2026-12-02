// `sandcastle doctor` - one line per requirement, ok or the exact fix. Written
// to be read by a person or by a coding agent helping them set up.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { parseEnv } from "node:util";
import { doctorApiKeyLine, red } from "./api-key.ts";
import { linearKey } from "./blockers.ts";
import { CONFIG_PATH, loadProject, LOCAL_CONFIG_PATH, MountRefused, type Project } from "./config.ts";
import { OperatorError } from "./errors.ts";
import { guardFault, type ReasonCode } from "./verdict.ts";
import { clickHintLine, herdrSettingProblem, resolveClickHint } from "./click-hint.ts";
import { pinnedFor } from "./hooks-path.ts";
import { askRuleLines, hooksPathLines, hooksPathOutside } from "./lean.ts";
import { remoteApp } from "./herdr-core.ts";
import { appModLine, liveRuns, pluginState } from "./herdr-plugin.ts";
import { terminalHost } from "./terminal-host.ts";
import type { Probe } from "../mod/hooks/run-live.ts";
import { RUNS_DIR, tabAwaitsReport } from "./live-runs.ts";
import { SANDCASTLE_IGNORES } from "./init.ts";
import { detectFromDocs } from "./tracker.ts";
import { limit } from "./pool.ts";
import { poolWarningsNow, sizePointerNow } from "./size.ts";
import { apiKeySpend, baseImage, githubRemoteRepo, githubToken, KIT, machineSettings, sandcastlePatchProblems, setupWithheldKeys, USER_CONFIG } from "./sandbox.ts";
import { kitRelease, kitVersion, newestRelease, releaseOut, upgradeLines } from "./upgrading.ts";
import { loginLocation, probeOAuth, usageToken, usageWhose } from "./usage.ts";
import { isPartialClone, PARTIAL_CLONE_GAP } from "./resolution.ts";
import { runtimeProblemNow } from "./runtime.ts";
import { resolveVersions, toolsFloorLine } from "./versions.ts";

/**
 * The herdr-core version the kit's view was last checked against (src/osc7501.ts's format, the sub-agent listing, the
 * status terminal's reuse), and the first whose terminals let a `sandcastle run --detach` outlive them.
 */
export const HC_VERIFIED = "0.1.19";
/** Doctor's warn line for an hc below the floor: why it matters, and the fix. */
export const hcFloorLine = (hc: string) =>
  `warn herdr-core ${hc} is older than ${HC_VERIFIED}, the version the kit's view was checked against: an older hc ends a \`sandcastle run --detach\` with the terminal it was started from, and a terminal opened before the update keeps doing so until it is recreated. \`hc update\` (or the Herdr app's update) brings it up to date.`;
/** The git install hint, for a floor: doctor's git check (2.31) and the stray check's warning (2.38) share it. */
const gitInstallHint = (floor: string, mac: boolean) =>
  mac ? `Install git ${floor} or newer: \`xcode-select --install\` or \`brew install git\`.` : `Install git ${floor} or newer: \`sudo apt install git\` or \`sudo dnf install git\`.`;

/**
 * Doctor's warn line for a git that runs the kit (2.31 or newer) but has no `merge-tree --write-tree` (2.38): a
 * conflict resolution then goes on unchecked against git's own merge, so one that drops another ticket's landed
 * lines reaches the review and the gates with nothing to show the loss. `answer` is `git --version`'s output.
 * Undefined from 2.38 on, and below 2.31, where the git check itself prints the fix.
 */
export const gitStrayCheckLine = (answer: string, mac: boolean): string | undefined => {
  const found = answer.match(/(\d+)\.(\d+)/);
  if (!found) return undefined;
  const [major, minor] = [Number(found[1]), Number(found[2])];
  if (major !== 2 || minor < 31 || minor >= 38) return undefined;
  return `warn git ${found[0]}: conflict resolutions are not checked against git's own merge below 2.38, so a resolution that drops another ticket's landed lines goes on to the review and the gates unchecked.\n       -> ${gitInstallHint("2.38", mac)}`;
};

/** Whether `hc --version`'s answer (`hc 0.1.19`) names a version below `floor`; an answer with no version is not. */
export const olderThan = (answer: string, floor: string) => {
  const found = answer.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!found) return false;
  const want = floor.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (Number(found[i + 1]) !== want[i]) return Number(found[i + 1]) < want[i];
  return false;
};

export const run = (cmd: string, args: string[], cwd?: string, timeout?: number) => {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], cwd, timeout }).trim();
  } catch {
    return undefined;
  }
};

/**
 * Doctor's build-cache line, or undefined when Docker is down or slow. `docker system df` sizes every
 * container's files, and with a busy container (a test suite in one) it took over a minute: an info
 * line is not worth holding doctor for, so it gets a few seconds.
 */
export const buildCacheLine = (timeout = 5000) => buildCacheNote(run("docker", ["system", "df", "--format", "{{json .}}"], undefined, timeout) ?? "");

/** The first Claude Code that loads mods (plugins whose hooks run inside it). */
const MOD_MIN = [2, 1, 287];

/** The Claude Code on PATH and whether it is new enough to load the kit's mod; undefined with none. */
export const claudeCode = (): { version: string; mods: boolean } | undefined => {
  const v = run("claude", ["--version"])?.match(/(\d+)\.(\d+)\.(\d+)/);
  return v ? { version: v[0], mods: MOD_MIN.reduce((d, min, i) => d || Number(v[i + 1]) - min, 0) >= 0 } : undefined;
};

/**
 * Claude Code's own words when it would load no mod here ("turned off in this process: ..."),
 * or undefined when it would: a setting, an organisation's policy, or a switch on Claude
 * Code's side that nothing on the machine turns back on. `claude plugin test` in a folder
 * with no mod is how it says which.
 */
const modsOff = (): string | undefined => {
  const cwd = mkdtempSync(join(tmpdir(), "sandcastle-mods-"));
  // Removed once asked: every doctor run left one empty directory in the temp directory.
  const r = spawnSync("claude", ["plugin", "test"], { cwd, encoding: "utf8" });
  rmSync(cwd, { recursive: true, force: true });
  return `${r.stdout}${r.stderr}`.match(/hooks modules are (turned off[^\n]*)/)?.[1].replace(/, and a plugin's tests run only while it is on$/, "");
};

/** A path or label put into a command a person pastes: quoted only when it has to be, so a path with a space still runs. */
export const shellQuote = (s: string) => /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`;

/**
 * The fix for a missing or incomplete .sandcastle/.gitignore: a command that appends what init
 * would write. `sandcastle init` cannot be rerun for it - it refuses once a config exists.
 */
export const gitignoreFix = (root: string): string => {
  const file = join(root, ".sandcastle/.gitignore");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const have = text.split("\n");
  const missing = SANDCASTLE_IGNORES.filter((w) => !have.includes(w));
  if (!missing.length) return ".sandcastle/.gitignore lists them all, but another ignore rule un-ignores logs/: `git check-ignore -v .sandcastle/logs/x` names it.";
  // A last line with no newline would swallow the first entry (".env" becoming ".envlogs/"
  // un-ignores the credentials), so an empty first argument ends that line first.
  const entries = text && !text.endsWith("\n") ? ["''", ...missing] : missing;
  return `\`printf '%s\\n' ${entries.join(" ")} >> ${shellQuote(file)}\``;
};

/**
 * Whether the queue label exists on GitHub, asked of `gh` from inside the project (so it picks the
 * project's remote). Anything but a clear answer is "not checked": gh missing, signed out, no
 * remote and no network all look alike, and none of them says the label is absent.
 */
export const queueLabel = (root: string, label: string): { state: "ok" | "missing" | "not checked"; fix: string } => {
  const out = run("gh", ["label", "list", "--search", label, "--limit", "100", "--json", "name"], root);
  const fix = `\`gh label create ${shellQuote(label)} --description 'Queued for a Sandcastle agent run'\``;
  if (out === undefined) return { state: "not checked", fix };
  let names: unknown;
  try {
    // `gh label list --search` prints nothing at all, not `[]`, when no label matches.
    names = JSON.parse(out || "[]");
  } catch {
    return { state: "not checked", fix };
  }
  if (!Array.isArray(names)) return { state: "not checked", fix };
  // GitHub label names are case-insensitive.
  const found = names.some((n) => typeof n?.name === "string" && n.name.toLowerCase() === label.toLowerCase());
  return { state: found ? "ok" : "missing", fix };
};

/** The triage roles the queue action applies by hand (the kit creates `needs-triage`'s label itself, and the queue label has its own check), and what each label means. */
const ROLE_MEANINGS: Record<string, string> = {
  "needs-info": "Waiting on reporter for more information",
  "ready-for-human": "Requires human implementation",
  wontfix: "Will not be actioned",
};

/**
 * The labels `docs/agents/triage-labels.md` maps for the roles the queue action applies, that are
 * missing on GitHub: `gh issue edit --add-label` fails on one. Same rule as `queueLabel`: anything but
 * a clear answer is "not checked". `fix` is one command that creates every missing one.
 */
export const mappedLabels = (root: string): { state: "ok" | "missing" | "not checked"; missing: string[]; fix: string } => {
  const mapped = detectFromDocs(root).labels ?? {};
  const wanted = Object.keys(ROLE_MEANINGS).filter((role) => mapped[role]).map((role) => ({ label: mapped[role], role }));
  const none = { state: "ok" as const, missing: [], fix: "" };
  if (!wanted.length) return none;
  const limit = 500;
  const out = run("gh", ["label", "list", "--limit", String(limit), "--json", "name"], root);
  const unknown = { state: "not checked" as const, missing: [], fix: "" };
  if (out === undefined) return unknown;
  let names: unknown;
  try {
    names = JSON.parse(out || "[]");
  } catch {
    return unknown;
  }
  // A list cut off at the limit cannot say a label is absent.
  if (!Array.isArray(names) || names.length >= limit) return unknown;
  const have = new Set(names.flatMap((n) => (typeof n?.name === "string" ? [n.name.toLowerCase()] : [])));
  const missing = wanted.filter((w) => !have.has(w.label.toLowerCase()));
  if (!missing.length) return none;
  const fix = missing.map((w) => `gh label create ${shellQuote(w.label)} --description ${shellQuote(ROLE_MEANINGS[w.role])}`).join(" && ");
  return { state: "missing", missing: missing.map((w) => w.label), fix: `\`${fix}\`` };
};

// Asks GitHub who a token belongs to. Undefined means no answer at all (fetch
// rejected), which is not the same as a rejection.
export const probeGithubToken = async (token: string): Promise<{ ok: boolean; status: number; login: string } | undefined> => {
  const res = await fetch("https://api.github.com/user", { headers: { Authorization: `Bearer ${token}`, "User-Agent": "sandcastle-kit" }, signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  if (!res) return undefined;
  const login = res.ok ? ((await res.json().catch(() => ({}))) as { login?: string }).login ?? "unknown" : "";
  return { ok: res.ok, status: res.status, login };
};

/**
 * Whether a token can write a repository's code, without writing anything: creating a branch at a
 * commit that cannot exist is refused with 403 when the token lacks Contents: write, and with 422
 * (no such object) when it has it. The sandbox's token is meant to do nothing worse than comment.
 * `limited`: GitHub answers a spent rate limit with a 403 too, marked by `x-ratelimit-remaining: 0`,
 * and that 403 says nothing about the token.
 */
const githubWriteAnswer = async (token: string, repo: string): Promise<{ status: number; limited: boolean } | undefined> => {
  const res = await fetch(`${process.env.SANDCASTLE_TEST_GITHUB_API || "https://api.github.com"}/repos/${repo}/git/refs`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "User-Agent": "sandcastle-kit", "content-type": "application/json" },
    body: JSON.stringify({ ref: "refs/heads/sandcastle-doctor-probe-never-created", sha: "0".repeat(40) }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
  return res && { status: res.status, limited: res.headers.get("x-ratelimit-remaining") === "0" };
};

export const probeGithubWrite = async (token: string, repo: string): Promise<number | undefined> => (await githubWriteAnswer(token, repo))?.status;

/**
 * The HTTP status GitHub gives a token that reads a repository's issues (what every ticket's prompt does
 * through `gh issue view`), undefined when there was no answer. A fine-grained token whose Repository
 * access leaves the repo out gets 404 here, as for a repo that does not exist.
 */
export const probeGithubRead = async (token: string, repo: string): Promise<number | undefined> => {
  const res = await fetch(`${process.env.SANDCASTLE_TEST_GITHUB_API || "https://api.github.com"}/repos/${repo}/issues?per_page=1`, {
    headers: { Authorization: `Bearer ${token}`, "User-Agent": "sandcastle-kit" },
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined);
  return res?.status;
};

/** What doctor and the run's start both say when GH_TOKEN cannot see the repository. */
export const repoInvisible = (repo: string) => ({
  label: `GH_TOKEN cannot see ${repo} (HTTP 404)`,
  fix: `Every ticket would fail reading its issue. Edit the token on GitHub (Settings -> Developer settings -> Fine-grained tokens): under Repository access, include ${repo}.`,
});

/**
 * What GH_TOKEN may do to a repository, decided once for doctor and the run's start so the two never disagree; a
 * `Verdict` (src/verdict.ts) narrowed to the token's codes. `allow` only on a clean "cannot push" (a 403 that
 * is not a rate limit, or a 404); a 422 can push; anything else - no answer, a rate limit, a 5xx, a probe that
 * threw - proves nothing either way and is `unknown`, never `allow`.
 */
export type TokenVerdict =
  | { kind: "allow" }
  | { kind: "refuse" | "unknown"; code: Extract<ReasonCode, "repo-invisible" | "token-can-push" | "token-unverified">; detail: string };

export const tokenVerdict = async (token: string, repo: string, root?: string): Promise<TokenVerdict> => {
  let read: number | undefined;
  let write: Awaited<ReturnType<typeof githubWriteAnswer>>;
  try {
    guardFault("token-probe");
    read = await probeGithubRead(token, repo);
    write = read === 404 ? undefined : await githubWriteAnswer(token, repo);
  } catch (error) {
    return { kind: "unknown", code: "token-unverified", detail: `the probe failed: ${String((error as Error)?.message ?? error).split("\n")[0].slice(0, 200)}` };
  }
  if (read === 404) return { kind: "refuse", code: "repo-invisible", detail: "HTTP 404" };
  if (write?.status === 422) return { kind: "refuse", code: "token-can-push", detail: "HTTP 422" };
  if (write && ((write.status === 403 && !write.limited) || write.status === 404)) {
    if (root) recordTokenAllowed(root, token);
    return { kind: "allow" };
  }
  return { kind: "unknown", code: "token-unverified", detail: write ? `HTTP ${write.status}${write.limited ? ", rate-limited" : ""}` : "no connection" };
};

// The last clean "cannot push", so a start that cannot reach GitHub can go ahead on a recent one. Keyed by the
// token's sha256, never the token: the file sits in the project directory, not with the secrets in the user's config.
const TOKEN_RECORD = ".sandcastle/.run/token-verdict.json";
const TOKEN_RECORD_MS = 7 * 86_400_000;
const tokenKey = (token: string) => createHash("sha256").update(token).digest("hex");

const recordTokenAllowed = (root: string, token: string) => {
  const file = join(root, TOKEN_RECORD);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ [tokenKey(token)]: Date.now() }) + "\n");
  } catch {
    // An unwritten record only means a later start without GitHub's answer is refused, which is the safe side.
  }
};

const tokenRecentlyAllowed = (root: string, token: string) => {
  let at: unknown;
  try {
    at = (JSON.parse(readFileSync(join(root, TOKEN_RECORD), "utf8")) as Record<string, unknown>)?.[tokenKey(token)];
  } catch {
    return false;
  }
  const age = Date.now() - (typeof at === "number" ? at : NaN);
  return age >= 0 && age < TOKEN_RECORD_MS;
};

const TOKEN_FIX = "Edit the token on GitHub (Settings -> Developer settings -> Fine-grained tokens) to Issues: read and write and Metadata: read only.";

/**
 * The run's start check, no model call. Refuses when the project's GH_TOKEN gets 404 for the repo (GitHub issues
 * only), when it can push there, and when GitHub could not say and no clean answer for this token is under 7 days
 * old. SANDCASTLE_ALLOW_BROAD_TOKEN=1 lets the last two through, and the run says so every time.
 */
export const requireRepoAccess = async (project: Project, repoRoot = project.root) => {
  const broad = process.env.SANDCASTLE_ALLOW_BROAD_TOKEN === "1";
  if (broad) console.log(`SANDCASTLE_ALLOW_BROAD_TOKEN=1 is set: this run does not refuse a GH_TOKEN that can push or that GitHub could not check. ${TOKEN_FIX} Then unset it.`);
  const token = githubToken(project);
  if (!token) return; // credentials() refuses a missing token with its own words
  const issues = project.tracker.kind === "github";
  // Tickets in files: the sandboxes get the token only beside a GitHub remote (sandboxEnv), and there it could push.
  const repo = issues ? run("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], repoRoot) : githubRemoteRepo(repoRoot);
  if (!issues && !repo) return;
  const seen: TokenVerdict = repo ? await tokenVerdict(token, repo, project.root) : { kind: "unknown", code: "token-unverified", detail: "`gh repo view` named no repository" };
  if (seen.kind === "allow") return;
  if (seen.code === "repo-invisible") {
    if (!issues) return; // never read with the token, and a token that cannot see the repo cannot push to it
    const { label, fix } = repoInvisible(repo!);
    throw new OperatorError(`${label}: ${fix}`);
  }
  if (broad || (seen.code === "token-unverified" && tokenRecentlyAllowed(project.root, token))) return;
  const where = repo ?? "this repository";
  throw new OperatorError(
    seen.code === "token-can-push"
      ? `GH_TOKEN can push to ${where} (${seen.detail}): it has Contents: write there, so an agent misled by a ticket could push code past the landing hold. ${TOKEN_FIX} SANDCASTLE_ALLOW_BROAD_TOKEN=1 runs with it anyway (a throwaway repo only).`
      : `The run's start could not tell whether GH_TOKEN can push to ${where} (${seen.detail}), and no check in the last 7 days found this token unable to. Run again once GitHub answers (\`sandcastle doctor --verify\` shows what it says). The token should have Issues: read and write and Metadata: read only; SANDCASTLE_ALLOW_BROAD_TOKEN=1 goes ahead without the check.`,
  );
};

/** The HTTP status Anthropic's model list gives an API key (401 for a bad one), undefined when there was no answer. Listing models is free: no model call, no tokens spent. */
/** Whether GitHub's API answers at all, signed in or not. SANDCASTLE_TEST_GITHUB_API points it elsewhere in tests. */
const githubReachable = async () =>
  !!(await fetch(process.env.SANDCASTLE_TEST_GITHUB_API || "https://api.github.com", { method: "HEAD", signal: AbortSignal.timeout(5_000) }).catch(() => undefined));

export const probeApiKey = async (key: string): Promise<number | undefined> => {
  const res = await fetch("https://api.anthropic.com/v1/models?limit=1", { headers: { "x-api-key": key, "anthropic-version": "2023-06-01" }, signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  return res?.status;
};

/** `<KEY> from <file>, <prefix>..., <n> chars, file written <N> day(s) ago` - never a character of the value past the known prefix. */
export const fingerprint = (key: string, value: string, file: string, mtimeMs: number, now = Date.now()) => {
  const prefix = value.match(/^(sk-ant-[a-z]+\d*-|github_pat_)/)?.[0];
  const home = homedir();
  const shown = file === home || file.startsWith(home + sep) ? "~" + file.slice(home.length) : file;
  const days = Math.max(0, Math.floor((now - mtimeMs) / 86_400_000));
  return `${key} from ${shown}, ${prefix ? `${prefix}...` : "unknown prefix"}, ${value.length} chars, file written ${days} day${days === 1 ? "" : "s"} ago`;
};

/**
 * What an HTTP status says about a token. Only 401 is a plain no. A 403 is not: GitHub answers
 * its rate limit with one, and Anthropic's usage endpoint can answer a working token that lacks a
 * scope it wants - telling the user to replace a good token is the false alarm this must not raise.
 * Anything else (429, 5xx, no connection, a proxy Node's fetch ignores) proves nothing either.
 */
export const verdict = (status: number | undefined): "ok" | "rejected" | "not checked" =>
  status !== undefined && status >= 200 && status < 300 ? "ok" : status === 401 ? "rejected" : "not checked";

const STALE_IMAGE_DAYS = 30;

/**
 * A warning when the base image (`docker image inspect` `.Created`, RFC 3339) is more than 30 days old,
 * else undefined - also for a date that does not parse, so a changed format stays silent.
 */
export const staleImageWarning = (created: string, now: Date, tag = "sandcastle-base"): string | undefined => {
  const at = Date.parse(created.trim());
  if (Number.isNaN(at)) return undefined;
  const days = Math.floor((now.getTime() - at) / 86_400_000);
  if (days <= STALE_IMAGE_DAYS) return undefined;
  return `base image ${tag} was built ${days} days ago - \`sandcastle build --force\` pulls Debian and Node security updates`;
};

/**
 * The info line for Docker's build cache, from `docker system df --format '{{json .}}'` (one JSON object
 * per line): its size, how much of it is reclaimable and the command that frees it. Builds pile up here
 * over days of runs (tens of GB) and nothing else prunes it. Undefined for output without a build-cache
 * row, so a changed format stays silent.
 */
export const buildCacheNote = (df: string): string | undefined => {
  for (const line of df.split("\n")) {
    try {
      const row = JSON.parse(line) as { Type?: unknown; Size?: unknown; Reclaimable?: unknown };
      if (row.Type !== "Build Cache" || typeof row.Size !== "string") continue;
      const reclaimable = typeof row.Reclaimable === "string" && row.Reclaimable ? ` (${row.Reclaimable} reclaimable)` : "";
      return `Docker build cache is ${row.Size}${reclaimable} - \`docker builder prune\` frees it`;
    } catch {
      /* not a row */
    }
  }
  return undefined;
};

/** Whether a directory is a checkout of the kit: its package name is the kit's, or it has the kit's entry script. */
export const isKitCheckout = (dir: string) => {
  try {
    if (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name === "sandcastle-kit") return true;
  } catch {
    // No package.json, or one that does not parse: fall through to the entry script.
  }
  return existsSync(join(dir, "bin/sandcastle"));
};

/**
 * An info line when the project is another checkout of the kit than the running one: a bare
 * `sandcastle` runs the running kit's code, so a change in the project's checkout looks unapplied.
 * Undefined for any other project.
 */
export const otherKitCheckoutNote = (repoRoot: string, kit = KIT) => {
  if (!isKitCheckout(repoRoot)) return undefined;
  const here = realpathSync(repoRoot);
  const running = realpathSync(kit);
  if (here === running) return undefined;
  return `info This project is a different checkout of the kit (${here}) than the one running (${running}): \`sandcastle ...\` runs the other one; \`./bin/sandcastle\` runs this checkout.`;
};

/** The kit checkout a `sandcastle` on PATH resolves to (the parent of its bin/), or undefined for none or a non-kit. */
export const kitCheckoutOnPath = (onPath: string | undefined) => {
  if (!onPath) return undefined;
  try {
    const root = dirname(dirname(realpathSync(onPath)));
    // isKitCheckout alone would accept any script named bin/sandcastle, as it exists by construction here.
    return isKitCheckout(root) && existsSync(join(root, "src/cli.ts")) ? root : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Whether doctor checks `repoRoot` as a project. The kit's own checkout counts when it has a
 * project config (the kit burns down its own issues); only a bare kit clone is not a project, as
 * checking it would print a false FIX for the missing config.
 */
export const isProjectRoot = (repoRoot: string | undefined, kit = KIT): repoRoot is string =>
  !!repoRoot && (existsSync(join(repoRoot, CONFIG_PATH)) || realpathSync(repoRoot) !== realpathSync(kit));

/**
 * The warn block for the runs live on this machine, or none: a run keeps its code loaded but reads
 * `prompts/` as each ticket starts, `container/` as each sandbox opens and starts each status view from
 * `status.sh` and `src/status-*.ts`, so a pull of the kit under it changes what its later tickets get.
 * A run that ended with its Herdr tab still to be told is parked for the plugin, as the tab bar does,
 * never dropped.
 */
export const liveRunLines = (dir = RUNS_DIR, probe?: Probe): string[] => {
  const runs = liveRuns(dir, probe, tabAwaitsReport);
  if (!runs.length) return [];
  return [
    `warn ${runs.length} sandcastle run${runs.length === 1 ? " is" : "s are"} live on this machine, and a live run reads the kit's \`prompts/\` and \`container/\` from disk and starts each status view from \`status.sh\` and \`src/status-*.ts\``,
    "       -> Wait for them to finish before pulling the kit (`sandcastle wait` in each project): a pull changes what their later tickets are built from.",
    ...runs.map((r) => `       - ${r.root}${r.pid ? ` (pid ${r.pid})` : ""}`),
  ];
};

/**
 * `pointToSize` is false for `sandcastle setup`, which runs doctor and prints the pointer itself
 * after it, so the line is not said twice.
 */
export const doctor = async (repoRoot?: string, verify = false, pointToSize = true) => {
  let bad = 0;
  const check = (ok: boolean, label: string, fix: string, optional = false) => {
    if (!ok && !optional) bad++;
    console.log(`${ok ? "ok  " : optional ? "opt " : "FIX "} ${label}${ok ? "" : `\n       -> ${fix}`}`);
  };
  // A credentials file written by hand (or copied) keeps the umask's 644: any local user reads the tokens.
  const privateFile = (file: string) => {
    if (!existsSync(file)) return;
    const mode = statSync(file).mode & 0o777;
    if (mode & 0o077) check(false, `${file} is readable only by you (mode ${mode.toString(8)})`, `\`chmod 600 ${shellQuote(file)}\``);
  };

  console.log(`sandcastle-kit ${kitVersion()} at ${KIT}\n`);
  // Whether this project's tickets are GitHub Issues decides what GitHub access is required.
  // A refused mount is the one load error doctor reports (below): it is a safety refusal, not a
  // config that merely does not run.
  let mountRefusal: MountRefused | undefined;
  const project =
    repoRoot && existsSync(join(repoRoot, CONFIG_PATH))
      ? await loadProject(repoRoot).catch((error) => {
          if (error instanceof MountRefused) mountRefusal = error;
          return undefined;
        })
      : undefined;
  const needsGh = project?.tracker.kind !== "files";
  // The commands that install things differ: Homebrew and `open -a` on macOS, the distribution's tools elsewhere.
  const mac = process.platform === "darwin";
  // 22.18 is the first Node 22 that strips the kit's TypeScript types by default (src/node-check.mjs).
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  check(major > 22 || (major === 22 && minor >= 18), `Node ${process.versions.node}`, `Install Node 22.18 or newer (24 LTS recommended): \`nvm install 24\`, \`mise use -g node@24\` or ${mac ? "`brew install node`" : "your distribution's package"}`);
  const dependencyProblems = sandcastlePatchProblems();
  check(
    dependencyProblems.length === 0,
    dependencyProblems.length ? `kit dependencies installed: ${dependencyProblems.join("; ")}` : "kit dependencies installed",
    `\`pnpm -C ${shellQuote(KIT)} install\` (pnpm applies the kit's patch to Sandcastle; npm does not)`,
  );
  // Not installed and not started need different fixes: "start OrbStack" to someone with no runtime sent them looking for an app they never had.
  const dockerInstalled = run("docker", ["--version"]) !== undefined;
  // The exit status alone: a `--format` field Podman lacks failed there, calling Podman "not running".
  const dockerRunning = run("docker", ["info"], undefined, 30_000) !== undefined;
  check(
    dockerRunning,
    dockerInstalled ? "Docker running" : "Docker installed",
    !dockerInstalled
      ? mac
        ? "Install a container runtime that provides `docker`: OrbStack (`brew install --cask orbstack`), Podman or Docker Desktop - see docs/INSTALL.md."
        : "Install Docker Engine (https://docs.docker.com/engine/install/) - see docs/INSTALL.md."
      : mac
      ? "Start your container runtime: `open -a OrbStack`, `open -a Docker` or `podman machine start` - then `docker info` must work in this shell."
      : "Start the Docker daemon: `sudo systemctl start docker` - then `docker info` must work in this shell.",
  );
  let runtime: ReturnType<typeof runtimeProblemNow>;
  try {
    runtime = runtimeProblemNow();
  } catch (error) {
    // A docker that does not answer in time is the `Docker running` line's to report; here it is no problem found, not a crash.
    if (!(error instanceof OperatorError)) throw error;
  }
  if (runtime) check(false, runtime.label, runtime.fix);
  const ghInstalled = run("gh", ["--version"]) !== undefined;
  const ghSignedIn = !!run("gh", ["auth", "status"]);
  // Offline, `gh auth status` calls a good token invalid; `gh auth login` would not help.
  const githubDown = ghInstalled && !ghSignedIn && !(await githubReachable());
  check(
    ghSignedIn,
    (githubDown ? "GitHub reachable (gh's sign-in could not be checked)" : ghInstalled ? "GitHub CLI signed in on this machine" : "GitHub CLI installed") +
      (needsGh ? "" : " (not needed: this project keeps tickets in files)"),
    githubDown
      ? "Check the network (or proxy) - api.github.com did not answer - then `sandcastle doctor` again."
      : ghInstalled ? "`gh auth login`" : mac ? "`brew install gh`, then `gh auth login`" : "Install it (https://cli.github.com), then `gh auth login`",
    !needsGh,
  );
  // Worktree commands the kit relies on need 2.31; an older git failed mid-run, not here.
  const gitAnswer = run("git", ["--version"]);
  const gitVersion = gitAnswer?.match(/(\d+)\.(\d+)/);
  const gitOk = !!gitVersion && (Number(gitVersion[1]) > 2 || (Number(gitVersion[1]) === 2 && Number(gitVersion[2]) >= 31));
  check(gitOk, gitVersion ? `git ${gitVersion[0]} (2.31 or newer)` : "git", gitInstallHint("2.31", mac));
  // A run on 2.31 to 2.37 works, but its conflict resolutions go unchecked: said here, before any run.
  const strayCheckLine = gitAnswer === undefined ? undefined : gitStrayCheckLine(gitAnswer, mac);
  if (strayCheckLine) console.log(strayCheckLine);
  // The operator is the author of the kit's merges and ticket commits. Without an identity git
  // refuses them at landing (after the run has spent its tokens) or signs them with a guessed
  // name and a hostname address.
  const identity = ["user.name", "user.email"].filter((k) => !run("git", ["config", k], repoRoot));
  check(!identity.length, "git identity (user.name, user.email)", identity.map((k) => `\`git config --global ${k} ${k === "user.name" ? '"Your Name"' : "you@example.com"}\``).join(", then "));
  // The status view trusts a run's pid only with its command (`ps -p <pid> -o command=`): a bare pid
  // may be some other process by now. Slim Linux images ship no procps, and there every live run
  // read as ended. macOS always has a ps that takes these flags.
  if (!mac) check(!!run("ps", ["-p", String(process.pid), "-o", "command="]), "ps (status view)", "Install procps: `sudo apt install procps` or `sudo dnf install procps-ng`.");

  const onPath = run("sh", ["-c", "command -v sandcastle"]);
  const linked = (() => {
    try {
      return !!onPath && realpathSync(onPath) === realpathSync(join(KIT, "bin/sandcastle"));
    } catch {
      return false;
    }
  })();
  // With no `sandcastle` on PATH, "run `sandcastle setup`" cannot work: name the kit's own script.
  const bin = shellQuote(join(KIT, "bin/sandcastle"));
  const setup = linked ? "sandcastle setup" : `${bin} setup`;
  // Another kit checkout on PATH (the installed kit, while this one is a clone or worktree) is a
  // fact, not a fault: relinking PATH to a development checkout would hijack the installed kit.
  const pathKit = linked ? undefined : kitCheckoutOnPath(onPath);
  if (pathKit) console.log(`info \`sandcastle\` on PATH runs another kit checkout (${pathKit}), not this one (${realpathSync(KIT)}): \`./bin/sandcastle\` runs this checkout.`);
  else check(linked, "`sandcastle` on PATH points at this kit", `\`${bin} setup\` (or: \`mkdir -p ~/.local/bin && ln -sf ${bin} ~/.local/bin/sandcastle\`, and put ~/.local/bin on PATH)`);

  // Not a fault: a newer tag is on the remote. Silent when the lookup is off, failed or finds nothing newer.
  const out = releaseOut(newestRelease(), kitRelease());
  if (out) console.log(`info sandcastle-kit ${out} is out (this kit is ${kitRelease()}): \`/sandcastle update\` brings it in.`);

  const skill = join(homedir(), ".claude/skills/sandcastle");
  const skillOk = (() => {
    try {
      return realpathSync(skill) === realpathSync(join(KIT, "skill"));
    } catch {
      return false;
    }
  })();
  check(skillOk, "Claude Code skill /sandcastle installed", `\`mkdir -p ~/.claude/skills && ln -sfn ${shellQuote(join(KIT, "skill"))} ~/.claude/skills/sandcastle\``, true);

  // The mod is Claude Code's alone, so with no `claude` here nothing is said about it. It is
  // offered, never linked silently: it runs inside Claude Code with the user's permissions.
  const claude = claudeCode();
  if (claude) {
    const mod = join(homedir(), ".claude/skills/sandcastle-mod");
    const linked = (() => {
      try {
        return realpathSync(mod) === realpathSync(join(KIT, "mod"));
      } catch {
        return false;
      }
    })();
    const off = linked && claude.mods ? modsOff() : undefined;
    check(
      linked && claude.mods && !off,
      "Claude Code mod (optional: a live run above the prompt, a notice when a ticket needs you, a prompt when the run ends)",
      !claude.mods
        ? `Needs Claude Code ${MOD_MIN.join(".")} or newer (this is ${claude.version}): \`claude update\`, then \`sandcastle doctor\` again.`
        : off
        ? `Linked, but Claude Code says mods are ${off}. Until they are on again nothing is drawn, and the skill waits for the run's end its own way.`
        : `\`ln -sfn ${shellQuote(join(KIT, "mod"))} ~/.claude/skills/sandcastle-mod\` - it runs inside Claude Code with your permissions; the kit's docs/claude-mod.md says what it reads. \`rm ~/.claude/skills/sandcastle-mod\` takes it out.`,
      true,
    );
  }

  // pool.ts reads the machine settings on first use, so a malformed file or a
  // bad limit lands here as a FIX line instead of crashing every command.
  const settingsFile = join(USER_CONFIG, "config.json");
  const settingsProblem = (() => {
    try {
      // limit() skips the file when an environment variable sets the limit, so read it here too.
      machineSettings();
      limit("sandboxes");
      limit("gates");
      // The mod reads this one and never reports it, so a typo would leave the mark on without a word.
      const idleMark = machineSettings().idleMark;
      if (idleMark !== undefined && typeof idleMark !== "boolean") return `"idleMark" in ${settingsFile} is ${JSON.stringify(idleMark)}, not true or false.`;
      // The newest-release lookup reads this one, and a typo would leave the network read on without a word.
      const updateCheck = machineSettings().updateCheck;
      if (updateCheck !== undefined && typeof updateCheck !== "boolean") return `"updateCheck" in ${settingsFile} is ${JSON.stringify(updateCheck)}, not true or false.`;
      // The session's keep-warm reads this one too, and a typo would leave it on without a word.
      const keepWarm = machineSettings().keepWarm;
      if (keepWarm !== undefined && typeof keepWarm !== "boolean") return `"keepWarm" in ${settingsFile} is ${JSON.stringify(keepWarm)}, not true or false.`;
      // A run reads only `false` as off, so `"false"` would leave the trailers on without a word.
      const attribution = machineSettings().attribution;
      if (attribution !== undefined && typeof attribution !== "boolean") return `"attribution" in ${settingsFile} is ${JSON.stringify(attribution)}, not true or false.`;
      // The status view falls back on a bad value without a word, so this is the one place it is said.
      return herdrSettingProblem(machineSettings().herdr, settingsFile);
    } catch (error) {
      return (error as Error).message;
    }
  })();
  const settingsName = settingsProblem?.match(/^SANDCASTLE_MAX_\w+/)?.[0];
  check(
    !settingsProblem,
    // The path alone read as a file that is there: name the defaults when it is not.
    `machine-wide settings (${existsSync(settingsFile) ? settingsFile : `defaults: no ${settingsFile}`}, SANDCASTLE_MAX_*)`,
    `${settingsProblem} ` +
      (settingsName
        ? `Unset it (\`unset ${settingsName}\`) or set it to a whole number of 1 or more.`
        : settingsProblem?.startsWith('"idleMark"')
          ? `Set it to \`false\` to turn the Claude Code mod's idle mark off, or delete the line to show it.`
          : settingsProblem?.startsWith('"updateCheck"')
          ? `Set it to \`false\` to stop doctor and the idle mark looking up the kit's newest release on its remote, or delete the line to keep the lookup on.`
          : settingsProblem?.startsWith('"keepWarm"')
          ? `Set it to \`false\` to stop the session keeping its prompt cache warm during a run, or delete the line to keep it on.`
          : settingsProblem?.startsWith('"attribution"')
          ? `Set it to \`false\` to drop Claude Code's Co-Authored-By trailers and PR footer from sandbox agents' work, or delete the line to keep them.`
          : settingsProblem?.startsWith('"herdr')
          ? `Set it to \`{"clickHint": "auto"}\` (or "ctrl" or "cmd"), or delete it to sense the terminal.`
          : `Fix the file, or delete it to use the defaults: \`rm ${shellQuote(settingsFile)}\`.`),
  );

  const envFile = join(USER_CONFIG, ".env");
  const env = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  check(existsSync(envFile), `credentials file ${envFile}`, `\`${setup}\` (or see docs/INSTALL.md to write it by hand)`);
  privateFile(envFile);
  // A run refuses empty values, so catch them here rather than hours later.
  const empty = Object.entries(env).filter(([, v]) => !v).map(([k]) => k);
  if (empty.length) check(false, "no empty keys in the credentials file", `Delete the empty line(s) for ${empty.join(", ")} from ${envFile}, or run \`${setup}\`, which drops them whenever it writes the file.`);
  check(!!(env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY), "Claude credential set (CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY)", `\`${setup}\` (or run \`claude setup-token\` and put the token in ${envFile} as CLAUDE_CODE_OAUTH_TOKEN=...)`);
  // Never silent: an API key bills API credits, beside an OAuth token too (Claude Code spends it first),
  // from either file - the project's as well as this one, merged key by key as a run merges them.
  const spend = apiKeySpend([envFile, ...(isProjectRoot(repoRoot) ? [join(repoRoot, ".sandcastle/.env")] : [])]);
  if (spend) console.log(red(doctorApiKeyLine(spend)));
  // A missing token and a classic one are different problems; "is a fine-grained token" said the second for both.
  check(!!env.GH_TOKEN?.startsWith("github_pat_"), (env.GH_TOKEN ? "GH_TOKEN is a fine-grained token (github_pat_), not a classic one" : "GH_TOKEN set (a fine-grained token, github_pat_)") + (needsGh ? "" : " (not needed: this project keeps tickets in files)"), `\`${setup}\` (or create one at https://github.com/settings/personal-access-tokens/new - only the repos you run, Issues read/write, Metadata read - and put it in ${envFile} as GH_TOKEN=...)`, !needsGh);
  if (verify) {
    // The project's file overrides the shared one key by key, as credentials() in sandbox.ts does.
    const inProject = isProjectRoot(repoRoot);
    const files = [envFile, ...(inProject ? [join(repoRoot, ".sandcastle/.env")] : [])];
    const source = (key: string) => {
      let found: { value: string; file: string } | undefined;
      for (const file of files) {
        const value = existsSync(file) ? parseEnv(readFileSync(file, "utf8"))[key] : undefined;
        if (value) found = { value, file };
      }
      return found;
    };
    // The guard's own credential, which may not be a file's: it prefers the host's Claude Code login.
    const guardCredential = usageToken({ CLAUDE_CODE_OAUTH_TOKEN: source("CLAUDE_CODE_OAUTH_TOKEN")?.value, ANTHROPIC_API_KEY: source("ANTHROPIC_API_KEY")?.value });
    console.log("\ncredentials (live)");
    // The OAuth token's answer, kept for the guard's line: the usage endpoint is rate-limited, and a
    // second ask for the same token can draw a 429 that reads as a problem.
    let oauthStatus: number | undefined;
    for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "GH_TOKEN"]) {
      const found = source(key);
      if (!found) continue;
      const print = fingerprint(key, found.value, found.file, statSync(found.file).mtimeMs);
      const gh = key === "GH_TOKEN" ? await probeGithubToken(found.value) : undefined;
      const status = key === "GH_TOKEN" ? gh?.status : key === "ANTHROPIC_API_KEY" ? await probeApiKey(found.value) : await probeOAuth(found.value);
      if (key === "CLAUDE_CODE_OAUTH_TOKEN") oauthStatus = status;
      const seen = verdict(status);
      if (seen === "ok") console.log(`ok   ${print} - accepted${gh?.login ? ` (${gh.login})` : ""}`);
      // In a project: the sandboxes get this token, and a prompt-injected agent has it too.
      const repo = key === "GH_TOKEN" && seen === "ok" && inProject ? run("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], repoRoot) : undefined;
      if (repo) {
        // The run's start decides with the same verdict. Tickets in files are never read with the token, so
        // there the shared token may leave this repo out.
        const token = await tokenVerdict(found.value, repo, repoRoot);
        if (token.kind === "allow") console.log(`ok   GH_TOKEN cannot push to ${repo} (no Contents: write)`);
        else if (token.code === "repo-invisible") {
          const { label, fix } = repoInvisible(repo);
          check(false, label + (needsGh ? "" : " (not needed: this project keeps tickets in files)"), fix, !needsGh);
        }
        else if (token.code === "token-can-push") check(false, `GH_TOKEN cannot push to ${repo}`, `It has Contents: write there, so an agent misled by a ticket could push code, and \`sandcastle run\` refuses it. ${TOKEN_FIX}`);
        else console.log(`opt  GH_TOKEN push access to ${repo} - not checked (${token.detail})`);
      }
      else if (seen === "rejected") check(false, `${print} - rejected (HTTP ${status})`, `Make a new token and replace it in ${found.file}: \`${setup}\``);
      else console.log(`opt  ${print} - not checked (${status === undefined ? "no connection" : `HTTP ${status}`})`);
      // Apart from whether the token is accepted: any 403 from the usage endpoint means the guard cannot read this token's plan usage
      // - unless the guard reads with the Claude Code login instead, which the line after the loop reports.
      if (key === "CLAUDE_CODE_OAUTH_TOKEN" && status === 403 && guardCredential?.source === "CLAUDE_CODE_OAUTH_TOKEN") console.log("warn USAGE_CHECK=1 cannot work with this token: the usage endpoint answered HTTP 403, so the guard would be off for a run.");
    }
    // Only the source and the HTTP status are printed, never a character of a token.
    const usage = guardCredential;
    if (usage?.source === "api key") console.log("info usage guard (USAGE_CHECK=1) does not apply: the sandboxes spend ANTHROPIC_API_KEY (API credits, no plan), so there is no plan usage to read");
    else if (usage && "token" in usage) {
      const status = usage.source === "login" || oauthStatus === undefined ? await probeOAuth(usage.token) : oauthStatus;
      console.log(`${status !== undefined && status >= 200 && status < 300 ? "ok  " : "warn"} usage guard (USAGE_CHECK=1) would read plan usage with ${usage.source === "login" ? "the Claude Code login" : "CLAUDE_CODE_OAUTH_TOKEN"} - the usage endpoint answered ${status === undefined ? "nothing (no connection)" : `HTTP ${status}`} - ${usageWhose(usage.source)} - login looked up in ${loginLocation()}`);
    } else if (usage) console.log(`warn usage guard (USAGE_CHECK=1) would find the Claude Code login expired, so it would have no reading until Claude Code refreshes it (any use of Claude Code does) - login read from ${loginLocation()}`);
    else console.log("info usage guard (USAGE_CHECK=1) has no credential: the sandboxes spend no subscription token (CLAUDE_CODE_OAUTH_TOKEN is not set)");
    console.log();
  }
  check(!!run("sh", ["-c", "command -v codex"]), "Codex CLI (only for CROSS_REVIEW=1)", "`npm install -g @openai/codex && codex login`", true);
  // Info, and a warning on a fallback: never a FIX, since a run works with either. Resolved quietly,
  // as the fallback gets its own `warn` line here.
  const versions = await resolveVersions(project ?? {}, undefined, () => {}).catch((error: Error) => {
    console.log(`warn ${error.message}`);
    return undefined;
  });
  if (versions) {
    console.log(`info Sandbox images get Claude Code ${versions.claude} (${versions.channel}) and Codex ${versions.codex}`);
    const floorLine = toolsFloorLine(versions.claude);
    if (floorLine) console.log(`warn ${floorLine}`);
    if (versions.source !== "network") {
      console.log(`warn Could not reach the release channel; using ${versions.source === "cache" ? "the cached" : "the Dockerfile's default"} versions.\n       -> Fine while runs work. If preflight says a model needs a newer Claude Code, check the network and run \`sandcastle build\`, or pin one with \`claudeCode: "x.y.z"\` in ${CONFIG_PATH}.`);
    }
  }
  // A warn when the measured anonymous memory says the pool's limits need more than the VM has (the
  // owner's choice: never a FIX, a run still starts), and then in place of the pointer. From
  // `memory.peak` or the assumed figures it stays info: page cache inflates the one, the other is a
  // guess, and `size` is only the better number.
  const poolWarns = poolWarningsNow();
  for (const line of poolWarns) console.log(`warn ${line}`);
  const pointer = pointToSize && !poolWarns.length ? sizePointerNow() : undefined;
  if (pointer) console.log(`info ${pointer}`);
  for (const line of liveRunLines()) console.log(line);
  const host = terminalHost();
  const herdr1 = host.kind === "herdr1";
  if (host.kind === "core") {
    const hc = run("hc", ["--version"]);
    console.log(`ok   herdr-core${hc ? ` (${hc})` : ""}: opens the status view beside this terminal (terminal ${host.terminal.address})`);
    if (hc && olderThan(hc, HC_VERIFIED)) console.log(hcFloorLine(hc));
    // Nothing is broken: the app shows this terminal from another machine, so a run here opens the terminal view.
    if (remoteApp(host.terminal)) console.log("info Herdr app: shows this terminal from another machine - a run here opens the terminal status view; the app pane needs the run on the app's machine");
  } else {
    check(herdr1, "Herdr (optional: opens the status pane automatically)", "Without it, run `sandcastle status` in a second terminal.", true);
    // Installed but not this terminal's host: a run from here shows nothing in the Herdr app, which surprises.
    // `--version` only prints: it never starts a core.
    if (host.kind === "none" && run("hc", ["--version"])) console.log("info herdr-core is installed, but this terminal is not one of its own: start a run from a terminal in the Herdr app to see it there.");
  }
  // The Herdr TUI plugin is checked wherever Herdr TUI is installed, not only from one of its tabs: setup from a
  // herdr-core terminal or a plain terminal offers it too. Outside a Herdr TUI tab it is information, since nothing in
  // this terminal needs it. `herdr plugin list` reads Herdr's own files, so a stopped server answers too.
  if (!herdr1 && run("herdr", ["--version"])) {
    const plugin = pluginState();
    const state = plugin.linkedHere && plugin.block ? "linked from this checkout" : plugin.linkedFrom ? `linked from ${plugin.linkedFrom}` : "not linked (`sandcastle herdr configure --tui` links it; the Herdr app does not need it)";
    console.log(`info Herdr TUI plugin: ${state} - it serves Herdr TUI tabs, and this is ${host.kind === "core" ? "a herdr-core terminal" : "not a Herdr tab"}`);
  }
  if (herdr1) {
    const plugin = pluginState();
    check(
      plugin.linkedHere && plugin.block,
      "Herdr plugin and sidebar rows (optional: the status view and report over any tab, Ctrl-click logs, run progress in the sidebar)",
      plugin.linkedFrom && !plugin.linkedHere
        ? `Linked from another checkout (${plugin.linkedFrom}): \`sandcastle herdr configure --tui\` here links this one.`
        : "`sandcastle herdr configure --tui` (shows what it adds and asks first).",
      true,
    );
    if (plugin.linkedFrom) console.log(clickHintLine(resolveClickHint()));
  }

  // The Herdr app mod is a copy in the app's mods directory (the app does not reload a symlink), so doctor compares it
  // with this kit's herdr-app/. Nothing is said when the Herdr app is not installed.
  const appMod = appModLine();
  if (appMod) console.log(appMod);

  // A bare kit clone (no project config) is not a project; checking it would print a false FIX.
  if (isProjectRoot(repoRoot)) {
    console.log(`\nproject ${repoRoot}`);
    const otherKit = otherKitCheckoutNote(repoRoot);
    if (otherKit) console.log(otherKit);
    const hasConfig = existsSync(join(repoRoot, CONFIG_PATH));
    check(hasConfig, CONFIG_PATH, "`sandcastle init` (then fill in gates, setup and lean - see the kit's docs/setup.md)");
    // A warning, never a FIX: a pulled kit still runs, but a note may ask this project to act.
    if (hasConfig) for (const line of upgradeLines(repoRoot)) console.log(line);
    if (mountRefusal) check(false, `${CONFIG_PATH} mounts stay out of the run's own state`, `${(mountRefusal as MountRefused).message} Remove the entry or mount a directory elsewhere (a cache under the project is fine, the project root, .sandcastle/ and .git are not).`);
    if (project) {
      const t = project.tracker;
      check(!t.note, `tracker: ${t.kind} (${t.source === "config" ? "config.ts" : t.source === "docs/agents" ? "docs/agents/issue-tracker.md" : "default"}), queue "${project.label}"`, t.note ?? "", true);
      // A github tracker in a repository with no GitHub remote has nothing to read: say it here,
      // not as gh's "no git remotes found" from the first run.
      // Any remote passes: gh also knows GitHub Enterprise hosts.
      const remote = t.kind === "github" && !!run("git", ["-C", repoRoot, "remote"]);
      if (t.kind === "github") check(remote, "a git remote on GitHub (the github tracker reads its issues)", `\`git remote add origin <the repository's GitHub URL>\`, or keep tickets in files: \`tracker: "files"\` in ${CONFIG_PATH}`);
      if (t.kind === "github" && remote) {
        const q = queueLabel(repoRoot, project.label);
        const what = `queue label "${project.label}" exists on GitHub`;
        if (q.state === "not checked") console.log(`opt  queue label "${project.label}" on GitHub - not checked (gh could not list labels)`);
        else check(q.state === "ok", what, q.fix);
        // Advisory: the queue action creates one on first use, so a missing one is not a broken install.
        const m = mappedLabels(repoRoot);
        if (m.state === "missing") console.log(`opt  triage labels mapped in docs/agents/triage-labels.md but missing on GitHub: ${m.missing.join(", ")}\n       -> ${m.fix}`);
      }
    }
    if (project?.blockers?.linear?.length) {
      check(!!linearKey(), `LINEAR_API_KEY set (blockers.linear: ${project.blockers.linear.join(", ")})`, `Add LINEAR_API_KEY=<a Linear personal API key, read-only> to ${envFile}. It stays on the host; without it a Linear blocker counts as open.`);
    }
    const projectEnv = join(repoRoot, ".sandcastle/.env");
    privateFile(projectEnv);
    if (existsSync(projectEnv)) {
      const p = parseEnv(readFileSync(projectEnv, "utf8"));
      if (p.LINEAR_API_KEY) check(false, ".sandcastle/.env holds LINEAR_API_KEY", `Move the LINEAR_API_KEY line from ${projectEnv} to ${envFile}: Sandcastle would forward it into every sandbox.`);
      if (p.GH_TOKEN) check(p.GH_TOKEN.startsWith("github_pat_"), ".sandcastle/.env GH_TOKEN is fine-grained (it overrides the shared one)", `Replace it in ${projectEnv} with a fine-grained token, or delete its GH_TOKEN line to use the shared one.`);
    }
    // Advisory: a key the setup needs only for some installs (a private registry) may be harmless to withhold, and
    // the gates log names every withheld key anyway. A gate-only sandbox gets no credentials-file key `gateEnv` omits.
    const setupNeeds = project ? setupWithheldKeys(project) : [];
    if (setupNeeds.length) console.log(`warn \`setup\` names ${setupNeeds.join(", ")} from the credentials files, which gates and their setup no longer get\n       -> add ${setupNeeds.length > 1 ? "them" : "it"} to \`gateEnv\` in ${CONFIG_PATH} if the setup needs ${setupNeeds.length > 1 ? "them" : "it"}`);
    // A FIX: git finds no hooks in a sandbox with this value, and nothing else says so. Not for the exact absolute form of
    // a tracked hooks directory: every sandbox is given the relative path through its environment, so that is a warning.
    const outsideHooks = hooksPathOutside(repoRoot);
    if (outsideHooks) {
      const [what, fix] = hooksPathLines(outsideHooks, repoRoot);
      if (pinnedFor(repoRoot, outsideHooks)) console.log(`warn ${what}\n       ${fix}`);
      else check(false, what, fix.replace(/^-> /, ""));
    }
    // A warning, never a FIX: the rules are the project's own, and only a person can say which to move.
    const [askHead, ...askRest] = askRuleLines(repoRoot);
    if (askHead) console.log([`warn ${askHead}`, ...askRest].join("\n"));
    // A warning, never a FIX. Silent when Docker is down or the image is not built yet.
    const staleImage = (() => {
      try {
        const tag = baseImage().tag;
        const created = run("docker", ["image", "inspect", tag, "--format", "{{.Created}}"]);
        return created ? staleImageWarning(created, new Date(), tag) : undefined;
      } catch {
        return undefined;
      }
    })();
    if (staleImage) console.log(`warn ${staleImage}`);
    // A warning, never a FIX: a run still works, but its host merge checks (conflicts before landing, a resolution against git's own merge) cannot read objects only the remote has.
    if (isPartialClone(repoRoot)) console.log(`warn partial clone: ${PARTIAL_CLONE_GAP}.`);
    // Info, never a FIX. Silent when Docker is down.
    const cache = buildCacheLine();
    if (cache) console.log(`info ${cache}`);
    const ignored = run("git", ["-C", repoRoot, "check-ignore", "-q", ".sandcastle/logs/x"]) !== undefined;
    if (hasConfig) check(ignored, ".sandcastle/logs is gitignored", gitignoreFix(repoRoot));
    // The clone's own run settings: said where they come from, and a FIX when git would show the file as untracked (a run starts with it, but `git add -A` would commit it).
    if (hasConfig && existsSync(join(repoRoot, LOCAL_CONFIG_PATH))) {
      const keys = project?.localKeys ?? [];
      console.log(`info ${LOCAL_CONFIG_PATH} sets ${keys.length ? keys.join(", ") : "no keys"} over .sandcastle/config.ts`);
      const localIgnored = run("git", ["-C", repoRoot, "check-ignore", "-q", LOCAL_CONFIG_PATH]) !== undefined;
      const exclude = run("git", ["-C", repoRoot, "rev-parse", "--git-path", "info/exclude"]);
      const excludeFix = `\`echo ${LOCAL_CONFIG_PATH} >> ${shellQuote(resolve(repoRoot, exclude?.trim() || ".git/info/exclude"))}\``;
      const ignoreFile = join(repoRoot, ".sandcastle/.gitignore");
      const listed = existsSync(ignoreFile) && readFileSync(ignoreFile, "utf8").split("\n").includes("config.local.json");
      // A listed entry that ignores nothing is another rule's doing: `git check-ignore -v` names it.
      const fix = listed ? `\`git check-ignore -v ${LOCAL_CONFIG_PATH}\` names the rule that un-ignores it; or ignore it in the exclude file: ${excludeFix}` : `${gitignoreFix(repoRoot)}, or for a clone whose .sandcastle/.gitignore is not yours to change: ${excludeFix}`;
      check(localIgnored, `${LOCAL_CONFIG_PATH} is gitignored`, fix);
    }
    // Ignoring a file does not untrack it: a .env added before the ignore line (or with -f) is in
    // every clone and, once pushed, on the remote.
    const tracked = run("git", ["-C", repoRoot, "ls-files", "--error-unmatch", ".sandcastle/.env"]) !== undefined;
    if (tracked) {
      check(false, ".sandcastle/.env is committed", `\`git rm --cached .sandcastle/.env\` and commit, then rotate every token in it: its values stay in the git history, and on the remote if it was pushed.`);
    } else if (hasConfig && existsSync(join(repoRoot, ".sandcastle/.env"))) {
      check(run("git", ["-C", repoRoot, "check-ignore", "-q", ".sandcastle/.env"]) !== undefined, ".sandcastle/.env is gitignored", gitignoreFix(repoRoot));
    }
  } else {
    console.log("\n(not inside a project - run doctor again from one to check it too)");
  }

  console.log(bad ? `\n${bad} thing(s) to fix.` : "\nAll required checks pass.");
};
