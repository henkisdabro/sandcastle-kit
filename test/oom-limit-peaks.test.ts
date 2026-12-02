// A gate killed at the sandbox's own memory limit needed more than that limit: the sandbox's peaks line records the limit
// (`oomLimitMib`) and the next measured limit is at least 1.5 x it (src/peaks.ts, src/size.ts). The sandbox is a fake `exec`
// answering for the kernel's cgroup files and the cache directory a temp XDG_CACHE_HOME: no Docker, model call or network.
//
//   pnpm test:file test/oom-limit-peaks.test.ts

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "sandcastle-oom-peaks-cache-"));
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "sandcastle-oom-peaks-cfg-"));
const { projectId, readPeaks, recordPeak } = await import("../src/peaks.ts");
const { memoryLimit, memoryLine, MIN_SAMPLES } = await import("../src/size.ts");
type Line = ReturnType<typeof readPeaks>[number];

const MIB = 2 ** 20;
const GIB = 2 ** 30;
const NOW = Date.parse("2026-05-10T00:00:00Z");

// ---- recording ----

/** A sandbox whose `memory.events` says `events` and whose `memory.max` says `max`; either missing when undefined. */
const box = (events: string | undefined, max: string | undefined) => ({
  exec: async (cmd: string) => {
    const answer = (text: string | undefined) => (text === undefined ? { exitCode: 1, stdout: "" } : { exitCode: 0, stdout: text });
    if (cmd.includes("memory.peak")) return answer(`${900 * MIB}\n`);
    if (cmd.includes("memory.events")) return answer(events);
    if (cmd.includes("memory.max")) return answer(max);
    return answer("");
  },
});
const recorded = async (events: string | undefined, max: string | undefined) => {
  const file = join(mkdtempSync(join(tmpdir(), "sandcastle-oom-peaks-file-")), "peaks.jsonl");
  await recordPeak(box(events, max), "/made-up/root", "run-1", file, new Date("2026-05-01T10:00:00Z"));
  return existsSync(file) ? readPeaks(file) : [];
};
const events = (oom: number, kills: number) => `low 0\nhigh 0\nmax ${oom * 3}\noom ${oom}\noom_kill ${kills}\noom_group_kill 0\n`;

test("a sandbox whose own limit killed a process records that limit in its peaks line", async () => {
  const [line] = await recorded(events(2, 3), "2147483648\n");
  assert.equal(line.oomLimitMib, 2048);
  assert.equal(line.project, projectId("/made-up/root"));
  // Rounded up to the MiB.
  assert.equal((await recorded(events(1, 1), `${2048 * MIB + 1}\n`))[0].oomLimitMib, 2049);
});

test("a hit of the limit with no kill, no hit, no limit or no cgroup files records no limit", async () => {
  for (const [what, e, max] of [
    ["oom 2, oom_kill 0", events(2, 0), "2147483648\n"],
    ["oom 0", events(0, 0), "2147483648\n"],
    ["a kill with no hit (the VM's)", events(0, 2), "2147483648\n"],
    ["memory.max reading max", events(2, 3), "max\n"],
    ["no memory.max", events(2, 3), undefined],
    ["no memory.events", undefined, "2147483648\n"],
    ["an events file with no oom lines", "low 0\n", "2147483648\n"],
  ] as const) {
    const [line] = await recorded(e, max);
    assert.ok(line, what);
    assert.ok(!("oomLimitMib" in line), what);
  }
});

test("a sandbox whose cgroup reads throw still closes with its line", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "sandcastle-oom-peaks-file-")), "peaks.jsonl");
  const thrower = { exec: async (cmd: string) => { if (cmd.includes("memory.peak")) return { exitCode: 0, stdout: `${900 * MIB}\n` }; throw new Error("sandbox gone"); } };
  assert.equal(await recordPeak(thrower, "/made-up/root", "run-1", file), 900);
  assert.ok(!("oomLimitMib" in readPeaks(file)[0]));
  assert.ok(!readFileSync(file, "utf8").includes("oomLimitMib"));
});

// ---- pricing ----

const gates = (count: number, anon: number, run = "r1"): Line[] =>
  Array.from({ length: count }, () => ({ ts: "2026-05-09T00:00:00.000Z", project: "p1", run, peakMib: anon + 1000, anonMib: anon, sampled: 2 }));
const kill = (limit: number, run = "r1"): Line => ({ ts: "2026-05-09T00:00:00.000Z", project: "p1", run, peakMib: 2000, oomLimitMib: limit });

test("a kill at the 2 GiB limit raises the measured limit to 1.5 x it, said in the start line", () => {
  // Without the kill the 90th percentile of 1300 MiB x 1.5 is under the floor.
  assert.deepEqual(memoryLimit(undefined, gates(10, 1300), "p1", NOW), { bytes: 2 * GIB, from: "measured", anonMib: 1300 });
  const raised = memoryLimit(undefined, [...gates(10, 1300), kill(2048)], "p1", NOW);
  assert.deepEqual(raised, { bytes: 3 * GIB, from: "measured", raisedFromMib: 2048 });
  assert.equal(memoryLine(raised), "Sandbox memory: 3 GiB each (raised after a gate was killed at the 2 GiB limit; memory in the project config sets it)");
  // 1.5 x 2560 = 3840 MiB, a 256 MiB step already; 1.5 x 2304 = 3456, up to 3584.
  assert.equal(memoryLimit(undefined, [kill(2560)], "p1", NOW).bytes, 3840 * MIB);
  assert.equal(memoryLimit(undefined, [kill(2304)], "p1", NOW).bytes, 3584 * MIB);
});

test("a kill is evidence enough with too few gate samples", () => {
  const limit = memoryLimit(undefined, [...gates(MIN_SAMPLES - 7, 1300), kill(2048)], "p1", NOW);
  assert.deepEqual(limit, { bytes: 3 * GIB, from: "measured", raisedFromMib: 2048 });
  assert.equal(memoryLimit(undefined, gates(3, 1300), "p1", NOW).from, "unmeasured", "and without the kill there is no limit");
});

test("a gate figure above the raised limit keeps its own wording", () => {
  const limit = memoryLimit(undefined, [...gates(10, 3000), kill(2048)], "p1", NOW);
  assert.deepEqual(limit, { bytes: 4608 * MIB, from: "measured", anonMib: 3000 });
});

test("the raised limit is still capped by the VM, and a project memory setting wins outright", () => {
  const lines = [...gates(10, 1300), kill(2048)];
  assert.deepEqual(memoryLimit(undefined, lines, "p1", NOW, 2.5 * GIB), { bytes: 2.5 * GIB, capped: true, from: "measured", raisedFromMib: 2048 });
  assert.deepEqual(memoryLimit(2 * GIB, lines, "p1", NOW), { bytes: 2 * GIB, from: "config" });
  assert.deepEqual(memoryLimit(false, lines, "p1", NOW), { from: "off" });
});

test("a kill of another project, or in a run older than the window of recent runs, raises nothing", () => {
  assert.equal(memoryLimit(undefined, [...gates(10, 1300), { ...kill(2048), project: "p2" }], "p1", NOW).bytes, 2 * GIB);
  // Five newer runs of ten gate samples each fill the window (`RECENT_RUNS`), so the kill in the sixth is outside it.
  const newer = [1, 2, 3, 4, 5].flatMap((i) => gates(10, 1300, `new${i}`).map((l) => ({ ...l, ts: "2026-05-09T12:00:00.000Z" })));
  assert.equal(memoryLimit(undefined, [...newer, ...gates(10, 1300), kill(2048)], "p1", NOW).raisedFromMib, undefined);
});
