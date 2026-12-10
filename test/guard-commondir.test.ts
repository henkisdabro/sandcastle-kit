// The shared-.git check covers the main checkout's `.git/commondir`, which git follows in any git directory: one that names
// anything but the repository itself stops the run, before any git command runs (git fails on a bad one and hangs on a
// FIFO). Absent and a file holding `.` or `./` read alike: Sandcastle creates `./` at each sandbox open (`.` before 0.16.0,
// which a later open rewrites as `./`).
//
//   pnpm test:file test/guard-commondir.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Project } from "../src/config.ts";
import { OperatorError } from "../src/errors.ts";
import { assertCommondir, assertGitUnchanged, GuardStop, gitFingerprint } from "../src/guard.ts";

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(AUTHOR|COMMITTER)_/.test(k)));

const repo = () => {
  const root = join(mkdtempSync(join(tmpdir(), "sandcastle-guard-commondir-")), "project");
  execFileSync("git", ["init", "-q", "-b", "main", root], { env });
  execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "start"], { env });
  return { project: { root, baseBranch: "main" } as Project, file: join(root, ".git", "commondir") };
};

const stopMessage = (project: Project, before: ReturnType<typeof gitFingerprint>) => {
  let said = "";
  assert.throws(
    () => assertGitUnchanged(project, before, "after #1"),
    (e: Error) => ((said = e.message), e instanceof GuardStop && said.startsWith("STOPPED after #1: ")),
  );
  return said;
};

test("a commondir holding . or ./ created mid-run, with or without a line end, does not stop the run", () => {
  const { project, file } = repo();
  const before = gitFingerprint(project);
  for (const [n, text] of [".", ".\n", "./", "./\n"].entries()) {
    writeFileSync(file, text);
    assert.doesNotThrow(() => assertGitUnchanged(project, before, `after #${n + 1}`), JSON.stringify(text));
  }
});

test("a commondir holding . that Sandcastle rewrites as ./ mid-run does not stop the run, and the next start takes it", () => {
  const { project, file } = repo();
  writeFileSync(file, ".\n");
  const before = gitFingerprint(project);
  writeFileSync(file, "./\n");
  assert.doesNotThrow(() => assertGitUnchanged(project, before, "after #1"));
  assert.doesNotThrow(() => assertCommondir(project));
});

test("a commondir holding . and then removed does not stop the run", () => {
  const { project, file } = repo();
  writeFileSync(file, ".");
  const before = gitFingerprint(project);
  rmSync(file);
  assert.doesNotThrow(() => assertGitUnchanged(project, before, "after #1"));
});

test("a commondir rewritten to a missing path stops the run naming it, not with a raw git error", () => {
  const { project, file } = repo();
  writeFileSync(file, ".");
  const before = gitFingerprint(project);
  writeFileSync(file, "../other");
  const said = stopMessage(project, before);
  assert.match(said, /\.git\/commondir changed while sandboxes ran: it names "\.\.\/other"/);
  assert.match(said, /printf \.\/ > \.git\/commondir/);
});

test("a commondir rewritten to another valid repository's .git stops the run naming it", () => {
  const { project, file } = repo();
  const other = repo();
  writeFileSync(file, ".");
  const before = gitFingerprint(project);
  writeFileSync(file, join(other.project.root, ".git"));
  assert.match(stopMessage(project, before), /\.git\/commondir changed while sandboxes ran/);
});

test("a commondir that is a symlink stops the run, saying so", () => {
  const { project, file } = repo();
  const target = join(mkdtempSync(join(tmpdir(), "sandcastle-guard-commondir-target-")), "dot");
  writeFileSync(target, ".");
  const before = gitFingerprint(project);
  symlinkSync(target, file);
  assert.match(stopMessage(project, before), /\.git\/commondir changed while sandboxes ran: it is a symlink/);
});

test("a commondir that is a FIFO stops the run without being opened", { timeout: 10000 }, (t) => {
  const { project, file } = repo();
  const before = gitFingerprint(project);
  try {
    execFileSync("mkfifo", [file]);
  } catch {
    t.skip("mkfifo is not available");
    return;
  }
  assert.match(stopMessage(project, before), /\.git\/commondir changed while sandboxes ran: it is a FIFO/);
});

test("taking a fingerprint on a checkout whose commondir is already wrong refuses with an operator error naming it", () => {
  const { project, file } = repo();
  writeFileSync(file, "../other");
  assert.throws(
    () => gitFingerprint(project),
    (e: Error) => e instanceof OperatorError && !(e instanceof GuardStop) && /\.git\/commondir names "\.\.\/other"/.test(e.message),
  );
});

test("a linked worktree as the project root is not checked: its record is watched as a person's", () => {
  const { project } = repo();
  const wt = join(mkdtempSync(join(tmpdir(), "sandcastle-guard-commondir-wt-")), "linked");
  execFileSync("git", ["-C", project.root, "worktree", "add", "-q", "-b", "side", wt], { env });
  const linked = { root: wt, baseBranch: "main" } as Project;
  assert.doesNotThrow(() => assertCommondir(linked));
  const before = gitFingerprint(linked);
  assert.doesNotThrow(() => assertGitUnchanged(linked, before, "after #1"));
  assert.deepEqual(gitFingerprint(linked).files, before.files);
});
