// Host safety. Sandbox agents run unattended with permission prompts off, and
// Sandcastle bind-mounts the repo's whole `.git` into every container, so
// what a sandbox writes can reach the host in three ways. Each is closed here.

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import type { Project } from "./config.ts";
import { releaseLock, takeLock } from "./pool.ts";
import { DockerAnswerError, ownScratchWorktrees, reapOrphans, recordFork, recordScratchWorktree, removeSandboxContainer, removeScratchWorktrees, sh, stopSandboxContainer } from "./sandbox.ts";
import { containerStartTimeout, OperatorError } from "./errors.ts";
import { shq } from "./generated.ts";
import { lockWorktree, unlockWorktree } from "./worktree-lock.ts";
import { pruneWorktreeRecords, removeWorktree } from "./worktree-removal.ts";
import { expandTouches, parseTouches } from "./touches.ts";
import { pinnedHooksPath, REWRITE_NOTE, rewrittenHooksPath, trackedHooksPath as trackedHooksDir } from "./hooks-path.ts";
import { hostKey, matchRules, type PathRule } from "./host-path.ts";
import { ALLOW, guardFault, readerFailed, type ReasonCode, refuses, type Verdict } from "./verdict.ts";

// ---------------------------------------------------------------------------
// 1. Git hooks on the host. `git merge --no-verify` still runs post-merge, and
// Sandcastle's host-side `git worktree add` runs post-checkout - from the
// BRANCH's own hook files, so a branch that adds `.husky/post-merge` would run
// on the host when it lands. This process and every git it starts (Sandcastle's
// included) runs with hooks off. The container never sees this environment, so
// the repo's hooks still run on agent commits inside the sandbox.
// ---------------------------------------------------------------------------

// One more `GIT_CONFIG_*` pair for this process and every git it starts. Not added twice: each
// turn of an autonomy run calls this again, and the first value stays - a later turn reads a
// config that sandboxes have had their hands on.
const hostGitConfig = (key: string, value: string, force = false) => {
  const n = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  const held = Array.from({ length: n }, (_, i) => i).filter((i) => process.env[`GIT_CONFIG_KEY_${i}`]?.toLowerCase() === key.toLowerCase());
  if (force) for (const i of held) process.env[`GIT_CONFIG_VALUE_${i}`] = value;
  if (held.length) return;
  process.env[`GIT_CONFIG_KEY_${n}`] = key;
  process.env[`GIT_CONFIG_VALUE_${n}`] = value;
  process.env.GIT_CONFIG_COUNT = String(n + 1);
};

// A sandbox can also write `refs/replace/` in the shared `.git`, and host git that honours it reads a benign object in
// place of the real one: the holds judge one commit and the landing moves the base to another (#992). Off here, for
// this process and every git it starts, so Sandcastle's host `git worktree add` also checks out the real tree that
// the landing gates then test; `pinHostGitConfig` pins `core.useReplaceRefs=false` as well.
// From git 2.54 a hook can also be defined in config (`hook.<name>.command` and `.event`), which `core.hooksPath`
// does not reach: one in `.git/config` or `config.worktree` ran on the host's next commit, and a
// `reference-transaction` one on every ref the landing moves. git 2.55 added a switch per event, which a command-scope
// value holds whatever the files say, and which covers a name planted after the start; git 2.54 has only the switch
// per name, which `pinHostGitConfig` sets for every name defined at the start. The events are githooks(5)'s.
const HOOK_EVENTS = [
  "applypatch-msg", "pre-applypatch", "post-applypatch", "pre-commit", "pre-merge-commit", "prepare-commit-msg", "commit-msg",
  "post-commit", "pre-rebase", "post-checkout", "post-merge", "pre-push", "pre-receive", "update", "proc-receive", "post-receive",
  "post-update", "reference-transaction", "push-to-checkout", "pre-auto-gc", "post-rewrite", "sendemail-validate",
  "fsmonitor-watchman", "p4-changelist", "p4-prepare-changelist", "p4-post-changelist", "p4-pre-submit", "post-index-change",
];

export const disableHostGitHooks = () => {
  hostGitConfig("core.hooksPath", "/dev/null");
  for (const event of HOOK_EVENTS) hostGitConfig(`hook.${event}.enabled`, "false");
  process.env.GIT_NO_REPLACE_OBJECTS = "1";
};

// A landing merge on the host runs while sandboxes add and remove worktrees. Since git 2.29 the
// commands that used to start an auto gc start `git maintenance run --auto`, which only
// `maintenance.auto=false` stops before a process starts; from git 2.54 the default tasks of that
// process (geometric repack, worktree prune, ref pack, reflog expiry) do not read `gc.auto`, so
// they could run in the shared `.git` beside the sandboxes. `gc.auto=0` stays for an auto gc
// started directly.
export const disableHostGitGc = () => {
  // Whatever the caller's own environment says.
  hostGitConfig("gc.auto", "0", true);
  hostGitConfig("maintenance.auto", "false", true);
};

// Config keys that make the host's git run a program. A sandbox can write `.git/config` at any
// moment, and the `.git` check before each host write leaves a gap of milliseconds before the git
// call; command-scope config (`GIT_CONFIG_*`) wins over every config file, so a value pinned here
// is the one git uses whatever lands in the file. Signing is off: a host merge or commit would run
// `gpg.program`. Drivers and programs the config names at the start keep that value, so a planted
// replacement never runs. A driver named in `.gitattributes` with no config at the start is not
// pinned - an empty value breaks git's built-in drivers (`merge=union`) - and is left to the check.
const COMMAND_KEYS =
  "^(filter\\.[^.]+\\.(clean|smudge|process)|merge\\.[^.]+\\.driver|diff\\.[^.]+\\.(command|textconv)|diff\\.external" +
  "|core\\.(pager|editor|askpass|sshcommand)|gpg\\.(.+\\.)?program|sequence\\.editor)$";
const HOOK_COMMAND = /^hook\.(.+)\.command$/;

export const pinHostGitConfig = (root: string) => {
  hostGitConfig("core.fsmonitor", "false");
  hostGitConfig("core.useReplaceRefs", "false");
  hostGitConfig("commit.gpgSign", "false");
  hostGitConfig("tag.gpgSign", "false");
  let entries = "";
  try {
    entries = sh("git", ["config", "-z", "--get-regexp", `${COMMAND_KEYS}|${HOOK_COMMAND.source}`], root);
  } catch (error) {
    // Exit 1 alone means none of the keys is set. Any other failure (a config git cannot parse or open) read as
    // "none" would leave a planted program unpinned for the host's next git call.
    if ((error as { status?: number }).status !== 1) {
      throw new OperatorError(`NOT STARTED: git cannot read the config of ${root}, so the program-running keys in it cannot be pinned. Inspect \`git -C ${root} config --local --list\` before running any other git command there.`, { cause: error });
    }
  }
  for (const entry of entries.split("\0").filter(Boolean)) {
    const at = entry.indexOf("\n");
    if (at <= 0) continue;
    const key = entry.slice(0, at);
    const hook = HOOK_COMMAND.exec(key);
    // A config-defined hook is switched off by its name (git 2.54 has no switch per event), not pinned.
    if (hook) hostGitConfig(`hook.${hook[1]}.enabled`, "false");
    else hostGitConfig(key, entry.slice(at + 1));
  }
};

// ---------------------------------------------------------------------------
// 2. The shared `.git`. A container can rewrite `.git/config` (a
// `core.fsmonitor` command runs on the host's next `git status`), the files in
// `.git/info/`, plant a hook in `.git/hooks/` (it runs on the operator's next
// checkout or commit, long after the run's own hooks-off environment is gone),
// or move the base branch. Fingerprinted at start and checked before every
// sandbox opens, before every sandbox closes and before landing; any change stops the run before
// the host runs another git command in the repo. A sandbox's own worktree record
// is held to what git writes instead (below, `assertWorktreeRecords`).
// ---------------------------------------------------------------------------

// `files` maps each fingerprinted path to its content's hash, so a change can name the file.
// `base` is the base tip the run expects: the landing worker moves it with its own writes
// (landing.ts), so anything else that moves the base still stops the run. "" is a base ref that
// does not exist.
// `branches` is the tip of every `agent/issue-*` branch the run expects, and `flying` the ones whose
// pipeline runs now (the agent is committing): a branch in it may move, and only has to exist. The
// kit moves both with its own writes - `begin`, `settle` and `forget` in landing.ts - so a branch
// it deleted itself (a landed branch) is never "restored". Every pipeline and the landing worker
// check the same two objects, hence the sharing in `gitFingerprint`.
// `config` is `.git/config` as the list of its `key\nvalue` entries (null when git cannot read it as
// config), kept beside its hash so a change can be told apart by key: see `configChange`.
// `worktreeConfig` is the main worktree's `.git/config.worktree` the same way (no entries when absent).
// `files` also holds the shared `.git/modules/` (see `moduleFiles`), whose repositories a host git reaches through a gitlink.
// `modes` holds the executable bits of the regular files under `hooks/` and `modules/` (`executableBits`), by the same paths: a hook runs only while it is executable.
// `records` holds the person's own linked worktrees' records (`personRecords`) by name: `.` is the record itself, then each of the three files git reads there that exists.
export type Fingerprint = { files: Record<string, string>; modes: Record<string, string>; records: Record<string, Record<string, string>>; config: ConfigReading; worktreeConfig: ConfigReading; base: string; branches: Record<string, string>; flying: Set<string> };

type ConfigReading = { path: string; entries: string[] | null };

const AGENT_BRANCH = /^agent\/issue-/;

/**
 * The shared `.git/modules/`: each submodule's git directory, which a host `git status` that recurses into a gitlink reads
 * the config and attributes of. Sandcastle never initialises a submodule, so the directory is absent in the ordinary run,
 * and a sandbox that makes one is a difference from the run's start. Every file and directory under it, keyed by path,
 * except what git reads as data and a host's own use of a submodule rewrites (`objects/`, `refs/`, `logs/`, `index`,
 * `packed-refs`, `HEAD`, `FETCH_HEAD`, `ORIG_HEAD`): a symlink is its target, a directory a marker, a file its hash.
 */
const MODULE_DATA = new Set(["objects", "refs", "logs", "index", "packed-refs", "HEAD", "FETCH_HEAD", "ORIG_HEAD"]);
const moduleFiles = (modules: string, hashOf: (f: string) => string, modes?: Record<string, string>) => treeFiles(modules, hashOf, MODULE_DATA, modes);

/**
 * A regular file's executable bits as octal digits (only the x bits: `755` is `"111"`, `644` is `"0"`), the field
 * kept beside its content hash: git runs a hook only when it is executable, so `chmod +x` on a disabled hook with the same
 * content changes nothing the hash sees. A separate field, so the hash's form (and every record that holds it) stays as it was.
 */
const executableBits = (info: { mode: number }) => (info.mode & 0o111).toString(8);

/**
 * What a path in the shared `.git` holds, for a fingerprint, without ever reading what is not a regular file: a FIFO a
 * sandbox planted would block the read, and with it the whole run (the read is synchronous), and a directory throws.
 * A regular file is its content's hash (as before); a missing one the hash of nothing; a link its target; anything else
 * its kind. Opened without following a link and without blocking, and checked again once open, so an entry swapped
 * between the lstat and the open is never read either.
 */
export const entryHash = (f: string): string => {
  const at = lstatSync(f, { throwIfNoEntry: false });
  if (!at) return createHash("sha256").update("").digest("hex");
  if (at.isSymbolicLink()) return `link ${readlinkSync(f)}`;
  if (at.isDirectory()) return "directory";
  if (!at.isFile()) return `special ${at.isFIFO() ? "fifo" : at.isSocket() ? "socket" : "device"}`;
  let fd: number;
  try {
    fd = openSync(f, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    return `unreadable ${(error as NodeJS.ErrnoException).code ?? "error"}`;
  }
  try {
    if (!fstatSync(fd).isFile()) return "special";
    return createHash("sha256").update(readFileSync(fd)).digest("hex");
  } finally {
    closeSync(fd);
  }
};

/**
 * Every file and directory under `top`, keyed by path, as `moduleFiles` keeps them; `data` names what a git directory's own data is (none: everything).
 * `modes`, when given, receives each regular file's `executableBits` by the same path.
 */
const treeFiles = (top: string, hashOf: (f: string) => string, data: ReadonlySet<string> = new Set(), modes?: Record<string, string>): Record<string, string> => {
  const found: Record<string, string> = {};
  const at = lstatSync(top, { throwIfNoEntry: false });
  if (!at) return found;
  // `container`: a directory of modules, whose entries are module names (a module may be named `objects`), not a git
  // directory's own, whose data names are left out.
  const visit = (dir: string, container: boolean) => {
    found[dir] = "directory";
    for (const name of readdirSync(dir).sort()) {
      if (!container && data.has(name)) continue;
      const path = join(dir, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) found[path] = `link ${readlinkSync(path)}`;
      else if (info.isDirectory()) visit(path, !container && name === "modules");
      else {
        found[path] = hashOf(path);
        if (modes && info.isFile()) modes[path] = executableBits(info);
      }
    }
  };
  if (at.isDirectory()) visit(top, true);
  else {
    found[top] = at.isSymbolicLink() ? `link ${readlinkSync(top)}` : hashOf(top);
    if (modes && at.isFile()) modes[top] = executableBits(at);
  }
  return found;
};

/**
 * The hooks directory as a tree (`treeFiles`), with an empty one read as absent: Sandcastle (0.13 on) creates
 * `<common>/hooks` on the host at every sandbox start, to mount it read-only, and in a repository that had none the
 * new empty directory would otherwise stop the run at its first sandbox. An empty directory runs nothing; a file or a
 * directory under it is still an entry.
 */
const hooksTree = (dir: string, hashOf: (f: string) => string, modes?: Record<string, string>): Record<string, string> => {
  const top = join(dir, "hooks");
  const found = treeFiles(top, hashOf, undefined, modes);
  return Object.keys(found).length === 1 && found[top] === "directory" ? {} : found;
};

const commonDir = (root: string) => sh("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], root);

/** A ref's tip, or "" when it does not exist: a deleted ref is something to report, not a raw git error. */
export const tipOf = (root: string, ref: string) => {
  try {
    return sh("git", ["rev-parse", "--verify", "-q", ref], root);
  } catch {
    return "";
  }
};

const agentBranches = (root: string): Record<string, string> => {
  const found: Record<string, string> = {};
  for (const line of sh("git", ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads/agent/"], root).split("\n")) {
    const at = line.indexOf(" ");
    const name = line.slice(at + 1).replace(/^refs\/heads\//, "");
    if (at > 0 && AGENT_BRANCH.test(name)) found[name] = line.slice(0, at);
  }
  return found;
};

/**
 * Every `refs/replace/*` ref, keyed by the path its loose file would have (so a stop names it as it names a file), its
 * value the object it stands in with. A replace ref makes git read another object wherever it meets the one named, so
 * a sandbox could hide what a branch changes. Read through `for-each-ref`, not the directory: a packed ref has no file.
 */
const replaceRefs = (root: string, dir: string): Record<string, string> => {
  const found: Record<string, string> = {};
  guardFault("fingerprint");
  for (const line of sh("git", ["for-each-ref", "--format=%(objectname) %(refname)", "refs/replace/"], root).split("\n")) {
    const at = line.indexOf(" ");
    if (at > 0) found[join(dir, line.slice(at + 1))] = `replace ${line.slice(0, at)}`;
  }
  return found;
};

/**
 * The line a run's start prints when the shared `.git` already holds replace refs: they are the operator's own (one a
 * sandbox makes mid-run stops the run), and the kit reads with substitution off, so they sway no decision - but the
 * operator's own `git log` still honours them, and may show a branch other than the one that lands.
 */
export const replaceRefsWarning = (fingerprint: Fingerprint): string | undefined => {
  const count = Object.values(fingerprint.files).filter((v) => v.startsWith("replace ")).length;
  if (!count) return undefined;
  return `Note: the repository holds ${count} replace ref${count === 1 ? "" : "s"} (\`git for-each-ref refs/replace/\`). The kit reads branches with them off, so they cannot change what it lands; your own \`git log\` and \`git diff\` still honour them, so read a branch with \`git --no-replace-objects\` to see what lands. One added or changed mid-run stops the run.`;
};

/**
 * With `share` (the run's own fingerprint), the branches and the in-flight set are that one's, not a
 * fresh reading: a check that a landing makes while pipelines run must not take an agent's commits,
 * or a pipeline that ended meanwhile, for a branch that moved.
 */
export const gitFingerprint = (project: Project, share?: Pick<Fingerprint, "branches" | "flying">): Fingerprint => {
  assertCommondir(project);
  const dir = commonDir(project.root);
  const inside = (sub: string) => (existsSync(join(dir, sub)) ? readdirSync(join(dir, sub)).map((f) => join(dir, sub, f)) : []);
  // HEAD too: a sandbox that repoints it makes the host's landing merge commit on another branch,
  // while the base - and so the check - stays where it was.
  // Not info/refs: `git repack` rewrites it (an auto gc in a sandbox's commit does), it is only an
  // index for the dumb HTTP transport and runs nothing - fingerprinted, it read as tampering.
  // Not info/exclude either: ignore patterns only, nothing runs from it, and the kit never writes it,
  // but the host's own tools do (Claude Code adds its runtime block to it while a session in the
  // checkout schedules a wake-up) - fingerprinted, a person watching the run stopped it. Still watched:
  // info/attributes (maps paths to filter, merge and diff drivers), grafts, sparse-checkout, any new file.
  const unwatched = new Set([join(dir, "info", "refs"), join(dir, "info", "exclude")]);
  const info = inside("info").filter((f) => !unwatched.has(f));
  // config.worktree: the main worktree's config, which git reads on top of `config` once
  // `extensions.worktreeConfig` is on (a sandbox can turn that on in `config`, itself watched, but a file
  // already there waits for it). Listed only while it holds something (`configWorktreeAt`), so one with content
  // differs from its absence, which an empty file's hash would not.
  const worktreeConfigPath = join(dir, "config.worktree");
  // shallow and objects/info/alternates change which objects the host's git reads: a sandbox's history cut short, or
  // objects taken from a directory of its choosing. Absent reads as the hash of nothing, so a new one is a difference.
  const paths = [join(dir, "config"), join(dir, "HEAD"), ...info, ...(configWorktreeAt(worktreeConfigPath) ? [worktreeConfigPath] : []), join(dir, "shallow"), join(dir, "objects", "info", "alternates")];
  const files: Record<string, string> = {};
  const modes: Record<string, string> = {};
  const hashOf = entryHash;
  for (const f of paths) files[f] = hashOf(f);
  Object.assign(files, replaceRefs(project.root, dir));
  // The hooks as a tree, as the start record reads them: a directory under hooks/ (a sandbox's, or a hook manager's
  // `pre-commit.d/`) is an entry of its own and its files are watched, where reading it as a file threw.
  Object.assign(files, hooksTree(dir, hashOf, modes));
  Object.assign(files, moduleFiles(join(dir, "modules"), hashOf, modes));
  // The entries are read between two hashes of the file: one a sandbox rewrote meanwhile would
  // otherwise leave the entries newer than the hash, and the change would never be compared.
  const readEntries = (path: string): ConfigReading => {
    if (!(path in files)) return { path, entries: [] };
    let entries: string[] | null = null;
    for (let attempt = 0; attempt < 3 && !entries; attempt++) {
      try {
        const listed = sh("git", ["config", "--file", path, "-z", "--list"], project.root).split("\0").filter(Boolean);
        const again = hashOf(path);
        if (again === files[path]) entries = listed;
        else files[path] = again;
      } catch {
        break;
      }
    }
    return { path, entries };
  };
  const config = readEntries(join(dir, "config"));
  const worktreeConfig = readEntries(worktreeConfigPath);
  return {
    files,
    modes,
    records: personRecords(project, dir),
    config,
    worktreeConfig,
    base: tipOf(project.root, `refs/heads/${project.baseBranch}`),
    branches: share?.branches ?? agentBranches(project.root),
    flying: share?.flying ?? new Set(),
  };
};

// The files of a linked worktree's record that decide which config git reads there.
const RECORD_FILES = ["commondir", "config.worktree", "gitdir"];

// Whether a `config.worktree` is there for git to read. Sandcastle (0.14.1 on) creates an empty one in the common
// directory and in every worktree record at each sandbox open, to mount it read-only, so an empty regular file sets
// nothing and reads as absent: one that holds a key, or is anything but a regular file, still differs from none.
const configWorktreeAt = (path: string) => {
  const at = lstatSync(path, { throwIfNoEntry: false });
  return !!at && !(at.isFile() && at.size === 0);
};

// Why the main checkout's `.git/commondir` is not one git follows to the repository itself, in a few words, or undefined.
// Git reads that file in any git directory, so one that names another directory points the host's git at that directory's
// config and hooks. Absent and a regular file holding `.` or `./` read alike: Sandcastle creates one at each sandbox open
// (`.` from 0.14.2, `./` from 0.16.0, which also rewrites a `.` it finds), so reading it as a change would stop every run
// at its second open (the lesson of `config.worktree`). Told by `lstat` only, never opened unless a regular file: a
// blocking read of a FIFO would hang the run, and `sh` has no timeout.
const commondirState = (path: string): string | undefined => {
  const at = lstatSync(path, { throwIfNoEntry: false });
  if (!at) return undefined;
  if (at.isFile()) {
    // Git strips its line end, as `personRecords` does.
    let text: string;
    try {
      text = readFileSync(path, "utf8").replace(/[\r\n]+$/, "");
    } catch {
      return "cannot be read";
    }
    return text === "." || text === "./" ? undefined : `names ${JSON.stringify(text.length > 80 ? text.slice(0, 80) : text)}`;
  }
  if (at.isSymbolicLink()) return "is a symlink";
  if (at.isDirectory()) return "is a directory";
  const kind = at.isFIFO() ? "FIFO" : at.isSocket() ? "socket" : at.isCharacterDevice() ? "character device" : at.isBlockDevice() ? "block device" : "special file";
  return `is a ${kind}`;
};

/**
 * Stops on a main checkout's `.git/commondir` that is anything but absent, `.` or `./`, before any git call (git fails on a bad
 * one and hangs on a FIFO). With `when` (mid-run) it is a `GuardStop`; without, an `OperatorError`, so nothing starts on a
 * redirected repository. A project root that is a linked worktree has a `.git` file, not a directory: its own record,
 * `commondir` included, is already watched by `personRecords`, since it is not a kit record.
 */
export const assertCommondir = (project: Project, when?: string) => {
  const dotGit = join(project.root, ".git");
  if (!lstatSync(dotGit, { throwIfNoEntry: false })?.isDirectory()) return;
  const words = commondirState(join(dotGit, "commondir"));
  if (words === undefined) return;
  const restore = "Once nothing runs, `printf ./ > .git/commondir` (or removing the file) puts it right; inspect where it points before running any git command there.";
  const said = `.git/commondir changed while sandboxes ran: it ${words}, which points git at another repository's config and hooks.`;
  if (when === undefined) {
    throw new OperatorError(`.git/commondir ${words}, which points git at another repository's config and hooks, so nothing starts. ${restore}`);
  }
  throw new GuardStop(`STOPPED ${when}: ${said} ${restore}`, { what: ".git/commondir changed while sandboxes ran" });
};

/**
 * Whether the record `name` is one the kit made for a sandbox: a kit name whose `gitdir` sits under the project's
 * `.sandcastle/worktrees/`. Those keep their own checks (`rewrittenWorktrees`, `assertWorktreeRecords`).
 */
const kitRecord = (project: Project, records: string, name: string): boolean => {
  if (!/^(agent-issue-|sandcastle-)/.test(name) || !lstatSync(join(records, name), { throwIfNoEntry: false })?.isDirectory()) return false;
  try {
    const at = resolve(join(records, name), readFileSync(join(records, name, "gitdir"), "utf8").trim());
    return [...new Set([project.root, realpathSync(project.root)])].some((r) => at.startsWith(join(r, ".sandcastle", "worktrees") + sep));
  } catch {
    return false;
  }
};

/**
 * The records of worktrees a person made by hand beside a run (`git worktree add` for a pull request's branch, say), by
 * name: `.` is the record itself (a directory, else its kind), then the content of each of `commondir`,
 * `config.worktree` (`configWorktreeAt`) and `gitdir` that exists. A file that is absent has no key, so creating one differs from its absence.
 * A sandbox that changes one makes the person's next git command in that worktree read config no check has seen.
 */
const personRecords = (project: Project, common: string): Fingerprint["records"] => {
  const records = join(common, "worktrees");
  const found: Fingerprint["records"] = {};
  if (!lstatSync(records, { throwIfNoEntry: false })?.isDirectory()) return found;
  for (const name of readdirSync(records).sort()) {
    // A plain file is no record, and git reads none (Finder leaves a `.DS_Store`).
    if (lstatSync(join(records, name), { throwIfNoEntry: false })?.isFile()) continue;
    const files = personRecord(project, records, name);
    if (files) found[name] = files;
  }
  return found;
};

/** One record of `personRecords`, or none when it is a kit sandbox's. */
const personRecord = (project: Project, records: string, name: string): Record<string, string> | undefined => {
  if (kitRecord(project, records, name)) return undefined;
  const record = join(records, name);
  const files: Record<string, string> = { ".": entryHash(record) };
  for (const file of RECORD_FILES) {
    const path = join(record, file);
    if (file === "config.worktree" ? configWorktreeAt(path) : lstatSync(path, { throwIfNoEntry: false })) files[file] = entryHash(path);
  }
  return files;
};

/**
 * What a person's worktree records differ by since `before`, as the stop names them. A record present at the start whose
 * `commondir`, `gitdir` or `config.worktree` differs (present or absent, or content) is named; one that is gone passes
 * (`git worktree remove`); one added since passes only as `git worktree add` writes it: `commondir` is `../..` and
 * there is no `config.worktree`, and `now` then holds it as it passed.
 */
const recordChanges = (project: Project, before: Fingerprint["records"], now: Fingerprint["records"]): string[] => {
  const records = join(realpathSync(commonDir(project.root)), "worktrees");
  const named: string[] = [];
  for (const [name, files] of Object.entries(now)) {
    const shown = (file: string) => `worktrees/${clean(name)}${file === "." ? "" : `/${file}`}`;
    const was = before[name];
    if (was) {
      for (const file of [".", ...RECORD_FILES]) {
        if (was[file] !== files[file]) named.push(`${shown(file)} ${!(file in was) ? "added" : !(file in files) ? "removed" : "changed"}`);
      }
      continue;
    }
    // git writes the record's files a moment after its directory exists: one added just now is read again before it is blamed.
    let problem: string | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      const record = join(records, name);
      const commondir = join(record, "commondir");
      problem = undefined;
      try {
        const text = lstatSync(commondir, { throwIfNoEntry: false })?.isFile() ? readFileSync(commondir, "utf8").replace(/[\r\n]+$/, "") : undefined;
        if (!lstatSync(record).isDirectory()) problem = `${shown(".")} is not a directory`;
        else if (text !== "../..") problem = `${shown("commondir")} is ${text === undefined ? "missing" : "not ../.."}, which git writes`;
        else if (configWorktreeAt(join(record, "config.worktree"))) problem = `${shown("config.worktree")} added`;
      } catch {
        problem = `${shown(".")} cannot be read`;
      }
      if (!problem) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    if (problem) {
      named.push(problem);
      continue;
    }
    // What passed is what is expected from here on: the reading `now` took may predate the files git wrote since, and
    // would name them as added at the next check. A kit sandbox's record whose `gitdir` was not written yet then was one.
    const passed = personRecord(project, records, name);
    if (passed) now[name] = passed;
    else delete now[name];
  }
  return named;
};

/** The paths whose content hash or executable bits differ; `modeOnly` of them differ by the bits alone. */
const changedFiles = (before: Fingerprint["files"], now: Fingerprint["files"], beforeModes: Fingerprint["modes"], nowModes: Fingerprint["modes"]) =>
  [...new Set([...Object.keys(before), ...Object.keys(now)])].filter((f) => before[f] !== now[f] || beforeModes[f] !== nowModes[f]).sort();

// What a change to `.git/config` is, told by key. A person's own work in another worktree of the
// repo (`git worktree add` from a remote branch, `git push -u`, `git branch -u`, `gh pr create`)
// gives a branch an upstream: `branch.<name>.remote` and `.merge`, which run no program. That alone,
// for a branch that is neither the base nor a ticket's, is benign. `rebase` and `pushRemote` are not
// listed (conservative, as the ticket decided), and neither is any other key: it stops the run.
// The values are held too: a remote is a plain name or `.` (a value with `:` or `/` is a URL or a
// path, and `ext::` runs a program), a merge is a ref. A key's values are compared as a list, in order.
const UPSTREAM_KEY = /^branch\.(.+)\.(remote|merge)$/;
const PLAIN_REMOTE = /^[A-Za-z0-9._-]+$/;

// Keys, beyond `COMMAND_KEYS` and `alias.*`, that run a program on a person's own later git command: a config-defined
// hook (git 2.54+; the host's git runs none, `disableHostGitHooks`), a pager per
// command, the difftool and mergetool commands, a submodule's `update = !cmd`, the interactive diff filter, the
// key command of ssh signing, the command a fetch reads for alternate refs, and git-lfs's keys (a custom transfer
// agent, among others). Held by the start record (`PROGRAM_KEYS`) and shown without values.
const MORE_PROGRAM_KEYS =
  "hook\\..+|pager\\..+|difftool\\..+\\.cmd|mergetool\\..+\\.cmd|submodule\\..+\\.update|interactive\\.difffilter|gpg\\.ssh\\.defaultkeycommand|core\\.alternaterefscommand|lfs\\..+";

// Keys whose values are not shown: they run a program or load more config, and the value is the
// sandbox's to choose. The others show old and new (a URL's credentials hidden).
const COMMAND_KEY = new RegExp(`${COMMAND_KEYS}|^(core\\.(fsmonitor|hookspath)|include\\.path|includeif\\..+\\.path|alias\\..+|gc\\.recentobjectshook|${MORE_PROGRAM_KEYS})$`, "i");

// Keys whose values are not shown because they carry credentials: an `extraHeader` (an Authorization
// header), a credential helper's settings, and any key named for a password, token, secret or cookie
// (`sendemail.smtpPass`, a tool's `oauthtoken`). A key's name can carry a token too
// (`url.https://<token>@host/.insteadOf`), which `hidden` hides.
const SECRET_KEY = /^(http\.(.+\.)?extraheader|credential\..+)$|pass|token|secret|cookie/i;

// A URL's user and password, wherever it sits (a value, a key name), with or without a scheme
// (`url.<token>@host:.insteadOf`), and a token in a query string.
const hidden = (t: string) =>
  clean(t)
    .replace(/\/\/[^/@\s]*@/g, "//***@")
    .replace(/(^|[\s.])[^\s/@.:]+(:[^\s/@]*)?@/g, "$1***@")
    .replace(/([?&](?:access_token|token|auth|key|password|secret)=)[^&\s]+/gi, "$1***");

const shown = (value: string | null) => {
  if (value === null) return "(no value)";
  const text = hidden(value);
  return JSON.stringify(text.length > 100 ? `${text.slice(0, 100)}...` : text);
};

// What a key's change is when it looks like a person's own tooling, for the start baseline: told by key, value
// and the keys the config held before, and the kind of change in words (`undefined`: not that kind).
type OwnKey = (key: string, old: (string | null)[], next: (string | null)[], was: Map<string, (string | null)[]>) => string | undefined;

const configChange = (project: Project, before: Fingerprint["config"]["entries"], now: Fingerprint["config"]["entries"], own?: OwnKey) => {
  if (!before || !now) return { benign: [] as string[], words: ["it cannot be read as git config"], took: [] as string[], ownOnly: false, rewrite: undefined as { from: string; to: string } | undefined };
  // A key with no value (`[core] bare`, true) is not one with an empty value (`bare =`, false).
  const values = (entries: string[]) => {
    const by = new Map<string, (string | null)[]>();
    for (const e of entries) {
      const at = e.indexOf("\n");
      const key = at < 0 ? e : e.slice(0, at);
      by.set(key, [...(by.get(key) ?? []), at < 0 ? null : e.slice(at + 1)]);
    }
    return by;
  };
  const was = values(before);
  const is = values(now);
  const benign: string[] = [];
  const words: string[] = [];
  const took: string[] = [];
  let allBenign = true;
  let ownOnly = true;
  let differing = 0;
  let rewrite: { from: string; to: string } | undefined;
  for (const key of [...new Set([...was.keys(), ...is.keys()])].sort()) {
    const old = was.get(key) ?? [];
    const next = is.get(key) ?? [];
    if (old.length === next.length && old.every((v, i) => v === next[i])) continue;
    differing++;
    const upstream = UPSTREAM_KEY.exec(key);
    const valid = next.every((v) => v !== null && (upstream?.[2] === "remote" ? PLAIN_REMOTE.test(v) : /^refs\/\S+$/.test(v)));
    if (upstream && upstream[1] !== project.baseBranch && !AGENT_BRANCH.test(upstream[1]) && valid) benign.push(key);
    else allBenign = false;
    const name = hidden(key);
    const kind = own?.(key, old, next, was);
    if (!kind) ownOnly = false;
    // A hooks path that is the person's own shows its value: it is a path of the repo, not a program.
    let word: string;
    // A tracked hooks path turned into its own absolute form names no new program, so both values and the way back are
    // shown: a bare "changed" sent a person hunting the writer for ten tool calls. Anything else keeps its value hidden.
    const back = /^core\.hookspath$/i.test(key) && old.length === 1 && next.length === 1 ? rewrittenHooksPath(project.root, old[0]!, next[0]!) : undefined;
    if (back) rewrite = { from: back, to: next[0]! };
    if (back) word = `${name}: ${JSON.stringify(back)} -> ${JSON.stringify(next[0])}, its absolute form. ${REWRITE_NOTE} Restore it with \`git config core.hooksPath ${back}\``;
    else if (!kind && (COMMAND_KEY.test(key) || SECRET_KEY.test(key))) word = `${name} ${!old.length ? "added" : !next.length ? "removed" : "changed"}`;
    else if (!old.length) word = `${name} added: ${next.map(shown).join(", ")}`;
    else if (!next.length) word = `${name} removed (was ${old.map(shown).join(", ")})`;
    else word = `${name}: ${old.map(shown).join(", ")} -> ${next.map(shown).join(", ")}`;
    if (kind) took.push(`${word} - ${kind}`);
    words.push(kind ? `${word} (looks like your own tooling: ${kind})` : word);
  }
  // Only when it is the one key that differs: a second changed key beside it is judged as it always was.
  return { benign: allBenign ? benign : [], words, took, ownOnly, rewrite: differing === 1 ? rewrite : undefined };
};

// ---------------------------------------------------------------------------
// The start baseline. The pins and the fingerprint both take the shared `.git` as they find it when a
// run starts, so whatever a sandbox wrote there in a run that was killed before any check (Ctrl-C at the
// wrong moment, a crash, a machine asleep) would be that run's baseline and never reported. What makes
// git run a program or reach the network - those keys of `.git/config` and of the main worktree's
// `.git/config.worktree`, `info/attributes`, which maps paths to drivers, the hooks, which the kit's git
// ignores but the operator's next commit runs, and `modules/`, whose configs a git that looks into a
// submodule reads - is therefore recorded when a run starts and again when it ends cleanly, in the
// project's gitignored `.sandcastle/.run/`, and compared before anything is pinned: a difference from the
// previous run's record is a refusal, until a person says it is theirs.
// ---------------------------------------------------------------------------

// Every key that runs a program, loads more config or decides where and how git connects. All of
// `filter.*` (its `required` decides whether a failing filter stops git), every key `pinHostGitConfig`
// pins (a value planted in a killed run would be pinned as the run's own, not refused), the other drivers
// and commands, every `include` key; what a host `git fetch` reads (a person's own next one; Sandcastle's
// reuse of a kept worktree fetched too, before the kit's patch): a remote's URLs, programs and proxy, URL
// rewrites, credentials, the protocols allowed, the proxies and the CAs an HTTPS fetch trusts, the cookie file it reads and
// writes; the command a gc asks which objects to keep; the signature
// checks, which run `gpg.program`; and every
// `extensions.*`; and what runs on a person's own later command (`alias.*`, which a repo-local alias overrides the
// user's with, and `MORE_PROGRAM_KEYS`). Not `branch.*` nor `remote.*.fetch`: a person's own work in another worktree changes
// them, and they run nothing.
const PROGRAM_KEYS = new RegExp(
  `${COMMAND_KEYS}|^(filter\\..+|merge\\..+\\.driver|diff\\..+\\.(textconv|command)|core\\.(fsmonitor|hookspath|sshcommand|gitproxy)|include.*` +
    "|remote\\..+\\.(url|pushurl|uploadpack|receivepack|proxy)|url\\..+\\.(insteadof|pushinsteadof)|credential\\..+|protocol\\..+" +
    `|http\\.(.+\\.)?(proxy|sslcainfo|sslcapath|cookiefile|savecookies)|gc\\.recentobjectshook|merge\\.verifysignatures|log\\.showsignature|extensions\\..+|alias\\..+|${MORE_PROGRAM_KEYS})$`,
  "i",
);

// `entries` and `worktreeEntries`: those keys of `.git/config` and of `.git/config.worktree` (none when it
// is absent), `key\nvalue`, sorted. `attributes`: the hash of `info/attributes` ("" when absent). `files`:
// every file and directory under `hooks/` and `modules/` (`treeFiles`), by its path in the `.git` directory. `modes`: the
// executable bits of the regular files among them (`executableBits`), by the same path.
type ProgramState = { entries: string[]; worktreeEntries: string[]; attributes: string; files: Record<string, string>; modes: Record<string, string> };
type BaselineRecord = ProgramState & { clean: boolean };

// The record's version, written beside it. A record of an earlier version (or none) compared with today's state would name
// every key the version added to the list as added, so the start takes the state again once instead (`readBaseline`).
// 2: the executable bits (`modes`), and the keys `MORE_PROGRAM_KEYS` and `alias.*` added to the list.
// 3: `hook.*`, config-defined hooks, added to `MORE_PROGRAM_KEYS`.
// 4: `gc.recentObjectsHook`, `http.cookieFile` and `http.saveCookies`. They are not in `LISTED_SINCE_V1`: after a run that
// did not end cleanly a start names one it finds, since hardly anyone sets them in a repository and an earlier record
// could not have held them.
const BASELINE_VERSION = 4;
const LISTED_SINCE_V1 = new RegExp(`^(alias\\..+|${MORE_PROGRAM_KEYS})$`, "i");

const baselineFile = (project: Project) => join(project.root, ".sandcastle", ".run", "git-config-baseline.json");

const programState = (project: Project): ProgramState => {
  const dir = commonDir(project.root);
  const entries = (path: string) => {
    if (!existsSync(path)) return [];
    try {
      // `--file`: only this file, not the user's or the system's, which a sandbox cannot write.
      const listed = sh("git", ["config", "--file", path, "-z", "--list"], project.root).split("\0").filter(Boolean);
      return listed.filter((e) => PROGRAM_KEYS.test(e.split("\n")[0])).sort();
    } catch (error) {
      throw new OperatorError(`NOT STARTED: git cannot read ${relative(realpathSync(project.root), path)} as config, so the program-running keys a sandbox may have planted there cannot be checked. Inspect it before running any other git command there.`, { cause: error });
    }
  };
  const hashOf = entryHash;
  const files: Record<string, string> = {};
  const modes: Record<string, string> = {};
  const found: Record<string, string> = {};
  for (const [path, hash] of Object.entries({ ...hooksTree(dir, hashOf, found), ...moduleFiles(join(dir, "modules"), hashOf, found) })) files[relative(dir, path)] = hash;
  for (const [path, bits] of Object.entries(found)) modes[relative(dir, path)] = bits;
  const attributes = join(dir, "info", "attributes");
  return {
    entries: entries(join(dir, "config")),
    worktreeEntries: entries(join(dir, "config.worktree")),
    attributes: existsSync(attributes) ? hashOf(attributes) : "",
    files,
    modes,
  };
};

const strings = (value: unknown) => Array.isArray(value) && value.every((e) => typeof e === "string");

/**
 * The previous run's record: `record` when it is of today's version, `older` when one an earlier kit wrote is there,
 * neither when there is none. `olderRecord`: that earlier record's own fields, when it has them, with no `modes` (it
 * held no executable bits).
 */
const readBaseline = (project: Project): { record?: BaselineRecord; older: boolean; olderRecord?: Omit<BaselineRecord, "modes"> } => {
  try {
    const record = JSON.parse(readFileSync(baselineFile(project), "utf8"));
    const files = record.files;
    const modes = record.modes;
    // A record an earlier kit wrote holds fewer keys, no executable bits and no version, so it fails here and is read as
    // none: compared with today's state it would name every remote's URL, every alias and every sample hook as added.
    if (record.version === BASELINE_VERSION && strings(record.entries) && strings(record.worktreeEntries) && typeof record.attributes === "string" && files && typeof files === "object" && strings(Object.values(files)) && modes && typeof modes === "object" && strings(Object.values(modes))) {
      return { record: { entries: record.entries, worktreeEntries: record.worktreeEntries, attributes: record.attributes, files, modes, clean: record.clean === true }, older: false };
    }
    const older = record !== null && typeof record === "object" && !Array.isArray(record);
    if (older && strings(record.entries) && strings(record.worktreeEntries) && typeof record.attributes === "string" && files && typeof files === "object" && strings(Object.values(files))) {
      return { older, olderRecord: { entries: record.entries, worktreeEntries: record.worktreeEntries, attributes: record.attributes, files, clean: record.clean === true } };
    }
    return { older };
  } catch {
    // No record, or one that cannot be read: the first run under this kit, as far as it can tell.
  }
  return { older: false };
};

const writeBaseline = (project: Project, record: BaselineRecord) => {
  mkdirSync(dirname(baselineFile(project)), { recursive: true });
  writeFileSync(baselineFile(project), `${JSON.stringify({ version: BASELINE_VERSION, ...record }, null, 2)}\n`);
};

// What the start takes as a person's own after a clean end, and refuses otherwise. A person's tools change the
// config between runs - `git remote add`, the fork remote `gh pr create` adds, husky's `core.hooksPath`, lefthook's
// hooks - and a person asked after each of them passes `--accept-git-config` by reflex, which defeats it after a
// killed run. So, and only when the last run ended cleanly (nothing a sandbox ran can have written it), the start takes
// exactly these and says so: a new remote whose URL is plain https or ssh, `core.hooksPath` set to a directory in a
// tracked directory of the repo, and a hook file a hook manager writes. Everything else - a filter, a driver, a transport
// command, `insteadOf`, a changed URL on an existing remote (origin included), a remote's other keys - is refused as ever.
const HOST = "[A-Za-z0-9][A-Za-z0-9.-]*";
const USER = "[A-Za-z0-9][A-Za-z0-9._-]*";
const URL_PATH = "[A-Za-z0-9._~%+/-]+";
// No credentials in an https URL, no query, no `::` (a transport helper): the shapes `git remote add` is given for GitHub, GitLab and the like.
const PLAIN_URLS: [string, RegExp][] = [
  ["https", new RegExp(`^https://${HOST}(:\\d+)?/${URL_PATH}$`)],
  ["ssh", new RegExp(`^ssh://(${USER}@)?${HOST}(:\\d+)?/${URL_PATH}$`)],
  ["ssh", new RegExp(`^${USER}@${HOST}:${URL_PATH}$`)],
];

/** Whether a remote's URL is plain https or ssh, and which. */
const plainRemote = (url: string) => PLAIN_URLS.find(([, shape]) => shape.test(url))?.[0];

const ownConfigKey = (project: Project): OwnKey => (key, old, next, was) => {
  const value = next.length === 1 ? next[0] : null;
  if (value === null) return undefined;
  // The recorded relative path, now exactly its absolute form: the person's own tooling (Claude Code's worktree setup).
  // Sandboxes are given the relative path through their environment, so nothing is lost by taking it.
  if (/^core\.hookspath$/i.test(key) && old.length === 1) {
    const back = rewrittenHooksPath(project.root, old[0]!, value);
    if (back) return `the exact absolute form of the tracked hooks path \`${back}\``;
  }
  const remote = /^remote\.(.+)\.url$/i.exec(key);
  if (remote && !old.length) {
    const kind = plainRemote(value);
    const prefix = `remote.${remote[1]}.`.toLowerCase();
    // A new remote is one the record holds no key of (a changed URL on an existing remote is refused, origin included).
    if (kind && ![...was.keys()].some((k) => k.toLowerCase().startsWith(prefix))) return `a new remote at a plain ${kind} URL`;
  }
  if (/^core\.hookspath$/i.test(key) && trackedHooksDir(project.root, value)) return "a hooks path in a tracked directory of the repo";
  return undefined;
};

// The hook managers whose hook files the start recognises: each writes a script of a known shape into `.git/hooks/`
// and leaves a marker in it. A marker names the tool and proves nothing of the rest of the file, which is why this is
// taken only after a clean end, when no sandbox can have written it.
const HOOK_MANAGERS: [string, RegExp][] = [
  ["lefthook", /^if \[ "\$LEFTHOOK" = "0" \]/m],
  ["pre-commit", /^# File generated by pre-commit: https:\/\/pre-commit\.com$/m],
  ["husky", /^# husky$/m],
];

/** The hook manager that wrote a file directly under `hooks/` (a regular file of a script's size), if one did. */
const hookManager = (project: Project, file: string, hash: string) => {
  if (!/^hooks\/[^/]+$/.test(file) || file.endsWith(".sample") || !/^[0-9a-f]{64}$/.test(hash)) return undefined;
  try {
    const path = join(commonDir(project.root), file);
    const at = lstatSync(path);
    if (!at.isFile() || at.size > 65536 || entryHash(path) !== hash) return undefined;
    const text = readFileSync(path, "utf8");
    if (!text.startsWith("#!")) return undefined;
    return HOOK_MANAGERS.find(([, marker]) => marker.test(text))?.[0];
  } catch {
    return undefined;
  }
};

/**
 * What differs between a record and the present state, as the refusal says it: one part per place, none when nothing
 * does. `took` holds, for each change that looks like a person's own tooling (above), the words the start prints when it
 * takes them; `ownOnly` is true when nothing differs that is not one of them.
 */
const differences = (project: Project, was: ProgramState, now: ProgramState) => {
  const own = ownConfigKey(project);
  const configs = configChange(project, was.entries, now.entries, own);
  const worktrees = configChange(project, was.worktreeEntries, now.worktreeEntries, own);
  const config = configs.words;
  const worktree = worktrees.words;
  const word = (inWas: boolean, inNow: boolean) => (!inWas ? "added" : !inNow ? "removed" : "changed");
  const took = [...configs.took.map((t) => `In .git/config: ${t}`), ...worktrees.took.map((t) => `In .git/config.worktree: ${t}`)];
  let filesOwn = true;
  const files = changedFiles(was.files, now.files, was.modes, now.modes).map((f) => {
    // The content is the same and the executable bits are not: a disabled hook enabled, or an enabled one disabled. A
    // hook manager's marker proves nothing of that, so it is never taken as the person's own.
    const modeOnly = was.files[f] === now.files[f];
    const what = modeOnly ? `${clean(f)} executable bit changed` : `${clean(f)} ${word(f in was.files, f in now.files)}`;
    const manager = f in now.files && !modeOnly ? hookManager(project, f, now.files[f]) : undefined;
    if (!manager) {
      filesOwn = false;
      return what;
    }
    took.push(`Under .git/: ${what} - a hook written by ${manager}`);
    return `${what} (looks like your own tooling: a hook written by ${manager})`;
  });
  if (was.attributes !== now.attributes) {
    filesOwn = false;
    files.unshift(`info/attributes ${word(!!was.attributes, !!now.attributes)}`);
  }
  return {
    config,
    worktree,
    files,
    took,
    ownOnly: (config.length > 0 || worktree.length > 0 || files.length > 0) && configs.ownOnly && worktrees.ownOnly && filesOwn,
    parts: [
      ...(config.length ? [`In .git/config: ${config.join("; ")}.`] : []),
      ...(worktree.length ? [`In .git/config.worktree: ${worktree.join("; ")}.`] : []),
      ...(files.length ? [`Under .git/: ${files.join(", ")}.`] : []),
    ],
  };
};

/**
 * Refuses a start in a repository whose worktree records hold an entry git does not make: a link or a special file, where
 * git keeps one directory for each worktree. No flag accepts it, since no tool of a person's makes one. A plain file
 * (Finder's `.DS_Store`) is let through.
 */
const assertRecordEntries = (project: Project) => {
  const records = join(commonDir(project.root), "worktrees");
  const odd = (path: string) => {
    const at = lstatSync(path, { throwIfNoEntry: false });
    return !!at && !at.isDirectory() && !at.isFile();
  };
  const found = odd(records) ? [records] : existsSync(records) ? readdirSync(records).map((name) => join(records, name)).filter(odd) : [];
  if (!found.length) return;
  const shown = found.map((path) => relative(realpathSync(project.root), path) || path);
  throw new OperatorError(
    `NOT STARTED: ${shown.map(clean).join(", ")} ${found.length === 1 ? "is" : "are"} not a directory, which is all git keeps there: a sandbox of an earlier run may have made ${found.length === 1 ? "it" : "them"}. ` +
      `Before any other git command in this repository, a commit or a fetch included, remove ${found.length === 1 ? "it" : "each"} with ${found.map((path) => `\`rm ${shq(clean(path))}\``).join(", ")} (no trailing slash), then start again.`,
  );
};

/** What a start reads of the baseline: the state to record, and the lines for the changes it took as the person's own. */
export type GitConfigStart = ProgramState & { took: string[]; retaken: boolean };

/**
 * Before a run, `land` or `gates` pins anything: holds what the start baseline records (above) to what the
 * previous run recorded. A difference throws an `OperatorError` that names each added, changed or removed
 * key (no value for a key that runs a program or carries credentials, as the `.git` stop says it) and file,
 * marks the ones that look like a person's own tooling, says whether the last run ended cleanly, and says how to go
 * on: remove it, or `<command> --accept-git-config` when it is the operator's own. When the last run ended cleanly
 * and every difference is of the kind a person's own tooling makes (`ownConfigKey`, `hookManager`), the start takes
 * them: it returns `took`, one line for each, for `recordGitConfigStart` to print. No record (the first run under
 * this kit) is no difference. A previous run that never ended cleanly refuses every difference, since a sandbox may
 * have written it. Writes nothing: `recordGitConfigStart` does, once the run holds its lock. Returns the state it read.
 */
export const assertGitConfigBaseline = (project: Project, command: string, accept = false): GitConfigStart => {
  assertRecordEntries(project);
  const now = programState(project);
  const { record: recorded, older, olderRecord } = readBaseline(project);
  // An earlier version's record after a clean end is not compared (it lacks what this version records, so every key
  // the list gained would read as added): the state is taken again, once. After a run that did not end cleanly a
  // sandbox may have written the difference, so the fields that record does hold are compared (executable bits it
  // never held are taken as they are now), and any difference refuses, as with today's record.
  const was = recorded ?? (olderRecord && !olderRecord.clean ? { ...olderRecord, modes: now.modes } : undefined);
  if (!was || accept) return { ...now, took: [], retaken: older && !accept };
  // The keys this version added to the list were never watched by the earlier kit: they are left out of that comparison.
  const listedSince = (entries: string[], had: string[]) => entries.filter((e) => !LISTED_SINCE_V1.test(e.split("\n")[0]) || had.includes(e));
  const held = recorded ? now : { ...now, entries: listedSince(now.entries, was.entries), worktreeEntries: listedSince(now.worktreeEntries, was.worktreeEntries) };
  const { config, worktree, files, parts, took, ownOnly } = differences(project, was, held);
  if (!parts.length) return { ...now, took: [], retaken: false };
  if (was.clean && ownOnly) return { ...now, took, retaken: false };
  const root = project.root;
  const inspect = [
    ...(config.length ? [`\`git -C ${root} config --local --list\``] : []),
    ...(worktree.length ? [".git/config.worktree"] : []),
    ...(files.length ? ["the files it names"] : []),
  ];
  const remove = [
    ...(config.length ? [`a key in .git/config with \`git -C ${root} config --local --unset-all <key>\``] : []),
    ...(worktree.length ? [`a key in .git/config.worktree with \`git -C ${root} config --file .git/config.worktree --unset-all <key>\``] : []),
    ...(files.length ? ["a file by deleting it"] : []),
  ];
  const listed = (items: string[]) => (items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0]);
  const ended = was.clean
    ? `The last run ended cleanly. Something wrote them between the runs. That is most likely you or a tool of yours.${ownOnly || !took.length ? "" : " Changes marked as looking like your own tooling are taken without a question when nothing else differs; this start has others."}`
    : `The last run did not end cleanly (it was killed, or stopped), so a sandbox may have written them.${recorded ? "" : " Its record was written by an earlier kit version, which listed fewer keys: a key named here may only be new to the list."}`;
  throw new OperatorError(
    `NOT STARTED: the shared .git differs from what the last run left, in what makes git run a program or reach the network. ${parts.join(" ")} ` +
      `${ended} ` +
      `Inspect ${listed(inspect)} before running any other git command there. Remove what is not yours (${remove.join(", ")}), ` +
      `or, if it is your own, start again with \`${command} --accept-git-config\`, which records the present state as the new baseline.`,
  );
};

/**
 * The lines a start prints: an earlier version's record taken again, and each change `assertGitConfigBaseline` took as
 * the person's own. One function, so a `--detach` parent's terminal shows what the child's log does.
 */
export const tookLines = ({ took, retaken }: GitConfigStart) => [
  ...(retaken
    ? ["The record of the shared .git's program-running keys, hooks and modules, left by an earlier kit version, lacks what this version holds (the executable bit of a hook, more keys): taken again from the present state, once, with no comparison."]
    : []),
  ...took.map((line) => `Took as your own, since the last run ended cleanly - ${line}`),
];

/**
 * Under the run lock: records what `assertGitConfigBaseline` read as the baseline of this run, not yet cleanly ended,
 * and prints its `tookLines`.
 */
export const recordGitConfigStart = (project: Project, start: GitConfigStart) => {
  const { took: _took, retaken: _retaken, ...state } = start;
  acceptedRewrite.delete(project.root);
  writeBaseline(project, { ...state, clean: false });
  for (const line of tookLines(start)) console.log(line);
};

/**
 * At a run's clean end: marks the record clean when the `.git` still holds what the run started
 * with. A key or a hook a sandbox wrote after the last check stays different from the record, so the
 * next start refuses it: the end never records a state it did not check.
 */
export const recordGitConfigEnd = (project: Project) => {
  const { record: recorded } = readBaseline(project);
  if (!recorded) return;
  // The rewrite the guard accepted mid-run is the state the run checked: the record's value moves to it.
  const accepted = acceptedRewrite.get(project.root);
  const moved = (entries: string[]) => {
    const key = (e: string) => e.split("\n")[0];
    const at = entries.filter((e) => /^core\.hookspath$/i.test(key(e)));
    if (!accepted || at.length !== 1 || at[0].slice(key(at[0]).length + 1) !== accepted.from) return entries;
    return entries.map((e) => (e === at[0] ? `${key(e)}\n${accepted.to}` : e)).sort();
  };
  const was = { ...recorded, entries: moved(recorded.entries) };
  if (!differences(project, was, programState(project)).parts.length) writeBaseline(project, { ...was, clean: true });
};

// Names, subjects and paths are the sandbox's to choose: shown without
// control characters, so a planted subject cannot rewrite the terminal.
// oxlint-disable-next-line no-control-regex -- matching control characters is the point: it strips them
const clean = (t: string) => t.replace(/[\x00-\x1f\x7f]/g, "");

// ---------------------------------------------------------------------------
// The agent branches' second copy. A container can delete a branch no live worktree holds, and a
// `reflog expire` plus `gc --prune=now` there removes its commits for good, so the recorded tip
// alone cannot bring it back. A pipeline that ends hands its branch to a bare repo under
// `.sandcastle/`, which no sandbox mounts (Sandcastle mounts a sandbox's own worktree, the shared
// `.git` and the user's `mounts`; `test/backup-branches.test.ts` holds that), and a vanished
// branch is fetched back from it. Never bundles: a bundle is a file to keep in step, a ref in a
// repo is one fetch.
// ---------------------------------------------------------------------------

// Not under refs/heads: `restoreBranch` and the "no agent branch left" check read only branches.
const BASE_REF = "refs/base";

export const backupRepo = (project: Project) => join(project.root, ".sandcastle", "backup.git");

// `--git-dir` explicit: no discovery of the enclosing project (its config is the sandboxes' to
// write), and `safe.bareRepository=explicit` in a user's config does not refuse it.
// Background maintenance is off: a `fetch` ends by starting a detached `git maintenance run --auto`,
// and when a user's or runner's config makes that a `gc --auto`, it holds `gc.pid` while `dropBackup`
// runs its own `gc`, which then refuses ("gc is already running"), is swallowed there, and leaves the
// dropped work's pack beside the base's. Cruft packs are off too: the prune must leave one pack, not
// a second holding what it kept for a grace period.
const BACKUP_GIT_CONFIG = ["maintenance.auto=false", "gc.auto=0", "gc.autoDetach=false", "gc.cruftPacks=false"];
const backupGit = (project: Project, args: string[]) =>
  sh("git", [...BACKUP_GIT_CONFIG.flatMap((c) => ["-c", c]), "--git-dir", backupRepo(project), ...args], join(project.root, ".sandcastle"));

const backupTip = (project: Project, branch: string) => {
  if (!existsSync(join(backupRepo(project), "HEAD"))) return "";
  try {
    return backupGit(project, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]);
  } catch {
    return "";
  }
};

/** Copy the branch's tip into the backup repo, creating it. Throws on a git failure: the caller says so and goes on. */
export const backupBranch = (project: Project, branch: string) => {
  const dir = backupRepo(project);
  if (!existsSync(join(dir, "HEAD"))) {
    mkdirSync(join(project.root, ".sandcastle"), { recursive: true });
    sh("git", ["init", "--bare", "-q", dir], join(project.root, ".sandcastle"));
    // The project's `.sandcastle/.gitignore` may predate this directory, and an untracked repo in
    // the checkout would make `git status` dirty: the repo ignores itself.
    writeFileSync(join(dir, ".gitignore"), "*\n");
  }
  // The base branch rides along under `refs/base`: with no ref the backup advertises nothing as
  // already held, and every fetch sends the whole history as a pack of its own. It is a copy, not
  // an alternate: the backup must outlive a `gc --prune=now` in the shared `.git`, which an
  // alternates link would take its commits down with.
  backupGit(project, [
    "fetch", "-q", "--no-tags", "--no-write-fetch-head", project.root,
    `+refs/heads/${branch}:refs/heads/${branch}`,
    `+refs/heads/${project.baseBranch}:${BASE_REF}`,
  ]);
};

/**
 * Drop a branch's entry once its ticket has landed. Never throws: a failure leaves the entry
 * (and its objects) for the next drop, or for the next run's start, which `pruneBackup` sweeps.
 * With no agent branch left the backup is pruned (`gc --prune=now`, in the backup only, never the
 * shared `.git`): a deleted ref alone frees nothing, and every run's packs would stay for good.
 */
export const dropBackup = (project: Project, branch: string) => {
  try {
    if (backupTip(project, branch)) backupGit(project, ["update-ref", "-d", `refs/heads/${branch}`]);
    pruneWhenEmpty(project);
  } catch {
    /* the entry or its objects stay */
  }
};

const pruneWhenEmpty = (project: Project) => {
  if (existsSync(join(backupRepo(project), "HEAD")) && !backupGit(project, ["for-each-ref", "--count=1", "refs/heads/"])) backupGit(project, ["gc", "-q", "--prune=now"]);
};

/**
 * Drops the entry of each branch the kit never got to drop, because it did not land or clean it: a
 * held branch a person merged by hand, or one a person deleted. `dropBackup` runs only when the kit
 * lands a branch, so without this the backup's entries and objects only grow. An entry goes only when
 * its tip is already in the base (every commit it holds is on the base, so nothing is lost), whether
 * or not its branch still exists. An unmerged branch's entry stays even once the branch is gone: a
 * branch a killed run's sandbox deleted, or one a person deleted by mistake, has no other copy, and
 * the backup is there for exactly that. So does one the test cannot decide (a base that does not
 * exist, a tip git cannot compare). `goneToo` (`sandcastle clean --all`, which deletes unmerged
 * branches knowing their work is lost) also drops the entry of every branch that no longer exists.
 * Then `dropBackup`'s own prune runs when no entry is left. Returns the branches dropped. Never
 * throws: what a failure leaves stays for the next run. Call it only while holding the run lock.
 */
export const pruneBackup = (project: Project, { goneToo = false }: { goneToo?: boolean } = {}): string[] => {
  const dropped: string[] = [];
  if (!existsSync(join(backupRepo(project), "HEAD"))) return dropped;
  try {
    const root = project.root;
    const base = tipOf(root, `refs/heads/${project.baseBranch}`);
    for (const line of backupGit(project, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads/"]).split("\n").filter(Boolean)) {
      const at = line.indexOf(" ");
      const tip = line.slice(0, at);
      const branch = line.slice(at + 1).replace(/^refs\/heads\//, "");
      if (!(base && inBase(root, tip, base)) && !(goneToo && !tipOf(root, `refs/heads/${branch}`))) continue;
      try {
        backupGit(project, ["update-ref", "-d", `refs/heads/${branch}`, tip]);
        dropped.push(branch);
      } catch {
        /* the entry stays */
      }
    }
    if (dropped.length) pruneWhenEmpty(project);
  } catch {
    /* the entries and their objects stay */
  }
  return dropped;
};

// Exit 1 is "not an ancestor", and 128 a commit the project's `.git` no longer holds (a branch
// rewritten since the copy): neither is a tip that is in the base, so the entry stays.
const inBase = (root: string, tip: string, base: string) => {
  try {
    sh("git", ["merge-base", "--is-ancestor", tip, base], root);
    return true;
  } catch {
    return false;
  }
};

const hasCommit = (root: string, sha: string) => {
  try {
    sh("git", ["cat-file", "-e", `${sha}^{commit}`], root);
    return true;
  } catch {
    return false;
  }
};

/**
 * A stop the `.git` guard raised. `what` is the cause in a few words (`main moved while sandboxes
 * ran`), which a skipped ticket's note and the stop's headline carry; `detail` is what a person
 * needs to see it for themselves (the commits, the files), after `what` in the headline only.
 */
export class GuardStop extends OperatorError {
  readonly what: string;
  readonly detail: string;
  constructor(message: string, words: { what: string; detail?: string }, options?: ErrorOptions) {
    super(message, options);
    this.what = words.what;
    this.detail = words.detail ?? "";
  }
}

/** Said of a stop whose error is not the guard's own, so no note names it wrongly. */
const UNNAMED = "the shared .git changed";

/** What a stop's error says changed: the guard's own words, or those of the error it wraps. */
export const guardWords = (error: unknown): { what: string; detail: string } => {
  for (let e = error, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) if (e instanceof GuardStop) return { what: e.what, detail: e.detail };
  return { what: UNNAMED, detail: "" };
};

// Puts a vanished branch back where the run expected it, and says so. The copy in the backup repo
// first when it is that tip (the objects may be gone from the shared `.git`), then the recorded
// commit if it still resolves, then whatever the backup holds; no copy at all stops the run.
const restoreBranch = (project: Project, name: string, want: string, when: string): string => {
  const root = project.root;
  const ref = `refs/heads/${name}`;
  const kept = backupTip(project, name);
  // `--update-head-ok`: a ticket in flight has its worktree on this branch, which fetch refuses to update.
  const fromBackup = () => sh("git", ["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--update-head-ok", backupRepo(project), `+${ref}:${ref}`], root);
  let source: string;
  if (kept && kept === want) {
    fromBackup();
    source = "the backup";
  } else if (hasCommit(root, want)) {
    sh("git", ["update-ref", ref, want, ""], root);
    source = "its recorded tip";
  } else if (kept) {
    fromBackup();
    source = "an older backup";
  } else {
    throw new GuardStop(
      `STOPPED ${when}: ${clean(name)} was deleted while sandboxes ran, and no copy of its commits survives (it was last at ${want.slice(0, 12)}, which the shared .git no longer holds, and ${relative(root, backupRepo(project))} has no entry). ` +
        `A sandbox may have deleted it and removed its commits.`,
      { what: `${clean(name)} was deleted while sandboxes ran, with no copy of its commits`, detail: `(it was last at ${want.slice(0, 12)})` },
    );
  }
  const tip = tipOf(root, ref);
  console.log(`${clean(name)} was deleted from the shared .git while sandboxes ran; restored from ${source} (${tip.slice(0, 12)}). A sandbox may have deleted it - the run goes on.`);
  return tip;
};

// A sandbox's worktree record names the worktree by its host path. `git worktree repair` run in a
// container rewrites it to the container path, and the host then cannot find that sandbox.
// Kit-made worktrees only (`agent-issue-*`, and `sandcastle-*` for a landing's scratch): a person's
// own worktrees live where they like. The name alone cannot tell: Sandcastle names a worktree after its branch, and a
// person's worktree in a folder named `sandcastle-*` (a clone of the kit, say) has the same form. One whose `.git` file
// names this very record was written by git at both ends, so it is a worktree elsewhere, not a record a sandbox
// rewrote: a rewrite points at a container path, where the host finds no such file.
/** True when `pointer` is a worktree's `.git` file naming `record`. */
const namesRecord = (pointer: string, record: string): boolean => {
  try {
    if (!lstatSync(pointer, { throwIfNoEntry: false })?.isFile()) return false;
    const text = readFileSync(pointer, "utf8").replace(/[\r\n]+$/, "");
    if (!text.startsWith("gitdir: ")) return false;
    return realpathSync(resolve(dirname(pointer), text.slice("gitdir: ".length))) === realpathSync(record);
  } catch {
    return false;
  }
};

const rewrittenWorktrees = (project: Project): string[] => {
  const records = join(commonDir(project.root), "worktrees");
  if (!existsSync(records)) return [];
  const under = [...new Set([project.root, realpathSync(project.root)])].map((r) => join(r, ".sandcastle", "worktrees") + sep);
  return readdirSync(records)
    .filter((name) => /^(agent-issue-|sandcastle-)/.test(name) && existsSync(join(records, name, "gitdir")))
    .filter((name) => {
      // `worktree.useRelativePaths` (git 2.48+) writes the path relative to the record's own
      // directory: read as it stands, every kit worktree would look rewritten.
      const at = resolve(join(records, name), readFileSync(join(records, name, "gitdir"), "utf8").trim());
      return !under.some((u) => at.startsWith(u)) && !namesRecord(at, join(records, name));
    })
    .sort();
};

// The exact absolute rewrite of a tracked hooks path that `assertGitUnchanged` took mid-run, by project root: the run's
// expectation moved to it, so `recordGitConfigEnd` compares the record's value moved the same way and records the end
// clean. Memory only: a state the run did not check is never recorded.
const acceptedRewrite = new Map<string, { from: string; to: string }>();

// The three are told apart. A changed config can run a command on the host's
// next git call, so nothing reads the repo after it. A moved base branch is
// more often a person's own commit (a ticket-file edit, a quick fix) than a
// sandbox's; the run cannot tell which, so it lands nothing - but it says
// what moved, instead of calling every commit tampering. An agent branch that vanished is
// restored (the work is the kit's and the copy is exact); one that moved while its ticket was not
// running is a stop.
export const assertGitUnchanged = (project: Project, before: Fingerprint, when: string, gatesOnly = false) => {
  // Before any git call: a `.git/commondir` that names nothing makes every git command fail, and a FIFO there hangs one.
  assertCommondir(project, when);
  const now = gitFingerprint(project);
  const base = project.baseBranch;
  const root = project.root;
  let changed = changedFiles(before.files, now.files, before.modes, now.modes);
  let configWords: string[] = [];
  if (changed.includes(now.config.path)) {
    const { benign, words, rewrite } = configChange(project, before.config.entries, now.config.entries);
    configWords = words;
    // No key differs but the bytes do (a comment, spacing, an order across keys): git reads the same
    // config, so nothing to say. Unreadable config (null entries) always has a word.
    // The exact absolute rewrite of a tracked hooks path is taken like an upstream: nothing reads the key during the run
    // (the host's git runs with `core.hooksPath=/dev/null`, the sandboxes with the pinned path), so it runs nothing.
    if (benign.length || rewrite || !words.length) {
      changed = changed.filter((f) => f !== now.config.path);
      // The new state is the run's expectation from here on, so the line is said once and a later
      // change is judged against it.
      before.files[now.config.path] = now.files[now.config.path];
      before.config = now.config;
    }
    if (rewrite) {
      const seen = acceptedRewrite.get(root);
      // Said once per run, however many fingerprints (one per pipeline) meet the same change.
      if (seen?.from !== rewrite.from || seen.to !== rewrite.to) {
        console.log(`core.hooksPath changed in the shared .git/config ${gatesOnly ? "while the gates ran" : "while sandboxes ran"}: ${JSON.stringify(rewrite.from)} -> ${JSON.stringify(rewrite.to)}, its absolute form. ${REWRITE_NOTE} Sandboxes are given ${JSON.stringify(rewrite.from)} through their environment, so agent commits still run its hooks - ${gatesOnly ? "the gates go on" : "the run goes on"}. Restore it with \`git config core.hooksPath ${rewrite.from}\` once ${gatesOnly ? "the gates have" : "the run has"} ended: the change back stops a live one.`);
      }
      acceptedRewrite.set(root, rewrite);
    }
    if (benign.length) {
      console.log(`${benign.map(hidden).join(", ")} changed in the shared .git/config ${gatesOnly ? "while the gates ran" : "while sandboxes ran"}: an upstream for a branch that is neither ${base} nor a ticket's, which runs nothing (another worktree's own work, say) - ${gatesOnly ? "the gates go on" : "the run goes on"}.`);
    }
  }
  // No benign key here: nothing a person's own work adds to a worktree's config is let through. A file with no
  // key (a comment alone; an empty one reads as absent, `configWorktreeAt`) has none to name, so the word says that.
  const worktreeWords = changed.includes(now.worktreeConfig.path)
    ? (() => {
        const { words } = configChange(project, before.worktreeConfig.entries, now.worktreeConfig.entries);
        if (words.length) return words;
        const had = before.worktreeConfig.path in before.files;
        const has = now.worktreeConfig.path in now.files;
        return [!had ? "created, with no key" : !has ? "removed" : "rewritten, with the same keys"];
      })()
    : [];
  if (changed.length) {
    // The bits alone: the content is what it was, which the name would otherwise suggest it was not.
    const names = changed.map((f) => relative(realpathSync(root), f) + (before.files[f] === now.files[f] ? " (executable bit)" : "")).join(", ");
    const keys = changed.includes(now.config.path) && configWords.length ? ` In .git/config: ${configWords.join("; ")}.` : "";
    const worktreeKeys = changed.includes(now.worktreeConfig.path) ? ` In .git/config.worktree: ${worktreeWords.join("; ")}.` : "";
    const replaced = changed.some((f) => (before.files[f] ?? now.files[f]).startsWith("replace "));
    throw new GuardStop(
      `STOPPED ${when}: ${names} changed while sandboxes ran. A sandbox may have tampered with the shared .git.${keys}${worktreeKeys} ` +
        `Inspect \`git -C ${root} config --local --list\` and .git/info/${worktreeKeys && ", and .git/config.worktree,"}${replaced ? ` (and \`git -C ${root} for-each-ref refs/replace/\`)` : ""} before running any other git command there.`,
      { what: "the shared .git changed while sandboxes ran", detail: `(${names}${keys && `; ${configWords.join("; ")}`}${worktreeKeys && `; config.worktree: ${worktreeWords.join("; ")}`})` },
    );
  }
  const records = recordChanges(project, before.records, now.records);
  if (records.length) {
    const names = records.join(", ");
    const inspect = [...new Set(records.map((r) => `.git/${r.split(" ")[0].split("/").slice(0, 2).join("/")}`))].join(", ");
    throw new GuardStop(
      `STOPPED ${when}: ${names} in the shared .git while sandboxes ran. A worktree you made yourself has its record there, and a sandbox may have changed it so that your next git command in that worktree reads config no check has seen. ` +
        `Inspect ${inspect} and that worktree's .git file before running any git command there.`,
      { what: "a worktree record of your own changed while sandboxes ran", detail: `(${names})` },
    );
  }
  // Nothing is named: the records as they stand are the run's expectation from here on (a worktree removed or added since
  // the start), so a later change to an added one is caught too, and a removed name added again is judged as added.
  before.records = now.records;
  const rewritten = rewrittenWorktrees(project);
  if (rewritten.length) {
    throw new GuardStop(
      `STOPPED ${when}: the worktree record of ${rewritten.join(", ")} no longer holds its host path under .sandcastle/worktrees/ (\`git worktree repair\` in a sandbox writes its container path). ` +
        `The host cannot find ${rewritten.length === 1 ? "that sandbox" : "those sandboxes"} now. Once nothing runs, \`git -C ${root} worktree repair <path>\` for each worktree under .sandcastle/worktrees/ puts the records right.`,
      { what: "a sandbox's worktree record was rewritten", detail: `(${rewritten.join(", ")})` },
    );
  }
  if (before.base && !now.base) {
    throw new GuardStop(
      `STOPPED ${when}: ${base} was deleted while sandboxes ran. It may be a person's doing, so the run lands nothing more. ` +
        `Put it back with \`git -C ${root} update-ref refs/heads/${base} ${before.base}\` (it fails if ${base} exists by then), then \`sandcastle run\` again.`,
      { what: `${base} was deleted while sandboxes ran` },
    );
  }
  if (now.base !== before.base) {
    // A moved base can leave its old tip unreachable after a gc: no log, but still the clean message.
    const lines = (args: string[]) => {
      try {
        return sh("git", args, root).split("\n").filter(Boolean).map(clean);
      } catch {
        return [];
      }
    };
    const range = `${before.base}..${now.base}`;
    const commits = lines(["log", "--format=%h by %cn, %cr: %s", "-5", range]);
    const files = lines(["diff", "--name-only", range]);
    const detail =
      `(${commits.join("; ") || `${before.base.slice(0, 7)} -> ${now.base.slice(0, 7)}, not a fast-forward`}` +
      `${files.length ? `; changes ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}` : ""})`;
    throw new GuardStop(
      `STOPPED ${when}: ${base} moved while sandboxes ran ${detail}. ` +
        `A run cannot tell a person's commit from a sandbox's, so it lands nothing more. Check the commits are yours - a sandbox can ` +
        `set any name - with \`git show --stat ${before.base.slice(0, 9)}..${now.base.slice(0, 9)}\`; if they are, \`sandcastle run\` again and each branch starts from where it stopped. ` +
        `If they are not, \`git -C ${root} update-ref refs/heads/${base} ${before.base} ${now.base}\` puts ${base} back (it fails if ${base} moved again).`,
      { what: `${base} moved while sandboxes ran`, detail },
    );
  }
  const moved: string[] = [];
  for (const [name, tip] of Object.entries(before.branches)) {
    const at = now.branches[name];
    if (at === undefined) before.branches[name] = restoreBranch(project, name, tip, when);
    else if (at !== tip && !before.flying.has(name)) moved.push(`${clean(name)} ${tip.slice(0, 12)} -> ${at.slice(0, 12)}`);
  }
  if (moved.length) {
    throw new GuardStop(
      `STOPPED ${when}: ${moved.join(", ")} moved while its ticket was not running. A sandbox may have rewritten another ticket's branch; nothing else touches a branch between its pipeline and its landing. ` +
        `The commit it had is still in the object store unless a gc ran: \`git -C ${root} update-ref refs/heads/<branch> <old tip>\` puts a branch back, and ${relative(root, backupRepo(project))} holds a copy of each branch a pipeline ended with.`,
      { what: "an agent branch moved while its ticket was not running", detail: `(${moved.join(", ")})` },
    );
  }
};

// ---------------------------------------------------------------------------
// The worktree records, and the check before a sandbox closes. A sandbox works in a linked worktree of the shared
// `.git`: the worktree's `.git` file names its record, `<common>/worktrees/<name>`, and the record's `commondir` names
// the directory whose config git reads (and `config.worktree` beside it, under `extensions.worktreeConfig`). The
// sandbox can write all three, and the host runs git in that worktree: Sandcastle's close (`git status`, then
// the worktree's removal), Sandcastle's reuse of a kept worktree as the next sandbox opens (`git status`; its `git fetch` and
// `git merge --ff-only` are patched out, #711), and the pipeline's cut of a stale branch in a kept worktree. A record
// that names another common directory, or carries a `config.worktree`, has that git read config no check has seen, and
// a filter there runs on the host, past the pins. A kept worktree can be an earlier run's, whose change a fingerprint
// taken at this run's start would take as its baseline, so a record is held to what git itself writes, not compared
// with a reading.
// ---------------------------------------------------------------------------

/** What differs from what git writes in the records of the worktree at `path`, in a few words; undefined when nothing. */
const recordProblem = (project: Project, path: string): string | undefined => {
  const common = realpathSync(commonDir(project.root));
  const record = join(common, "worktrees", basename(path));
  const shown = relative(realpathSync(project.root), record) || record;
  const entry = (p: string) => lstatSync(p, { throwIfNoEntry: false });
  // A symlink in place of either directory has git read whatever it points at.
  if (!entry(join(common, "worktrees"))?.isDirectory() || !entry(record)?.isDirectory()) return `${shown} is not a directory`;
  const pointer = join(path, ".git");
  if (!entry(pointer)?.isFile()) return "the worktree's .git is not a file";
  // Git strips only the line ends; `worktree.useRelativePaths` (git 2.48+) writes the path relative to the worktree.
  const text = readFileSync(pointer, "utf8").replace(/[\r\n]+$/, "");
  if (!text.startsWith("gitdir: ")) return "the worktree's .git names no git directory";
  let named = "";
  try {
    named = realpathSync(resolve(path, text.slice("gitdir: ".length)));
  } catch {
    /* names nothing that exists */
  }
  const names = clean(text.slice("gitdir: ".length));
  if (named !== record) return `the worktree's .git names ${JSON.stringify(names.length > 200 ? `${names.slice(0, 200)}...` : names)}, not ${shown}`;
  // Git strips only the line end and reads what is left as a path relative to the record, so `../.. ` (a trailing
  // space) names a directory `.. ` the sandbox made there: compare as git reads it, never trimmed further. With no
  // file at all git takes the record itself for the common directory, and would read a `config` the sandbox put there.
  const commondir = join(record, "commondir");
  if (!entry(commondir)?.isFile() || readFileSync(commondir, "utf8").replace(/[\r\n]+$/, "") !== "../..") return `${shown}/commondir no longer names the shared .git (git writes ../..)`;
  if (configWorktreeAt(join(record, "config.worktree"))) return `${shown}/config.worktree exists, which git reads as that worktree's config`;
  return undefined;
};

/** Most entries a stop names: a tree full of them says no more. */
const NESTED_SHOWN = 5;

/**
 * The paths below the worktree's root, relative to it, of every `.git` entry (file, directory or link) other than the
 * root's own `.git`, in any case: a repository nested in the worktree. The tree is walked, never read through git, and no link is
 * followed. A found `.git` directory is not walked into.
 */
const nestedGit = (path: string): string[] => {
  const found: string[] = [];
  const walk = (dir: string, rel: string) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return; // gone or unreadable: nothing git could read either
    }
    for (const name of names) {
      const at = rel ? `${rel}/${name}` : name;
      // Any case: on a case-insensitive disk (macOS's default) a host git opening `sub/.git` finds a `.GIT` a sandbox made.
      if (name.toLowerCase() === ".git") {
        if (rel) found.push(at);
        continue;
      }
      if (found.length >= NESTED_SHOWN) return;
      let info: ReturnType<typeof lstatSync>;
      try {
        info = lstatSync(join(dir, name));
      } catch {
        continue;
      }
      if (info.isDirectory()) walk(join(dir, name), at);
    }
  };
  walk(path, "");
  return found;
};

/**
 * Holds the records of the worktree at `path` to what git writes (above): its `.git` file names
 * `<common>/worktrees/<name>`, that record's `commondir` is `../..`, and it has no `config.worktree`. A difference
 * throws a `GuardStop` naming it. So does a repository nested in the worktree (`nestedGit`): a host `git status` recurses
 * into a gitlink and reads that repository's own config and attributes, past the pins and the fingerprint. Before every
 * host git command in a sandbox's worktree.
 */
export const assertWorktreeRecords = (project: Project, path: string, when: string) => {
  const problem = recordProblem(project, path);
  const name = clean(basename(path));
  if (problem) {
    throw new GuardStop(
      `STOPPED ${when}: the worktree record of ${name} is not the one git wrote: ${problem}. A sandbox may have tampered with it, and a git command run in that worktree would read config no check has seen, so the kit runs none there. ` +
        `Inspect .git/worktrees/${name} and the worktree's .git file before running any git command in ${clean(path)}.`,
      { what: "a sandbox's worktree record was changed", detail: `(${name}: ${problem})` },
    );
  }
  const nested = nestedGit(path);
  if (!nested.length) return;
  const named = nested.map((p) => clean(p)).join(", ");
  throw new GuardStop(
    `STOPPED ${when}: ${named} in the worktree of ${name} ${nested.length === 1 ? "marks a git repository" : "mark git repositories"} nested in it. A host \`git status\` there looks into a nested repository and reads its own config and attributes, so a filter in it would run on the host; submodules are not supported in sandboxes. ` +
      `Inspect ${nested.length === 1 ? "it" : "them"} and remove ${nested.length === 1 ? "it" : "them"} (or the gitlink that points there) before running any git command in ${clean(path)}.`,
    { what: "a sandbox nested a git repository in its worktree", detail: `(${name}: ${named})` },
  );
};

/**
 * For `cleanProject`: why git must not run in the worktree at `path`, or undefined when it may - the stop
 * `assertWorktreeRecords` would throw, said without its "STOPPED <when>: " lead. A directory already gone has nothing
 * for a host git to read.
 */
export const worktreeRefusal = (project: Project) => (path: string): string | undefined => {
  if (!existsSync(path)) return undefined;
  try {
    assertWorktreeRecords(project, path, "in sandcastle clean");
  } catch (error) {
    if (!(error instanceof GuardStop)) throw error;
    return error.message.replace(/^STOPPED in sandcastle clean: /, "");
  }
  return undefined;
};

/**
 * The check before a sandbox closes. Sandcastle's close stops the container, then runs `git status` on the host in its
 * worktree with this process's environment, so a filter planted in the shared `.git/config` (the pins hold only the
 * drivers configured at the start) or in config a changed record names would run there. The container is stopped
 * first (`stopSandboxContainer`), so nothing the sandbox left running writes after the check; one Docker cannot stop,
 * or gives no answer about in time (30 s; the stop's grace plus 30 s), fails it. `check` is the site's `.git` check; the worktree's records and any repository nested in it follow. `sandboxId`, the container's name when the handle has one, is the container stopped. On a failure the container is removed
 * here, without that close - the caller must not call it - the worktree is left as it stands for a person, and the
 * error is thrown.
 */
export const checkBeforeClose = async (project: Project, worktree: string, when: string, check: () => unknown, sandboxId?: string): Promise<void> => {
  try {
    const [running] = await stopSandboxContainer(worktree, sandboxId).catch((e) => {
      if (!(e instanceof DockerAnswerError)) throw e;
      const name = clean(basename(worktree));
      const said = clean(e.message).slice(0, 200);
      throw new GuardStop(
        `STOPPED ${when}: Docker did not say whether the container of ${name} is stopped (${said}), so a process left running there could still write the shared .git after the check. ` +
          `Make sure no container of it runs (docker ps, docker rm -f), then inspect .git/config, .git/info/ and .git/worktrees/${name} before running any git command in ${clean(worktree)}.`,
        { what: "Docker gave no answer on a sandbox's container", detail: `(${name}: ${said})` },
        { cause: e },
      );
    });
    if (running) {
      const name = clean(basename(worktree));
      const said = clean(running.said).slice(0, 200);
      throw new GuardStop(
        `STOPPED ${when}: the container of ${name} could not be stopped (${said}), so a process left running there could still write the shared .git after the check. ` +
          `Make sure it is gone (docker rm -f ${running.id}), then inspect .git/config, .git/info/ and .git/worktrees/${name} before running any git command in ${clean(worktree)}.`,
        { what: "a sandbox's container could not be stopped", detail: `(${name}: ${said})` },
      );
    }
    await check();
    assertWorktreeRecords(project, worktree, when);
  } catch (error) {
    removeSandboxContainer(worktree);
    throw error;
  }
};

/** The kit's worktrees (under the project's `.sandcastle/worktrees/`) that have `branch` checked out, by the path git lists. */
const worktreesOf = (project: Project, branch: string): string[] => {
  const under = [...new Set([join(project.root, ".sandcastle/worktrees/"), join(realpathSync(project.root), ".sandcastle/worktrees/")])];
  const found: string[] = [];
  for (const entry of sh("git", ["worktree", "list", "--porcelain"], project.root).split("\n\n")) {
    const lines = entry.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
    if (path && under.some((u) => path.startsWith(u)) && lines.includes(`branch refs/heads/${branch}`)) found.push(path);
  }
  return found;
};

/** Runs host git one at a time with the run's other host git writes (`HostGit.exclusive`). */
export type Exclusive = <T>(fn: () => T | Promise<T>) => Promise<T>;

/** Sandcastle's own default limit on making a sandbox's worktree (`timeouts.worktreeCreationMs`), which the kit's add now meets in its place. */
const WORKTREE_ADD_MS = 30_000;
let worktreeAddMs = WORKTREE_ADD_MS;

/** Replaces the limit `addWorktree` runs under when its caller passes none (a test's seam, as `inject` in `src/pool.ts`: a test that opens sandboxes on a loaded machine); with no argument, restores the 30 s. */
export const injectWorktreeLimit = (ms?: number) => {
  worktreeAddMs = ms ?? WORKTREE_ADD_MS;
};

/**
 * Creates the worktree Sandcastle's `createSandbox` would, at the path it uses (`.sandcastle/worktrees/<branch with
 * "/" as "-">`) and with the flags it passes, unless one is there for the branch or the path already: Sandcastle then
 * finds it and reuses it, so its own `git worktree add` never runs. The add writes a ref and the worktree's records
 * in the shared `.git`, as a landing does: two of them, or one beside a landing, can collide on a ref lock, and
 * Sandcastle's own call has no way to wait for the other.
 *
 * The add checks out every file through the filters `.git/config` names (an LFS download, say), so it runs as
 * Sandcastle's did: asynchronously, or every other pipeline would wait for the checkout, and within `limitMs`, or an
 * add that never ends would hold the host-git mutex, and with it every landing, for good. Exported for its test.
 */
export const addWorktree = async (project: Project, branch: string, limitMs = worktreeAddMs): Promise<void> => {
  const dir = join(project.root, ".sandcastle/worktrees");
  const path = join(dir, branch.replace(/\//g, "-"));
  const slash = (p: string) => p.replace(/\\/g, "/");
  const taken = sh("git", ["worktree", "list", "--porcelain"], project.root)
    .split("\n\n")
    .some((entry) => {
      const lines = entry.split("\n");
      return lines.includes(`branch refs/heads/${branch}`) || lines.some((l) => l.startsWith("worktree ") && slash(l.slice("worktree ".length).trim()) === slash(path));
    });
  // Sandcastle's own words for a branch checked out elsewhere, or a worktree in the way, are the ones the caller sees
  // (its refusal of a folder another branch holds: test/sandcastle-contract.test.ts).
  if (taken) return;
  mkdirSync(dir, { recursive: true });
  const flags = ["-c", "branch.autoSetupMerge=false", "-c", "push.autoSetupRemote=false"];
  let exists = true;
  try {
    sh("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], project.root);
  } catch {
    exists = false;
  }
  // The base tip a new branch is cut from: `staleBaseParents` reads it when the base is later rewritten under a branch that never merged it.
  const forkedFrom = exists ? undefined : sh("git", ["rev-parse", "--verify", `${project.baseBranch}^{commit}`], project.root);
  const args = [...flags, "worktree", "add", ...(exists ? [path, branch] : ["-b", branch, path, project.baseBranch])];
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    // The limit is the kit's own timer, not `execFile`'s: that one waits for the pipes to close, which a filter git started holds open.
    const child = execFile("git", args, { cwd: project.root, encoding: "utf8" }, (error, _stdout, stderr) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(Object.assign(error, { stderr }));
      else resolve();
    });
    child.stdin?.end();
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(Object.assign(new Error(`git worktree add ${path} did not finish in ${Math.round(limitMs / 1000)} s`), { stderr: "" }));
    }, limitMs);
  });
  // After the add, so a refused one leaves no record; a failed write only costs the detector this branch's fork point.
  if (forkedFrom) {
    try {
      recordFork(project.root, branch, forkedFrom);
    } catch {
      /* the merge-commit detector alone, as for a branch made before the record */
    }
  }
};

/**
 * Opens a sandbox (Sandcastle's `createSandbox`, passed as `open`) and, when the open fails, removes what it left. A
 * start that runs out of time (a loaded machine) throws with no handle to close: the container keeps running, the
 * worktree stays locked by the worktree hook (so Sandcastle's own clean-up of it fails) and the branch stays. Nothing
 * has worked in it yet, so the container goes first, then the worktree's lock and the worktree - unless the guard
 * refuses git there (`worktreeRefusal`), when it is left for `sandcastle clean` to report - and a scratch
 * `sandcastle/*` branch with it. An `agent/*` branch stays: a ticket's run owns it, it may hold work from an earlier
 * run, and the run's fingerprint restores a vanished one. A worktree that existed before the open (one reused for a
 * ticket) is not the open's to remove, and stays as it stands once its container is gone: `git worktree remove`
 * without `--force` runs `git status` on the host in it, past the `.git` check a close makes first, so a filter
 * another sandbox planted since would run there. Never throws from the clean-up: the open's own error is the one the caller sees, a container-start timeout as an `OperatorError` that names the cause and the fix.
 *
 * `exclusive` is the run's host git mutex (`HostGit.exclusive`; a caller with no other host git at the same moment
 * passes none). The prune of worktree records (`pruneWorktreeRecords`, which Sandcastle's `createSandbox` ran outside the
 * mutex until the pnpm patch of #711 dropped it), the read of the worktrees there already are and the worktree add run
 * inside it in that order, as do the clean-up's `removeWorktree` and `git branch -D`, so no landing's ref write
 * meets them; the container start does not, or a landing would wait behind a start of up to 120 s. The read comes
 * after the prune, so a record the prune cleared (a worktree whose directory a person removed) and the add then
 * re-creates is the open's own, and a failed open removes it. A directory under `.sandcastle/worktrees/` that git
 * does not list is left where it is: the orphan sweep Sandcastle ran beside its prune is gone.
 */
export const openOrAbandon = async <T>(project: Project, branch: string, open: () => Promise<T>, exclusive: Exclusive = (fn) => Promise.resolve().then(fn)): Promise<T> => {
  // Undefined until git has listed them: a worktree not known to be this open's own is never removed.
  let before: string[] | undefined;
  try {
    await exclusive(async () => {
      pruneWorktreeRecords(project.root);
      try {
        before = worktreesOf(project, branch);
      } catch {
        /* the add will say what is wrong with the repository */
      }
      await addWorktree(project, branch);
      const here = worktreesOf(project, branch);
      // A scratch worktree is the run's own from here: the exit removes it if a stop leaves it (`removeOwnScratchOnExit`).
      if (branch.startsWith("sandcastle/")) for (const path of here) if (before && !before.includes(path)) recordScratchWorktree(path);
      // Locked before Sandcastle has it: its own clean-up of an open that fails removes a worktree that is not locked, a
      // reused one with uncommitted work too.
      for (const path of here) lockWorktree(path, project.root);
    });
    return await open();
  } catch (error) {
    try {
      await exclusive(() => {
        for (const path of worktreesOf(project, branch)) {
          removeSandboxContainer(path);
          if (!before || before.includes(path) || worktreeRefusal(project)(path)) continue;
          unlockWorktree(path, project.root);
          removeWorktree(project.root, path);
          if (branch.startsWith("sandcastle/")) sh("git", ["branch", "-D", branch], project.root);
        }
      });
    } catch {
      /* what is left, `sandcastle clean` removes */
    }
    // A start that ran out of time is the machine's, not a fault to trace: said in words, with no stack trace.
    throw containerStartTimeout(error) ?? error;
  }
};

/**
 * A run's exit (a stop by SIGINT or SIGTERM, a crash): removes the scratch worktrees and `sandcastle/*` branches this
 * process opened (`openOrAbandon` recorded them) and no run resumes. Not when `stoppedOnGuard` (a guard stop leaves
 * them for a person, `sandcastle clean` removing them once the stop is dealt with), and not when `check` - the run's
 * `.git` check at this moment - throws: a worktree's records may then be a sandbox's doing, and git must not run in
 * it. An earlier run's leftover is never in the record. Never throws; what it leaves - one git fails to remove, or every
 * one when the check throws - it names in one stderr line, with `sandcastle clean`.
 */
export const removeOwnScratchOnExit = (project: Project, check: (when: string) => unknown, stoppedOnGuard: boolean): string[] => {
  if (stoppedOnGuard || !ownScratchWorktrees().size) return [];
  // The stop line promised the removal, so whatever is left is said here, on stderr: console.error writes synchronously
  // from an `exit` listener, where nothing asynchronous runs.
  const sayLeft = (paths: string[], branches: string[] = []) => {
    if (paths.length) console.error(`Left ${paths.length === 1 ? "this throwaway worktree" : "these throwaway worktrees"} for \`sandcastle clean\`: ${paths.join(", ")}`);
    if (branches.length) console.error(`Left ${branches.length === 1 ? "this throwaway branch" : "these throwaway branches"} for \`sandcastle clean\`: ${branches.join(", ")}`);
  };
  try {
    // First: a process a sandbox left running could write the shared `.git` between the check and the removal.
    for (const path of ownScratchWorktrees()) removeSandboxContainer(path);
    check("at the run's exit");
    const { removed, left, branchesLeft } = removeScratchWorktrees(project, worktreeRefusal(project), ownScratchWorktrees());
    sayLeft(left.map((l) => l.path), branchesLeft.map((l) => `${l.branch} (${l.reason})`));
    return removed;
  } catch {
    try {
      sayLeft([...ownScratchWorktrees()].filter((path) => existsSync(path)));
    } catch {
      /* an exit handler has no one else to tell */
    }
    return [];
  }
};

// ---------------------------------------------------------------------------
// 3. What lands. A green branch that changes how the repo executes - hooks,
// CI, agent settings, install scripts - is never merged automatically: the
// gates ran the branch's own scripts, so they cannot vouch for it. It is left
// standing for a human merge.
// ---------------------------------------------------------------------------

/** A protected-path rule; `fixed` ones hold whatever the project's `unheldPaths` says. */
export type ProtectedRule = PathRule & { fixed?: boolean };
const rule = (kind: PathRule["kind"], runner: string, fixed: boolean, ...values: string[]): ProtectedRule[] =>
  values.map((value) => ({ kind, value, runner, ...(fixed ? { fixed } : {}) }));

// Each entry names what runs it on the host: the gates ran the branch's own copy in a sandbox, so they cannot vouch for
// it. A `dir` rule also holds a file or symlink committed under the directory's own name (a bare `.codex` link); a
// `prefix` covers every extension (`.huskyrc` holds `.huskyrc.json`). The fixed entries are the kit's own guards and
// what runs the moment a shell enters the directory: a project's `unheldPaths` cannot let one land.
const DEFAULT_PROTECTED: ProtectedRule[] = [
  ...rule("dir", "git commit hooks", true, ".husky/", ".githooks/"),
  ...rule("dir", "CI, with the repository's secrets", true, ".github/"),
  ...rule("dir", "the kit's own config and guards", true, ".sandcastle/"),
  ...rule("prefix", "Claude Code's settings and hooks, on the host", true, ".claude/settings.json", ".claude/settings.local.json"),
  ...rule("dir", "Claude Code's settings and hooks, on the host", true, ".claude/hooks/"),
  ...rule("prefix", "direnv, mise and asdf, on entering the directory", true, ".envrc", ".mise.", "mise.toml", "mise.local.toml", ".tool-versions"),
  ...rule("prefix", "git's checkout filters and submodules", false, ".gitmodules", ".gitattributes"),
  // Claude Code loads skills, agents, commands, output styles and whatever comes next from `.claude/`, in a package
  // directory too, and their frontmatter can carry hooks that run on the host.
  ...rule("basename", "Claude Code: skills, agents and commands, whose frontmatter can run hooks", false, ".claude/"),
  ...rule("prefix", "the agents' MCP servers and config", false, ".mcp.json", "opencode.json"),
  ...rule("dir", "the agents' MCP servers and config", false, ".codex/", ".agents/", ".opencode/"),
  ...rule("dir", "the editor, on opening the folder", false, ".vscode/", ".devcontainer/"),
  // pnpm `require`s `.pnpmfile.cjs` on every install; `.yarnrc` (Yarn 1's `yarn-path`, and `.yarnrc.yml`'s
  // `yarnPath`) names the yarn binary, which lives in `.yarn/releases/`; bun preloads what `bunfig.toml` names.
  ...rule("prefix", "the package manager, at the next install", false, ".npmrc", "pnpm-workspace.yaml", ".pnpmfile.", ".yarnrc"),
  ...rule("dir", "the package manager, at the next install", false, ".yarn/releases/", ".yarn/plugins/"),
  ...rule("file", "the package manager, at the next install", false, "bunfig.toml"),
  // Commit-hook runners' own config: their commands run on the host at the person's next commit. lefthook reads
  // `lefthook`, `.lefthook` and the `-local` variants (yml, yaml, json, toml) at the root and in `.config/`; husky 4
  // reads `.huskyrc*` and `husky.config.*`; simple-git-hooks `.simple-git-hooks.*` and `simple-git-hooks.*`. lefthook
  // also runs the scripts in its `source_dir` and `source_dir_local`, `.lefthook/` and `.lefthook-local/` by default.
  ...rule("prefix", "the commit-hook runner, at the next commit", false,
    ".lintstagedrc", "lint-staged.config.", ".pre-commit-config.yaml",
    "lefthook.", "lefthook-local.", ".lefthook.", ".lefthook-local.", ".config/lefthook.", ".config/lefthook-local.",
    ".huskyrc", "husky.config.", ".simple-git-hooks.", "simple-git-hooks."),
  ...rule("dir", "the commit-hook runner, at the next commit", false, ".lefthook/", ".lefthook-local/"),
];

// Root dot entries that no tool runs: ignore lists, editor whitespace, a runtime's version pin, an empty marker and
// yarn's package archives. Any other dot entry at the root is held, because a new tool's config usually lives there and
// a list of the dangerous ones is always one tool behind.
export const INERT_ROOT_ENTRIES: PathRule[] = [
  ...[".gitignore", ".gitkeep", ".editorconfig", ".nvmrc", ".node-version", ".prettierignore", ".eslintignore", ".dockerignore", ".mailmap"]
    .map((value): PathRule => ({ kind: "file", value, runner: "nothing" })),
  { kind: "dir", value: ".yarn/cache/", runner: "nothing" },
];
const rootDot = (path: string) => {
  const key = hostKey(path);
  return typeof key === "string" && key.startsWith(".");
};
// The tracked directory the local `core.hooksPath` names: its scripts run on the person's own next commit as the
// defaults' `.husky/` and `.githooks/` do, and the start takes such a path without a question after a clean end.
const hooksDirProtected = (project: Project): string[] => {
  // The same derivation as the sandboxes' pin: the exact absolute form a worktree tool writes still names the directory.
  const value = pinnedHooksPath(project.root);
  if (!value) return [];
  const dir = `${value.split("/").filter((p) => p && p !== ".").join("/")}/`;
  return DEFAULT_PROTECTED.some((r) => r.value === dir) ? [] : [dir];
};
// A project entry ending in `/` is a directory, which also covers a file or symlink committed under its own name; any
// other `protectedPaths` entry keeps its prefix match.
const ruleFor = (value: string, runner: string): PathRule => ({ kind: value.endsWith("/") ? "dir" : "prefix", value, runner });
/**
 * The protected paths as rules: the defaults, the tracked `core.hooksPath` directory and the project's `protectedPaths`.
 * The hooks directory and the project's own entries are fixed: `unheldPaths` releases only the kit's defaults.
 */
export const protectedRules = (project: Project): ProtectedRule[] => [
  ...DEFAULT_PROTECTED,
  ...hooksDirProtected(project).map((v) => ({ ...ruleFor(v, "git commit hooks"), fixed: true })),
  ...(project.protectedPaths ?? []).map((v) => ({ ...ruleFor(v, "the project's protectedPaths"), fixed: true })),
];
// What a project's `unheldPaths` lets land. Exact, unlike `protectedPaths`' prefixes: `.prettierrc.json` releases
// that file and not `.prettierrc.json5`, so a release is never wider than the person wrote.
const unheldRules = (project: Project): PathRule[] =>
  (project.unheldPaths ?? []).map((value) => ({ kind: value.endsWith("/") ? "dir" : "file", value, runner: "the project's unheldPaths" }));
const MANIFEST_RULE: PathRule = { kind: "basename", value: "package.json", runner: "the package manager's install scripts" };
// The top-level `package.json` keys a commit-hook runner reads its commands from (the same config as the rc files
// above), held when their value differs between the base and the branch. `gitHooks` is yorkie's (Vue CLI), `precommit`
// the pre-commit package's other spelling.
const HOOK_RUNNER_KEYS = ["lint-staged", "husky", "simple-git-hooks", "pre-commit", "precommit", "gitHooks"];
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepare", "prepublish", "prepack", "postpack"];

/**
 * The prompts' `{{KIT_PROTECTED}}`: the protected paths (the rule table, the root dot entries, and the project's
 * `protectedPaths` and `unheldPaths`) and what a change to one costs. An agent that is not told adds a comment to one
 * for no reason, and the branch it spent a pipeline on is held for a person. The review is told to revert such a change when the ticket did not need it.
 */
export const protectedPathsNote = (project: Project, role: "implement" | "review"): string => {
  const code = (values: string[]) => values.map((v) => `\`${v}\``).join(", ");
  const list = protectedRules(project).map((r) => (r.kind === "basename" ? `\`${r.value}\` (at any depth)` : `\`${r.value}\``)).join(", ");
  const unheld = project.unheldPaths ?? [];
  const ask =
    role === "review"
      ? "If the branch changes one and the ticket did not need that change, revert it in a commit of your own: the rest of the work then lands by itself."
      : "Change one only when the ticket needs it, never for a comment, a tidy-up or a formatting fix on the side.";
  return (
    "# Protected paths\n\n" +
    `A change to any of these paths, or to an install-time script in a \`package.json\` (${INSTALL_SCRIPTS.map((s) => `\`${s}\``).join(", ")}) or its commit-hook runner keys (${HOOK_RUNNER_KEYS.map((k) => `\`${k}\``).join(", ")}), holds the whole branch for a person to merge by hand, however good the rest of the work: ${list}. ` +
    `So does any other new or changed entry at the root whose name starts with a dot (a \`.foorc\`, a \`.config/\`), except ${code(INERT_ROOT_ENTRIES.map((r) => r.value))}. ` +
    (unheld.length ? `This project's \`unheldPaths\` lets these land all the same: ${code(unheld)}; never a path under ${code(protectedRules(project).filter((r) => r.fixed).map((r) => r.value))}. ` : "") +
    "Matching ignores case, and a directory also covers a file or symlink of its own name (`.codex` as well as `.codex/`). " +
    `${ask}\n`
  );
};

/**
 * The files among `files` that lie in a protected path (the default set and the project's `protectedPaths`), matched
 * on the form the host resolves (`hostKey`): a macOS or Windows host runs `.Husky/pre-commit` as `.husky/`'s. The
 * files come back as given, so a hold names the real file.
 */
export const protectedAmong = (project: Project, files: string[]): string[] => {
  const rules = protectedRules(project);
  // An unnormalisable path comes back from every matchRules call, so it is held by the fixed rules and never released.
  const fixed = new Set(matchRules(files, rules.filter((r) => r.fixed)));
  const held = new Set(matchRules(files, rules.filter((r) => !r.fixed)));
  for (const f of files) if (rootDot(f) && !matchRules([f], INERT_ROOT_ENTRIES).length) held.add(f);
  const released = new Set(matchRules(files, unheldRules(project)));
  return files.filter((f) => fixed.has(f) || (held.has(f) && !released.has(f)));
};

/**
 * The protected files a ticket body's `Touches:` line names, read against the base branch's tree.
 * A branch holds for these however good its work, so a ticket that declares one is warned about
 * before it costs a pipeline. Only a hint: the line is agent-written, and `package.json`'s
 * install scripts cannot be read from it.
 */
export const protectedTouches = (project: Project, body: string): string[] =>
  protectedAmong(project, expandTouches(project.root, project.baseBranch, parseTouches(body)));

/**
 * `protectedTouches`, and the protected files the ticket's kept branch `agent/issue-<id>` changes:
 * the paths a requeue's earlier hold was for, which the Touches line may never have named.
 */
export const protectedForTicket = (project: Project, id: string, body: string): string[] => {
  const paths = protectedTouches(project, body);
  const branch = `agent/issue-${id}`;
  try {
    sh("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], project.root);
    const v = protectedChanges(project, branch);
    for (const p of refuses(v) ? (v.paths ?? []) : []) if (!paths.includes(p)) paths.push(p);
  } catch {
    // No branch, or an unreadable one: the Touches line alone.
  }
  return paths;
};

/** What `queue --lint` and `requeue` say of a ticket whose work lies in a protected path. */
export const protectedWarning = (paths: string[]) =>
  `will always be held; merge by hand: ${paths.join(", ")} is protected, so a run holds the branch for a person however good the work, and a re-run holds it again`;

/**
 * What the start of a run says of each ticket whose Touches line names a protected path: it still
 * runs, only its merge is a person's. A body with no Touches line reads no tree.
 */
export const protectedPlanLines = (project: Project, tickets: { id: string; body?: string }[], ref: (id: string) => string): string[] =>
  tickets.flatMap((t) => {
    const paths = parseTouches(t.body ?? "").length ? protectedTouches(project, t.body ?? "") : [];
    return paths.length ? [`${ref(t.id)} will be held for a person to merge (${paths.join(", ")})`] : [];
  });

// Every host read of a branch turns object substitution off on the call itself: a sandbox can write
// `refs/replace/` in the shared `.git`, and host git that honours it judges a benign commit while the real one
// lands (#992). On the call, not only in the process: `land`, `preview` and `queue --lint` do not all pin first.
const READ = ["-c", "core.useReplaceRefs=false", "-c", "core.quotePath=false"];
// Untrimmed: a symlink's target is its blob's bytes exactly, and `sh` trims.
const gitRaw = (root: string, args: string[]) => execFileSync("git", [...READ, ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 });

/** One entry of `git diff --raw`: a path with its mode and blob on each side; an absent side is mode `000000`. */
export type BranchEntry = { path: string; oldMode: string; newMode: string; oldOid: string; newOid: string; status: string };

const RAW = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([ACDMRTUX])[0-9]*$/;

/**
 * What `tip` changes since it left `base`, read once for every landing guard. `tip` is the exact commit the gates
 * passed, never the branch name, so the verdict is about what lands. `--raw` gives each side's mode and blob: modes
 * show symlinks and gitlinks, and the blobs are read by id, never by a path through a ref. `--no-renames` lists a
 * rename as the delete of its source and the add of its target (paired, only the target is named, and a protected
 * file moved away goes unseen), and `-z` with `core.quotePath=false` returns a non-ASCII name raw. A git failure or a
 * line that does not parse is `unknown`: a reader that cannot tell holds.
 */
export const branchChanges = (project: Project, base: string, tip: string): BranchEntry[] | Verdict => {
  let out: string;
  try {
    guardFault("branch-changes");
    out = gitRaw(project.root, ["diff", "--raw", "-z", "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv", `${base}...${tip}`, "--"]);
  } catch (error) {
    return readerFailed(`git diff ${base}...${tip}`, error);
  }
  const fields = out.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const entries: BranchEntry[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const m = RAW.exec(fields[i]);
    const path = fields[i + 1];
    if (!m || path === undefined) return { kind: "unknown", code: "reader-failed", detail: `git diff ${base}...${tip}: unparseable line ${JSON.stringify(fields[i].slice(0, 120))}` };
    entries.push({ path, oldMode: m[1], newMode: m[2], oldOid: m[3], newOid: m[4], status: m[5] });
  }
  return entries;
};

const SYMLINK = "120000";
const GITLINK = "160000";
const hasBlob = (mode: string) => mode.startsWith("100") || mode === SYMLINK;

// A symlink's target, resolved against its own directory as the host would follow it: absolute or out of the
// repository is held whatever it names, and in it, held when it names a protected path or a `.git` (a link to
// `.git/hooks/pre-commit` is one a script or an editor may write through), in any case the host folds.
// `undefined`: it may land.
const symlinkHold = (project: Project, e: BranchEntry): string | undefined => {
  const target = gitRaw(project.root, ["cat-file", "blob", e.newOid]);
  if (target.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(target) || target.startsWith("\\")) return `${e.path} (symlink to ${target}, outside the repository)`;
  const resolved = posix.normalize(posix.join(posix.dirname(e.path), target));
  if (resolved === ".." || resolved.startsWith("../")) return `${e.path} (symlink to ${target}, outside the repository)`;
  if (resolved === "." || matchRules([resolved], protectedRules(project)).length) return `${e.path} (symlink to ${target}, a protected path)`;
  const key = hostKey(resolved);
  if (typeof key !== "string" || key.split("/").includes(".git")) return `${e.path} (symlink to ${target}, into .git)`;
  return undefined;
};

// One side of a changed `package.json`, read by blob id: absent is `{}`, and anything but a JSON object is
// `undefined` - not readable as a manifest, so what it runs at install is not known. A blob git cannot read throws, to
// `protectedChanges`' catch: the reader failed, which is not the same as a manifest that does not parse.
const manifestAt = (project: Project, mode: string, oid: string): Record<string, any> | undefined => {
  if (mode === "000000") return {};
  if (!mode.startsWith("100")) return undefined;
  guardFault("manifest");
  const text = gitRaw(project.root, ["cat-file", "blob", oid]);
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Whether `tip` changes how the repo executes on the host: a protected path, a symlink into one or out of the
 * repository, a gitlink, or a `package.json` install script or hook runner's key. `refuse` names each held entry
 * as git holds it; `unknown` (held too) when the branch or a manifest could not be read.
 */
export const protectedChanges = (project: Project, tip: string): Verdict => {
  const entries = branchChanges(project, project.baseBranch, tip);
  if (!Array.isArray(entries)) return entries;
  try {
    const hits: { path: string; code: ReasonCode }[] = protectedAmong(project, entries.map((e) => e.path)).map((path) => ({ path, code: "protected-path" }));
    for (const e of entries) {
      if (e.newMode === GITLINK || e.oldMode === GITLINK) hits.push({ path: `${e.path} (gitlink: submodules are not supported in sandboxes)`, code: "gitlink" });
      else if (e.newMode === SYMLINK && !hits.some((h) => h.path === e.path)) {
        const hold = symlinkHold(project, e);
        if (hold) hits.push({ path: hold, code: "symlink-entry" });
      }
    }
    // package.json only when an install-time script or a hook runner's key changed.
    const manifests = new Set(matchRules(entries.map((e) => e.path), [MANIFEST_RULE]));
    for (const e of entries.filter((x) => manifests.has(x.path))) {
      const [a, b] = [manifestAt(project, e.oldMode, e.oldOid), manifestAt(project, e.newMode, e.newOid)];
      if (!a || !b) {
        hits.push({ path: `${e.path} (does not parse as a manifest on the ${!a ? "base" : "branch"})`, code: "manifest-unparseable" });
        continue;
      }
      const [sa, sb] = [a.scripts ?? {}, b.scripts ?? {}];
      const moved = INSTALL_SCRIPTS.filter((s) => sa[s] !== sb[s]);
      if (moved.length) hits.push({ path: `${e.path} (scripts: ${moved.join(", ")})`, code: "protected-path" });
      const runners = HOOK_RUNNER_KEYS.filter((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
      if (runners.length) hits.push({ path: `${e.path} (${runners.join(", ")})`, code: "protected-path" });
    }
    if (!hits.length) return ALLOW;
    // A manifest that could not be read is not known to be safe: the verdict says so even beside a plain hold.
    const unread = hits.find((h) => h.code === "manifest-unparseable");
    const paths = hits.map((h) => h.path);
    return { kind: unread ? "unknown" : "refuse", code: (unread ?? hits[0]).code, detail: paths.join(", "), paths };
  } catch (error) {
    return readerFailed(`reading ${tip}`, error);
  }
};

// GitHub warns on a file over 50 MB and refuses a push with one over 100 MB, and a blob that size
// stays in the history for good. A branch that adds or grows one is held like a protected path.
const LARGE_BYTES = 50 * 1024 * 1024;
/** Whether `tip` adds or grows a file over 50 MB, read by blob id; a size that cannot be read holds. */
export const largeFiles = (project: Project, tip: string): Verdict => {
  const entries = branchChanges(project, project.baseBranch, tip);
  if (!Array.isArray(entries)) return entries;
  const paths: string[] = [];
  for (const e of entries.filter((x) => x.status !== "D" && hasBlob(x.newMode))) {
    let out: string;
    try {
      guardFault("size");
      out = gitRaw(project.root, ["cat-file", "-s", e.newOid]).trim();
    } catch (error) {
      return readerFailed(`the size of ${e.path}`, error);
    }
    // `Number("")` is 0 and `NaN > LIMIT` is false: an answer that is not a size would pass the file.
    if (!/^\d+$/.test(out)) return { kind: "unknown", code: "reader-failed", detail: `the size of ${e.path}: ${JSON.stringify(out.slice(0, 80))}` };
    const bytes = Number(out);
    if (bytes > LARGE_BYTES) paths.push(`${e.path} (${Math.round(bytes / 1024 / 1024)} MB)`);
  }
  return paths.length ? { kind: "refuse", code: "large-file", detail: paths.join(", "), paths } : ALLOW;
};

/** Why a large file needs a person, and what else to do with it. */
export const largeFilesNote = (files: string[]) =>
  `adds ${files.join(", ")}, over GitHub's 50 MB file warning (it refuses a push with a file over 100 MB), and a file that size stays in the history for good. Merge it by hand if it belongs in git; otherwise keep it out (Git LFS, or a step that downloads it)`;

// ---------------------------------------------------------------------------
// One run per project at a time: two would take the same queue, the same
// branches and merge into the same checkout.
// ---------------------------------------------------------------------------

// Held by this process: a second turn of one `sandcastle run` would otherwise find its own
// live pid in the lock and refuse.
const heldLocks = new Set<string>();

export const lockRun = (project: Project) => {
  const file = join(project.root, ".sandcastle/logs/run.lock");
  if (heldLocks.has(file)) return;
  // A project's first run has no logs/ yet - init does not create it.
  mkdirSync(join(project.root, ".sandcastle/logs"), { recursive: true });
  const { mine, owner } = takeLock(file, project.name);
  if (!mine) {
    throw new OperatorError(
      owner
        ? `Another sandcastle run of this project is live (pid ${owner}). One run per project at a time: wait for it to end (\`sandcastle status\` shows it), or stop it with Ctrl-C in its terminal, then try again.`
        : "Another sandcastle run of this project is starting. One run per project at a time: try again once it has started (`sandcastle status` shows it).",
    );
  }
  heldLocks.add(file);
  process.on("exit", () => releaseLock(file, mine));
};

/**
 * The first thing a command that runs host git over the shared `.git` does (`run`, `land`, `gates`, `clean`): takes
 * the run lock, then stops what a killed run's sandboxes left working. A container left alive can still write the
 * shared `.git` until it is reaped, so a baseline check or a pin made before the reap could be followed by a timed
 * write that is neither refused nor pinned, and would become the fingerprint the first open is compared with. The
 * reap is only safe under the lock (no live run owns a container then), so a refused lock reaps nothing.
 */
export const holdAndReap = (project: Project) => {
  lockRun(project);
  reapOrphans(project);
};
