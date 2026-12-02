// Plan usage guard, opt-in with USAGE_CHECK=1.
//
// A spent allowance already stops the queue (burndown.ts, LIMIT) - but only
// after an agent hits it, with the sandboxes in flight half done. Reading the
// plan's usage windows before each issue starts lets a run stop short of the
// wall instead. The endpoint is the one Claude Code's own usage view reads:
// undocumented and hard rate-limited (it answered 429 on 20260930 while a
// bogus token got 401), so a reading is cached for ten minutes and fails
// open - an unknown reading never blocks a run. A failed reading is asked for again before the next
// ticket, except a 403 (this token cannot read usage): that turns the guard off for the run.
//
// The guard applies only when the sandboxes spend a subscription token (`CLAUDE_CODE_OAUTH_TOKEN`):
// with `ANTHROPIC_API_KEY` they spend API credits, which no plan's usage describes, so it says it does
// not apply - beside an OAuth token too, since Claude Code puts the API key first. Then the token comes from the host's Claude Code login when there is a readable one
// (`usageToken`): a `claude setup-token` token is inference-only and the endpoint answers it 403, while
// the login's access token carries the `user:profile` scope. The kit cannot tell whether the login and
// the token are one account, so the start line and `doctor --verify` say whose plan is read. It is read on the host, at each reading, and only
// ever sent to the usage endpoint: never refreshed (a refresh rotates the token and could sign
// Claude Code out), never written anywhere, never in a sandbox's environment or mounts, never printed.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { PlanUsage, PlanWindow, RunRecord, UsagePaused } from "../mod/hooks/run-record.ts";
import { OperatorError } from "./errors.ts";
import type { Tokens } from "./run.ts";
import type { Change } from "./schedule.ts";

export const USAGE_CHECK = process.env.USAGE_CHECK === "1";

/** The stop threshold a USAGE_STOP value gives (90 when unset or empty); a value outside 1 to 100 is refused. */
export const parseUsageStop = (value: string | undefined) => {
  const stop = Number(value || 90);
  if (!(stop > 0 && stop <= 100)) throw new OperatorError(`USAGE_STOP=${value} - expected 1 to 100.`);
  return stop;
};

// Read only when the check is on: a bad USAGE_STOP must not break `sandcastle doctor`, which never
// uses it, or `status`, whose SETTINGS lane leaves the next run's settings unresolved instead.
const usageStopPercent = () => parseUsageStop(process.env.USAGE_STOP);

/** Refuses a bad USAGE_STOP when the run starts - before the image, preflight or any spend - not at the first reading. */
export const checkUsageSettings = () => {
  if (USAGE_CHECK) usageStopPercent();
};

/** What the guard reads the plan's usage with: the Claude Code login's access token, the setup token, a login that has run out, or nothing because the sandboxes spend an API key (no plan to read). */
export type UsageToken = { source: "login" | "CLAUDE_CODE_OAUTH_TOKEN"; token: string } | { source: "login expired" } | { source: "api key" } | undefined;

/** Whose plan a reading is of, for the start line and `doctor --verify`: the host login's account, or the setup token's. */
export const usageWhose = (source: "login" | "CLAUDE_CODE_OAUTH_TOKEN") =>
  source === "login"
    ? "the Claude Code login's account on this machine (the sandboxes spend CLAUDE_CODE_OAUTH_TOKEN, assumed to be the same account)"
    : "CLAUDE_CODE_OAUTH_TOKEN's account (no readable Claude Code login on this machine)";

/** The host's Claude Code login as JSON text, or undefined when there is none to read. Injected, so a test needs no real keychain or file. */
export type LoginReaders = { keychain(): string | undefined; file(): string | undefined };

const KEYCHAIN_SERVICE = "Claude Code-credentials";

/**
 * The keychain service Claude Code keeps its login under: with `CLAUDE_CONFIG_DIR` set, the name takes
 * the first 8 hex characters of the SHA-256 of that value (a trailing slash removed first) as a suffix,
 * so reading the plain name finds nothing, or another configuration's login; with it unset or empty, the plain name.
 */
export const keychainService = (configDir = process.env.CLAUDE_CONFIG_DIR) => {
  const dir = configDir?.replace(/\/+$/, "");
  return dir ? `${KEYCHAIN_SERVICE}-${createHash("sha256").update(dir).digest("hex").slice(0, 8)}` : KEYCHAIN_SERVICE;
};

/** Where the guard looks for the host's Claude Code login on `platform`, for `doctor --verify` to name (a service or file name, never the token). */
export const loginLocation = (platform: NodeJS.Platform = process.platform) =>
  platform === "darwin" ? `keychain service "${keychainService()}"` : `credentials file ${join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), ".credentials.json")}`;

/** The real readers: the macOS keychain's generic password (`keychainService`), and `.credentials.json` under `CLAUDE_CONFIG_DIR` (else `~/.claude`). A failure is no login. */
export const hostLoginReaders: LoginReaders = {
  keychain: () => {
    try {
      return execFileSync("security", ["find-generic-password", "-s", keychainService(), "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000 });
    } catch {
      return undefined;
    }
  },
  file: () => {
    try {
      return readFileSync(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), ".credentials.json"), "utf8");
    } catch {
      return undefined;
    }
  },
};

/**
 * The token a usage reading is made with, when the sandboxes spend a subscription token
 * (`CLAUDE_CODE_OAUTH_TOKEN` in `env` and no `ANTHROPIC_API_KEY`, which Claude Code spends first, as
 * `credentialSource` has it): the host's Claude Code login (macOS keychain, else the credentials file)
 * while it has not expired, else that token. Otherwise the host login is never read: an API key is
 * `api key` (no plan is spent), and nothing at all is nothing. An
 * expired login is its own answer, not a reason to fall back: the setup token would only get a 403,
 * which turns the guard off for the whole run, while the login comes back when Claude Code next
 * refreshes it. A missing or unreadable login (no entry, malformed JSON, no access token) falls
 * back. The login's `expiresAt` is in milliseconds; nothing here refreshes or writes anything.
 */
export const usageToken = (
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
  readers: LoginReaders = hostLoginReaders,
  now = Date.now(),
): UsageToken => {
  if (env.ANTHROPIC_API_KEY) return { source: "api key" };
  if (!env.CLAUDE_CODE_OAUTH_TOKEN) return undefined;
  const login = (() => {
    try {
      const raw = platform === "darwin" ? readers.keychain() : readers.file();
      const oauth = (JSON.parse(raw ?? "") as { claudeAiOauth?: { accessToken?: unknown; expiresAt?: unknown } } | null)?.claudeAiOauth;
      return typeof oauth?.accessToken === "string" && oauth.accessToken ? { token: oauth.accessToken, expiresAt: Number(oauth.expiresAt) } : undefined;
    } catch {
      return undefined;
    }
  })();
  // No usable expiry is read as expired: a token of unknown age is not sent.
  if (login) return login.expiresAt > now ? { source: "login", token: login.token } : { source: "login expired" };
  return { source: "CLAUDE_CODE_OAUTH_TOKEN", token: env.CLAUDE_CODE_OAUTH_TOKEN };
};

type Window = { kind: string; percent: number; resetsAt?: number };
// The reading, or the request for it that is in flight - one request serves
// every worker, so parallel workers do not each spend the rate limit.
let cache: { at: number; windows: Promise<Reading> } | undefined;

// The endpoint sends both shapes at once: top-level window objects (`five_hour`, `seven_day`, per-model
// `seven_day_*`) carrying `utilization` and `resets_at`, and a `limits` list. The top-level objects come
// first: they are the ones whose names the kit knows (`ENDPOINT_KIND`). `limits` is the fallback for an
// answer without any; its `weekly_all` is the weekly window under the name the pause looks for, and an item
// that is not active (`is_active: false`) is a scoped limit nothing is being spent against. A window the
// endpoint answers `null` has nothing spent in it yet: it is idle, which is not the same as unread.
type Idle = "fiveHour" | "week";
type Windows = { windows: Window[]; idle: Idle[] };
// An ISO time; the usage pause needs it to know when to resume, the guard does not.
const resetOf = (value: unknown) => {
  const at = typeof value === "string" ? Math.floor(Date.parse(value) / 1000) : NaN;
  return at > 0 ? { resetsAt: at } : {};
};
const parse = (payload: Record<string, unknown>): Windows => {
  const windows = Object.entries(payload).flatMap(([key, value]) => {
    const w = value as { utilization?: unknown; resets_at?: unknown } | null;
    if (typeof w !== "object" || typeof w?.utilization !== "number") return [];
    return [{ kind: key, percent: w.utilization, ...resetOf(w.resets_at) }];
  });
  if (!windows.length) {
    const limits = Array.isArray(payload.limits) ? (payload.limits as { kind?: unknown; percent?: unknown; resets_at?: unknown; is_active?: unknown }[]) : [];
    for (const l of limits) {
      if (typeof l !== "object" || l === null || l.is_active === false) continue;
      const kind = String(l.kind ?? "?");
      windows.push({ kind: kind === "weekly_all" ? ENDPOINT_KIND.week : kind, percent: Number(l.percent ?? 0), ...resetOf(l.resets_at) });
    }
  }
  const idle = CLAUDE_WINDOWS.filter((window) => payload[ENDPOINT_KIND[window]] === null && !windows.some((w) => w.kind === ENDPOINT_KIND[window]));
  return { windows, idle };
};

// Windows, or why there are none: the start line said "rate-limited" for every failure. `off` is a
// 403: the token cannot read plan usage, which no retry changes, so the guard is off for the run.
type Reading = Windows | { why: string; off?: true };
const fetchWindows = async (token: string): Promise<Reading> => {
  try {
    const r = await fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
      signal: AbortSignal.timeout(10_000),
    });
    if (r.status === 403) return { why: "the usage endpoint answered HTTP 403: this token cannot read plan usage", off: true };
    if (!r.ok) return { why: `the usage endpoint answered HTTP ${r.status}${r.status === 429 ? ", rate-limited" : r.status === 401 ? ", token refused" : ""}` };
    const got = parse((await r.json()) as Record<string, unknown>);
    return got.windows.length || got.idle.length ? got : { why: "the usage endpoint's answer had no usage windows" };
  } catch {
    return { why: "the usage endpoint did not answer" }; // unknown - fail open
  }
};

/** The HTTP status the usage endpoint gives a token (401 for a bad one), undefined when there was no answer. `sandcastle doctor --verify` uses it; the status says nothing else. */
export const probeOAuth = async (token: string): Promise<number | undefined> => {
  try {
    const r = await fetch("https://api.anthropic.com/api/oauth/usage", {
      headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
      signal: AbortSignal.timeout(10_000),
    });
    return r.status;
  } catch {
    return undefined;
  }
};

// A 403 is final for the run: the endpoint is asked no more. The token it was told of is kept, so a
// different token (a later turn after a config change) is asked afresh.
let forbidden: { token: string; reading: Reading } | undefined;

/** Forgets the cached reading, so each test fixture is read afresh (for tests). */
export const resetUsageCache = () => {
  cache = undefined;
  forbidden = undefined;
};

const read = (token: string): Promise<Reading> => {
  if (forbidden?.token === token) return Promise.resolve(forbidden.reading);
  if (!cache || Date.now() - cache.at >= 10 * 60_000) {
    const windows = fetchWindows(token).then((reading) => {
      if ("why" in reading) {
        // A reading that failed is not kept: the line promises another ask before each ticket, and a
        // rate limit that has lifted should not wait out the ten minutes. Workers in flight still share this one.
        if (cache?.windows === windows) cache = undefined;
        if (reading.off) forbidden = { token, reading };
      }
      return reading;
    });
    cache = { at: Date.now(), windows };
  }
  return cache.windows;
};

// What the last attempt to read the plan's usage got, as a fact for the run record: the guard is
// guarding only while it has a reading. Undefined until the guard has asked.
let lastReading: "got" | "none" | undefined;

/** True when the guard's last attempt got no reading (a 403, a rate limit, no token or an expired login): it is not guarding right now. */
export const usageReadingLost = () => lastReading === "none";

// What the endpoint calls each window, which the stop line names them by whichever reading it is made from.
const ENDPOINT_KIND = { fiveHour: "five_hour", week: "seven_day" } as const;

const describe = (windows: Window[]) => windows.map((w) => `${w.kind} ${Math.round(w.percent)}%`).join(" · ");

/** One line for the run's start, or undefined when the check is off. */
export const usageLine = async (env: Record<string, string>, readers: LoginReaders = hostLoginReaders) => {
  if (!USAGE_CHECK) return undefined;
  const stop = usageStopPercent();
  const credential = usageToken(env, process.platform, readers);
  if (!credential) {
    lastReading = "none";
    return "Plan usage: not checked - it needs the sandboxes to spend a subscription token (CLAUDE_CODE_OAUTH_TOKEN), and none is set.";
  }
  if (credential.source === "api key") {
    lastReading = "none";
    return "Plan usage: the guard does not apply - the sandboxes spend ANTHROPIC_API_KEY (API credits, no plan), so there is no plan usage to read; USAGE_CHECK=1 does nothing for this run.";
  }
  if (!("token" in credential)) {
    lastReading = "none";
    return "Plan usage: unknown right now (the Claude Code login has expired; any use of Claude Code on this machine refreshes it); the run goes ahead, and checks again before each ticket starts.";
  }
  const windows = await read(credential.token);
  lastReading = "why" in windows ? "none" : "got";
  const whose = ` Read for ${usageWhose(credential.source)}.`;
  // Both windows idle: nothing is spent in either, so there is no figure to show.
  if (!("why" in windows)) return `Plan usage: ${describe(windows.windows) || "nothing spent in an open window"} (no new ticket starts at ${stop}%).${whose}`;
  if (windows.off) return `Plan usage: the usage guard is off for this run (${windows.why}; USAGE_CHECK=1 cannot work with it, and the endpoint is not asked again).${whose}`;
  return `Plan usage: unknown right now (${windows.why}); the run goes ahead, and checks again before each ticket starts.${whose}`;
};

/** How young the newest agent reading must be for the guard to use it in place of the endpoint (seconds): the endpoint's own reading is cached as long. */
export const AGENT_READING_FRESH_SECONDS = 10 * 60;

/**
 * Why no further issue should start, or undefined to carry on. The newest reading of the run's own Claude
 * agents (`agent`: `usage` in the run record) is used when it is younger than ten minutes and carries both
 * windows, and then the endpoint is not asked and no credential is read; before the first reading, once the
 * newest is older, and while it lacks a window, the endpoint answers as it always did. A window whose reset has
 * passed since the reading counts as spent no more.
 */
export const usageStop = async (env: Record<string, string>, readers: LoginReaders = hostLoginReaders, agent?: () => PlanUsage | undefined, now = Date.now) => {
  if (!USAGE_CHECK) return undefined;
  const seconds = Math.floor(now() / 1000);
  const newest = agent?.();
  // Claude Code writes the weekly window alone in each pass, so a week-only reading is usually the freshest:
  // standing in for the endpoint, it would leave the 5-hour window - the one that runs out within a run - unchecked.
  if (newest?.windows?.fiveHour && newest.windows.week && newest.at !== undefined && seconds - newest.at < AGENT_READING_FRESH_SECONDS) {
    lastReading = "got";
    const stop = usageStopPercent();
    const over = openWindows([newest], seconds).filter((w) => w.percent >= stop);
    return over.length ? `plan usage ${over.map((w) => `${ENDPOINT_KIND[w.window]} ${w.percent}%`).join(" · ")} reached USAGE_STOP=${stop}%` : undefined;
  }
  const credential = usageToken(env, process.platform, readers);
  if (!credential || !("token" in credential)) {
    lastReading = "none";
    return undefined;
  }
  const stop = usageStopPercent();
  const windows = await read(credential.token);
  lastReading = "why" in windows ? "none" : "got";
  const over = "why" in windows ? undefined : windows.windows.filter((w) => w.percent >= stop);
  return over?.length ? `plan usage ${describe(over)} reached USAGE_STOP=${stop}%` : undefined;
};

/**
 * Claude's windows from the usage endpoint, for the usage pause (`UsagePausePorts.endpoint`): through the guard's
 * ten-minute cache, so the pause and `USAGE_STOP` share one request, and whether or not `USAGE_CHECK` is on. The
 * credential is read only when the pause asks, which it does only for a window the agents' readings lack. A window
 * the endpoint gives without a reset time is left out: the pause could not tell when to resume.
 */
export const usageEndpointWindows = async (env: Record<string, string | undefined>, readers: LoginReaders = hostLoginReaders): Promise<EndpointWindows> => {
  const credential = usageToken(env, process.platform, readers);
  if (!credential) return { why: "no subscription token (CLAUDE_CODE_OAUTH_TOKEN) to read it with" };
  if (credential.source === "api key") return { why: "the sandboxes spend ANTHROPIC_API_KEY" };
  if (!("token" in credential)) return { why: "the Claude Code login has expired" };
  const reading = await read(credential.token);
  if ("why" in reading) return { why: reading.why };
  const windows: NonNullable<PlanUsage["windows"]> = {};
  for (const window of CLAUDE_WINDOWS) {
    const w = reading.windows.find((r) => r.kind === ENDPOINT_KIND[window]);
    if (w?.resetsAt && Number.isFinite(w.percent)) windows[window] = { percent: Math.min(100, Math.max(0, Math.round(w.percent))), resetsAt: w.resetsAt };
  }
  // A window answered `null` is idle (nothing spent in it yet), not unread: the pause says no line for it.
  const idle = reading.idle.filter((window) => !windows[window]);
  if (Object.keys(windows).length || idle.length) return { windows, ...(idle.length && { idle }) };
  return { why: "the usage endpoint's answer had no window with a reset time" };
};

// ---------------------------------------------------------------------------
// The plan's usage on screen, from the agents' own readings.
//
// Claude Code's stream-json output carries `rate_limit_event` lines, about three a pass, with one or both
// windows' utilisation and reset time. They are in each agent's raw `.jsonl` sidecar
// already (run.ts, `agentLogging`), so unlike the guard's endpoint above they cost no request: the run
// reads what its agents' logs gained since the last look, keeps the newest reading in the run record
// (`usage`) and the status view, the Herdr sidebar and the closing summary show it. It needs no
// credential and never asks the endpoint, so it is separate from the guard (`USAGE_CHECK`) and does
// not depend on it. Codex's readings (cross-review, on a ChatGPT plan) are the second reader, beside
// `usageFromEvent`: `USAGE_READERS` is keyed by provider, so a later provider adds one function there.
// ---------------------------------------------------------------------------

/** One reading of a provider's plan: what the record's `usage` holds an entry of once an agent has reported. */
export type UsageReading = Required<PlanUsage>;

/** A provider whose plan usage a run can show: Claude (the implement, review and repair passes) and Codex (the cross-review). */
export type UsageProvider = PlanUsage["provider"];

/** The bands the readers colour by: normal below `USAGE_AMBER` percent, amber from it, red from `USAGE_RED`. The status view reads them from here. */
export const USAGE_AMBER = 75;
export const USAGE_RED = 90;
export const usageBand = (percent: number): "normal" | "amber" | "red" => (percent >= USAGE_RED ? "red" : percent >= USAGE_AMBER ? "amber" : "normal");

/** How often the run looks at its agents' logs, and the longest it goes between writes of the record. The status view greys a reading older than `USAGE_STALE_SECONDS`. */
export const USAGE_INTERVAL_MS = 15_000;
export const USAGE_STALE_SECONDS = 15 * 60;

const windowOf = (value: unknown): PlanWindow | undefined => {
  const w = value as { utilization?: unknown; resetsAt?: unknown } | null | undefined;
  if (typeof w?.utilization !== "number" || typeof w.resetsAt !== "number" || !Number.isFinite(w.utilization) || !(w.resetsAt > 0) || !Number.isFinite(w.resetsAt)) return undefined;
  // Utilisation is a fraction of the window (0.92 is 92%).
  return { percent: Math.min(100, Math.max(0, Math.round(w.utilization * 100))), resetsAt: w.resetsAt };
};

/**
 * The reading a Claude Code `rate_limit_event` stream line holds, or undefined for any other line, a
 * malformed one, or an event with no well-formed window. `windows` holds only the windows the event carries
 * (Claude Code 2.1.322 writes the weekly one alone; `mergeReading` keeps the other from an earlier event).
 * `at` is when the kit read the line, in seconds since the epoch: the stream carries no time of its own,
 * and an agent's clock is not the host's.
 */
export const usageFromEvent = (line: string, at: number): UsageReading | undefined => {
  if (!line.includes("rate_limit_event")) return undefined;
  let event: { type?: unknown; rate_limit_info?: { unifiedWindows?: { five_hour?: unknown; seven_day?: unknown } } | null } | null;
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (event?.type !== "rate_limit_event") return undefined;
  const windows = event.rate_limit_info?.unifiedWindows;
  const fiveHour = windowOf(windows?.five_hour);
  const week = windowOf(windows?.seven_day);
  if (!fiveHour && !week) return undefined;
  return { provider: "claude", windows: { ...(fiveHour && { fiveHour }), ...(week && { week }) }, at };
};

/**
 * `next`, with each window it lacks taken from `prev`: an event that carries one window says nothing against
 * the other, which stays what the last event that had it said until it resets (the rule `openWindows` uses, so
 * a window that is open again since is not kept). `at` is `next.at`.
 */
export const mergeReading = (prev: UsageReading | undefined, next: UsageReading, now: number): UsageReading => {
  if (!prev || prev.provider !== next.provider) return next;
  const open = (w: PlanWindow | undefined) => (w && w.resetsAt + USAGE_RESUME_GRACE_SECONDS > now ? w : undefined);
  const fiveHour = next.windows.fiveHour ?? open(prev.windows.fiveHour);
  const week = next.windows.week ?? open(prev.windows.week);
  return { provider: next.provider, windows: { ...(fiveHour && { fiveHour }), ...(week && { week }) }, at: next.at };
};

// Codex's own windows. `used_percent` is already a percentage (42.0 is 42%), `window_minutes` says which
// window it is - the 5-hour one is 300, the week 10080 - and `resets_at` is seconds since the epoch.
const CODEX_FIVE_HOUR_MINUTES = 300;
const CODEX_WEEK_MINUTES = 10080;

const codexWindowOf = (value: unknown): (PlanWindow & { minutes: number }) | undefined => {
  const w = value as { used_percent?: unknown; window_minutes?: unknown; resets_at?: unknown } | null | undefined;
  if (typeof w?.used_percent !== "number" || typeof w.window_minutes !== "number" || typeof w.resets_at !== "number") return undefined;
  if (!Number.isFinite(w.used_percent) || !(w.resets_at > 0) || !Number.isFinite(w.resets_at)) return undefined;
  return { percent: Math.min(100, Math.max(0, Math.round(w.used_percent))), resetsAt: w.resets_at, minutes: w.window_minutes };
};

/**
 * The reading a Codex `rate_limits` object holds, or undefined without both windows (the one rule Codex keeps). The windows are told
 * apart by their length (`window_minutes`: 300 and 10080), never by position: `primary` is the 5-hour one
 * today, but nothing promises that for every plan. `at` is when the kit read it, in seconds since the epoch.
 */
export const usageFromRateLimits = (limits: unknown, at: number): UsageReading | undefined => {
  const l = limits as { primary?: unknown; secondary?: unknown } | null | undefined;
  const windows = [l?.primary, l?.secondary].flatMap((w) => codexWindowOf(w) ?? []);
  const five = windows.find((w) => w.minutes === CODEX_FIVE_HOUR_MINUTES);
  const week = windows.find((w) => w.minutes === CODEX_WEEK_MINUTES);
  return five && week ? { provider: "codex", windows: { fiveHour: { percent: five.percent, resetsAt: five.resetsAt }, week: { percent: week.percent, resetsAt: week.resetsAt } }, at } : undefined;
};

/**
 * The reading a Codex session line holds: a `token_count` event, which carries the account's `rate_limits`
 * after each model reply. `codex exec --json` does not print them; the cross-review pass's command does,
 * from the session file in the sandbox (`CODEX_RATE_LIMITS_READOUT`), as its last stdout line.
 */
export const usageFromCodexEvent = (line: string, at: number): UsageReading | undefined => {
  if (!line.includes('"rate_limits"')) return undefined;
  let event: { type?: unknown; payload?: { type?: unknown; rate_limits?: unknown } | null } | null;
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  return event?.type === "event_msg" && event.payload?.type === "token_count" ? usageFromRateLimits(event.payload.rate_limits, at) : undefined;
};

/**
 * What a cross-review pass runs after `codex exec` ends (sh, in the sandbox): the last `rate_limits` the
 * pass's session recorded, printed as one line so the raw stream - and with it the pass's `.jsonl` sidecar,
 * which `watchUsage` reads - carries it. Codex writes each session to `~/.codex/sessions/<y>/<m>/<d>/rollout-*.jsonl`
 * inside the container, which is removed with the sandbox, and the kit runs it with `captureSessions: false` so
 * none is copied to the host's `~/.codex`: this is the only way out. The newest rollout is this pass's (the
 * sandbox is one ticket's, and its passes run one after another). The patterns match unescaped JSON only: a
 * file the reviewer read shows up in the rollout as an escaped string, which they do not match.
 */
export const CODEX_RATE_LIMITS_READOUT =
  'f=$(ls -t "${CODEX_HOME:-$HOME/.codex}"/sessions/*/*/*/rollout-*.jsonl 2>/dev/null | head -n 1); ' +
  `[ -z "$f" ] || grep -F '"rate_limits":{' "$f" | grep -F '"type":"token_count"' | tail -n 1`;

/** One reader per provider: a line of the agent's raw stream to a reading, or undefined. A later provider adds one function here. */
const USAGE_READERS: Record<UsageProvider, (line: string, at: number) => UsageReading | undefined> = {
  claude: usageFromEvent,
  codex: usageFromCodexEvent,
};
export const USAGE_PROVIDERS = Object.keys(USAGE_READERS) as UsageProvider[];

/** A run record's `usage` entry, checked: the record is a file in a repository, so only well-formed numbers pass. A window that is wrong is dropped; `windows` and `at` are dropped together when neither window is valid or `at` is wrong. */
export const readPlanUsage = (value: unknown): PlanUsage | undefined => {
  const u = value as { provider?: unknown; windows?: { fiveHour?: unknown; week?: unknown } | null; at?: unknown } | null | undefined;
  const provider = USAGE_PROVIDERS.find((p) => p === u?.provider);
  if (!provider) return undefined;
  const pct = (w: unknown) => {
    const x = w as { percent?: unknown; resetsAt?: unknown } | null | undefined;
    return typeof x?.percent === "number" && Number.isFinite(x.percent) && typeof x.resetsAt === "number" && Number.isFinite(x.resetsAt)
      ? { percent: Math.min(100, Math.max(0, Math.round(x.percent))), resetsAt: x.resetsAt }
      : undefined;
  };
  const fiveHour = pct(u?.windows?.fiveHour);
  const week = pct(u?.windows?.week);
  return (fiveHour || week) && typeof u?.at === "number" && Number.isFinite(u.at)
    ? { provider, windows: { ...(fiveHour && { fiveHour }), ...(week && { week }) }, at: u.at }
    : { provider };
};

/** A run record's whole `usage`, checked: a list with one entry per provider, or the one object an older kit wrote. Entries that are no reading of a known provider are left out. */
export const readPlanUsages = (value: unknown): PlanUsage[] => (Array.isArray(value) ? value : [value]).flatMap((entry) => readPlanUsage(entry) ?? []);

// A Claude Code model is an id `claude-...` or one of the aliases Claude Code takes (`sonnet`, `opus[1m]`).
const CLAUDE_MODEL = /^(claude-|(sonnet|opus|opusplan|haiku|fable)(\[[\w.-]*\])?$)/i;
export const isClaudeModel = (model: string) => CLAUDE_MODEL.test(model);

/**
 * Whether the run shows the plan's usage: it spends a subscription (`CLAUDE_CODE_OAUTH_TOKEN`, and no API
 * key: `apiKey` is `projectApiKeySpend`'s answer, and a key is spent first even beside a token, which
 * bills API credits no plan describes) and at least one of the models implement, review and repair run
 * on is a Claude model.
 */
export const showsPlanUsage = ({ apiKey, oauthToken, models }: { apiKey: boolean; oauthToken: boolean; models: string[] }) =>
  !apiKey && oauthToken && models.some(isClaudeModel);

/** How Codex is signed in, from the text of its `auth.json` (never printed): `plan` for a ChatGPT sign-in, whose 5-hour and weekly limits the cross-review spends, `api key` for an API key, undefined for anything else or a file that cannot be read. */
export const codexSignIn = (text: string | undefined): "plan" | "api key" | undefined => {
  try {
    const auth = JSON.parse(text ?? "") as { auth_mode?: unknown; OPENAI_API_KEY?: unknown; tokens?: { access_token?: unknown } | null } | null;
    if (auth?.auth_mode === "chatgpt") return "plan";
    if (auth?.auth_mode === "apikey") return "api key";
    if (auth?.auth_mode != null) return undefined;
    // An older Codex wrote no mode: an API key is the key, a ChatGPT sign-in its tokens.
    if (typeof auth?.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY) return "api key";
    return typeof auth?.tokens?.access_token === "string" && auth.tokens.access_token ? "plan" : undefined;
  } catch {
    return undefined;
  }
};

/** The text of the host's Codex login, the file the sandboxes get a read-only copy of (`sandboxMounts`), or undefined when there is none. */
export const readCodexAuth = (file = join(homedir(), ".codex", "auth.json")) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

/**
 * Whether the run shows Codex's usage: cross-review runs (`CROSS_REVIEW=1`), Codex is signed in with a
 * ChatGPT plan (`auth`, the text of `~/.codex/auth.json`) and no `CODEX_API_KEY` is in the sandboxes'
 * environment (`apiKey`), which Codex spends in place of its login. An API key has no plan to show.
 */
export const showsCodexUsage = ({ crossReview, apiKey, auth }: { crossReview: boolean; apiKey: boolean; auth: string | undefined }) =>
  crossReview && !apiKey && codexSignIn(auth) === "plan";

export type UsageWatch = {
  /** Reads what the logs gained since the last look and writes the record when a newer reading came (not more often than the interval, unless `final`). */
  poll(final?: boolean): void;
  /**
   * A ticket's step has ended and the run counts its tokens itself (the result's own figure): what the logs showed of
   * the agent passes so far stops counting as live, and so does anything of them read later. Reads what the logs gained first.
   * Returns the largest context one assistant message of those passes had (`peakContext`, undefined when none showed) and
   * what each agent pass it settled spent, oldest first (`passes`): a pass whose stream showed no usage has no `tokens`.
   * Which of them the step's result already counted is the caller's to say (`SettledPass`).
   */
  settle(issue: string): Settled;
  /** One last look, written whatever the interval says, and no more after it. */
  stop(): void;
};

/** What one agent pass spent as its stream showed it: `tokens` is undefined when the stream showed no usage at all. */
export type SettledPass = { tokens?: Tokens };

export type Settled = { peakContext: number | undefined; passes: SettledPass[] };

/**
 * One agent pass's tokens as its log shows them so far: Claude Code writes an assistant line per content block of a
 * message, each with the message's `usage`, so a message counts once, by its id (the latest usage it showed).
 */
type PassTokens = { seen: Map<string, Tokens>; total: Tokens; shown: boolean };

type Tail = {
  ino: number; offset: number; decoder: StringDecoder; carry: string; skipping: boolean; mine: boolean;
  /** The ticket the file's pass belongs to; undefined when the watch counts no tokens or the name is no ticket's. */
  owner?: string;
  /** This run's passes in the file so far (each starts at a marker line), and how many of them `settle` handed to the run's own count. */
  pass: number;
  settled: number;
  /** The pass that is running (or ran last) in the file, and the order it started in across files. */
  tokens: PassTokens;
  seq: number;
  /** Passes of the file that a later marker ended before `settle` came: kept, so a pass that threw before a retry in the same file is not lost. */
  done: { seq: number; pass: PassTokens }[];
  /** The largest context of one message since the last `settle` - kept across a marker, which resets `tokens`, so two passes in one file both count. */
  peak: number;
};

/** What one assistant message put in the context: the input it sent, new, written to the cache and read from it. */
export const contextOf = (t: Tokens) => t.input + t.cacheWrite + t.cacheRead;

/** A pass whose largest turn held more context than this is flagged in the closing summary: long passes grow it unchecked, and every turn re-reads it. */
export const PEAK_CONTEXT_WARN = 150_000;

const NO_PASS = (): PassTokens => ({ seen: new Map(), total: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, shown: false });

/** The usage an assistant line of Claude's raw stream carries, with its message's id; undefined for any other line. */
export const tokensFromEvent = (line: string): { id?: string; tokens: Tokens } | undefined => {
  if (!line.includes('"type":"assistant"') || !line.includes('"usage"')) return undefined;
  let event: { type?: unknown; message?: { id?: unknown; usage?: Record<string, unknown> | null } | null };
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  const u = event?.type === "assistant" ? event.message?.usage : undefined;
  if (!u) return undefined;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const id = event.message?.id;
  return { ...(typeof id === "string" ? { id } : {}), tokens: { input: n(u.input_tokens), cacheWrite: n(u.cache_creation_input_tokens), cacheRead: n(u.cache_read_input_tokens), output: n(u.output_tokens) } };
};

// A raw stream line is a whole tool result at most; one this long is not a rate-limit event.
const LONGEST_LINE = 8 << 20;
// A timer tick a few milliseconds early must not cost a whole interval of waiting.
const TICK_SLACK_MS = 1000;

/**
 * Watches this run's agent logs (`agent-issue-*.jsonl` in `logs`) for rate-limit events: every
 * `interval` it reads only what each file gained since the last look, and for each of `providers` the newest
 * reading - the latest-written file's last event - goes to `write` when one came, at most once an interval. A file counts
 * from the run's own marker line (`{"sandcastle":"run","run":<run>}`, which `agentLogging` writes
 * first) to the next one, so an earlier run's lines in the same file are not this run's reading. A failure
 * to read or to write is no reading: a full disk must not stop a run.
 */
export const watchUsage = ({
  logs,
  run,
  write,
  providers = USAGE_PROVIDERS,
  now = Date.now,
  interval = USAGE_INTERVAL_MS,
  finished = () => false,
  tokens,
}: {
  logs: string;
  run: string;
  write: (reading: UsageReading) => void;
  /** Whose readings the run shows; a line of another provider is not read. */
  providers?: UsageProvider[];
  now?: () => number;
  interval?: number;
  finished?: () => boolean;
  /**
   * The tokens each ticket's running pass has spent so far, from the same logs on the same tick: `owner` names the
   * ticket a log file belongs to (undefined for none), and `write` gets a ticket's live figure when it changed.
   */
  tokens?: { owner: (name: string) => string | undefined; write: (issue: string, live: Tokens) => void };
}): UsageWatch => {
  const tails = new Map<string, Tail>();
  // The order passes started in, across files: the oldest first is how `settle` hands them back.
  let started = 0;
  let lastWrite = -Infinity;
  const pending = new Map<UsageProvider, UsageReading>();
  // The last reading of each provider, merged: an event that carries one window keeps the other from this.
  const last = new Map<UsageProvider, UsageReading>();
  // Tickets whose live figure changed since it was last written.
  const changed = new Set<string>();
  let stopped = false;

  // What the ticket's passes that `settle` has not handed over spent so far.
  const live = (issue: string): Tokens => {
    const sum = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
    for (const tail of tails.values()) {
      if (tail.owner !== issue || tail.pass <= tail.settled) continue;
      for (const { total } of [...tail.done.map((d) => d.pass), tail.tokens]) {
        sum.input += total.input;
        sum.cacheWrite += total.cacheWrite;
        sum.cacheRead += total.cacheRead;
        sum.output += total.output;
      }
    }
    return sum;
  };

  // The four counts a stream event gives; the TTL split of cache writes comes only with a pass's closing `result` line.
  const COUNTS = ["input", "cacheWrite", "cacheRead", "output"] as const;
  const countTokens = (tail: Tail, line: string) => {
    const found = tokensFromEvent(line);
    if (!found) return;
    const { seen, total } = tail.tokens;
    tail.tokens.shown = true;
    const before = found.id === undefined ? undefined : seen.get(found.id);
    if (found.id !== undefined) seen.set(found.id, found.tokens);
    tail.peak = Math.max(tail.peak, contextOf(found.tokens));
    for (const key of COUNTS) total[key] += found.tokens[key] - (before?.[key] ?? 0);
    changed.add(tail.owner!);
  };

  // The last reading of each provider in what `file` gained, and the file's modification time.
  const gained = (name: string, at: number): { mtime: number; readings: Map<UsageProvider, UsageReading> } | undefined => {
    const file = join(logs, name);
    const st = statSync(file);
    let tail = tails.get(name);
    // A file that shrank or changed identity is another file under the same name (archived, then started again).
    if (!tail || st.size < tail.offset || st.ino !== tail.ino) {
      tail = { ino: st.ino, offset: 0, decoder: new StringDecoder("utf8"), carry: "", skipping: false, mine: false, owner: tokens?.owner(name), pass: 0, settled: 0, tokens: NO_PASS(), seq: 0, done: [], peak: 0 };
      tails.set(name, tail);
    }
    if (st.size === tail.offset) return undefined;
    const readings = new Map<UsageProvider, UsageReading>();
    const fd = openSync(file, "r");
    try {
      const buffer = Buffer.alloc(Math.min(st.size - tail.offset, 1 << 20));
      while (tail.offset < st.size) {
        const n = readSync(fd, buffer, 0, Math.min(buffer.length, st.size - tail.offset), tail.offset);
        if (n <= 0) break;
        tail.offset += n;
        let text = tail.decoder.write(buffer.subarray(0, n));
        if (tail.skipping) {
          const end = text.indexOf("\n");
          if (end < 0) continue;
          text = text.slice(end + 1);
          tail.skipping = false;
        }
        const lines = (tail.carry + text).split("\n");
        tail.carry = lines.pop()!;
        if (tail.carry.length > LONGEST_LINE) Object.assign(tail, { carry: "", skipping: true });
        for (const line of lines) {
          if (line.startsWith('{"sandcastle":"run"')) {
            try {
              tail.mine = (JSON.parse(line) as { run?: unknown }).run === run;
            } catch {
              tail.mine = false;
            }
            // Each of the run's markers starts a pass, which counts from nothing; the one it ends is kept for `settle`.
            if (tail.mine) {
              if (tail.owner !== undefined && tail.pass > tail.settled) tail.done.push({ seq: tail.seq, pass: tail.tokens });
              Object.assign(tail, { pass: tail.pass + 1, tokens: NO_PASS(), seq: ++started });
            }
          } else if (tail.mine) {
            if (tail.owner !== undefined && tail.pass > tail.settled) countTokens(tail, line);
            for (const provider of providers) {
              const reading = USAGE_READERS[provider](line, at);
              // Two events of one pass may each carry one window: the later one keeps the other's.
              if (reading) readings.set(provider, mergeReading(readings.get(provider), reading, at));
            }
          }
        }
      }
    } finally {
      closeSync(fd);
    }
    return readings.size ? { mtime: st.mtimeMs, readings } : undefined;
  };

  // What the logs gained since the last look: readings into `pending`, tickets with new tokens into `changed`.
  const scan = () => {
    try {
      const at = Math.floor(now() / 1000);
      // Oldest write first: where several files gained a reading, the last one written is the newest.
      const found = readdirSync(logs)
        .filter((name) => /^agent-issue-.+\.jsonl$/.test(name))
        .sort()
        .flatMap((name) => {
          try {
            const g = gained(name, at);
            return g ? [g] : [];
          } catch {
            return []; // archived or removed between the listing and the read
          }
        })
        .sort((a, b) => a.mtime - b.mtime);
      for (const g of found) {
        for (const [provider, reading] of g.readings) {
          const merged = mergeReading(last.get(provider), reading, at);
          last.set(provider, merged);
          pending.set(provider, merged);
        }
      }
    } catch {
      /* no logs directory yet */
    }
  };

  const poll = (final = false) => {
    if (stopped && !final) return;
    scan();
    if ((!pending.size && !changed.size) || (!final && now() - lastWrite < interval - TICK_SLACK_MS)) return;
    try {
      for (const [provider, reading] of pending) {
        write(reading);
        pending.delete(provider);
      }
      for (const issue of changed) {
        tokens?.write(issue, live(issue));
        changed.delete(issue);
      }
      lastWrite = now();
    } catch {
      /* the record could not be written: what is left is tried again at the next look */
    }
  };

  const settle = (issue: string): Settled => {
    scan();
    let peak = 0;
    const passes: { seq: number; pass: PassTokens }[] = [];
    for (const tail of tails.values()) {
      if (tail.owner !== issue) continue;
      peak = Math.max(peak, tail.peak);
      if (tail.pass > tail.settled) passes.push(...tail.done, { seq: tail.seq, pass: tail.tokens });
      Object.assign(tail, { settled: tail.pass, peak: 0, done: [] });
    }
    changed.delete(issue);
    return {
      peakContext: peak > 0 ? peak : undefined,
      passes: passes.sort((a, b) => a.seq - b.seq).map(({ pass }) => (pass.shown ? { tokens: { ...pass.total } } : {})),
    };
  };

  const timer = setInterval(() => (finished() ? stop() : poll()), interval);
  timer.unref();
  const stop = () => {
    if (stopped) return;
    poll(true);
    stopped = true;
    clearInterval(timer);
  };
  return { poll, stop, settle };
};

// ---------------------------------------------------------------------------
// `sandcastle usage`: the plan's usage between runs, read-only.
//
// The newest reading the run record (`logs/run.json`) or the history (`logs/history.jsonl`) holds is the
// answer while it is fresh (as young as the guard's own, `AGENT_READING_FRESH_SECONDS`): it costs no request.
// Otherwise one request goes to the endpoint with `usageToken`'s credential, as the guard's does - the
// endpoint is rate-limited, so never a second. Sandboxes that spend an API key have no plan to read.
// ---------------------------------------------------------------------------

/** The history lines looked at, newest last: a reading is as old as its run, so the tail is where a fresh one is. */
const HISTORY_TAIL = 50;

/**
 * The newest reading of each provider that the project's run record and history hold (`logs` is its
 * `.sandcastle/logs`); a file that is missing or does not parse holds none.
 */
export const recordedUsage = (logs: string): UsageReading[] => {
  const records: unknown[] = [];
  const parse = (text: string) => {
    try {
      records.push(JSON.parse(text));
    } catch {
      /* a half-written line is no record */
    }
  };
  try {
    parse(readFileSync(join(logs, "run.json"), "utf8"));
  } catch {
    /* no run yet */
  }
  try {
    readFileSync(join(logs, "history.jsonl"), "utf8").split("\n").filter(Boolean).slice(-HISTORY_TAIL).forEach(parse);
  } catch {
    /* no history yet */
  }
  const newest = new Map<UsageProvider, UsageReading>();
  for (const record of records) {
    for (const u of readPlanUsages((record as { usage?: unknown } | null)?.usage)) {
      if (!u.windows || u.at === undefined) continue;
      const held = newest.get(u.provider);
      if (!held || u.at > held.at) newest.set(u.provider, u as UsageReading);
    }
  }
  return [...newest.values()];
};

const ageWords = (seconds: number) => {
  const s = Math.max(0, Math.floor(seconds));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ago`;
};

const recordedLine = (u: UsageReading, now: number) => {
  const window = (label: string, w: PlanWindow) =>
    w.resetsAt > now ? `${label} ${w.percent}% - resets ${resumeClock(w.resetsAt)}` : `${label} reset since (was ${w.percent}%)`;
  const shown = [u.windows.fiveHour && window("5h", u.windows.fiveHour), u.windows.week && window("week", u.windows.week)].filter(Boolean).join(" · ");
  return `Plan usage (${u.provider === "codex" ? "Codex" : "Claude"}): ${shown} (read ${ageWords(now - u.at)}, from the run record)`;
};

/**
 * What `sandcastle usage` prints, and whether it knows the plan's usage. `env` holds the sandboxes' Claude
 * credentials (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`); `recorded` is `recordedUsage`'s answer. An API key
 * is told first, whatever a record holds: it says nothing of what these sandboxes spend. A fresh Claude reading
 * is printed and nothing is asked; with none, the endpoint is asked once, and a failure says why and
 * is not retried. Codex's newest reading is added whenever the record has one, with its age.
 */
export const usageCommand = async ({
  env,
  recorded,
  readers = hostLoginReaders,
  now = Date.now,
}: {
  env: Record<string, string | undefined>;
  recorded: UsageReading[];
  readers?: LoginReaders;
  now?: () => number;
}): Promise<{ lines: string[]; known: boolean }> => {
  const seconds = Math.floor(now() / 1000);
  const credential = usageToken(env, process.platform, readers, now());
  if (credential?.source === "api key") {
    return { lines: ["Plan usage: the sandboxes spend ANTHROPIC_API_KEY (API credits, no plan), so there is no plan usage to read. Nothing was asked."], known: true };
  }
  const codex = recorded.filter((u) => u.provider === "codex").map((u) => recordedLine(u, seconds));
  const claude = recorded.find((u) => u.provider === "claude");
  if (claude && seconds - claude.at < AGENT_READING_FRESH_SECONDS) return { lines: [recordedLine(claude, seconds), ...codex], known: true };
  const stale = claude ? [`The newest reading on record is older than ${AGENT_READING_FRESH_SECONDS / 60} minutes: ${recordedLine(claude, seconds)}`] : [];
  // A stale reading is printed below the line, so the line must not say there is none.
  const none = claude ? "no fresh reading on record" : "no reading on record";
  const unknown = (why: string) => ({ lines: [`Plan usage: unknown (${none}, and ${why}).`, ...stale, ...codex], known: false });
  if (!credential) return unknown("the sandboxes have no CLAUDE_CODE_OAUTH_TOKEN to ask the plan's endpoint with");
  if (!("token" in credential)) return unknown("the Claude Code login has expired; any use of Claude Code on this machine refreshes it");
  const windows = await read(credential.token);
  if ("why" in windows) return unknown(windows.why);
  return { lines: [`Plan usage: ${describe(windows.windows) || "nothing spent in an open window"} (read just now, from the usage endpoint). Read for ${usageWhose(credential.source)}.`, ...codex], known: true };
};

// ---------------------------------------------------------------------------
// USAGE_PAUSE: wait out a plan window instead of running into it.
//
// With `USAGE_PAUSE=<percent>` (or `usagePause` in the project config) the run takes the soft pause of
// `sandcastle pause` itself when a window of Claude's plan reaches the threshold, or when an agent hits the
// limit anyway, and resumes by itself a minute after that window's reset. A Codex window at the threshold never
// pauses the run: the cross-review it pays for is skipped instead (`crossReviewSpentFor`). It reads the same agent readings the
// status view shows (`watchUsage`), and the guard's endpoint (cached, `usageEndpointWindows`) only for a Claude window those
// readings lack: Claude Code reports the week alone, and the 5-hour window is the one that runs out within a run. The pause is the control file
// `sandcastle pause` writes (src/detach.ts), with the cause in it: that is what lets a person's `sandcastle
// resume` end it early, and a person's `sandcastle pause` take it over so the timer never undoes it.
// ---------------------------------------------------------------------------

/** The pause threshold a USAGE_PAUSE value, else the project's `usagePause`, gives: undefined when neither is set (the pause is off); a value outside 1 to 100 is refused. */
export const parseUsagePause = (value: string | undefined, config?: unknown): number | undefined => {
  if (value) {
    const percent = Number(value);
    if (!(percent >= 1 && percent <= 100)) throw new OperatorError(`USAGE_PAUSE=${value} - expected 1 to 100.`);
    return percent;
  }
  if (config === undefined) return undefined;
  if (!(typeof config === "number" && config >= 1 && config <= 100)) throw new OperatorError(`usagePause=${JSON.stringify(config)} in the project config - expected 1 to 100.`);
  return config;
};

/** The start line for the pause: what it waits for, and what it cannot do when the run shows no plan usage (an API key, no Claude model). */
export const usagePauseLine = (percent: number, providers: UsageProvider[]) =>
  providers.includes("claude")
    ? `Usage pause: at ${percent}%, resumes at the window's reset`
    : providers.length
      ? `Usage pause: at ${percent}%, but only Claude's windows pause the run, and this run reads none (it needs a subscription token and a Claude model): a Codex window at the threshold skips the cross-review instead`
      : `Usage pause: at ${percent}%, but this run reads no plan usage (it needs a subscription token and a Claude model, or Codex cross-review on a ChatGPT plan), so it never pauses for it`;

/** What a usage pause says it waits for, in the status view's words: `weekly usage 95%`, `5-hour usage 93%`, with `Codex` first for Codex's windows. */
export const usagePauseWords = (p: Pick<UsagePaused, "provider" | "window" | "percent">) =>
  `${p.provider === "codex" ? "Codex " : ""}${p.window === "week" ? "weekly" : "5-hour"} usage ${p.percent}%`;

/** The time a usage pause resumes at: the time of day when it is today, else with the weekday (`Wed 06:01`), as the status view shows it. */
export const resumeClock = (seconds: number, now = new Date()) => {
  const at = new Date(seconds * 1000);
  const time = at.toTimeString().slice(0, 5);
  return at.toDateString() === now.toDateString() ? time : `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][at.getDay()]} ${time}`;
};

/** The run resumes this long after a window's reset, so the window is surely open again when the next pass starts. */
export const USAGE_RESUME_GRACE_SECONDS = 60;

/** The windows of a provider's reading, and what `UsagePaused` records of one. */
type OpenWindow = { provider: UsageProvider; window: UsagePaused["window"]; percent: number; resetsAt: number };

/** The windows of these readings that have not reset yet: a stale reading says nothing of a window that has been open again since. */
const openWindows = (usage: PlanUsage[], now: number, provider?: UsageProvider): OpenWindow[] =>
  usage.flatMap((u) =>
    !u.windows || (provider && u.provider !== provider)
      ? []
      : (["fiveHour", "week"] as const).flatMap((window) => {
          const w = u.windows![window];
          if (!w) return [];
          const { percent, resetsAt } = w;
          return resetsAt + USAGE_RESUME_GRACE_SECONDS > now ? [{ provider: u.provider, window, percent, resetsAt }] : [];
        }),
  );

const pausedFor = (w: OpenWindow, percent = w.percent): UsagePaused => ({ cause: "usage", provider: w.provider, window: w.window, percent, resumesAt: w.resetsAt + USAGE_RESUME_GRACE_SECONDS });

/** The window a pause would wait out, named so a person's resume can be remembered against it. */
const windowKey = (w: { provider: UsageProvider; window: UsagePaused["window"]; resetsAt: number }) => `${w.provider}:${w.window}:${w.resetsAt}`;

/**
 * The pause the readings call for at `threshold` percent: of the windows at or above it that have not reset
 * yet, the one that resets last - a run resumed at an earlier reset would only pause again - resumed a minute
 * after it. Undefined when no window is. `skip` leaves out the windows a person resumed through.
 */
export const usagePauseFor = (usage: PlanUsage[], threshold: number, now: number, skip: (w: OpenWindow) => boolean = () => false): UsagePaused | undefined => {
  // Claude's windows only: Codex's plan is the cross-review's, a second opinion the pipeline skips (`crossReviewSpentFor`), never a reason to idle the run.
  const over = openWindows(usage, now, "claude").filter((w) => w.percent >= threshold && !skip(w));
  const last = over.reduce<OpenWindow | undefined>((a, b) => (a && a.resetsAt >= b.resetsAt ? a : b), undefined);
  return last && pausedFor(last);
};

/** The Codex window that keeps the cross-review from running: at or over the threshold and not reset yet. */
export type CrossReviewSpent = { window: UsagePaused["window"]; percent: number; resetsAt: number };

/**
 * The Codex window a cross-review would run into, or undefined when its plan is open: of the windows at or above
 * `threshold` that have not reset yet, the one that resets last. The run skips the cross-review meanwhile instead of pausing.
 */
export const crossReviewSpentFor = (usage: PlanUsage[], threshold: number, now: number): CrossReviewSpent | undefined => {
  // The pause's minute of grace does not apply to an optional pass: once the window resets, it can run again.
  const over = openWindows(usage, now, "codex").filter((w) => w.percent >= threshold && w.resetsAt > now);
  const last = over.reduce<OpenWindow | undefined>((a, b) => (a && a.resetsAt >= b.resetsAt ? a : b), undefined);
  return last && { window: last.window, percent: last.percent, resetsAt: last.resetsAt };
};

/** The line a skipped cross-review prints and the ticket keeps: `cross-review skipped - Codex 5-hour usage 98%, resets 14:05`. The reset is the status view's form (`resumeClock`). */
export const crossReviewSkippedWords = (spent: CrossReviewSpent, now = new Date()) =>
  `cross-review skipped - ${usagePauseWords({ provider: "codex", ...spent })}, resets ${resumeClock(spent.resetsAt, now)}`;

/**
 * The pause for an agent that hit the limit: the open window nearest to spent (the later reset when two tie,
 * as both must reset), at 100% - the agent said so, whatever the last reading was. Undefined when no reading
 * names a window that is still to reset, so there is no telling when to resume. `provider`: whose agent it was.
 * `atLeast`: no window below it is taken for the one that was spent - a limit message with every window well
 * short of it is some other limit (one model's own cap, say), and days of waiting for the wrong window is worse than the old stop.
 */
export const usageLimitPauseFor = (usage: PlanUsage[], now: number, provider?: UsageProvider, atLeast = 0): UsagePaused | undefined => {
  const open = openWindows(usage, now, provider).filter((w) => w.percent >= atLeast);
  const worst = open.reduce<OpenWindow | undefined>((a, b) => (a && (a.percent > b.percent || (a.percent === b.percent && a.resetsAt >= b.resetsAt)) ? a : b), undefined);
  return worst && pausedFor(worst, 100);
};

/** A `UsagePaused` read from a record or a control file, or undefined when it is not one: those are files, so only well-formed values pass. */
export const readUsagePaused = (value: unknown): UsagePaused | undefined => {
  const u = value as Partial<Record<keyof UsagePaused, unknown>> | null | undefined;
  const provider = USAGE_PROVIDERS.find((p) => p === u?.provider);
  const window = u?.window === "fiveHour" || u?.window === "week" ? u.window : undefined;
  return u?.cause === "usage" && provider && window && typeof u.percent === "number" && Number.isFinite(u.percent) && typeof u.resumesAt === "number" && Number.isFinite(u.resumesAt)
    ? { cause: "usage", provider, window, percent: u.percent, resumesAt: u.resumesAt }
    : undefined;
};

/** The pause in force, as the control file says (`readPause`, `src/detach.ts`): a person's has no `usage`. */
export type StandingPause = { since: number; usage?: UsagePaused };

/** What the pause needs of the run's control file and clock; the run passes the real ones (`readPause` and `holdForUsage`, `src/detach.ts`), a test its own. */
export type UsagePausePorts = {
  /** The standing pause at `now` (seconds since the epoch); a usage pause past its time is none. */
  standing(now: number): StandingPause | undefined;
  /** Takes the pause, or - while the standing one is the run's own - moves it to this window when that resets later. A person's pause is left as it is. */
  hold(pause: UsagePaused, now: number): void;
  now?: () => number;
  /** The windows a person resumed the run through. A test gives its own; a run keeps one for the process (`RESUMED`). */
  resumed?: Set<string>;
  /**
   * Claude's windows from the usage endpoint (`usageEndpointWindows`), asked only when the agents' reading lacks a window the
   * pause judges. Absent, the pause judges the readings alone.
   */
  endpoint?: () => Promise<EndpointWindows>;
  /** One line to the run's log: that a window the readings lack could not be read from the endpoint. */
  say?(line: string): void;
};

/** Claude's windows as the usage endpoint gives them, with their reset times, or why there are none. */
export type EndpointWindows = { windows: NonNullable<PlanUsage["windows"]>; idle?: ("fiveHour" | "week")[] } | { why: string };

const CLAUDE_WINDOWS = ["fiveHour", "week"] as const;

/** How long the pause goes between asks of the endpoint: as long as the endpoint's own cache keeps a reading. */
const ENDPOINT_ASK_SECONDS = 10 * 60;

// One for the process, not for a turn: each turn of a multi-turn run (autonomy 2, 3, drain) builds its own
// usage pause, and a person's early resume of a window must not be undone by the next turn's first reading.
const RESUMED = new Set<string>();

export type UsagePauseControl = {
  /** The pause source the schedule reads: the control file's, which also resumes the run once a usage pause's time has come. */
  source: { read(): StandingPause | undefined };
  /** A new reading arrived (`usage`: the newest of each provider): pauses the run when a window is at the threshold. Returns the pause asked for. */
  reading(usage: PlanUsage[]): UsagePaused | undefined;
  /** The Codex window the cross-review would run into (the newest readings), or undefined: the cross-review is skipped while it is, and the run does not pause. */
  crossReviewSpent(): CrossReviewSpent | undefined;
  /** An agent of `provider` hit the limit: pauses the run until the window resets, true; false when no reading says when that is, and the limit stops the run as before. */
  limit(usage: PlanUsage[], provider?: UsageProvider): boolean;
};

/**
 * The run's usage pause at `threshold` percent. The control file is the one state: a person's `sandcastle
 * resume` removes it - a resume before its time, which the run remembers against the windows then at the
 * threshold, so the next reading does not undo it - and a person's `sandcastle pause` replaces it with one that
 * has no time to resume at, which nothing here ever lifts.
 */
export const createUsagePause = (threshold: number, ports: UsagePausePorts): UsagePauseControl => {
  const clock = ports.now ?? Date.now;
  const seconds = () => Math.floor(clock() / 1000);
  // The windows a person resumed the run through, and the usage pause last seen in force and the readings last known.
  const resumed = ports.resumed ?? RESUMED;
  let seen: UsagePaused | undefined;
  let latest: PlanUsage[] = [];
  // The endpoint's last windows, when it was last asked (seconds), whether an ask is in flight, and whether a failure was said.
  let fromEndpoint: NonNullable<PlanUsage["windows"]> = {};
  let askedAt: number | undefined;
  let asking = false;
  let saidUnread = false;
  // The windows Claude's reading lacks: none, or one that has reset.
  const lacking = (usage: PlanUsage[], now: number) => {
    const claude = usage.find((u) => u.provider === "claude");
    if (!claude?.windows) return [];
    const open = new Set(openWindows([claude], now).map((w) => w.window));
    return CLAUDE_WINDOWS.filter((w) => !open.has(w));
  };
  // Claude's reading with each window it lacks taken from the endpoint's last answer: only that window, so a window
  // the agents do report is never second-guessed by an older endpoint reading.
  const filled = (usage: PlanUsage[], now: number): PlanUsage[] => {
    const missing = lacking(usage, now).filter((w) => fromEndpoint[w]);
    if (!missing.length) return usage;
    return usage.map((u) => (u.provider === "claude" && u.windows ? { ...u, windows: { ...u.windows, ...Object.fromEntries(missing.map((w) => [w, fromEndpoint[w]])) } } : u));
  };
  // The newest readings as the agents gave them, and the pause they call for with the endpoint's windows filled in.
  let raw: PlanUsage[] = [];
  const judge = () => {
    observe();
    const now = seconds();
    latest = filled(raw, now);
    const pause = usagePauseFor(latest, threshold, now, (w) => resumed.has(windowKey(w)));
    if (pause) ports.hold(pause, now);
    return pause;
  };
  // Looks at the control file and remembers what became of the usage pause. Read before every decision as well as by the
  // schedule's poll: a reading that came in the second after a person's resume must not write the pause again before it was noticed.
  const observe = (): StandingPause | undefined => {
    const now = seconds();
    const found = ports.standing(now);
    // A person who took the pause over leaves it as the run's own for this: it is still the usage pause that ends.
    if (found?.usage) seen = found.usage;
    else if (!found && seen) {
      // The pause is gone. Past its time it ended itself; before it, a person ended it.
      if (now < seen.resumesAt) {
        for (const w of openWindows(latest, now)) if (w.percent >= threshold) resumed.add(windowKey(w));
        resumed.add(windowKey({ ...seen, resetsAt: seen.resumesAt - USAGE_RESUME_GRACE_SECONDS }));
      }
      seen = undefined;
    }
    return found;
  };
  return {
    source: { read: observe },
    reading: (usage) => {
      raw = usage;
      const pause = judge();
      const now = seconds();
      // At most one ask each ten minutes, whatever it got: the endpoint's own cache keeps a reading that long, and a failed
      // one is not cached there, so without this every reading (about three a pass) would ask again.
      const ask = ports.endpoint;
      if (ask && !asking && lacking(usage, now).length && (askedAt === undefined || now - askedAt >= ENDPOINT_ASK_SECONDS)) {
        asking = true;
        askedAt = now;
        void ask()
          .then((got) => {
            if ("windows" in got) {
              fromEndpoint = got.windows;
              // The newest readings, which may have come in while the endpoint answered.
              judge();
            }
            // An idle window has nothing spent in it, so there is nothing to judge and nothing unread; the next ask finds its reset time once it opens.
            const idle = "idle" in got ? (got.idle ?? []) : [];
            const unread = lacking(raw, seconds()).filter((w) => !fromEndpoint[w] && !idle.includes(w));
            if (unread.length && !saidUnread) {
              saidUnread = true;
              const why = "why" in got ? got.why : "the usage endpoint's answer did not give it";
              ports.say?.(`Usage pause: Claude's ${unread.map((w) => (w === "week" ? "weekly" : "5-hour")).join(" and ")} window could not be read (${why}); the pause judges the windows it has.`);
            }
          })
          // The pause is a courtesy, not a gate: a hold that cannot be written leaves the run as it was, as a reading's does.
          .catch(() => {})
          .finally(() => (asking = false));
      }
      return pause;
    },
    crossReviewSpent: () => crossReviewSpentFor(latest, threshold, seconds()),
    limit: (usage, provider) => {
      const standing = observe();
      const now = seconds();
      // The endpoint's last answer can name the window the agent ran into when its readings lack it; nothing is asked here.
      latest = filled(usage, now);
      // A person's pause: the ticket parks at its juncture and runs its pass again after the resume, and nothing here changes it.
      if (standing && !standing.usage) return true;
      // The run's own, which a limit that resets later than the standing window's moves on; or none yet. A window must be
      // near its end to be the one the agent hit: below the threshold the reading would have paused already, and below 90% the
      // limit is not the plan's windows' (`USAGE_RED`).
      const pause = usageLimitPauseFor(latest, now, provider, Math.min(threshold, USAGE_RED));
      if (pause) ports.hold(pause, now);
      return pause !== undefined || standing !== undefined;
    },
  };
};

/** What the run's pause handling does to the world, so a test drives it with fakes: the run record, the machine's keep-awake, the view and the log. */
export type PauseHandlingPorts = {
  /** Writes (or, with undefined, clears) the run record's `paused`. */
  record(paused: RunRecord["paused"]): void;
  /** One line to the run's log. */
  say(line: string): void;
  /** A ticket's name in the tracker's words. */
  ref(id: string): string;
  /** Lets the machine sleep: nothing is in flight. */
  releaseAwake(): void;
  /** Holds the machine awake again after a release; nothing when none was. */
  holdAwake(): Promise<void>;
  /** Redraws the status view. */
  refresh(): void;
  /** Milliseconds since the epoch. */
  now?(): number;
  /** Told the run's total time spent paused so far (milliseconds) each time a pause ends: the run record's `pausedMs`. */
  pausedFor?(ms: number): void;
};

/**
 * The run's side of a pause, told by the scheduler: the `paused` and `resumed` changes write the record, say what the
 * run waits for (once, and again when that changes) and release or re-take keep-awake. `end` is the run's close with its
 * last ticket landed while paused: not paused any more, and awake for the verify and the summary. `waitOutPause` is
 * an attempt's wait, before the guard decides, for a pause the latest reading has just asked for. The time paused is
 * summed here, where every pause and its end arrive: from the `since` of the first `paused` told to the `resumed`, the
 * `pause stopped` or the `end`; a `paused` told again in the same span (a person takes a usage pause over, a later reset
 * time) is the same span.
 */
export const createPauseHandling = (ports: PauseHandlingPorts) => {
  // Said once per pause: the first time the scheduler tells it, and again when what it waits for changes.
  let said: string | undefined;
  // What the run is paused for when it took the pause itself, to say how it ended.
  let forUsage: UsagePaused | undefined;
  const now = ports.now ?? Date.now;
  // The span in progress (its `since`, seconds) and the finished spans' total.
  let spanSince: number | undefined;
  let pausedMs = 0;
  // A pause lasts until `sandcastle resume`, across a run's turns, so a later turn is told it with its first `since`:
  // counted from there, the turn before's paused time was counted again, and could exceed this turn's own length.
  const startedAt = now();
  const closeSpan = () => {
    if (spanSince === undefined) return;
    pausedMs += Math.max(0, now() - Math.max(spanSince * 1000, startedAt));
    spanSince = undefined;
    ports.pausedFor?.(Math.round(pausedMs));
  };
  const clockOf = (seconds: number) => new Date(seconds * 1000).toTimeString().slice(0, 5);
  return {
    /** The `paused`, `resumed` and `pause stopped` changes; any other is not this handler's. */
    told(c: Change<unknown, unknown>): void {
      if (c.kind === "paused") {
        spanSince ??= c.since;
        // The tickets still finishing; once none is, the machine may sleep (the demand is 0 by then too).
        ports.record({ since: c.since, finishing: c.finishing, ...c.usage });
        const finishing = c.finishing.length ? `finishing ${c.finishing.map(ports.ref).join(", ")}` : "nothing is in flight";
        const cause = c.usage ? JSON.stringify(c.usage) : "person";
        if (said === undefined) {
          ports.say(
            c.usage
              ? `[${clockOf(c.since)}] paused for plan usage (${usagePauseWords(c.usage)}): no new ticket or agent pass starts; ${finishing}. It resumes by itself at ${resumeClock(c.usage.resumesAt)}, a minute after the window resets, or at \`sandcastle resume\`.`
              : `[${clockOf(c.since)}] paused by \`sandcastle pause\`: no new ticket or agent pass starts; ${finishing}.`,
          );
        } else if (said !== cause) {
          ports.say(
            c.usage
              ? `The pause now waits for ${usagePauseWords(c.usage)}: it resumes at ${resumeClock(c.usage.resumesAt)}.`
              : "The pause is a person's now (`sandcastle pause`): it stays until `sandcastle resume`.",
          );
        }
        said = cause;
        forUsage = c.usage;
        if (!c.finishing.length) ports.releaseAwake();
        ports.refresh();
      } else if (c.kind === "resumed") {
        closeSpan();
        ports.record(undefined);
        ports.say(
          forUsage && now() / 1000 >= forUsage.resumesAt
            ? `Resumed: the plan's usage window has reset; each paused ticket goes on from its next phase.`
            : "Resumed: each paused ticket goes on from its next phase.",
        );
        said = undefined;
        forUsage = undefined;
        void ports.holdAwake();
        ports.refresh();
      } else if (c.kind === "pause stopped") {
        // A stop ended the pause: tickets in flight finish, and the Herdr sidebar and tab bar read this record meanwhile.
        closeSpan();
        ports.record(undefined);
        said = undefined;
        forUsage = undefined;
        void ports.holdAwake();
        ports.refresh();
      }
    },
    /** The run's close: a pause still told is cleared and the machine held awake. */
    async end(): Promise<void> {
      if (said === undefined) return;
      closeSpan();
      ports.record(undefined);
      said = undefined;
      await ports.holdAwake();
    },
    /**
     * While the run is paused for plan usage, the attempt reaches its first juncture and waits there for the resume. A pause the
     * latest reading has just asked for is read before the guard decides: the guard's stop is for a run that is not waiting out
     * the window (it would otherwise win a race of a second against the schedule's own poll).
     */
    async waitOutPause(usageGuard: boolean, paused: () => boolean, juncture: (phase: string, park: { suspend(): Promise<void>; resume(): Promise<void> }) => Promise<void>): Promise<void> {
      while (usageGuard && paused()) await juncture("start", { suspend: async () => {}, resume: async () => {} });
    },
  };
};
