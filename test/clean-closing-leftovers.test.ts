// `sandcastle clean` removes the `.closing-<uuid>` directories Sandcastle (0.20.0 on) leaves under `.sandcastle/worktrees/`
// when the delete of a closed worktree fails or is cut short: git no longer lists them, and the library's own sweep is
// in the prune the kit's patch switches off (#711). A temp git repo; no Docker, model or network.
//
//   pnpm test:file test/clean-closing-leftovers.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Project } from "../src/config.ts";
import { cleanProject } from "../src/sandbox.ts";

const ID = "0b9a2c4e-1f3d-4a5b-8c7d-6e5f4a3b2c1d";

const setUp = () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sandcastle-closing-")));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const worktrees = join(root, ".sandcastle/worktrees");
  mkdirSync(worktrees, { recursive: true });
  return { project: { root, name: "demo", baseBranch: "main" } as Project, worktrees };
};

test("a worktree Sandcastle moved aside and did not finish deleting is removed, and nothing else beside it", () => {
  const { project, worktrees } = setUp();
  const leftover = join(worktrees, `.closing-${ID}`);
  mkdirSync(join(leftover, "node_modules/x"), { recursive: true });
  writeFileSync(join(leftover, "node_modules/x/index.js"), "x\n");
  mkdirSync(join(worktrees, "by-hand"));
  mkdirSync(join(worktrees, ".closing-notes"));

  const result = cleanProject(project, false);
  assert.deepEqual(result.worktrees, [leftover]);
  assert.deepEqual(result.left, []);
  assert.equal(existsSync(leftover), false);
  assert.ok(existsSync(join(worktrees, "by-hand")) && existsSync(join(worktrees, ".closing-notes")), "a directory of another name is not the kit's to remove");
});

test("a link of that name is removed as a link: what it points at stays", () => {
  const { project, worktrees } = setUp();
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "sandcastle-outside-")));
  writeFileSync(join(outside, "kept.txt"), "kept\n");
  const link = join(worktrees, `.closing-${ID}`);
  symlinkSync(outside, link);

  cleanProject(project, false);
  assert.equal(lstatSync(link, { throwIfNoEntry: false }), undefined);
  assert.equal(readFileSync(join(outside, "kept.txt"), "utf8"), "kept\n");
});

test("one that cannot be deleted is left with its reason, and the clean goes on", { skip: process.getuid?.() === 0 && "root deletes anything" }, () => {
  const { project, worktrees } = setUp();
  const leftover = join(worktrees, `.closing-${ID}`);
  const locked = join(leftover, "cache");
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(locked, "file"), "x\n");
  chmodSync(locked, 0o555);
  try {
    const result = cleanProject(project, false);
    assert.deepEqual(result.worktrees, []);
    assert.deepEqual(result.left.map((l) => l.path), [leftover]);
    assert.match(result.left[0]!.reason, /EACCES|EPERM|ENOTEMPTY/);
  } finally {
    chmodSync(locked, 0o755);
  }
});
