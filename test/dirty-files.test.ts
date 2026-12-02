// dirtyFiles (src/run.ts) in a throwaway repo: what it names when a merge is refused
// because of the working tree. Pins that staged, unstaged and untracked paths all
// appear, and that a line starting with a space (an unstaged edit, ` M path`) keeps its
// status column - sh() would trim it away. Plain git, so it holds on macOS and Linux.
//
//   pnpm test:file test/dirty-files.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { Project } from "../src/config.ts";
import { CheckoutRefusal } from "../src/errors.ts";
import { assertCleanBase, blockingDirtyFiles, dirtyFiles } from "../src/run.ts";
import { quietly } from "./quiet.ts";

// Explicit `-b main` because CI may default to master; identity per command because
// CI has no global git config.
const repo = () => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-dirty-files-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(root, "a.txt"), "a\n");
  writeFileSync(join(root, "b.txt"), "b\n");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  return { root, git };
};

test("a clean tree has no dirty files", () => {
  assert.deepEqual(dirtyFiles(repo().root), []);
});

test("staged, unstaged and untracked paths are all named", () => {
  const { root, git } = repo();
  writeFileSync(join(root, "a.txt"), "changed\n");
  git("add", "a.txt");
  writeFileSync(join(root, "b.txt"), "changed\n");
  writeFileSync(join(root, "new.txt"), "new\n");
  assert.deepEqual(dirtyFiles(root).sort(), ["?? new.txt", " M b.txt", "M  a.txt"].sort());
});

test("the first line's leading space survives", () => {
  const { root } = repo();
  writeFileSync(join(root, "a.txt"), "changed\n");
  assert.deepEqual(dirtyFiles(root), [" M a.txt"]);
});

// --- blockingDirtyFiles and assertCleanBase: untracked paths under .sandcastle/ do not block a start ---

const project = (root: string) => ({ root, baseBranch: "main" }) as Project;
const put = (root: string, path: string, text = "x\n") => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
// A repo with a tracked .sandcastle/config.ts, as a set-up project has.
const projectRepo = () => {
  const r = repo();
  put(r.root, ".sandcastle/config.ts", "export default {};\n");
  r.git("add", "-A");
  r.git("commit", "-q", "-m", "config");
  return r;
};
const refusal = (root: string): CheckoutRefusal => {
  try {
    assertCleanBase(project(root));
  } catch (e) {
    assert.ok(e instanceof CheckoutRefusal, String(e));
    return e;
  }
  return assert.fail("assertCleanBase let the checkout through");
};

test("untracked files under .sandcastle/ start the run, with one line naming them", async () => {
  const { root } = projectRepo();
  put(root, ".sandcastle/notes.md");
  put(root, ".sandcastle/drafts/x.md");
  const { lines } = await quietly(() => assertCleanBase(project(root)));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^Untracked under \.sandcastle\/, left as they are \(no landing writes there\): /);
  assert.match(lines[0]!, /\.sandcastle\/notes\.md/);
  assert.match(lines[0]!, /\.sandcastle\/drafts\//);
});

test("the line names at most five paths, then how many more", async () => {
  const { root } = projectRepo();
  for (let i = 1; i <= 7; i++) put(root, `.sandcastle/n${i}.md`);
  const { lines } = await quietly(() => assertCleanBase(project(root)));
  assert.match(lines[0]!, /n5\.md, and 2 more$/);
  assert.doesNotMatch(lines[0]!, /n6\.md/);
});

test("an untracked config.local.json starts the run", async () => {
  const { root } = projectRepo();
  put(root, ".sandcastle/config.local.json", '{ "autonomy": 2 }');
  await quietly(() => assertCleanBase(project(root)));
});

test("a clean checkout starts the run and prints nothing", async () => {
  const { root } = projectRepo();
  const { lines } = await quietly(() => assertCleanBase(project(root)));
  assert.deepEqual(lines, []);
});

test("an untracked .sandcastle/rules.md refuses the start", () => {
  const { root } = projectRepo();
  put(root, ".sandcastle/rules.md");
  assert.match(refusal(root).message, /\?\? \.sandcastle\/rules\.md/);
});

test("an untracked file the config names as its rules or dockerfile refuses the start", () => {
  const { root } = projectRepo();
  put(root, ".sandcastle/team-rules.md");
  put(root, ".sandcastle/layer.Dockerfile");
  assert.deepEqual(blockingDirtyFiles(dirtyFiles(root), [".sandcastle/team-rules.md", "./.sandcastle/layer.Dockerfile"]), ["?? .sandcastle/layer.Dockerfile", "?? .sandcastle/team-rules.md"]);
  assert.deepEqual(blockingDirtyFiles(dirtyFiles(root)), []);
});

test("an untracked directory under .sandcastle/ holding the config's rules file refuses the start", () => {
  const { root } = projectRepo();
  put(root, ".sandcastle/prompts/rules.md");
  assert.deepEqual(dirtyFiles(root), ["?? .sandcastle/prompts/"]);
  assert.deepEqual(blockingDirtyFiles(dirtyFiles(root), [".sandcastle/prompts/rules.md"]), ["?? .sandcastle/prompts/"]);
  assert.deepEqual(blockingDirtyFiles(dirtyFiles(root), [".sandcastle/other/rules.md"]), []);
});

test("an untracked file at the root refuses the start and is listed", () => {
  const { root } = projectRepo();
  put(root, "notes.md");
  assert.match(refusal(root).message, /\?\? notes\.md/);
});

test("a modified tracked .sandcastle/config.ts refuses the start", () => {
  const { root } = projectRepo();
  put(root, ".sandcastle/config.ts", "changed\n");
  assert.match(refusal(root).message, / M \.sandcastle\/config\.ts/);
});

test("a staged new file under .sandcastle/ refuses the start", () => {
  const { root, git } = projectRepo();
  put(root, ".sandcastle/notes.md");
  git("add", ".sandcastle/notes.md");
  assert.match(refusal(root).message, /A {2}\.sandcastle\/notes\.md/);
});

test("a wholly untracked .sandcastle/ refuses the start", () => {
  const { root } = repo();
  put(root, ".sandcastle/notes.md");
  assert.match(refusal(root).message, /\?\? \.sandcastle\//);
});

test("an untracked .sandcastle/ file beside a modified src/x.ts refuses, listing only src/x.ts", () => {
  const { root, git } = projectRepo();
  put(root, "src/x.ts");
  git("add", "-A");
  git("commit", "-q", "-m", "x");
  put(root, "src/x.ts", "changed\n");
  put(root, ".sandcastle/notes.md");
  const message = refusal(root).message;
  assert.match(message, / M src\/x\.ts/);
  assert.doesNotMatch(message, /notes\.md/);
});

test("blockingDirtyFiles keeps everything but untracked paths strictly under .sandcastle/", () => {
  const lines = [
    "?? .sandcastle/notes.md",
    "?? .sandcastle/drafts/",
    "?? .sandcastle/config.local.json",
    "?? .sandcastle/",
    "?? .sandcastle/config.ts",
    "?? .sandcastle/rules.md",
    "?? .sandcastle/Dockerfile",
    "?? .sandcastle/.gitignore",
    " M .sandcastle/notes.md",
    "A  .sandcastle/new.md",
    "?? notes.md",
    "?? sub/.sandcastle/x",
    '?? ".sandcastle/caf\\303\\251.md"',
    " M src/x.ts",
  ];
  assert.deepEqual(blockingDirtyFiles(lines), lines.slice(3));
  assert.deepEqual(blockingDirtyFiles([]), []);
});
