// .githooks/commit-msg holds the commit subject to Conventional Commits, the rule AGENTS.md used
// to ask for in prose. The subjects git and the kit write themselves must pass: a landing's
// `Merge <branch> (closes #N)`, an agent's base merge, a revert, a fixup.
//
//   pnpm test:file test/commit-msg-hook.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { mergeSubject } from "../src/landing.ts";

const HOOK = join(dirname(dirname(fileURLToPath(import.meta.url))), ".githooks", "commit-msg");
const dir = mkdtempSync(join(tmpdir(), "commit-msg-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const passes = (message: string) => {
  const file = join(dir, "MSG");
  writeFileSync(file, message);
  return spawnSync("sh", [HOOK, file], { encoding: "utf8" }).status === 0;
};

test("a Conventional Commit subject passes, with or without a scope or a body", () => {
  for (const m of ["fix: stop the run", "feat(cli)!: drop a flag", "chore(release): v0.28.0", "docs: x\n\nwhy it changed\n", "merge: main into agent/issue-825 (#825)"]) {
    assert.ok(passes(m), m);
  }
});

test("git's own subjects and the kit's landing subject pass", () => {
  for (const m of [mergeSubject("agent/issue-7", "#7"), "Merge branch 'main' into x", 'Revert "fix: stop the run"', "fixup! fix: stop the run"]) {
    assert.ok(passes(m), m);
  }
});

test("git's comment lines and leading blank lines are skipped before the subject", () => {
  assert.ok(passes("# Please enter the commit message\n\nfix: stop the run\n"));
  assert.ok(!passes("# fix: only a comment\n\nstop the run\n"));
});

test("a subject without a known type, or without its space, is refused", () => {
  for (const m of ["Stop the run", "fixed: stop the run", "fix:stop the run", "fix(cli) stop the run", ""]) {
    assert.ok(!passes(m), JSON.stringify(m));
  }
});
