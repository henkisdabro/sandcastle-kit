// A sandbox variable the dynamic loader reads (`LD_*`) reaches the container and not the Docker CLI's own environment on
// the host: Sandcastle 0.20.0 puts it on the `docker run` command line, which is why the kit's config takes such a key
// (#1055 refused it on 0.19.0). A fake `docker` on PATH records both; no Docker, model or network.
//
//   pnpm test:file test/sandbox-loader-env.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { createSandbox } from "@ai-hero/sandcastle";
import { docker } from "@ai-hero/sandcastle/sandboxes/docker";

test("LD_LIBRARY_PATH is on docker run's command line and not in the Docker CLI's environment", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sandcastle-loader-env-")));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh\ncase "$1" in\n  image) echo "$(id -u):$(id -g)" ;;\n  run) printf '%s\\n' "$@" > "${root}/argv"; env > "${root}/env" ;;\nesac\nexit 0\n`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${before}`;
  try {
    const sandbox = await createSandbox({ cwd: root, branch: "agent/issue-1", baseBranch: "main", sandbox: docker({ imageName: "image", env: { LD_LIBRARY_PATH: "/opt/image/lib", SERVICE_KEY: "s3cret" } }) });
    await sandbox.close();
  } finally {
    process.env.PATH = before;
  }
  const argv = readFileSync(join(root, "argv"), "utf8").split("\n");
  const env = readFileSync(join(root, "env"), "utf8").split("\n");
  assert.ok(argv.includes("LD_LIBRARY_PATH=/opt/image/lib"), "the container gets the value");
  assert.ok(!env.some((l) => l.startsWith("LD_LIBRARY_PATH=")), "the Docker CLI does not");
  // Any other key still goes by name alone, its value off the command line.
  assert.ok(argv.includes("SERVICE_KEY") && !argv.some((a) => a.includes("s3cret")));
  assert.ok(env.includes("SERVICE_KEY=s3cret"));
});
