// A ticket whose sandbox only waits for a gates slot lives outside `maxSandboxes` (`uncountSlot`, src/pool.ts), at most
// `maxGates` of them on the machine, so `sandcastle size`, doctor and the run's start line price `maxSandboxes + maxGates`
// containers: the extra `maxGates` at the gate figure. The readers are fakes (a made-up `docker info` and peaks), so no
// Docker or model call is needed. Every expected number is worked by hand from the figures in the test.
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
// Gate anon 2560 MiB -> 2816 MiB = 2.75 GiB; agent anon 820 -> 902 MiB = 0.88 GiB (10 samples alike: the least a figure counts from).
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

test("a 17 GiB, 12-CPU VM is priced for maxSandboxes + maxGates containers: 2 gates and the 2 waiting beside them are 11 GiB, and 4 sandboxes fill the other 4", () => {
  // 15 GiB usable. Before the waiting containers were priced: 2 gates (5.5 GiB) + floor(9.5 / 0.88) = 10 more = 12 sandboxes.
  const rec = recommend(17 * GIB, 12, figures, NOW);
  assert.deepEqual([rec.sandboxes, rec.gates], [6, 2], "2 + floor((15 - 4 x 2.75) / 0.88) = 6");
  assert.equal(rec.sandboxesBy, "memory: 2 gates at 2.75 GiB + floor((17 GiB - 2 GiB - 4 x 2.75 GiB) / 0.88 GiB) at 0.88 GiB = 6, with 2 more at 2.75 GiB for the gate-waiting containers; CPUs allow 12");
  const out = sizeLines(vm(17), {}, {}).join("\n");
  assert.match(out, /a ticket waiting for a gates slot keeps its container outside maxSandboxes \(at most maxGates of them on the machine\), so maxGates more are priced at the gate figure: the pool is maxSandboxes \+ maxGates containers\. This VM's memory fits 6 sandboxes, so maxSandboxes is 6 and maxGates 2\./);
});

test("the unmeasured recommendation says the same: 8 GiB at 1.5 GiB each is 4 containers, one of them the gate-waiting one", () => {
  const rec = recommend(8 * GIB, 8, [], NOW);
  assert.deepEqual([rec.sandboxes, rec.gates], [3, 1]);
  const out = sizeLines(vm(8, [], 8), {}, {}).join("\n");
  assert.match(out, /The pool is priced as maxSandboxes \+ maxGates containers/);
  assert.match(out, /This VM's memory fits 3 sandboxes, so maxSandboxes is 3 and maxGates 1\./);
});

test("the pool warning prices the waiting containers: 7 sandboxes and 2 gates needed 9.9 GiB before and need 15.4 GiB now, above the 15 GiB", () => {
  assert.deepEqual(poolWarnings(vm(17), {}, { maxSandboxes: 6, maxGates: 2 }), [], "4 x 2.75 + 4 x 0.88 = 14.52 GiB fits");
  const [warning] = poolWarnings(vm(17), {}, { maxSandboxes: 7, maxGates: 2 });
  // 2 gates + 2 waiting at 2.75 GiB = 11, + 5 x 0.880859375 = 4.404 -> 15.4 GiB.
  assert.match(warning ?? "", /^maxSandboxes 7 \(config\.json\) with maxGates 2 \(config\.json\) needs about 15\.4 GiB \(2 gates x 2\.75 GiB \+ 2 waiting for a gates slot x 2\.75 GiB \+ 5 x 0\.88 GiB\), above the 15 GiB/);
  assert.match(warning ?? "", /set "maxSandboxes": 6 in /);
});

test("more gates mean more waiting containers to price: 3 gates need 6 x 2.75 GiB with the ones waiting", () => {
  const [warning] = poolWarnings(vm(17), {}, { maxSandboxes: 6, maxGates: 3 });
  // 3 + 3 containers at 2.75 GiB = 16.5 GiB, + 3 x 0.88 = 2.64 -> 19.14 GiB.
  assert.match(warning ?? "", /needs about 19\.14 GiB \(3 gates x 2\.75 GiB \+ 3 waiting for a gates slot x 2\.75 GiB \+ 3 x 0\.88 GiB\)/);
  assert.match(warning ?? "", /set "maxGates": 2 in /);
});
