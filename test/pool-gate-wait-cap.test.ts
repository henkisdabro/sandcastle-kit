// The sandboxes a ticket moves off the count while they wait for a gates slot (`uncountSlot`, src/pool.ts) are capped
// machine-wide at `maxGates`, not per run: with two live runs each moving `maxGates` of them, the machine held
// 2 x maxGates containers outside `maxSandboxes`, and `sandcastle size` priced only maxSandboxes + maxGates. A ticket past
// the cap keeps its counted slot while it waits, as before the move existed. The pool is the real one in a temp cache; the
// other run is files (test/pool-sim.ts), and the race for the last place is two real processes.
//
//   pnpm test:file test/pool-gate-wait-cap.test.ts

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, test } from "node:test";
import { cache, cleanup, deadPid, mine, pool, RUN_ID, slots } from "./pool-sim.ts";
import { createGateSeat } from "../src/burndown.ts";
import { startNode } from "./cli-spawn.ts";
import { everyPidIsTheKit } from "./kit-process.ts";

process.env.SANDCASTLE_MAX_SANDBOXES = "6";
process.env.SANDCASTLE_MAX_GATES = "2";

const { leaseSlot, liveSlots, uncountSlot, usage } = pool;

afterEach(cleanup);

const OTHER_PID = 1_999_999;
/** The places another live run holds outside the count, as `uncountSlot` writes them. */
const otherHolds = (...places: number[]) => {
  mkdirSync(slots, { recursive: true });
  for (const n of places) writeFileSync(join(slots, `sandboxes-waiting-${n}.lock`), `${OTHER_PID} token-b-${n} run=b a gate waiter of B\n`);
};
const uncounted = () => liveSlots("sandboxes", undefined, true).length - liveSlots("sandboxes").length;
const placeFiles = () => (existsSync(slots) ? readdirSync(slots).filter((f) => f.startsWith("sandboxes-waiting-") && f.endsWith(".lock")).sort() : []);

test("two runs that each move maxGates waiting tickets off the count hold maxGates of them in total, and the rest keep their counted slot", async () => {
  otherHolds(0, 1); // run B has moved its two
  const leases = [await leaseSlot("sandboxes", "alpha #1"), await leaseSlot("sandboxes", "alpha #2")];
  const moved = leases.map((l, i) => uncountSlot(l, `alpha #${i + 1} gates`));

  assert.deepEqual(moved, [undefined, undefined], "every place is taken: neither ticket's lease is moved");
  assert.equal(uncounted(), 2, "2 = maxGates on the machine, not 2 x maxGates");
  assert.equal(mine(), 2, "both tickets keep their counted slot");
  assert.equal(usage(), "sandboxes 4/6 (2 waiting for a gates slot, outside the limit) · gates 0/2");

  // The kept lease is whole: it frees its slot as any lease does.
  leases[0]!.release();
  assert.equal(mine(), 1);
  leases[1]!.release();
});

test("a run takes the places another run left: the first ticket past the cap keeps its slot, the one before it moves", async () => {
  otherHolds(0);
  const first = await leaseSlot("sandboxes", "alpha #1");
  const second = await leaseSlot("sandboxes", "alpha #2");
  const waiting = uncountSlot(first, "alpha #1 gates");
  assert.ok(waiting, "one place was free");
  assert.deepEqual(placeFiles(), ["sandboxes-waiting-0.lock", "sandboxes-waiting-1.lock"]);
  assert.equal(uncounted(), 2);
  assert.equal(mine(), 1, "the moved ticket's numbered slot is free");

  assert.equal(uncountSlot(second, "alpha #2 gates"), undefined, "the machine is at its cap");
  assert.equal(mine(), 1, "and the second keeps its counted slot");
  assert.equal(readFileSync(join(slots, "sandboxes-waiting-1.lock"), "utf8").includes(` run=${RUN_ID} alpha #1 gates`), true);
  waiting.release();
  second.release();
});

test("a place is free again when its ticket releases it, and the next ticket takes it", async () => {
  otherHolds(0);
  const [a, b] = [await leaseSlot("sandboxes", "alpha #1"), await leaseSlot("sandboxes", "alpha #2")];
  const waiting = uncountSlot(a, "alpha #1 gates")!;
  assert.equal(uncountSlot(b, "alpha #2 gates"), undefined);
  waiting.release();
  assert.deepEqual(placeFiles(), ["sandboxes-waiting-0.lock"]);
  const again = uncountSlot(b, "alpha #2 gates");
  assert.ok(again, "the released place is taken");
  again.release();
});

test("a dead holder's waiting lock frees its place", async () => {
  const dead = deadPid();
  mkdirSync(slots, { recursive: true });
  for (const n of [0, 1]) writeFileSync(join(slots, `sandboxes-waiting-${n}.lock`), `${dead} token-dead-${n} run=gone a gate waiter that died\n`);
  assert.equal(uncounted(), 0, "a dead holder counts for nothing");
  const lease = await leaseSlot("sandboxes", "alpha #1");
  const waiting = uncountSlot(lease, "alpha #1 gates");
  assert.ok(waiting, "the place of a dead holder is taken over");
  assert.equal(mine(), 0);
  assert.equal(uncounted(), 1);
  waiting.release();
});

test("a waiting lock a kit wrote per run (before the places) still counts towards the cap", async () => {
  mkdirSync(slots, { recursive: true });
  for (const n of [0, 1]) writeFileSync(join(slots, `sandboxes-waiting-b-${n}.lock`), `${OTHER_PID} token-b-w${n} run=b a gate waiter of B\n`);
  const lease = await leaseSlot("sandboxes", "alpha #1");
  assert.equal(uncountSlot(lease, "alpha #1 gates"), undefined);
  assert.equal(mine(), 1);
  lease.release();
});

test("a ticket past the cap keeps its slot and its worker: the seat does not tell the scheduler it waits", async () => {
  otherHolds(0, 1);
  const lease = await leaseSlot("sandboxes", "alpha #1");
  let told = 0;
  const seat = createGateSeat({ gateWait: () => (told++, true), retake: async () => undefined, uncount: (l) => uncountSlot(l, "alpha #1 gates"), room: () => pool.uncountRoom() });
  assert.equal(seat.move(lease), false);
  assert.equal(seat.off, false);
  assert.equal(told, 0, "the worker is not freed for a ticket that stays on its counted slot");
  assert.equal(mine(), 1, "it still holds its slot and reaches its gates");
  lease.release();
});

// Two processes: each leases a slot, waits at a barrier, and asks for the last place at once.
const CHILD = `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [dir, id, poolUrl, probeUrl] = process.argv.slice(1);
const pool = await import(poolUrl);
const { everyPidIsTheKit } = await import(probeUrl);
pool.inject({ probe: () => everyPidIsTheKit() });
const lease = await pool.leaseSlot("sandboxes", "child " + id);
writeFileSync(join(dir, "ready-" + id), "");
while (!existsSync(join(dir, "go"))) await new Promise((r) => setTimeout(r, 1));
const moved = pool.uncountSlot(lease, "child " + id + " gates");
writeFileSync(join(dir, "result-" + id), moved ? "got" : "kept");
// Hold the place until the other has answered: an exited process frees it.
while (!existsSync(join(dir, "result-a")) || !existsSync(join(dir, "result-b"))) await new Promise((r) => setTimeout(r, 1));
process.exit(0);
`;

test("two processes racing for the last place: exactly one gets it", async () => {
  otherHolds(0); // one of the two places is B's: one is left
  const childEnv = { ...process.env, XDG_CACHE_HOME: cache, SANDCASTLE_MAX_SANDBOXES: "6", SANDCASTLE_MAX_GATES: "2" };
  const dir = join(cache, "race");
  mkdirSync(dir, { recursive: true });
  const poolUrl = pathToFileURL(join(import.meta.dirname, "../src/pool.ts")).href;
  const probeUrl = pathToFileURL(join(import.meta.dirname, "kit-process.ts")).href;
  assert.ok(everyPidIsTheKit());
  const children = ["a", "b"].map((id) => startNode(["--input-type=module", "-e", CHILD, dir, id, poolUrl, probeUrl], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] }));
  const exits = children.map((c) => new Promise<number | null>((resolve) => c.once("exit", resolve)));
  let err = "";
  for (const c of children) c.stderr?.on("data", (d) => (err += d));
  // Node starts slowly under load: `until` (2 s) is too short for two processes.
  for (let i = 0; i < 3000 && !(existsSync(join(dir, "ready-a")) && existsSync(join(dir, "ready-b"))); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(existsSync(join(dir, "ready-a")) && existsSync(join(dir, "ready-b")), `both processes to hold a slot: ${err}`);
  writeFileSync(join(dir, "go"), "");
  assert.deepEqual(await Promise.all(exits), [0, 0], err);
  const results = ["a", "b"].map((id) => readFileSync(join(dir, `result-${id}`), "utf8")).sort();
  assert.deepEqual(results, ["got", "kept"], err);
});
