// What the kit relies on in the installed @ai-hero/sandcastle, read from its `dist` (and its own claudeCode), so a bump
// fails here, by name, where behaviour moved - not as every Claude pass failing at once in a run. Each failure message
// says what changed and what in the kit to look at. Holds the pinned Sandcastle; 0.14.1 dropped the command's ` -p -` tail
// (upstream 7fdca8c6), rejects an open on a failed ready hook (upstream eb8c793b) and reports a signal-killed command
// as a failure (upstream 676c8c5f, 66eb8f1f). No Docker, no model.
//
//   pnpm test:file test/sandcastle-contract.test.ts

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { claudeCode } from "@ai-hero/sandcastle";

process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "sandcastle-test-"));
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "sandcastle-test-"));

// The installed package's dist, every module of it: chunk names are content hashes and move between releases.
const dist = dirname(fileURLToPath(import.meta.resolve("@ai-hero/sandcastle")));
const pkg = JSON.parse(readFileSync(join(dist, "../package.json"), "utf8")) as { version: string };
const modules = [...readdirSync(dist), ...readdirSync(join(dist, "sandboxes")).map((f) => `sandboxes/${f}`)]
  .filter((f) => f.endsWith(".js"))
  .map((f) => ({ file: f, text: readFileSync(join(dist, f), "utf8") }));
const all = modules.map((m) => m.text).join("\n");
const index = readFileSync(join(dist, "index.js"), "utf8");
// The docker sandbox's own module: `sandboxes/docker.js` re-exports it from a chunk.
const dockerChunk = (() => {
  const from = /export \{ docker \} from '\.\.\/([^']+)'/.exec(readFileSync(join(dist, "sandboxes/docker.js"), "utf8"))?.[1];
  assert.ok(from, `Sandcastle ${pkg.version}: sandboxes/docker.js no longer re-exports docker from a chunk - update dockerChunk in this test`);
  return readFileSync(join(dist, from), "utf8");
})();

test("the claude command ends in extraArgs, read per command and shell-quoted, where the kit puts --tools, --json-schema and --settings", () => {
  let calls = 0;
  const provider = claudeCode("claude-sonnet-5-5", { effort: "high", captureSessions: false, extraArgs: () => [`--tools`, `it's ${++calls}`] });
  const options = { prompt: "x", dangerouslySkipPermissions: true };
  const look = "claudeArgs (src/agents.ts) relies on it for every Claude pass";
  assert.match(provider.buildPrintCommand(options).command, /^claude --print .* '--tools' 'it'\\''s 1'$/, `Sandcastle ${pkg.version} no longer puts extraArgs, quoted, at the end of its claude command; ${look}`);
  assert.match(provider.buildPrintCommand(options).command, / '--tools' 'it'\\''s 2'$/, `Sandcastle ${pkg.version} no longer calls the extraArgs function per command; ${look}`);
});

test("the claude command runs --print with the prompt on stdin and no ' -p -' tail (0.14.1)", () => {
  const { command, stdin } = claudeCode("claude-sonnet-5-5", { effort: "high", captureSessions: false }).buildPrintCommand({ prompt: "the prompt", dangerouslySkipPermissions: true });
  assert.equal(stdin, "the prompt", `Sandcastle ${pkg.version} no longer hands the prompt to claude on stdin - check how a pass's prompt reaches it. Command: ${command}`);
  assert.match(command, /^claude --print /, `Sandcastle ${pkg.version}'s claude command no longer starts with "claude --print". Command: ${command}`);
  assert.doesNotMatch(command, / -p( |$)/, `Sandcastle ${pkg.version}'s claude command carries " -p" again: check that the kit's extraArgs (claudeArgs, src/agents.ts) still come after Sandcastle's flags`);
});

test("the agent provider's env is put on its command as exports (withAgentEnv), outside the kit's own wrapper", () => {
  // 0.14.0 prefixes each agent command with `export KEY='value'; ` for the agent's env (CLAUDE_CODE_DISABLE_AUTO_MEMORY,
  // the auto-compact window); the container's env stays the sandbox's alone. 0.12.0 dropped the agent's env altogether.
  const wrapper = /var withAgentEnv = \(agent, sandboxProviderEnv\) => \{[\s\S]*?\n\};/.exec(index)?.[0] ?? "";
  assert.ok(
    wrapper,
    `Sandcastle ${pkg.version} has no withAgentEnv: check how the agent's env (src/agents.ts's claude()) reaches a pass now; then update this test.`,
  );
  assert.match(wrapper, /export \$\{key\}=\$\{shellEscape\(value\)\}; /, `Sandcastle ${pkg.version}: withAgentEnv no longer writes \`export KEY='value'; \` - check test/agent-env.test.ts`);
  assert.match(wrapper, /command: \w+\$?\d* \+ printCommand\.command/, `Sandcastle ${pkg.version}: withAgentEnv no longer puts the exports before the agent's own command`);
  // A key both envs name is refused, so the kit's two lists must stay apart (test/agent-env.test.ts holds that they do).
  assert.match(wrapper, /mergeProviderEnv\(\{[\s\S]*?agentProviderEnv: agent\.env,[\s\S]*?sandboxProviderEnv/, `Sandcastle ${pkg.version}: withAgentEnv no longer checks the agent's env against the sandbox's`);
  assert.match(index, /const provider = withAgentEnv\(runOptions\.agent, handleCtx\.sandboxProviderEnv\);/, `Sandcastle ${pkg.version}: a sandbox's run no longer wraps the agent in withAgentEnv`);
});

test("a ready hook that exits non-zero rejects the open, so the kit's setup hook exits 0 and records its own outcome", () => {
  // Every place that runs the sandbox ready hooks: from their list to the `Effect.all` that awaits them.
  const blocks = [...index.matchAll(/const sandboxOnReady = hooks\?\.sandbox\?\.onSandboxReady \?\? \[\];[\s\S]*?concurrency: "unbounded"/g)].map((m) => m[0]);
  assert.ok(
    blocks.length > 0,
    `Sandcastle ${pkg.version}: the ready hooks' block in dist/index.js no longer has the shape this test reads - the source ` +
      `moved, which is not yet a change of behaviour. Find where onSandboxReady hooks run (\`grep -n onSandboxReady\` in dist), ` +
      `check how their exit status is read (the kit's setupHook, src/sandbox.ts, exits 0 either way), and make this test read the new shape.`,
  );
  for (const block of blocks) {
    assert.match(
      block,
      /execOk\(sandbox\d?, hook\.command,/,
      `Sandcastle ${pkg.version} no longer runs a ready hook through execOk (a non-zero exit rejects createSandbox). If it ignores the ` +
        `status again, a failed git identity or Codex auth hook (sandboxConfig, src/sandbox.ts) goes unseen until a later step: check them, then update this test.`,
    );
  }
  assert.match(all, /var execOk = [\s\S]*?result\.exitCode === 0 \? Effect_exports\.succeed/, `Sandcastle ${pkg.version}: execOk no longer fails on a non-zero exit - update this test`);
});

test("an agent's failure reads as agentFailure parses it: 'exited with code N:' or 'reported an error:', the cause on the next line", () => {
  // agentFailure (src/agents.ts) keeps the first line and, after "reported an error:", the next one: the ledger's crashed note.
  for (const shape of [/message: `\$\{provider\.name\} exited with code \$\{execResult\.exitCode\}:\n\$\{errorDetail\}`/, /message: `\$\{provider\.name\} reported an error:\n\$\{streamError\}`/]) {
    assert.match(index, shape, `Sandcastle ${pkg.version}: an AgentError's message no longer has the shape ${shape} - check agentFailure (src/agents.ts) and its tests, then update this test`);
  }
});

test("the docker sandbox's exec reports the command's own exit status, and a signal-killed engine CLI as a failure", () => {
  // Each command runs in a subshell that prints __SANDCASTLE_EXIT_STATUS=<n> as its last stderr line, which exec strips;
  // without that line (the engine CLI was killed) the exit is the CLI's code, or 1 for none or 0. A gate that `timeout`
  // kills still reads 124 or 137, and an out-of-memory kill 137.
  const look = "check what reads exec's exit status and stderr - execGate (src/worktree-lock.ts), failingTests and the git-hook probe (src/gates.ts), the setup record (src/sandbox.ts) - then update this test";
  assert.match(dockerChunk, /exec: engineExec\(\{\s*engine: "docker"/, `Sandcastle ${pkg.version}: docker's exec no longer goes through engineExec; ${look}`);
  assert.match(all, /args\.push\(containerName, \.\.\.shellArgsReportingExit\(command\)\)/, `Sandcastle ${pkg.version}: docker's exec no longer wraps the command to report its exit; ${look}`);
  assert.match(all, /cliCode === null \|\| cliCode === 0 \? 1/, `Sandcastle ${pkg.version} changed how exec reports a command with no exit status; ${look}`);
  assert.match(all, /stderr: stderr\.slice\(0, match\.index\)/, `Sandcastle ${pkg.version} no longer strips its exit line from stderr; ${look}`);
});

test("a worktree folder another branch holds is refused, not reused for the wrong branch (0.14.2)", () => {
  // addWorktree (src/guard.ts) adds nothing when the folder is taken and leaves the words to Sandcastle: before 0.14.2
  // a run on `feature-x` silently reused `feature/x`'s worktree and committed there.
  const reuse = /var addOrReuseBranchWorktree = \([\s\S]*?\n\}\);/.exec(all)?.[0];
  assert.ok(reuse, `Sandcastle ${pkg.version}: addOrReuseBranchWorktree is gone - check addWorktree (src/guard.ts) and the patch's reuse hunk, then update this test`);
  assert.match(
    reuse,
    /if \(holder !== null && holder !== branch\) \{\s*return yield\* folderTakenError\(/,
    `Sandcastle ${pkg.version} no longer refuses a worktree folder held by another branch before reusing it - addWorktree (src/guard.ts) relies on that refusal`,
  );
});
