// When test/herdr-app-layout.test.ts runs `herdr-app check` a second time: only when the check failed
// with the error `interrupted`; and when it skips: only when the app's checker never connected. The samples are herdr-app 0.1.15's own output (`<dir>` is the mod's
// temp folder), so this runs without the Herdr app installed.
//
//   pnpm test:file test/herdr-app-retry.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { checkerNeverStarted, retryOnInterrupted } from "./herdr-app-retry.ts";

const INTERRUPTED = "interrupted\n    at render (<dir>/main.js?v=1:1:105)\n\n\ncheck failed: <dir>\n";
const INTERRUPTED_REAL =
  "interrupted\n    at segs (<dir>/main.js:697)\n    at lane (<dir>/main.js:726)\n    at header (<dir>/main.js:746)\n    at render (<dir>/main.js:896)\ncheck failed: <dir>\n";
const THROWN = "boom\n    at render (<dir>/main.js?v=1:1:100)\n\n\ncheck failed: <dir>\n";
const SYNTAX = "unexpected token in expression: '}'\n    at <dir>/main.js?v=1:1:76\n\n\ncheck failed: <dir>\n";
const UNKNOWN =
  "unknown element method `no_such_method`; it is neither a style method nor one of child, children, when, ...\n    at <anonymous> (eval_script:22:30)\n    at render (<dir>/main.js?v=1:1:103)\n\n\ncheck failed: <dir>\n";
const PASSED = "check passed: <dir>\n";
// The layout test's failure text: `${r.stdout}\n${r.stderr}`, stdout empty when a render is interrupted.
const asLayoutTest = (stdout: string, stderr: string) => `${stdout}\n${stderr}`;

test("an interrupted render is run once more", () => {
  assert.equal(retryOnInterrupted(INTERRUPTED), true);
  assert.equal(retryOnInterrupted(asLayoutTest("", INTERRUPTED)), true);
});

test("an interrupted render with the mod's own frames is run once more", () => {
  assert.equal(retryOnInterrupted(INTERRUPTED_REAL), true);
  assert.equal(retryOnInterrupted(asLayoutTest("", INTERRUPTED_REAL)), true);
});

// What the app prints now: its own log lines ahead of the error (seen on a Mac at load average 80, herdr-app's `check`).
const WARNED =
  "WARN  herdr_app::mods: check: mod exec'd `sandcastle`; the child runs for real\nWARN  herdr_shell::engine::quickjs::scheduler: a reload stranded script tasks that will never settle\ninterrupted\n    at squeeze (<dir>/main.js?v=1:123:17)\n    at render (<dir>/main.js?v=1:896:1)\n\ncheck failed: <dir>\n";

test("an interrupted render behind the app's own WARN lines is run once more, and a thrown one behind them is not", () => {
  assert.equal(retryOnInterrupted(asLayoutTest("", WARNED)), true);
  assert.equal(retryOnInterrupted(asLayoutTest("", WARNED.replace("\ninterrupted\n", "\nboom\n"))), false);
});

test("a render that throws is never run again", () => {
  assert.equal(retryOnInterrupted(asLayoutTest("", THROWN)), false);
});

test("a syntax error is never run again", () => {
  assert.equal(retryOnInterrupted(asLayoutTest("", SYNTAX)), false);
});

test("an unknown element method is never run again", () => {
  assert.equal(retryOnInterrupted(asLayoutTest("", UNKNOWN)), false);
});

test("an error that only contains the word is never run again", () => {
  const loading = "interrupted while loading\n    at <dir>/main.js?v=1:1:76\n\n\ncheck failed: <dir>\n";
  assert.equal(retryOnInterrupted(asLayoutTest("", loading)), false);
  assert.equal(retryOnInterrupted(asLayoutTest("", "was interrupted\n\ncheck failed: <dir>\n")), false);
});

test("a pass, or output that is no failed check, is never run again", () => {
  assert.equal(retryOnInterrupted(asLayoutTest(PASSED, "")), false);
  assert.equal(retryOnInterrupted(""), false);
  assert.equal(retryOnInterrupted("interrupted\n"), false);
});

// herdr-app's own words on a Mac at load average 200 (`<label>` is the launchd job's name).
const NEVER_STARTED =
  "herdr-app: isolated checker failed: <label>: connect (30 seconds, job spawned): checker job did not connect before its deadline; state = xpcproxy; runs = 1; pid = 55764; last exit code = (never exited)\n";

test("a checker that never connected is told from a failed check, a pass and an interrupted render", () => {
  assert.equal(checkerNeverStarted(asLayoutTest("", NEVER_STARTED)), true);
  for (const other of [THROWN, SYNTAX, UNKNOWN, INTERRUPTED]) assert.equal(checkerNeverStarted(asLayoutTest("", other)), false, other);
  assert.equal(checkerNeverStarted(asLayoutTest(PASSED, "")), false);
  assert.equal(checkerNeverStarted("herdr-app: isolated checker failed: <label>: the mod threw\n"), false);
  // The same words inside a mod's own error are a failed check, not a checker that never started.
  assert.equal(checkerNeverStarted(asLayoutTest("", `boom: ${NEVER_STARTED.trim()}\n    at render (<dir>/main.js:1:1)\n\ncheck failed: <dir>\n`)), false);
});
