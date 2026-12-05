// Every tracked shell script passes `shellcheck -S error`. AGENTS.md used to ask for this by hand
// before a commit; as a test the gate runs it, and it catches what `bash -n` parses fine (an
// unquoted array, a `[` missing its `]` argument). Skipped where shellcheck is not installed;
// this repository's sandbox image and CI's Ubuntu runner have it.
//
//   pnpm test:file test/shellcheck.test.ts

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const KIT = dirname(dirname(fileURLToPath(import.meta.url)));
const has = (cmd: string) => {
  try {
    execFileSync(cmd, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const firstLine = (p: string) => {
  try {
    return readFileSync(join(KIT, p), "utf8").split("\n")[0];
  } catch {
    return "";
  }
};

test("every tracked shell script passes shellcheck at error level", { skip: !has("shellcheck") && "shellcheck is not installed" }, () => {
  const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: KIT, encoding: "utf8" }).split("\0").filter(Boolean);
  const scripts = tracked.filter((p) => p.endsWith(".sh") || /^#!.*\b(ba)?sh\b/.test(firstLine(p)));
  const r = spawnSync("shellcheck", ["-S", "error", ...scripts], { cwd: KIT, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
