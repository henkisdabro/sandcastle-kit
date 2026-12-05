// A green suite's output carries no line of the kit's own making - no FAIL or WARNING line, no
// `[dry run]` or `Archived` line, no git stderr: the tests that drive such output capture it, so a
// person reading a red gate log skips nothing but node:test's own result lines.
//
// test/no-stray.ts, preloaded into every test file, fails one that writes to its own stdout or stderr
// outside `quietly`. What it cannot see is a child process writing to an inherited file descriptor;
// the files below run here with piped output for that.
//
//   pnpm test:file test/quiet-output.test.ts

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { suite, test } from "node:test";
import { startNode } from "./cli-spawn.ts";

const kit = fileURLToPath(new URL("..", import.meta.url));

// node:test's reporter lines: a result (pass, fail, skip, cancel), a suite or the ℹ summary.
const reporterLine = /^\s*[✔✖﹣▶ℹ]/;

const files = [
  "test/backup-branches.test.ts",
  "test/land-command.test.ts",
  "test/landing.test.ts",
  "test/lean.test.ts",
  "test/preflight-parallel.test.ts",
  "test/raw-log.test.ts",
  "test/release-dependants.test.ts",
  "test/ticket-model.test.ts",
];

/** One file run on its own with piped output: its exit status and everything it printed. */
const runPiped = (file: string, env: NodeJS.ProcessEnv) =>
  new Promise<{ status: number | null; out: string }>((resolve) => {
    // Spec named: Node 22 defaults a piped run to TAP, whose every line the pattern above would refuse.
    const child = startNode(["--test", "--test-reporter=spec", file], { cwd: kit, env, stdio: ["ignore", "pipe", "pipe"], timeoutMs: 180_000 });
    let out = "";
    child.stdout!.on("data", (chunk: Buffer) => (out += chunk));
    child.stderr!.on("data", (chunk: Buffer) => (out += chunk));
    child.once("close", (status) => resolve({ status, out }));
  });

// Four at a time: each file already runs once in the suite, so this second run of eight, one after
// another, was the slowest file in it (about 32 s on CI's arm runner).
suite("a green file prints nothing but the reporter's lines", { concurrency: 4 }, () => {
  for (const file of files) {
    test(file, async () => {
      // Inside a test run, NODE_TEST_CONTEXT makes a nested run hand its output to the parent; drop it
      // so the child prints as it would on its own.
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const r = await runPiped(file, env);
      assert.equal(r.status, 0, r.out);
      const noisy = r.out.split("\n").filter((l) => l.trim() !== "" && !reporterLine.test(l));
      assert.deepEqual(noisy, []);
    });
  }
});
