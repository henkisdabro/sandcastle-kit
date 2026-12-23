// The kit's own host clean-up of worktrees and of git's records of them (src/worktree-removal.ts), held to what Sandcastle
// 0.20.0 does at a close (upstream 431582a): it deletes what it was asked to and nothing else, a start refuses records
// git did not make, and no refusal or failed step costs uncommitted work. Temp repositories; no Docker, model or network.
//
//   pnpm test:file test/host-worktree-removal.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { createBindMountSandboxProvider, createSandbox } from "@ai-hero/sandcastle";
import type { Project } from "../src/config.ts";
import { runKit } from "./cli-spawn.ts";

process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "sandcastle-test-"));
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "sandcastle-test-"));
const { assertGitConfigBaseline, assertGitUnchanged, gitFingerprint, openOrAbandon } = await import("../src/guard.ts");
const { cleanProject } = await import("../src/sandbox.ts");
const { pruneWorktreeRecords, removeWorktree } = await import("../src/worktree-removal.ts");

const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

/** The records git, or the kit, left: an empty `.git/worktrees` and none read alike. */
const recordsIn = (dir: string) => (existsSync(dir) ? readdirSync(dir).sort() : []);

const setUp = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sandcastle-host-removal-")));
  const git = (...args: string[]) => execFileSync(REAL_GIT, ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "T");
  git("config", "user.email", "t@example.com");
  git("config", "commit.gpgsign", "false");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "sandcastle-outside-")));
  mkdirSync(join(outside, "project"));
  writeFileSync(join(outside, "project/kept.txt"), "kept\n");
  const worktrees = join(root, ".sandcastle/worktrees");
  const add = (name: string, branch: string, ...flags: string[]) => {
    git(...flags, "worktree", "add", "-q", "-b", branch, join(worktrees, name));
    return join(worktrees, name);
  };
  return {
    root,
    git,
    add,
    worktrees,
    records: join(root, ".git/worktrees"),
    outside,
    intact: () => existsSync(join(outside, "project/kept.txt")),
    project: { root, name: "demo", baseBranch: "main" } as Project,
  };
};

test("a prune drops the record of a worktree that is gone, and keeps a live one, a locked one and one with a relative path", () => {
  const r = setUp();
  rmSync(r.add("gone", "a"), { recursive: true });
  r.add("live", "b");
  const locked = r.add("locked", "c");
  r.git("worktree", "lock", locked);
  rmSync(locked, { recursive: true });
  r.add("empty", "e");
  writeFileSync(join(r.records, "empty/gitdir"), "");
  r.add("relative", "d", "-c", "worktree.useRelativePaths=true");
  pruneWorktreeRecords(r.root);
  assert.deepEqual(readdirSync(r.records).sort(), ["live", "locked", "relative"]);
  assert.deepEqual(readdirSync(r.worktrees).sort(), ["empty", "live", "relative"], "nothing is left aside");
  r.git("branch", "-D", "a");
});

test("a prune touches nothing beyond the records themselves", () => {
  const r = setUp();
  r.add("live", "b");
  symlinkSync(r.outside, join(r.records, "other"));
  pruneWorktreeRecords(r.root);
  assert.ok(r.intact());
  assert.ok(existsSync(join(r.records, "live")));
});

test("a prune with no record, and one outside a repository, do nothing and never throw", () => {
  pruneWorktreeRecords(setUp().root);
  pruneWorktreeRecords(mkdtempSync(join(tmpdir(), "sandcastle-plain-")));
});

test("a removed worktree takes its record with it, uncommitted files too, and frees its branch", () => {
  const r = setUp();
  const path = r.add("one", "agent/issue-1");
  writeFileSync(join(path, "scratch.txt"), "x\n");
  removeWorktree(r.root, path);
  assert.equal(existsSync(path), false);
  assert.deepEqual(readdirSync(r.worktrees), []);
  assert.deepEqual(recordsIn(r.records), []);
  r.git("branch", "-D", "agent/issue-1");
});

test("a worktree whose directory is gone already has its record dropped", () => {
  const r = setUp();
  const path = r.add("one", "agent/issue-1");
  rmSync(path, { recursive: true });
  removeWorktree(r.root, path);
  assert.deepEqual(recordsIn(r.records), []);
});

test("a locked worktree, and one whose record is not its own, are left whole with the reason", () => {
  const r = setUp();
  const locked = r.add("locked", "a");
  r.git("worktree", "lock", locked);
  assert.throws(() => removeWorktree(r.root, locked), /locked/);
  assert.ok(existsSync(join(locked, ".git")) && existsSync(join(r.records, "locked")));

  const swapped = r.add("swapped", "b");
  writeFileSync(join(swapped, "work.txt"), "uncommitted\n");
  renameSync(join(r.records, "swapped"), join(r.root, "aside"));
  symlinkSync(r.outside, join(r.records, "swapped"));
  assert.throws(() => removeWorktree(r.root, swapped), /record/);
  assert.ok(r.intact());
  assert.equal(readFileSync(join(swapped, "work.txt"), "utf8"), "uncommitted\n");

  const crossed = r.add("crossed", "c");
  writeFileSync(join(crossed, ".git"), `gitdir: ${join(r.records, "locked")}\n`);
  assert.throws(() => removeWorktree(r.root, crossed), /record/);
  assert.ok(existsSync(join(r.records, "locked")), "another worktree's record stays");
});

test("clean leaves what a stray record points at alone", () => {
  const r = setUp();
  symlinkSync(r.outside, join(r.root, ".git/stray"));
  mkdirSync(r.records);
  renameSync(join(r.root, ".git/stray"), join(r.records, "stray"));
  cleanProject(r.project, false);
  assert.ok(r.intact());
});

test("a start refuses a worktree record git did not make, --accept-git-config or not, and says how to remove it", () => {
  const r = setUp();
  r.add("live", "b");
  // A file some tool left there (Finder's .DS_Store) is no reason to stop.
  writeFileSync(join(r.records, ".DS_Store"), "x");
  assert.doesNotThrow(() => assertGitConfigBaseline(r.project, "sandcastle run"));
  assert.doesNotThrow(() => gitFingerprint(r.project));
  symlinkSync(r.outside, join(r.records, "other"));
  for (const accept of [false, true]) assert.throws(() => assertGitConfigBaseline(r.project, "sandcastle run", accept), /NOT STARTED: .*worktrees\/other.*rm /s);
  assert.ok(r.intact() && lstatSync(join(r.records, "other")).isSymbolicLink());
});

test("a run stops on a worktree record git did not make, whatever its name", () => {
  const r = setUp();
  r.add("live", "b");
  // Its `gitdir` reads as a kit sandbox's, which the check of a person's records leaves out.
  writeFileSync(join(r.outside, "gitdir"), `${join(r.worktrees, "agent-issue-9", ".git")}\n`);
  const before = gitFingerprint(r.project);
  symlinkSync(r.outside, join(r.records, "agent-issue-9"));
  assert.throws(() => assertGitUnchanged(r.project, before, "mid-run"), /worktrees\/agent-issue-9 is not a directory/);
});

test("a failed open keeps a worktree with uncommitted work also when git could not list the worktrees first", async () => {
  const r = setUp();
  const kept = r.add("agent-issue-3", "agent/issue-3");
  writeFileSync(join(kept, "work.txt"), "uncommitted\n");
  const bin = mkdtempSync(join(tmpdir(), "sandcastle-git-once-"));
  // The first `worktree list` fails, as on a loaded machine; every later one answers.
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in *"worktree list"*) if [ ! -e "${bin}/asked" ]; then : > "${bin}/asked"; exit 128; fi ;; esac\nexec ${JSON.stringify(REAL_GIT)} "$@"\n`);
  writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 0\n");
  for (const f of ["git", "docker"]) chmodSync(join(bin, f), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${before}`;
  try {
    await assert.rejects(openOrAbandon(r.project, "agent/issue-3", async () => { throw new Error("did not open"); }), /did not open/);
  } finally {
    process.env.PATH = before;
  }
  assert.equal(readFileSync(join(kept, "work.txt"), "utf8"), "uncommitted\n");
});

test("a reused worktree with uncommitted work survives an open whose worktree hook fails", async () => {
  const r = setUp();
  const kept = r.add("agent-issue-4", "agent/issue-4");
  writeFileSync(join(kept, "work.txt"), "uncommitted\n");
  const sandbox = createBindMountSandboxProvider({ name: "never", create: async () => { throw new Error("not reached"); } });
  const hooks = { host: { onWorktreeReady: [{ command: "exit 7" }] } };
  // Sandcastle warns on stderr that the worktree it reuses has uncommitted changes.
  const warn = console.warn;
  const error = console.error;
  console.warn = console.error = () => {};
  try {
    await assert.rejects(openOrAbandon(r.project, "agent/issue-4", () => createSandbox({ cwd: r.root, branch: "agent/issue-4", baseBranch: "main", sandbox, hooks })), /exit/);
  } finally {
    console.warn = warn;
    console.error = error;
  }
  assert.equal(readFileSync(join(kept, "work.txt"), "utf8"), "uncommitted\n");
});

test("only a worktree under .sandcastle/worktrees/ is ever removed", () => {
  const r = setUp();
  const own = join(r.root, "by-hand");
  r.git("worktree", "add", "-q", "-b", "mine", own);
  assert.throws(() => removeWorktree(r.root, own), /not under/);
  mkdirSync(r.worktrees, { recursive: true });
  symlinkSync(own, join(r.worktrees, "mine"));
  assert.throws(() => removeWorktree(r.root, join(r.worktrees, "mine")), /do not name each other/);
  assert.ok(existsSync(join(own, ".git")));
});

test("a project that is itself a linked worktree, or sits under a symlinked path, removes and prunes as any other", () => {
  const r = setUp();
  const linked = join(r.root, "linked");
  r.git("worktree", "add", "-q", "-b", "linked", linked);
  const one = join(linked, ".sandcastle/worktrees/one");
  r.git("-C", linked, "worktree", "add", "-q", "-b", "one", one);
  removeWorktree(linked, one);
  assert.equal(existsSync(one), false);
  assert.deepEqual(recordsIn(r.records), ["linked"]);

  const alias = join(realpathSync(mkdtempSync(join(tmpdir(), "sandcastle-alias-"))), "project");
  symlinkSync(r.root, alias);
  r.add("two", "two", "-c", "worktree.useRelativePaths=true");
  assert.match(readFileSync(join(r.worktrees, "two/.git"), "utf8"), /^gitdir: \.\./, "git wrote a relative path");
  removeWorktree(alias, join(alias, ".sandcastle/worktrees/two"));
  assert.deepEqual(recordsIn(r.records), ["linked"]);
});

test("the git every command starts runs no maintenance, clean's as much as a run's", () => {
  const r = setUp();
  const bin = mkdtempSync(join(tmpdir(), "sandcastle-git-seen-"));
  writeFileSync(join(bin, "git"), `#!/bin/sh\n${JSON.stringify(REAL_GIT)} config --get maintenance.auto >> "${bin}/seen" 2>/dev/null || echo unset >> "${bin}/seen"\nexec ${JSON.stringify(REAL_GIT)} "$@"\n`);
  writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 0\n");
  for (const f of ["git", "docker"]) chmodSync(join(bin, f), 0o755);
  mkdirSync(join(r.root, ".sandcastle"), { recursive: true });
  writeFileSync(join(r.root, ".sandcastle/config.ts"), `export default { name: "fixture", gates: [{ name: "test", command: "true" }] };\n`);
  // Without the pairs the test preload sets, `maintenance.auto=false` among them, and with one that says the opposite.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(k)));
  const ran = runKit(["clean"], { cwd: r.root, encoding: "utf8", env: { ...env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "maintenance.auto", GIT_CONFIG_VALUE_0: "true", PATH: `${bin}${delimiter}${process.env.PATH}` } });
  assert.equal(ran.status, 0, ran.stderr);
  const seen = readFileSync(join(bin, "seen"), "utf8").trim().split("\n");
  assert.ok(seen.length > 3);
  assert.deepEqual([...new Set(seen)], ["false"]);
});
