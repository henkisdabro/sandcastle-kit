// The report schema is always on (#823, and #912 took the way out): Claude's command carries the schema flag whatever
// the environment says, and every Claude pass's `sandbox.run` carries the grace window from one named constant. No Docker, model or network.
//
//   pnpm test:file test/report-schema-default.test.ts

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "sandcastle-rsd-xdg-"));
// The switch that was the way out for one release: set, it changes nothing (a run only says it has gone: test/report-schema-gone.test.ts).
process.env.REPORT_SCHEMA = "0";
const dflt = await import("../src/agents.ts");

const options = { prompt: "do the ticket", dangerouslySkipPermissions: true };

// The Codex command's side is held by test/report-schema-codex.test.ts, whose default instance is this one.
test("Claude's command carries the report schema, even with REPORT_SCHEMA=0 in the environment, and the agent has its capture", () => {
  const agent = dflt.implAgent();
  assert.match(agent.buildPrintCommand(options).command, / --output-format stream-json --json-schema '/);
  assert.ok(dflt.passReport(agent));
  assert.equal("REPORT_SCHEMA" in dflt, false);
});

test("every Claude pass runs with the grace window from one named constant, the library's 60 s", () => {
  assert.equal(dflt.COMPLETION_TIMEOUT_SECONDS, 60);
  const burndown = readFileSync(join(import.meta.dirname, "../src/burndown.ts"), "utf8");
  assert.equal(burndown.split("completionTimeoutSeconds").length - 1, 1);
  assert.match(burndown, /sandbox\.run\(\{ \.\.\.opts, completionTimeoutSeconds: COMPLETION_TIMEOUT_SECONDS \}\)/);
});
