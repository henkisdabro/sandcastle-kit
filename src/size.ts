// `sandcastle size`: recommends the machine pool's limits (`maxSandboxes`, `maxGates`) from the
// container runtime's VM and shows the reasoning. Read-only: it writes nothing, not even
// `config.json`; the person copies the numbers in. Every read goes through `Readers`, so a test
// hands it a fake `docker info` and a made-up host.

import { spawnSync } from "node:child_process";
import { existsSync, statfsSync } from "node:fs";
import { availableParallelism, homedir, totalmem } from "node:os";
import { join } from "node:path";
import { OperatorError } from "./errors.ts";
import { type PeakLine, PRESSURE_WARN_FULL, projectId, readPeaks, SAMPLED } from "./peaks.ts";
import { limitWithSource } from "./pool.ts";
import { readDockerInfo } from "./runtime.ts";
import { machineSettings, memoryText, USER_CONFIG } from "./sandbox.ts";

const GIB = 2 ** 30;

// Assumed, not measured, and printed so the person sees what the numbers rest on. The per-sandbox
// figure is only the fallback: once runs have recorded sandbox peaks (src/peaks.ts) those are used.
// On native Linux Docker the "VM" is the whole host (`MemTotal` is the host's RAM), so the headroom
// covers less there: the desktop and everything else on the machine share it.
export const HEADROOM_GIB = 2;
export const PER_SANDBOX_GIB = 1.5;
// A measured figure is the PERCENTILE of a project's samples over its last RECENT_RUNS measured runs, so one runaway
// sample or run does not set it, and drops out after a few more runs; only a project measured within FRESH_DAYS counts, so a project
// no longer worked on does not set the limit; and MARGIN covers a run a little heavier than any seen.
export const RECENT_RUNS = 5;
export const FRESH_DAYS = 30;
export const MARGIN = 1.1;
// A gate or an agent that ran in under this much memory did not run: the figure is a sandbox at rest (about 1 MiB
// with only `sleep` in it). A figure below it is not measured, so a recommendation never rests on one: a gate priced
// at about 0 GiB fits thousands of sandboxes.
export const MIN_MEASURED_MIB = 256;
export const CPUS_PER_GATE = 6;
export const MAX_SANDBOXES = 12;

export type Runtime = "orbstack" | "docker-desktop" | "podman" | "colima" | "native";

export type Readers = {
  /** `docker info --format '{{json .}}'`, or undefined when docker fails (not installed, not running); throws an `OperatorError` when docker does not answer in time (`readDockerInfo`). */
  dockerInfo: () => string | undefined;
  hostMemory: () => number;
  hostCpus: () => number;
  /** Free bytes on the filesystem holding `path`, or undefined when it cannot be read. */
  freeDisk: (path: string) => number | undefined;
  /** Whether `path` exists on this host (the Docker data root is inside the VM on macOS). */
  exists: (path: string) => boolean;
  home: () => string;
  platform: NodeJS.Platform;
  /** The machine-wide sandbox peaks; none when omitted. */
  peaks?: () => PeakLine[];
  /** The id of the project the command runs in, which marks it among the peaks; none when omitted or outside a project. */
  projectId?: () => string | undefined;
  /** The clock in ms; `Date.now` when omitted. */
  now?: () => number;
};

export const realReaders = (): Readers => ({
  dockerInfo: readDockerInfo,
  hostMemory: totalmem,
  hostCpus: availableParallelism,
  freeDisk: (path) => {
    try {
      const s = statfsSync(path);
      return s.bavail * s.bsize;
    } catch {
      return undefined;
    }
  },
  exists: existsSync,
  home: homedir,
  platform: process.platform,
  peaks: () => readPeaks(),
  projectId: () => {
    const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return r.status === 0 && r.stdout.trim() ? projectId(r.stdout.trim()) : undefined;
  },
  now: Date.now,
});

type Info = { NCPU?: unknown; MemTotal?: unknown; Name?: unknown; OperatingSystem?: unknown; DockerRootDir?: unknown; Platform?: { Name?: unknown }; Components?: { Name?: unknown }[] };

/**
 * Which runtime answered `docker info`, from the names it puts there; undefined when none is
 * recognised on a platform that runs containers in a VM. A Linux host with none of them runs
 * Docker natively, with no VM.
 */
export const detectRuntime = (info: Info, platform: NodeJS.Platform): Runtime | undefined => {
  const text = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : "");
  const names = [info.OperatingSystem, info.Name, info.Platform?.Name, ...(info.Components ?? []).map((c) => c.Name)].map(text).join(" | ");
  if (names.includes("orbstack")) return "orbstack";
  if (/docker desktop|docker-desktop/.test(names)) return "docker-desktop";
  if (names.includes("colima")) return "colima";
  // Podman is a runtime only on macOS, where it runs a machine (untested); on Linux doctor and run
  // refuse it for now (#359, src/runtime.ts), and a Linux name without a machine's is native.
  if (names.includes("podman") && (platform !== "linux" || /podman-machine|coreos/.test(names))) return "podman";
  return platform === "linux" ? "native" : undefined;
};

const RUNTIME_NAME: Record<Runtime, string> = {
  orbstack: "OrbStack",
  "docker-desktop": "Docker Desktop",
  podman: "Podman machine",
  colima: "Colima",
  native: "native Docker (no VM)",
};

// Where each runtime's VM settings live; native Docker has none.
const WHERE: Record<Exclude<Runtime, "native">, string> = {
  orbstack: "`orb config set memory_mib <MiB>` and `orb config set cpu <N>`, applied when OrbStack restarts",
  "docker-desktop": "Settings -> Resources",
  podman: "`podman machine set --cpus <N> --memory <MiB>`, with the machine stopped",
  colima: "`colima start --cpu <N> --memory <GiB>` (stop it first: `colima stop`)",
};

const gib = (bytes: number) => `${(Math.round((bytes / GIB) * 10) / 10).toString()} GiB`;

/**
 * One figure the peaks give: `mib`, what is priced (the `PERCENTILE`th of the samples), the `samples` it was taken from (one
 * per sandbox's line) and the `highest` of them.
 */
export type Figure = { mib: number; samples: number; highest: number };

/**
 * What the peaks say: the heaviest project's figures over its runs, the project and the runs they rest
 * on. `peakMib` is the whole-life `memory.peak`, `anonMib` the anonymous memory read while a gate ran,
 * `agentMib` the `memory.peak` read before the first gate and `agentAnonMib` the anonymous memory read
 * while an agent pass ran; each optional one is absent when no run recorded `MIN_SAMPLES` of it. `figures` says what each
 * rests on: how many samples, and the highest of them. `pressureSome` and `pressureFull` are the highest memory
 * pressure (`avg10`, percent) any sandbox of those runs read; absent when none was above 0 or recorded. Shown, never priced.
 */
export type Measured = {
  peakMib: number;
  project: string;
  runs: number;
  anonMib?: number;
  agentMib?: number;
  agentAnonMib?: number;
  pressureSome?: number;
  pressureFull?: number;
  figures: { peak: Figure; anon?: Figure; agent?: Figure; agentAnon?: Figure };
};

/**
 * Priced at a high percentile of the samples, not their maximum: one agent pass that peaked at twice the
 * rest priced every later pool at that pass, though the turn that recorded it ran without a fault. Nearest
 * rank over fewer than 10 samples is the maximum itself, so a figure needs `MIN_SAMPLES` before it counts:
 * one 7.2 GiB sample among seven set a pool of one sandbox for every project on a machine.
 */
export const PERCENTILE = 90;
export const MIN_SAMPLES = 10;

// Nearest rank, in integers: 90 x 10 / 100 is exactly 9, where 0.9 x 10 would round up to 10.
const figureOf = (samples: number[]): Figure | undefined => {
  const sorted = samples.filter((v) => v >= MIN_MEASURED_MIB).sort((a, b) => a - b);
  if (sorted.length < MIN_SAMPLES) return undefined;
  return { mib: sorted[Math.ceil((PERCENTILE * sorted.length) / 100) - 1], samples: sorted.length, highest: sorted[sorted.length - 1] };
};

type Run = { at: number; lines: PeakLine[] };

// Each project's runs, a run being the peaks that share a `run`, as old as its newest line.
const runsByProject = (peaks: PeakLine[]): Map<string, Run[]> => {
  const byProject = new Map<string, Map<string, Run>>();
  for (const l of peaks) {
    const runs = byProject.get(l.project) ?? new Map<string, Run>();
    const run = runs.get(l.run) ?? { at: 0, lines: [] };
    run.at = Math.max(run.at, Date.parse(l.ts));
    run.lines.push(l);
    runs.set(l.run, run);
    byProject.set(l.project, runs);
  }
  return new Map([...byProject].map(([p, runs]) => [p, [...runs.values()].sort((a, b) => b.at - a.at)]));
};

/**
 * One project's figures, from its last `RECENT_RUNS` runs and older ones while they hold fewer than `MIN_SAMPLES` lines (a
 * project that opens one sandbox a run still reaches the minimum); undefined when its newest run is older than `FRESH_DAYS`
 * or its `peakMib` has too few samples. The anonymous figures of a line not marked `sampled` are left out: it may hold the
 * sandbox at rest, and nothing on it says.
 */
// `count`: how many samples a run holds of the figure the window is for (every line, by default).
const recentRuns = (runs: Run[], now: number, count: (r: Run) => number = (r) => r.lines.length): Run[] => {
  if (!runs.length || runs[0].at < now - FRESH_DAYS * 86_400_000) return [];
  const recent: Run[] = [];
  let samples = 0;
  for (const r of runs) {
    if (recent.length >= RECENT_RUNS && samples >= MIN_SAMPLES) break;
    recent.push(r);
    samples += count(r);
  }
  return recent;
};

// A line's sampled anonymous gate and agent figures, each only where it counts (marked `sampled`, and a sandbox not at rest).
const anonOf = (l: PeakLine, key: "anonMib" | "agentAnonMib") => ((l.sampled ?? 0) >= SAMPLED && (l[key] ?? 0) >= MIN_MEASURED_MIB ? [l[key]!] : []);

const projectFigures = (project: string, runs: Run[], now: number): (Measured & { at: number }) | undefined => {
  const recent = recentRuns(runs, now);
  if (!recent.length) return undefined;
  const lines = recent.flatMap((r) => r.lines);
  const read = lines.filter((l) => (l.sampled ?? 0) >= SAMPLED);
  const peak = figureOf(lines.map((l) => l.peakMib));
  if (!peak) return undefined;
  const anon = figureOf(read.flatMap((l) => (l.anonMib === undefined ? [] : [l.anonMib])));
  const agent = figureOf(lines.flatMap((l) => (l.agentMib === undefined ? [] : [l.agentMib])));
  const agentAnon = figureOf(read.flatMap((l) => (l.agentAnonMib === undefined ? [] : [l.agentAnonMib])));
  const highest = (key: "pressureSome" | "pressureFull") => Math.max(0, ...lines.map((l) => l[key] ?? 0));
  const [some, full] = [highest("pressureSome"), highest("pressureFull")];
  return {
    peakMib: peak.mib,
    project,
    runs: recent.length,
    ...(anon ? { anonMib: anon.mib } : {}),
    ...(agent ? { agentMib: agent.mib } : {}),
    ...(agentAnon ? { agentAnonMib: agentAnon.mib } : {}),
    ...(some ? { pressureSome: some } : {}),
    ...(full ? { pressureFull: full } : {}),
    figures: { peak, ...(anon ? { anon } : {}), ...(agent ? { agent } : {}), ...(agentAnon ? { agentAnon } : {}) },
    at: runs[0].at,
  };
};

/**
 * The heaviest project's figures: each project's own (`projectFigures`, every figure the `PERCENTILE`th of that project's
 * samples), then the project with the highest `peakMib`. Undefined with nothing measured, in which case the caller keeps the
 * assumed figure. A sample under `MIN_MEASURED_MIB` is not measured and is left out; a figure with fewer than
 * `MIN_SAMPLES` is left off (a gate with no anonymous figure is priced from `peakMib`), and a project whose `peakMib` has
 * fewer is left out.
 */
export const measuredPeak = (peaks: PeakLine[], now: number): Measured | undefined => {
  let best: (Measured & { at: number }) | undefined;
  for (const [project, runs] of runsByProject(peaks)) {
    const m = projectFigures(project, runs, now);
    if (m && (!best || m.peakMib > best.peakMib || (m.peakMib === best.peakMib && m.at > best.at))) best = m;
  }
  if (!best) return undefined;
  const { at: _at, ...measured } = best;
  return measured;
};

/** One project's figures, as `measuredPeak` takes them; undefined when it has too few samples or none fresh. */
export const projectMeasured = (peaks: PeakLine[], project: string, now: number): Measured | undefined => {
  const m = projectFigures(project, runsByProject(peaks).get(project) ?? [], now);
  if (!m) return undefined;
  const { at: _at, ...measured } = m;
  return measured;
};

// The default limit: this much above the project's measured anonymous memory, and never under the floor. The anonymous
// figure is read every 10 s, so a spike between two reads is missed; the headroom covers it, and page cache, which the
// kernel reclaims before it kills, needs none.
export const MEMORY_HEADROOM = 1.5;
export const MEMORY_FLOOR_GIB = 2;
const MEMORY_STEP = 256 * 2 ** 20;

/**
 * The `memory` a project's sandboxes get. A number in the config is the limit and `false` none; unset, the limit is
 * `MEMORY_HEADROOM` x the higher of the project's gate and agent anonymous figures (each the `PERCENTILE`th of at least
 * `MIN_SAMPLES` samples: the agent's only when it has them), at least `MEMORY_FLOOR_GIB`, rounded up to 256 MiB, and never
 * above the VM's memory (`vm`, bytes, when known). With too few gate samples there is no limit, and `samples` says how many
 * there are. `from` says which applies. A line with `oomLimitMib` (a sandbox's own limit killed a process) in the same window of runs
 * raises the limit to at least `MEMORY_HEADROOM` x that limit, even with too few gate samples: `raisedFromMib` names it.
 */
export type MemoryLimit = { bytes?: number; from: "config" | "off" | "measured" | "unmeasured"; samples?: number; anonMib?: number; capped?: boolean; raisedFromMib?: number };
export const memoryLimit = (setting: number | false | undefined, peaks: PeakLine[], project: string, now: number, vm?: number): MemoryLimit => {
  const cap = (b: number) => (vm && vm > 0 && b > vm ? { bytes: vm, capped: true } : { bytes: b });
  if (setting === false) return { from: "off" };
  if (typeof setting === "number") return { ...cap(setting), from: "config" };
  // Its own window: runs back until it holds `MIN_SAMPLES` gate figures, so lines with none (a ticket that failed before
  // its first gate) do not leave it short while older runs have more.
  const lines = recentRuns(runsByProject(peaks).get(project) ?? [], now, (r) => r.lines.flatMap((l) => anonOf(l, "anonMib")).length).flatMap((r) => r.lines);
  const gate = figureOf(lines.flatMap((l) => anonOf(l, "anonMib")));
  // A process killed at the container's own limit says it needed more than that: a gate pass's 90th percentile of narrower runs
  // had priced the limit below what the full suite needs, and nothing raised it after the kill.
  const killedAt = Math.max(0, ...lines.map((l) => l.oomLimitMib ?? 0));
  const raised = killedAt > 0 ? Math.ceil((killedAt * MEMORY_HEADROOM * 2 ** 20) / MEMORY_STEP) * MEMORY_STEP : 0;
  if (!gate && !raised) return { from: "unmeasured", samples: lines.flatMap((l) => anonOf(l, "anonMib")).length };
  const anonMib = gate ? Math.max(gate.mib, figureOf(lines.flatMap((l) => anonOf(l, "agentAnonMib")))?.mib ?? 0) : undefined;
  const measured = anonMib === undefined ? 0 : Math.max(MEMORY_FLOOR_GIB * GIB, Math.ceil((anonMib * MEMORY_HEADROOM * 2 ** 20) / MEMORY_STEP) * MEMORY_STEP);
  // The kill's figure counts only where it is the higher: the gate's own figure may already be above it.
  if (raised > measured) return { ...cap(raised), from: "measured", raisedFromMib: killedAt };
  return { ...cap(measured), from: "measured", anonMib };
};

/**
 * `memoryLimit` for this machine: the project's setting, the machine-wide peaks file and the VM's memory from `info` (the
 * start's one `docker info` reading; an unreadable one caps nothing). A peaks file that cannot be read measures nothing.
 */
export const sandboxMemory = (project: { root: string; memory?: number | false }, info: () => string | undefined, peaks: () => PeakLine[] = () => readPeaks(), now = Date.now()): MemoryLimit => {
  // `docker info` only caps a limit: with none to cap it is not read (it can take up to 10 s).
  let vm: number | undefined;
  try {
    vm = project.memory === false ? undefined : Number((JSON.parse(info() ?? "{}") as { MemTotal?: unknown }).MemTotal) || undefined;
  } catch {
    vm = undefined;
  }
  let lines: PeakLine[] = [];
  try {
    lines = project.memory === undefined ? peaks() : [];
  } catch {
    lines = [];
  }
  return memoryLimit(project.memory, lines, projectId(project.root), now, vm);
};

/** The run's start line for `memoryLimit`'s answer. */
export const memoryLine = (limit: MemoryLimit): string => {
  const capped = limit.capped ? ", the VM's whole memory" : "";
  switch (limit.from) {
    case "off":
      return "Sandbox memory: no limit (memory: false)";
    case "config":
      return `Sandbox memory: ${memoryText(limit.bytes!)} each (memory in the project config${capped})`;
    case "measured":
      if (limit.raisedFromMib !== undefined) return `Sandbox memory: ${memoryText(limit.bytes!)} each (raised after a gate was killed at the ${memoryText(limit.raisedFromMib * 2 ** 20)} limit${capped}; memory in the project config sets it)`;
      return `Sandbox memory: ${memoryText(limit.bytes!)} each (${MEMORY_HEADROOM} x the ${gib2(limit.anonMib! / 1024)} GiB of anonymous memory measured${capped}; memory in the project config sets it)`;
    default:
      return `Sandbox memory: no limit (${limit.samples ?? 0} of the ${MIN_SAMPLES} gate samples a measured limit needs; memory in the project config sets one)`;
  }
};

/** Where a priced figure came from: the gate's and the agent baseline's sources, or the assumed one. */
export type GateSource = "anon" | "peak" | "assumed";
export type BaselineSource = "agent-anon" | "agent-peak" | "gate" | "assumed";

export type Recommendation = {
  sandboxes: number;
  gates: number;
  sandboxesBy: string;
  gatesBy: string;
  /** Memory alone allows this many sandboxes beside the chosen gates (the CPUs and the ceiling may lower the limit); 0 when it fits no gate container and one agent sandbox. */
  byMemory: number;
  /** The gate figure, in GiB, the margin included; a container running a gate is priced at the higher of it and `baselineGib`. */
  gateGib: number;
  /** What one sandbox between gates is priced at, in GiB, the margin included. */
  baselineGib: number;
  gateFrom: GateSource;
  baselineFrom: BaselineSource;
  /** Set when the figures are measured. */
  measured?: Measured;
};

const gib2 = (g: number) => String(Math.round(g * 100) / 100);
const withMargin = (mib: number) => Math.ceil(mib * MARGIN - 1e-9) / 1024;

/**
 * The recommended limits from the VM's memory (bytes) and CPUs, each with the figure that set it.
 * A gate runs inside a sandbox and takes a machine-wide gates slot, so however the containers split between counted and
 * uncounted (`uncountSlot`), at most `maxGates` of the `maxSandboxes + maxGates` run a gate at once: the pool is priced as
 * `maxGates` containers at the higher of the gate figure and the agent baseline plus `maxSandboxes` at the agent baseline
 * (pricing every sandbox at a gate's peak recommends far fewer than a VM runs). The gate count is the one that leaves the
 * most sandboxes, ties to more gates: a tight VM gets one gate and queues gates rather than losing agent sandboxes.
 * The mid-run base check's extra sandbox (`withExtraSlot("sandboxes")`) opens a container beside these and is not priced.
 * The anonymous figures (no page cache) are used when recorded, else `memory.peak`; with no agent
 * baseline the rest are priced at the gate figure, and with nothing measured both are `PER_SANDBOX_GIB`.
 */
export const recommend = (memory: number, cpus: number, peaks: PeakLine[] = [], now = Date.now()): Recommendation => {
  const measured = measuredPeak(peaks, now);
  let gateGib = PER_SANDBOX_GIB;
  let baselineGib = PER_SANDBOX_GIB;
  let gateFrom: GateSource = "assumed";
  let baselineFrom: BaselineSource = "assumed";
  if (measured) {
    gateFrom = measured.anonMib ? "anon" : "peak";
    gateGib = withMargin(measured.anonMib ?? measured.peakMib);
    // An anon gate beside a cache-inclusive baseline would still be priced, but never the reverse: the
    // agent's anon figure only counts once the gate's is anon too, so both rest on the same measure.
    if (gateFrom === "anon" && measured.agentAnonMib) [baselineFrom, baselineGib] = ["agent-anon", withMargin(measured.agentAnonMib)];
    else if (measured.agentMib) [baselineFrom, baselineGib] = ["agent-peak", withMargin(measured.agentMib)];
    else [baselineFrom, baselineGib] = ["gate", gateGib];
  }
  const usable = memory / GIB - HEADROOM_GIB;
  // At most `maxGates` containers run a gate at once (a gate takes a machine-wide gates slot, however the containers split
  // between counted and uncounted: `uncountSlot`), so the pool is `g` containers at the higher of the two figures and the
  // sandboxes at the agent baseline: a gate is priced once, never twice.
  const gatePriced = Math.max(gateGib, baselineGib);
  const gatesByCpus = Math.floor(cpus / CPUS_PER_GATE);
  // One gate container and one agent sandbox is the least a pool takes; each further gate must leave room for the agent beside it.
  // Without this term the `max(1, ...)` clamp below makes false ties (1 sandbox at 1 gate and at 2) that the tie-break would send to more gates.
  const gatesByMemory = Math.floor((usable - baselineGib) / gatePriced);
  const gMax = Math.max(1, Math.min(gatesByCpus, gatesByMemory));
  // The sandboxes memory allows beside `n` gates: 0 when the VM fits no gate container and one agent sandbox, not a negative figure.
  const memoryFits = (n: number) => Math.max(0, Math.floor((usable - n * gatePriced) / baselineGib));
  const sandboxesAt = (n: number) => Math.max(1, Math.min(MAX_SANDBOXES, cpus, memoryFits(n)));
  // The split with the most sandboxes; on a tie the larger gate count, so a VM capped by the ceiling still gets its gates where they cost no sandbox.
  let g = 1;
  for (let n = 2; n <= gMax; n++) if (sandboxesAt(n) >= sandboxesAt(g)) g = n;
  const byMemory = memoryFits(g);
  const raw = Math.min(byMemory, cpus);
  const sandboxes = sandboxesAt(g);
  const gates = Math.min(g, sandboxes);
  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  // With one figure for every sandbox, floor((usable - g x f) / f) is floor(usable / f) - g: say it that way.
  const memoryNote =
    gateGib === baselineGib
      ? `floor((${gib(memory)} - ${HEADROOM_GIB} GiB) / ${gib2(gateGib)} GiB) - ${plural(g, "gate")} = ${byMemory}`
      : `floor((${gib(memory)} - ${HEADROOM_GIB} GiB - ${g} x ${gib2(gatePriced)} GiB) / ${gib2(baselineGib)} GiB) = ${byMemory} beside ${plural(g, "gate")}`;
  const tooSmall = `${gib(memory)} less ${HEADROOM_GIB} GiB headroom is under the ${gib2(gatePriced + baselineGib)} GiB one gate container and one agent sandbox are priced at`;
  let sandboxesBy: string;
  if (raw < 1) sandboxesBy = `at least 1 (this VM fits no gate: ${tooSmall})`;
  else if (raw > MAX_SANDBOXES) sandboxesBy = `the ceiling of ${MAX_SANDBOXES} (memory allows ${byMemory}, CPUs ${cpus})`;
  else if (byMemory < cpus) sandboxesBy = `memory: ${memoryNote}; CPUs allow ${cpus}`;
  else if (byMemory > cpus) sandboxesBy = `CPUs: ${cpus}; memory allows ${byMemory} (${memoryNote})`;
  else sandboxesBy = `memory and CPUs agree: ${memoryNote}, ${cpus} CPUs`;
  const cpuNote = `floor(${cpus} / ${CPUS_PER_GATE}) = ${gatesByCpus}`;
  const gateMemoryNote = gatesByMemory < 1 ? `fits no gate: ${tooSmall}` : `floor((${gib(memory)} - ${HEADROOM_GIB} GiB - ${gib2(baselineGib)} GiB) / ${gib2(gatePriced)} GiB) = ${gatesByMemory}`;
  // What bounds the gate count the split chose from.
  const limitNote = gatesByMemory < gatesByCpus ? `memory allows ${gatesByMemory}` : `CPUs allow ${gatesByCpus}`;
  let gatesBy: string;
  if (gates < g) gatesBy = `the sandboxes: a gate runs inside one, so at most ${sandboxes} (CPUs: ${cpuNote}; memory: ${gateMemoryNote})`;
  else if (g < gMax) gatesBy = `${g}: one more gate would leave ${plural(sandboxesAt(g + 1), "sandbox", "sandboxes")}, not ${sandboxesAt(g)} (${limitNote})`;
  else if (g > 1) gatesBy = `${g}: ${limitNote}, and the ceiling of ${MAX_SANDBOXES} is reached either way`;
  else if (Math.min(gatesByCpus, gatesByMemory) < 1) gatesBy = `at least 1 (CPUs: ${cpuNote}; memory: ${gateMemoryNote})`;
  else if (gatesByMemory < gatesByCpus) gatesBy = `memory: ${gateMemoryNote}; CPUs allow ${gatesByCpus}`;
  else gatesBy = `CPUs: ${cpuNote}`;
  return { sandboxes, gates, sandboxesBy, gatesBy, byMemory, gateGib, baselineGib, gateFrom, baselineFrom, ...(measured ? { measured } : {}) };
};

const current = (pool: "sandboxes" | "gates", env: Record<string, string | undefined>, machine: Record<string, unknown>) => {
  const { value, source, name } = limitWithSource(pool, env, machine);
  return { value, source: source === "env" ? `environment ${name}` : source === "config" ? "config.json" : "default" };
};

/** The command's output, one line each. Throws an OperatorError when the runtime cannot be asked. */
export const sizeLines = (readers: Readers, env: Record<string, string | undefined>, machine: Record<string, unknown>): string[] => {
  const raw = readers.dockerInfo();
  if (raw === undefined) {
    throw new OperatorError("Cannot read the container runtime's size: `docker info` failed. Start your runtime (`open -a OrbStack`, `open -a Docker`, `podman machine start` or `sudo systemctl start docker`), then run `sandcastle size` again.");
  }
  let info: Info;
  try {
    info = JSON.parse(raw) as Info;
  } catch {
    throw new OperatorError("`docker info --format '{{json .}}'` did not print JSON, so the runtime's size is unknown. Update the runtime, or check that `docker` is the one you mean.");
  }
  const cpus = Number(info.NCPU);
  const memory = Number(info.MemTotal);
  if (!(cpus >= 1) || !(memory > 0)) throw new OperatorError("`docker info` reports no CPU count or memory (NCPU, MemTotal), so the runtime's size is unknown.");

  const runtime = detectRuntime(info, readers.platform);
  const hostMemory = readers.hostMemory();
  const hostCpus = readers.hostCpus();
  const root = typeof info.DockerRootDir === "string" ? info.DockerRootDir : undefined;
  const diskPath = root && readers.exists(root) ? root : readers.home();
  const free = readers.freeDisk(diskPath);

  const lines = [
    `Runtime: ${runtime ? RUNTIME_NAME[runtime] : "not recognised (it is not OrbStack, Docker Desktop, Podman, Colima or native Linux Docker)"}`,
    `${runtime === "native" ? "Docker (the host's own)" : "VM"}: ${cpus} CPUs, ${gib(memory)} memory`,
    `Host: ${hostCpus} CPUs, ${gib(hostMemory)} RAM`,
    free === undefined ? `Free disk for images and worktrees: unknown (${diskPath})` : `Free disk for images and worktrees: ${gib(free)} (${diskPath})`,
    "",
  ];

  const peaks = readers.peaks?.() ?? [];
  const rec = recommend(memory, cpus, peaks, readers.now?.() ?? Date.now());
  const m = rec.measured;
  // The project the command runs in, when another one set the figures: its own, so a reader sees which drove the pool.
  const ownFigures = (): string[] => {
    const here = readers.projectId?.();
    if (!here || here === m?.project) return [];
    const own = projectMeasured(peaks, here, readers.now?.() ?? Date.now());
    if (!own) return [`This project (${here}) has fewer than ${MIN_SAMPLES} samples measured in the last ${FRESH_DAYS} days, so its figures do not count yet.`];
    const gate = own.anonMib ? `${gib2(own.anonMib / 1024)} GiB anonymous memory during gates` : `${gib2(own.peakMib / 1024)} GiB \`memory.peak\``;
    return [`This project (${here}): ${gate}, from ${own.figures[own.anonMib ? "anon" : "peak"]!.samples} samples of its last ${own.runs} measured run${own.runs === 1 ? "" : "s"}.`];
  };
  if (m) {
    const where = m.project === readers.projectId?.() ? "this project" : `project ${m.project} (a hash of its root; \`sandcastle size\` in that project says "this project")`;
    const plus = `plus ${Math.round((MARGIN - 1) * 100)}%`;
    const from = (f: Figure) => `${PERCENTILE}th of ${f.samples} samples; highest ${gib2(f.highest / 1024)} GiB`;
    const gate =
      rec.gateFrom === "anon"
        ? `Gate figure: ${gib2(m.anonMib! / 1024)} GiB, the anonymous memory (no page cache) read during gates (${from(m.figures.anon!)}); ${plus} is ${gib2(rec.gateGib)} GiB. (Their cgroup \`memory.peak\`, page cache included, was ${gib2(m.peakMib / 1024)} GiB.)`
        : `Gate figure: ${gib2(m.peakMib / 1024)} GiB, cgroup \`memory.peak\` (${from(m.figures.peak)}), which includes page cache the kernel has not yet reclaimed, so it can overstate what a sandbox needs; ${plus} is ${gib2(rec.gateGib)} GiB. No usable anonymous-memory (no page cache) figure was recorded during gates in those runs, so no pool warning is given until one is.`;
    const baseline =
      rec.baselineFrom === "agent-anon"
        ? `Agent baseline: ${gib2(m.agentAnonMib! / 1024)} GiB, the anonymous memory read during agent passes (${from(m.figures.agentAnon!)}); ${plus} is ${gib2(rec.baselineGib)} GiB.`
        : rec.baselineFrom === "agent-peak"
          ? `Agent baseline: ${gib2(m.agentMib! / 1024)} GiB, \`memory.peak\` read before the first gate pass (${from(m.figures.agent!)}); ${plus} is ${gib2(rec.baselineGib)} GiB. That figure includes page cache, and agents run the project's test suite themselves, so it may sit above the gate figure; it switches to anonymous memory once a run records agent samples, and no pool warning is given until then.`
          : `Agent baseline: no agent baseline measured yet, priced at the gate figure (${gib2(rec.baselineGib)} GiB).`;
    const pct = (n: number | undefined) => `${Math.round((n ?? 0) * 100) / 100}%`;
    const pressure =
      m.pressureSome === undefined && m.pressureFull === undefined
        ? "Memory pressure: none recorded in those runs (none above 0, or the sandboxes' kernel has no PSI)."
        : `Memory pressure (PSI \`avg10\`, the highest any sandbox read while a gate or agent pass ran): some ${pct(m.pressureSome)}, full ${pct(m.pressureFull)}.` +
          ((m.pressureFull ?? 0) >= PRESSURE_WARN_FULL
            ? ` Full pressure at ${PRESSURE_WARN_FULL}% or more means every task in a sandbox stalled on memory at once: this VM was short of memory at that pool size. The limits below are not yet lowered for it; lower maxSandboxes or maxGates, or give the VM more memory.`
            : "");
    lines.push(
      `Measured: the last ${m.runs} measured run${m.runs === 1 ? "" : "s"} of ${where}, the heaviest of any project in the last ${FRESH_DAYS} days (each figure needs ${MIN_SAMPLES} samples of one project before it counts).`,
      ...ownFigures(),
      gate,
      baseline,
      pressure,
      `A gate runs inside a sandbox and takes a gates slot, and a ticket waiting for one keeps its container outside maxSandboxes (\`uncountSlot\`): the pool is maxSandboxes + maxGates containers, at most maxGates of them running a gate (priced at the gate figure, or the agent baseline if that is higher) and the rest at the agent baseline. ${rec.byMemory < 1 ? "This VM's memory cannot fit one gate container and one agent sandbox" : `This VM's memory fits ${rec.byMemory} sandbox${rec.byMemory === 1 ? "" : "es"}`}, so maxSandboxes is ${rec.sandboxes} and maxGates ${rec.gates}${rec.byMemory < 1 ? ", the least a pool takes" : ""}.`,
      `Assumed, not measured: ${HEADROOM_GIB} GiB headroom, ${CPUS_PER_GATE} CPUs per gate, at most ${MAX_SANDBOXES} sandboxes.`,
    );
  } else {
    // Runs were sampled but no project has enough of them: say how far the nearest is, not that nothing was sampled.
    const most = Math.max(0, ...[...runsByProject(peaks).values()].map((runs) => recentRuns(runs, readers.now?.() ?? Date.now()).flatMap((r) => r.lines).filter((l) => l.peakMib >= MIN_MEASURED_MIB).length));
    const why = most ? `no project has the ${MIN_SAMPLES} samples a measured figure needs yet: ${Math.min(most, MIN_SAMPLES - 1)} of the ${MIN_SAMPLES} samples at most` : "no run has been sampled yet";
    lines.push(
      `Assumed, not measured (${why}): ${HEADROOM_GIB} GiB headroom, ${PER_SANDBOX_GIB} GiB per sandbox, ${CPUS_PER_GATE} CPUs per gate, at most ${MAX_SANDBOXES} sandboxes.`,
      ...(most ? ownFigures() : []),
      `The pool is priced as maxSandboxes + maxGates containers (a ticket waiting for a gates slot keeps its container outside maxSandboxes), at most maxGates of them running a gate. ${rec.byMemory < 1 ? "This VM's memory cannot fit one gate container and one agent sandbox" : `This VM's memory fits ${rec.byMemory} sandbox${rec.byMemory === 1 ? "" : "es"}`}, so maxSandboxes is ${rec.sandboxes} and maxGates ${rec.gates}${rec.byMemory < 1 ? ", the least a pool takes" : ""}.`,
    );
  }
  lines.push("");
  const now = { sandboxes: current("sandboxes", env, machine), gates: current("gates", env, machine) };
  const row = (name: string, key: "sandboxes" | "gates", by: string) => {
    const c = now[key];
    return [
      `  ${name}: ${rec[key]}  (${by})`,
      `    now ${c.value} (${c.source}) - ${c.value === rec[key] ? "already matches" : `differs; set "${name}": ${rec[key]} in ${join(USER_CONFIG, "config.json")}`}`,
    ];
  };
  lines.push("Recommended pool limits:", ...row("maxSandboxes", "sandboxes", rec.sandboxesBy), ...row("maxGates", "gates", rec.gatesBy));
  if (now.sandboxes.source.startsWith("environment") || now.gates.source.startsWith("environment")) {
    lines.push("  An environment variable overrides config.json, so change or unset it too.");
  }
  lines.push("", "This command changed nothing: copy the numbers in yourself.", "");

  if (runtime === "native") {
    lines.push("Runtime settings: native Docker has no VM to size; only the pool limits above apply.");
    return lines;
  }
  const memoryHigh = memory > hostMemory / 2;
  const cpusAll = cpus >= hostCpus;
  if (!memoryHigh && !cpusAll) {
    lines.push("Runtime settings: the VM's memory and CPUs look fine against the host's.");
    return lines;
  }
  lines.push("Runtime settings:");
  if (memoryHigh) lines.push(`  - The VM has ${gib(memory)}, more than half of the host's ${gib(hostMemory)}. Leave the host enough RAM for your other apps. Memory the containers do not use only grows the VM's file cache, which the host then swaps. About ${gib((HEADROOM_GIB + rec.gates * Math.max(rec.gateGib, rec.baselineGib) + rec.sandboxes * rec.baselineGib) * GIB)} covers ${rec.sandboxes} sandbox${rec.sandboxes === 1 ? "" : "es"} and ${rec.gates} running a gate.`);
  if (cpusAll) lines.push(`  - The VM has all ${cpus} of the host's CPUs. Leave the host some cores for your other apps; too few CPUs slow gates and can flake timing-sensitive tests, and 2 gates want about 8 CPUs.`);
  lines.push(runtime ? `  Where: ${WHERE[runtime]}.` : "  Where: in your runtime's own settings (OrbStack: `orb config set`; Docker Desktop: Settings -> Resources; Podman: `podman machine set`; Colima: `colima start --cpu --memory`).");
  lines.push("  Warning: applying a runtime change restarts it and stops a live run's containers. Wait for runs to finish (`sandcastle wait`).");
  return lines;
};

/**
 * A warning when the pool's limits, priced as `recommend` prices them (`maxGates` containers at the higher of the gate
 * figure and the agent baseline, `maxSandboxes` at the agent baseline: at most `maxGates` containers run a gate at once,
 * counted or not), need more than the VM's memory less the headroom:
 * one line naming what they need, what the VM has, the recommendation and the key (or the
 * environment variable that overrides it) to set. Only when the gate figure and the agent baseline are
 * the anonymous memory read during passes: `memory.peak` counts page cache, and a pool it said did not
 * fit ran clean, so until a run records anon figures doctor keeps its info pointer and the start line
 * says nothing.
 * Nothing when the runtime cannot be asked, rather than an error: doctor and the start line have no
 * use for one.
 */
export const poolWarnings = (readers: Readers, env: Record<string, string | undefined>, machine: Record<string, unknown>): string[] => {
  const raw = readers.dockerInfo();
  if (raw === undefined) return [];
  let info: Info;
  try {
    info = JSON.parse(raw) as Info;
  } catch {
    return [];
  }
  const cpus = Number(info.NCPU);
  const memory = Number(info.MemTotal);
  if (!(cpus >= 1) || !(memory > 0)) return [];
  const rec = recommend(memory, cpus, readers.peaks?.() ?? [], readers.now?.() ?? Date.now());
  // Both figures must be anonymous memory: a `memory.peak` agent baseline counts page cache, so a pool it priced
  // past the VM may still run clean (an agent beside an anon gate priced at the gate figure is anon too).
  if (rec.gateFrom !== "anon" || rec.baselineFrom === "agent-peak") return [];
  const sandboxes = current("sandboxes", env, machine);
  const gates = current("gates", env, machine);
  // The limits as set, not `min`ed: a container outside the count (`uncountSlot`) runs a gate too, so `maxGates` gates can
  // run even beside fewer counted sandboxes. The mid-run base check's extra sandbox is not priced.
  const gatePriced = Math.max(rec.gateGib, rec.baselineGib);
  const need = gates.value * gatePriced + sandboxes.value * rec.baselineGib;
  const usable = memory / GIB - HEADROOM_GIB;
  if (need <= usable) return [];
  const limits = [
    { pool: "sandboxes", name: "maxSandboxes", variable: "SANDCASTLE_MAX_SANDBOXES", c: sandboxes },
    { pool: "gates", name: "maxGates", variable: "SANDCASTLE_MAX_GATES", c: gates },
  ] as const;
  const above = limits.filter((l) => l.c.value > rec[l.pool]);
  // Neither above its recommendation and still too much (a VM under one gate container and one agent sandbox):
  // setting a limit to the value it already has would be advice the person cannot act on.
  const set = above.length
    ? above.map((l) => (l.c.source.startsWith("environment") ? `change or unset ${l.variable}` : `set "${l.name}": ${rec[l.pool]} in ${join(USER_CONFIG, "config.json")}`)).join(" and ")
    : `neither limit is above it, so give the VM more memory`;
  const priced = `${gates.value} running a gate x ${gib2(gatePriced)} GiB + ${sandboxes.value} x ${gib2(rec.baselineGib)} GiB`;
  return [
    `maxSandboxes ${sandboxes.value} (${sandboxes.source}) with maxGates ${gates.value} (${gates.source}) needs about ${gib2(need)} GiB (${priced}), above the ${gib2(Math.max(0, usable))} GiB this VM has after ${HEADROOM_GIB} GiB headroom; \`sandcastle size\` recommends maxSandboxes ${rec.sandboxes} and maxGates ${rec.gates} from the measured anonymous memory: ${set}. More at once than the VM fits risks out-of-memory faults and slow gates.`,
  ];
};

/**
 * `poolWarnings` for this process, over `info` (the start's one `docker info` reading) when the
 * caller has one. A bad config.json or pool setting is reported elsewhere (doctor's own FIX, the
 * run's refusal): no warning here, and none when docker does not answer.
 */
export const poolWarningsNow = (info?: () => string | undefined): string[] => {
  try {
    return poolWarnings({ ...realReaders(), ...(info ? { dockerInfo: info } : {}) }, process.env, machineSettings());
  } catch {
    return [];
  }
};

/**
 * One line pointing at `sandcastle size`, while both pool limits are the untouched defaults: no
 * `maxSandboxes` or `maxGates` in config.json and no `SANDCASTLE_MAX_*` in the environment (a
 * limit set to the default's own value is still set by a person). Undefined once either is set.
 */
export const sizePointer = (env: Record<string, string | undefined>, machine: Record<string, unknown>): string | undefined => {
  const set = env.SANDCASTLE_MAX_SANDBOXES !== undefined || env.SANDCASTLE_MAX_GATES !== undefined || machine.maxSandboxes !== undefined || machine.maxGates !== undefined;
  return set ? undefined : "The machine pool's limits are the untouched defaults: run `sandcastle size` to see what this machine can take.";
};

/**
 * `sizePointer` for this process. A config.json that cannot be read is no reason to point anywhere:
 * doctor reports it as a FIX of its own, and setup's doctor says it first.
 */
export const sizePointerNow = (): string | undefined => {
  try {
    return sizePointer(process.env, machineSettings());
  } catch {
    return undefined;
  }
};
