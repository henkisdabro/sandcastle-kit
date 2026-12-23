// The time a prompt's shell expression may take is Sandcastle's `timeouts.promptExpansionMs` (0.20.0 on), which every
// sandbox gets from `sandboxConfig`: room for `gh-retry.sh` to ride out a GitHub 5xx (#782). A fake sandbox provider; no
// Docker, model or network.
//
//   pnpm test:file test/prompt-expansion-limit.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudeCode, createBindMountSandboxProvider, createSandbox } from "@ai-hero/sandcastle";
import type { Project } from "../src/config.ts";
import { promptExpansionLine } from "../src/errors.ts";
import { KIT } from "./cli-spawn.ts";
import { quietly } from "./quiet.ts";

process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "sandcastle-test-"));
const { fakeTracker } = await import("./fixtures.ts");
const { sandboxConfig, TIMEOUTS } = await import("../src/sandbox.ts");

test("the limit leaves room for every wait gh-retry.sh makes", () => {
  const waits = readFileSync(join(KIT, "container", "gh-retry.sh"), "utf8").match(/^RETRY_WAITS="([\d ]+)"/m)![1]!;
  const waited = waits.split(" ").reduce((sum, s) => sum + Number(s) * 1000, 0);
  // Half the limit left for the three gh calls themselves; the library's own 30 s is less than the waits alone (60 s).
  assert.ok(TIMEOUTS.promptExpansionMs >= 2 * waited, `the limit is ${TIMEOUTS.promptExpansionMs} ms for ${waited} ms of waits`);
});

test("every sandbox is opened with the limit, a ticket's and a gate-only one", () => {
  const root = mkdtempSync(join(tmpdir(), "sandcastle-expansion-"));
  mkdirSync(join(root, ".sandcastle"));
  writeFileSync(join(root, ".sandcastle/.env"), "ANTHROPIC_API_KEY=made-up\n");
  const project = { root, setup: [], mounts: [], tracker: fakeTracker({ kind: "files" }) } as unknown as Project;
  for (const kind of ["ticket", "gate"] as const) assert.equal(sandboxConfig(project, "image", "plan.json", kind).timeouts.promptExpansionMs, TIMEOUTS.promptExpansionMs);
});

test("Sandcastle cuts a shell expression at the limit its sandbox was opened with, in words the kit reads", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sandcastle-expansion-")));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const promptFile = join(root, "prompt.md");
  writeFileSync(promptFile, "!`slow-command`\n");
  let release = () => {};
  const slow = new Promise<void>((r) => (release = r));
  const provider = createBindMountSandboxProvider({
    name: "fake",
    create: async ({ worktreePath }) => ({
      worktreePath,
      exec: async (command) => {
        if (command.includes("slow-command")) await slow;
        return { stdout: "", stderr: "", exitCode: 0 };
      },
      copyFileIn: async () => {},
      copyFileOut: async () => {},
      close: async () => {},
    }),
  });
  const sandbox = await createSandbox({ cwd: root, branch: "agent/issue-1", baseBranch: "main", sandbox: provider, timeouts: { ...TIMEOUTS, promptExpansionMs: 150 } });
  try {
    const { result: error } = await quietly(() =>
      sandbox.run({ agent: claudeCode("claude-sonnet-5-5", { captureSessions: false }), promptFile, logging: { type: "file", path: join(root, "run.log") } }).then(
        () => undefined,
        (e: Error & { timeoutMs?: number }) => e,
      ),
    );
    assert.equal(error?.timeoutMs, 150);
    assert.match(promptExpansionLine(error) ?? "", /`slow-command` timed out after \d+ms/);
  } finally {
    release();
    await sandbox.close();
  }
});
