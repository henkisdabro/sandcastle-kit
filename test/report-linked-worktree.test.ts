// `sandcastle report` in a linked worktree with no run record of its own reads the main worktree's
// (the logs are gitignored, so a worktree cut from the run's branch starts without them). Temp git repos;
// no Docker, model or network.
//
//   pnpm test:file test/report-linked-worktree.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "sandcastle-test-"));
process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "sandcastle-test-"));
const { runLogsRoot, closingReport } = await import("../src/report.ts");
const { runKit } = await import("./cli-spawn.ts");
const { fakeTracker } = await import("./fixtures.ts");

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const RUN = {
  orchestrator: "demo",
  pid: 1111,
  startedAt: "2026-10-01T08:00:00.000Z",
  finishedAt: "2026-10-01T09:00:00.000Z",
  exitCode: 0,
  tickets: { "shop-01": { state: "merged", title: "First work" } },
  verify: null,
};

const record = (dir: string) => {
  mkdirSync(join(dir, ".sandcastle/logs"), { recursive: true });
  writeFileSync(join(dir, ".sandcastle/logs/run.json"), JSON.stringify(RUN, null, 2) + "\n");
};

/** A main checkout (ticket-files tracker, config the CLI loads) and a linked worktree cut from it. */
const repo = (t: { after: (fn: () => void) => void }, opts: { mainRun: boolean }) => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "sandcastle-report-wt-")));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const main = join(parent, "main");
  mkdirSync(main);
  git(main, "init", "-q", "-b", "main");
  const dir = join(main, ".scratch/shop/issues");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "01-t.md"), "# First work\n\nStatus: done\n\nDo it.\n\n## Comments\n");
  mkdirSync(join(main, ".sandcastle"));
  writeFileSync(join(main, ".sandcastle/config.ts"), `export default { name: "demo", gates: [{ name: "g", command: "true" }], tracker: "files" };\n`);
  writeFileSync(join(main, ".gitignore"), ".sandcastle/\n");
  git(main, "add", "-A");
  git(main, "commit", "-qm", "base");
  if (opts.mainRun) record(main);
  const linked = join(parent, "linked");
  git(main, "worktree", "add", "-q", linked, "-b", "fix/close-out", "main");
  // The worktree has the config only if it is tracked; the gitignored .sandcastle/ is absent, as in a real cut.
  mkdirSync(join(linked, ".sandcastle"), { recursive: true });
  writeFileSync(join(linked, ".sandcastle/config.ts"), readFileSync(join(main, ".sandcastle/config.ts"), "utf8"));
  return { main, linked };
};

test("a linked worktree without a run record reads the main worktree's", (t) => {
  const { main, linked } = repo(t, { mainRun: true });
  assert.deepEqual(runLogsRoot(linked), { root: main, main: true });
});

test("a linked worktree with its own run record reads itself", (t) => {
  const { main, linked } = repo(t, { mainRun: true });
  record(linked);
  assert.deepEqual(runLogsRoot(linked), { root: linked });
  assert.deepEqual(runLogsRoot(main), { root: main });
});

test("a main worktree with no run reads itself and the report says no run was recorded", async (t) => {
  const { main, linked } = repo(t, { mainRun: false });
  assert.deepEqual(runLogsRoot(main), { root: main });
  assert.deepEqual(runLogsRoot(linked), { root: linked });
  const project = { name: "demo", root: main, baseBranch: "main", label: "ready-for-agent", gates: [], tracker: fakeTracker({ kind: "files" }) } as never;
  assert.equal(await closingReport(project), "No run recorded yet.");
});

test("a directory outside any repository reads itself", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sandcastle-report-wt-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(runLogsRoot(dir), { root: dir });
});

const report = (root: string, ...args: string[]) => {
  const config = mkdtempSync(join(tmpdir(), "sandcastle-report-wt-cfg-"));
  return runKit(["report", ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NO_COLOR: "", HOME: config, XDG_CONFIG_HOME: config, XDG_CACHE_HOME: join(config, "cache"), GIT_CEILING_DIRECTORIES: tmpdir() },
  });
};

test("report in a linked worktree prints the main checkout's run and names the checkout on stderr", (t) => {
  const { main, linked } = repo(t, { mainRun: true });
  const out = report(linked);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /^## 🏁 Run/m);
  assert.match(out.stdout, /shop-01/);
  assert.doesNotMatch(out.stdout, /No run recorded yet/);
  assert.ok(out.stderr.includes(`Reading the run record in ${main} (this worktree has none); run the commands and read the logs below from there.`), out.stderr);
  assert.doesNotMatch(out.stdout, /Reading the run record/);
});

test("report --run and --changelog read the same root, and --changelog's stdout is the changelog alone", (t) => {
  const { main, linked } = repo(t, { mainRun: true });
  const run = report(linked, "--run", "1111");
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /shop-01/);
  assert.ok(run.stderr.includes(`Reading the run record in ${main}`), run.stderr);
  const log = report(linked, "--changelog");
  assert.equal(log.status, 0, log.stdout + log.stderr);
  assert.ok(log.stderr.includes(`Reading the run record in ${main}`), log.stderr);
  assert.doesNotMatch(log.stdout, /Reading the run record/);
});

test("report in a checkout with its own record, or in a project with no run, prints no stderr line", (t) => {
  const { main, linked } = repo(t, { mainRun: true });
  assert.doesNotMatch(report(main).stderr, /Reading the run record/);
  record(linked);
  assert.doesNotMatch(report(linked).stderr, /Reading the run record/);
  const none = repo(t, { mainRun: false });
  const out = report(none.linked);
  assert.equal(out.stdout.trim(), "No run recorded yet.");
  assert.doesNotMatch(out.stderr, /Reading the run record/);
});

test("the report case uses the helper, changes directory to the main worktree and prints the line to stderr", () => {
  const cli = readFileSync(join(import.meta.dirname, "../src/cli.ts"), "utf8");
  const at = cli.indexOf('case "report": {');
  const body = cli.slice(at, cli.indexOf('case "build": {'));
  assert.match(body, /runLogsRoot\(root\)/);
  assert.match(body, /process\.chdir\(logs\.root\)/);
  assert.match(body, /console\.error\(`Reading the run record in \$\{logs\.root\} \(this worktree has none\); run the commands and read the logs below from there\.`\)/);
  assert.ok(body.indexOf("process.chdir") < body.indexOf("loadProject"), "chdir comes before loadProject");
  assert.equal((body.match(/loadProject\(readRoot\)/g) ?? []).length, 3);
  assert.doesNotMatch(body, /loadProject\(root\)/);
});
