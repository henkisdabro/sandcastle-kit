// The `REPORT_SCHEMA` switch has gone (#912): a run that still sets it, to any value, is told once at its start and
// goes on. The variable is read nowhere else. No Docker, model or network.
//
//   pnpm test:file test/report-schema-gone.test.ts

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "sandcastle-rsg-xdg-"));
const { reportSchemaGone } = await import("../src/agents.ts");

const LINE = "REPORT_SCHEMA has gone: every agent pass returns its schema report (#912). Unset it.";

test("reportSchemaGone says the switch has gone only when the variable is set, whatever its value", () => {
  assert.equal(reportSchemaGone({}), undefined);
  assert.equal(reportSchemaGone({ CROSS_REVIEW: "1" }), undefined);
  assert.equal(reportSchemaGone({ REPORT_SCHEMA: "0" }), LINE);
  assert.equal(reportSchemaGone({ REPORT_SCHEMA: "1" }), LINE);
  assert.equal(reportSchemaGone({ REPORT_SCHEMA: "" }), LINE);
});

const src = (file: string) => readFileSync(join(import.meta.dirname, "../src", file), "utf8");

test("the run command prints the line once, before its first turn, and burndown() never does", () => {
  const cli = src("cli.ts");
  const at = cli.indexOf("reportSchemaGone(process.env)");
  assert.ok(at > 0);
  assert.equal(cli.split("reportSchemaGone(").length - 1, 1);
  assert.ok(at < cli.indexOf("for (let turn = 1; ; turn++) {"), "before the autonomy turns, which burndown() runs one by one");
  assert.doesNotMatch(src("burndown.ts"), /reportSchemaGone/);
});

test("no source file reads the variable but reportSchemaGone", () => {
  const readers = readdirSync(join(import.meta.dirname, "../src"))
    .filter((f) => f.endsWith(".ts"))
    .filter((f) => /process\.env\.REPORT_SCHEMA|env\.REPORT_SCHEMA|env\["REPORT_SCHEMA"\]/.test(src(f)));
  assert.deepEqual(readers, ["agents.ts"]);
  assert.equal(src("agents.ts").split("env.REPORT_SCHEMA").length - 1, 1);
});
