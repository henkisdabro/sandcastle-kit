// A ticket whose sandbox only waits for a gates slot lives outside `maxSandboxes` (`uncountSlot`, src/pool.ts), so the pool
// is `maxSandboxes + maxGates` containers, but a gate takes a machine-wide gates slot: at most `maxGates` of them run a gate
// at once. `sandcastle size`, doctor and the run's start line price `maxGates` containers at the higher of the gate figure
// and the agent baseline and `maxSandboxes` at the baseline, and pick the gate count that leaves the most sandboxes (ties
// to more gates). The readers are fakes (a made-up `docker info` and peaks), so no Docker or model call is needed.
// Every expected number is worked by hand from the figures in the test.
//
//   pnpm test:file test/size-prices-gate-waiters.test.ts

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const config = mkdtempSync(join(tmpdir(), "sandcastle-size-waiters-cfg-"));
process.env.XDG_CONFIG_HOME = config;
process.env.HOME = config;
const { poolWarnings, recommend, sizeLines } = await import("../src/size.ts");
type Readers = Parameters<typeof sizeLines>[0];

const GIB = 2 ** 30;
const NOW = Date.parse("2026-05-10T00:00:00Z");
// Gate anon 2560 MiB -> 2816 MiB = G = 2.75 GiB; agent anon 820 -> 902 MiB = B = 0.881 GiB (10 samples alike: the least a figure counts from).
const figures = Array.from({ length: 10 }, () => ({ ts: "2026-05-09T00:00:00.000Z", project: "abc123", run: "r1", sampled: 2, peakMib: 5734, anonMib: 2560, agentAnonMib: 820 }));
const vm = (memGib: number, peaks: typeof figures = figures, cpus = 12): Readers => ({
  dockerInfo: () => JSON.stringify({ NCPU: cpus, MemTotal: memGib * GIB, OperatingSystem: "OrbStack", Name: "orbstack" }),
  hostMemory: () => 64 * GIB,
  hostCpus: () => 16,
  freeDisk: () => 120 * GIB,
  exists: () => false,
  home: () => "/home/user",
  platform: "darwin",
  now: () => NOW,
  peaks: () => peaks,
  projectId: () => "abc123",
});

const split = (memGib: number, cpus: number, peaks: typeof figures = figures) => {
  const rec = recommend(memGib * GIB, cpus, peaks, NOW);
  return [rec.sandboxes, rec.gates];
};

test("a 13.7 GiB, 12-CPU VM gets 10 sandboxes and 1 gate, not the 2 and 2 that counted a gate twice", () => {
  // usable 11.7 GiB. g = 1: floor((11.7 - 2.75) / 0.881) = floor(10.16) = 10. g = 2: floor((11.7 - 5.5) / 0.881) = floor(7.04) = 7.
  const rec = recommend(13.7 * GIB, 12, figures, NOW);
  assert.deepEqual([rec.sandboxes, rec.gates, rec.byMemory], [10, 1, 10]);
  assert.equal(rec.sandboxesBy, "memory: floor((13.7 GiB - 2 GiB - 1 x 2.75 GiB) / 0.88 GiB) = 10 beside 1 gate; CPUs allow 12");
  assert.equal(rec.gatesBy, "1: one more gate would leave 7 sandboxes, not 10 (CPUs allow 2)");
});

test("a 9.8 GiB, 12-CPU VM gets 5 sandboxes and 1 gate, not 1 sandbox", () => {
  // usable 7.8 GiB. g = 1: floor((7.8 - 2.75) / 0.881) = floor(5.73) = 5. g = 2: floor((7.8 - 5.5) / 0.881) = floor(2.61) = 2.
  assert.deepEqual(split(9.8, 12), [5, 1]);
  assert.equal(recommend(9.8 * GIB, 12, figures, NOW).gatesBy, "1: one more gate would leave 2 sandboxes, not 5 (CPUs allow 2)");
});

test("a 17 GiB, 12-CPU VM keeps 12 sandboxes with 1 gate: the second gate would cost 2 of them", () => {
  // usable 15 GiB. g = 1: floor((15 - 2.75) / 0.881) = floor(13.9) = 13, capped at 12. g = 2: floor((15 - 5.5) / 0.881) = floor(10.78) = 10.
  assert.deepEqual(split(17, 12), [12, 1]);
});

test("a 24 GiB, 16-CPU VM reaches the ceiling of 12 either way, so the tie goes to 2 gates", () => {
  // usable 22 GiB. g = 1: floor(19.25 / 0.881) = 21; g = 2: floor(16.5 / 0.881) = 18; both capped at 12.
  const rec = recommend(24 * GIB, 16, figures, NOW);
  assert.deepEqual([rec.sandboxes, rec.gates, rec.byMemory], [12, 2, 18]);
  assert.equal(rec.sandboxesBy, "the ceiling of 12 (memory allows 18, CPUs 16)");
  assert.equal(rec.gatesBy, "2: CPUs allow 2, and the ceiling of 12 is reached either way");
});

test("a 64 GiB, 24-CPU VM ties to 4 gates, and the line says one more gate, not a second", () => {
  // usable 62 GiB. g = 1: floor(59.25 / 0.881) = 67; g = 4: floor((62 - 11) / 0.881) = 57; both capped at 12; floor(24 / 6) = 4.
  const rec = recommend(64 * GIB, 24, figures, NOW);
  assert.deepEqual([rec.sandboxes, rec.gates], [12, 4]);
  assert.equal(rec.gatesBy, "4: CPUs allow 4, and the ceiling of 12 is reached either way");
});

test("a 256 GiB, 96-CPU VM ties to 16 gates against 12 sandboxes, and the gates are the sandboxes' to run", () => {
  // usable 254 GiB. g = 16: floor((254 - 44) / 0.881) = 238, capped at 12 sandboxes; floor(96 / 6) = 16 gates, at most 12 of them in a sandbox.
  const rec = recommend(256 * GIB, 96, figures, NOW);
  assert.deepEqual([rec.sandboxes, rec.gates], [12, 12]);
  assert.match(rec.gatesBy, /^the sandboxes: a gate runs inside one, so at most 12 \(CPUs: floor\(96 \/ 6\) = 16; memory: floor\(\(256 GiB - 2 GiB - 0\.88 GiB\) \/ 2\.75 GiB\) = 92\)$/);
});

test("an 8 GiB, 12-CPU VM has memory for 1 gate: 3 sandboxes beside it", () => {
  // usable 6 GiB. gMax = min(floor(12 / 6) = 2, floor((6 - 0.881) / 2.75) = floor(1.86) = 1) = 1. byMemory = floor((6 - 2.75) / 0.881) = floor(3.69) = 3.
  const rec = recommend(8 * GIB, 12, figures, NOW);
  assert.deepEqual([rec.sandboxes, rec.gates], [3, 1]);
  assert.equal(rec.gatesBy, "memory: floor((8 GiB - 2 GiB - 0.88 GiB) / 2.75 GiB) = 1; CPUs allow 2");
});

test("a 4 GiB VM fits no gate and one agent sandbox: 1 and 1, said so, and nothing printed is negative", () => {
  // usable 2 GiB < 2.75 + 0.881 = 3.63 GiB: byMemory = max(0, floor((2 - 2.75) / 0.881)) = 0.
  const rec = recommend(4 * GIB, 12, figures, NOW);
  assert.deepEqual([rec.sandboxes, rec.gates, rec.byMemory], [1, 1, 0]);
  const out = sizeLines(vm(4), {}, {}).join("\n");
  assert.match(out, /at least 1 \(this VM fits no gate: 4 GiB less 2 GiB headroom is under the 3\.63 GiB one gate container and one agent sandbox are priced at\)/);
  assert.match(out, /This VM's memory cannot fit one gate container and one agent sandbox, so maxSandboxes is 1 and maxGates 1, the least a pool takes\./);
  assert.doesNotMatch(out, /[\s(]-\d/, "no negative figure");
});

test("the measured explanation says the pool is maxSandboxes + maxGates containers, at most maxGates of them running a gate", () => {
  const out = sizeLines(vm(13.7), {}, {}).join("\n");
  assert.match(out, /the pool is maxSandboxes \+ maxGates containers, at most maxGates of them running a gate \(priced at the gate figure, or the agent baseline if that is higher\) and the rest at the agent baseline\. This VM's memory fits 10 sandboxes, so maxSandboxes is 10 and maxGates 1\./);
  assert.doesNotMatch(out, /gate-waiting|waiting beside/);
});

test("with one figure for all (nothing measured), 8 GiB at 1.5 GiB each is 3 sandboxes beside 1 gate", () => {
  // usable 6 GiB, gMax = min(floor(8 / 6) = 1, ...) = 1; floor(6 / 1.5) - 1 = 3.
  const rec = recommend(8 * GIB, 8, [], NOW);
  assert.deepEqual([rec.sandboxes, rec.gates], [3, 1]);
  assert.equal(rec.sandboxesBy, "memory: floor((8 GiB - 2 GiB) / 1.5 GiB) - 1 gate = 3; CPUs allow 8");
  const out = sizeLines(vm(8, [], 8), {}, {}).join("\n");
  assert.match(out, /The pool is priced as maxSandboxes \+ maxGates containers \(a ticket waiting for a gates slot keeps its container outside maxSandboxes\), at most maxGates of them running a gate\./);
  assert.match(out, /This VM's memory fits 3 sandboxes, so maxSandboxes is 3 and maxGates 1\./);
});

test("the high-memory advice prices HEADROOM + gates x the higher figure + sandboxes x the baseline", () => {
  // A 13.7 GiB VM on a 16 GiB host is more than half: 2 + 1 x 2.75 + 10 x 0.881 = 13.56 GiB (printed 13.6), which covers 10 sandboxes and 1 running a gate.
  const out = sizeLines({ ...vm(13.7), hostMemory: () => 16 * GIB }, {}, {}).join("\n");
  assert.match(out, /About 13\.6 GiB covers 10 sandboxes and 1 running a gate\./);
});

test("the pool warning on 9.8 GiB: 6 sandboxes and 2 gates need 10.79 GiB, 5 and 1 need 7.15 GiB", () => {
  // usable 7.8 GiB. 2 x 2.75 + 6 x 0.88086 = 5.5 + 5.285 = 10.79 GiB. 1 x 2.75 + 5 x 0.88086 = 2.75 + 4.404 = 7.15 GiB fits.
  const [warning] = poolWarnings(vm(9.8), {}, { maxSandboxes: 6, maxGates: 2 });
  assert.match(warning ?? "", /^maxSandboxes 6 \(config\.json\) with maxGates 2 \(config\.json\) needs about 10\.79 GiB \(2 running a gate x 2\.75 GiB \+ 6 x 0\.88 GiB\), above the 7\.8 GiB/);
  assert.match(warning ?? "", /recommends maxSandboxes 5 and maxGates 1 /);
  assert.match(warning ?? "", /set "maxSandboxes": 5 in .* and set "maxGates": 1 in /);
  assert.deepEqual(poolWarnings(vm(9.8), {}, { maxSandboxes: 5, maxGates: 1 }), []);
});

test("the pool warning counts maxGates gates even beside fewer sandboxes: an uncounted container runs a gate too", () => {
  // 17 GiB, usable 15. 3 sandboxes and 3 gates: 3 x 2.75 + 3 x 0.881 = 8.25 + 2.64 = 10.89 GiB fits; 6 gates and 3 sandboxes: 16.5 + 2.64 = 19.14 GiB does not.
  assert.deepEqual(poolWarnings(vm(17), {}, { maxSandboxes: 3, maxGates: 3 }), []);
  const [warning] = poolWarnings(vm(17), {}, { maxSandboxes: 3, maxGates: 6 });
  assert.match(warning ?? "", /needs about 19\.14 GiB \(6 running a gate x 2\.75 GiB \+ 3 x 0\.88 GiB\)/);
  assert.match(warning ?? "", /set "maxGates": 1 in /);
});
