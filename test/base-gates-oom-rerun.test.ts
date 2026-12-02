// The base gates killed out of memory at a limit the kit measured run once more with no limit (a gate killed at the sandbox's
// own `memory.max` is the kit's mistake, not the base's), and the first sandbox's peaks line carries the limit it was killed at
// (`oomLimitMib`) so the next measured limit rises. A limit the person set in the config is theirs: no rerun, the red stands.
// Run for real against a fake docker: a container started with `--memory` has a `memory.max` of 2 GiB and its gate
// `check-oom` is killed (exit 137, `oom` and `oom_kill` up); one started without has no limit and the gate passes. No Docker,
// model call or network.
//
//   pnpm test:file test/base-gates-oom-rerun.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { quietly } from "./quiet.ts";
import { FAKE_DOCKER_HEAD } from "./fake-docker-exec.ts";

// Before the kit's modules load: they read these once. The machine-wide slots and the peaks file live under the cache dir.
const dir = realpathSync(mkdtempSync(join(tmpdir(), "sandcastle-oom-rerun-")));
process.env.XDG_CACHE_HOME = join(dir, "cache");
process.env.XDG_CONFIG_HOME = join(dir, "config");
const bin = join(dir, "bin");
mkdirSync(bin);
const runs = join(dir, "docker-runs.log");
const events = join(dir, "events");
const GIB = 2 ** 30;
writeFileSync(
  join(bin, "docker"),
  `${FAKE_DOCKER_HEAD}limited() { tail -n 1 "$FAKE_DOCKER_RUNS" | grep -q -- "--memory"; }
case "$*" in
  "run "*) echo "$@" >> "$FAKE_DOCKER_RUNS"; printf 'oom 0\\noom_kill 0\\n' > "$FAKE_DOCKER_EVENTS" ;;
  *"sh -c 'check-oom'") if limited; then printf 'oom 1\\noom_kill 1\\n' > "$FAKE_DOCKER_EVENTS"; exit 137; fi ;;
  *memory.events*) cat "$FAKE_DOCKER_EVENTS" ;;
  *memory.max*) if limited; then echo ${2 * GIB}; else echo max; fi ;;
  *memory.peak*) echo 1048576000 ;;
esac
exit 0
`,
);
chmodSync(join(bin, "docker"), 0o755);
process.env.FAKE_DOCKER_RUNS = runs;
process.env.FAKE_DOCKER_EVENTS = events;
process.env.PATH = [bin, dirname(process.execPath), process.env.PATH].join(delimiter);
mkdirSync(join(dir, "config/sandcastle-kit"), { recursive: true });
writeFileSync(join(dir, "config/sandcastle-kit/.env"), "CLAUDE_CODE_OAUTH_TOKEN=made-up\nGH_TOKEN=github_pat_made-up\n");
for (const k of Object.keys(process.env)) if (/^GIT_(COMMITTER|AUTHOR)_/.test(k)) delete process.env[k];
const { requireGreenBase } = await import("../src/gates.ts");
const { loadProject } = await import("../src/config.ts");
const { writePlan } = await import("../src/lean.ts");
const { readPeaks } = await import("../src/peaks.ts");

let n = 0;
const makeProject = () => {
  const root = join(dir, `project${n++}`);
  mkdirSync(join(root, ".sandcastle"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(root, ".gitignore"), ".sandcastle/\n");
  writeFileSync(join(root, ".sandcastle/config.ts"), `export default { name: "fixture", setup: [], gates: [{ name: "test", command: "check-oom" }] };\n`);
  git("add", ".gitignore");
  git("commit", "-q", "-m", "init");
  return root;
};

/** `requireGreenBase` on a fresh project whose limit is `memory` bytes, from `from`; the printed lines, the outcome and the docker starts. */
const base = async (from: "measured" | "config") => {
  const root = makeProject();
  writeFileSync(runs, "");
  const cwd = process.cwd();
  process.chdir(root);
  try {
    const project = { ...(await loadProject(root)), memory: 2 * GIB, memoryFrom: from };
    const { result, lines } = await quietly(() => requireGreenBase(project, "sandcastle-fixture:t", writePlan(project).file, false, "run-oom-rerun").then((r) => ({ r }), (e: Error) => ({ e })));
    const started = readFileSync(runs, "utf8").trim().split("\n").filter(Boolean);
    return { root, lines, started, ...(result as { r?: { rerunWithoutLimit?: true }; e?: Error }) };
  } finally {
    process.chdir(cwd);
  }
};

test("a base gate killed at a measured limit runs once more with no limit and a green rerun lets the run go on", async () => {
  const out = await base("measured");
  assert.equal(out.started.length, 2, out.started.join("\n"));
  assert.ok(out.started[0].includes("--memory"), "the first sandbox has the measured limit");
  assert.ok(!out.started[1].includes("--memory"), `the rerun has none: ${out.started[1]}`);
  assert.ok(out.lines.includes("Gates on main: killed out of memory at the measured 2 GiB limit - running them once more with no memory limit ..."), out.lines.join("\n"));
  const at = (text: string) => out.lines.indexOf(text);
  assert.ok(at("Gates on main: test=FAIL") >= 0 && at("Gates on main: test=FAIL") < at("Gates on main: killed out of memory at the measured 2 GiB limit - running them once more with no memory limit ...") && at("Gates on main: test=pass") > at("Gates on main: test=FAIL"), "the first pass's red line comes before the rerun's green one");
  assert.equal(out.r?.rerunWithoutLimit, true);
  // What the next measured limit is priced from: the first sandbox's line carries the limit it was killed at, the rerun's none.
  const killed = readPeaks().filter((l) => l.oomLimitMib !== undefined);
  assert.deepEqual(killed.map((l) => l.oomLimitMib), [2048]);
});

test("a base gate killed at a limit the config set stays red, with no rerun", async () => {
  const out = await base("config");
  assert.equal(out.started.length, 1, out.started.join("\n"));
  assert.ok(!out.lines.some((l) => l.includes("once more with no memory limit")), out.lines.join("\n"));
  assert.match(String(out.e?.message), /Red on main before any agent ran: test/);
});

// `burndown()` needs Docker, so no test drives it: the call site is held by its text.
test("burndown() resolves the memory limit again, from the peaks and not the number, after a rerun with no limit", () => {
  const src = readFileSync(join(import.meta.dirname, "../src/burndown.ts"), "utf8");
  assert.match(src, /baseGates\?\.rerunWithoutLimit && project\.memoryFrom === "measured"/);
  assert.match(src, /sandboxMemory\(\{ \.\.\.project, memory: undefined \}, \(\) => info\)/);
  assert.match(src, /gateProject = \{ \.\.\.gateProject, memory: raisedBytes, memoryFrom: raised\.from \}/);
  assert.match(src, /project = \{ \.\.\.project, memory: raisedBytes, memoryFrom: raised\.from \}/);
  assert.match(src, /memoryFrom: memory\.from/);
  assert.match(readFileSync(join(import.meta.dirname, "../src/cli.ts"), "utf8"), /memory: memory\.bytes \?\? false, memoryFrom: memory\.from/);
});
