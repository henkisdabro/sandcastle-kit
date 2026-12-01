// The model pairing every run uses, in one place.
//
// Sonnet 5.5 implements, Opus 5.5 reviews, both at high effort (20260930).
// Before that it was Opus 5.5 implementing and Fable 5.1 reviewing (from
// 20260923), and Sonnet implementing with Opus 5 reviewing before that.
//
// The review is the pass that earns the stronger model: in practice it catches
// what no gate fails on - a correct-looking change that double-counts money,
// or implements the right thing in the wrong place.
//
// A failed review falls back to the implementer's model rather than leaving a
// branch unreviewed. How a spent subscription allowance surfaces is worth
// knowing: the orchestrator reports a trust-dialog error and `exited with
// code 1`, while the real cause is the last line of the agent's own log,
// `You're out of usage credits`. Whatever the failed review committed stays on
// the branch, and the fallback reviews on top of it. preflight() now asks each
// model for one reply before the run, so a spent allowance stops it up front.
//
// CROSS_REVIEW=1 adds a third pass by a different model family (OpenAI, via
// Codex on the ChatGPT plan): Sonnet and Opus share training, and a reviewer
// that shares the implementer's blind spots is worth less.
//
// A model newer than the image's Claude Code is refused at the first call -
// the image follows Claude Code's `latest` release unless the project pins `claudeCode` (src/versions.ts).

import { readFileSync } from "node:fs";
import { claudeCode, codex } from "@ai-hero/sandcastle";
import type { ProjectConfig } from "./config.ts";
import { cutAtWord, OperatorError, promptExpansionLine } from "./errors.ts";
import { shq } from "./generated.ts";
import { redact } from "./worktree-lock.ts";
import { CODEX_RATE_LIMITS_READOUT } from "./usage.ts";

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

const effort = (name: string, configured?: string, allowed: readonly string[] = EFFORTS, env: Record<string, string | undefined> = process.env): Effort => {
  const value = env[name] ?? configured ?? "high";
  if (!allowed.includes(value)) {
    throw new OperatorError(`${name}=${value} (env or .sandcastle/config.ts) - expected one of ${allowed.join(", ")}.`);
  }
  return value as Effort;
};

/** The cross-review run setting: off, or on with the model and effort it uses. */
export type CrossReviewSetting = { on: false } | { on: true; model: string; effort: Exclude<Effort, "max"> };

// The settings resolver (src/run-settings.ts) calls this with its own environment, and so does
// this module with the process's: one reading of CROSS_REVIEW and its two companions. The
// companions are read, and a bad effort refused, whether or not the pass is on.
export const crossReviewSetting = (env: Record<string, string | undefined>): CrossReviewSetting => {
  const model = env.CROSS_REVIEW_MODEL ?? "gpt-6-astra";
  // Codex has no `max`.
  const level = effort("CROSS_REVIEW_EFFORT", undefined, EFFORTS.slice(0, 4), env) as Exclude<Effort, "max">;
  return env.CROSS_REVIEW === "1" ? { on: true, model, effort: level } : { on: false };
};
const CROSS = crossReviewSetting(process.env);
export const CROSS_REVIEW = CROSS.on;
export const CROSS_REVIEW_MODEL = process.env.CROSS_REVIEW_MODEL ?? "gpt-6-astra";
const CROSS_REVIEW_EFFORT = CROSS.on ? CROSS.effort : "high";

/**
 * The line a run prints once, at its start, when `REPORT_SCHEMA` is set at all (#912): the switch that turned the report schema
 * off for one release has gone, and every agent pass returns its schema report (`container/report.schema.json`). Nothing else
 * reads the variable. The `run` command prints it, not `burndown()`, which runs once per autonomy turn.
 */
export const reportSchemaGone = (env: Record<string, string | undefined>): string | undefined =>
  env.REPORT_SCHEMA === undefined ? undefined : "REPORT_SCHEMA has gone: every agent pass returns its schema report (#912). Unset it.";

/**
 * The grace window, in seconds, the library gives a Claude pass between its completion signal and its `result` line, set on every
 * pass's `sandbox.run` options (`pass`, `src/burndown.ts`) so a library default moving never moves it. It is the library's own
 * `DEFAULT_COMPLETION_TIMEOUT_SECONDS`: #821 saw at most 2.3 s between a pass's `StructuredOutput` call and its `result` line (a Codex
 * pass ends on its report), and a longer silence would lose the report.
 */
export const COMPLETION_TIMEOUT_SECONDS = 60;

export let IMPL_MODEL: string;
export let REVIEW_MODEL: string;
let IMPL_EFFORT: Effort;
let REVIEW_EFFORT: Effort;
export let MODELS_LINE: string;

// An env var wins for one run, then the project's config.ts, then the kit's
// default. loadProject() calls this; importers see the values through ESM's
// live bindings, so every use must read them after the project has loaded.
export const configureModels = (config: Pick<ProjectConfig, "implement" | "review"> = {}) => {
  IMPL_MODEL = process.env.IMPL_MODEL ?? config.implement?.model ?? "claude-sonnet-5-5";
  REVIEW_MODEL = process.env.REVIEW_MODEL ?? config.review?.model ?? "claude-opus-5-5";
  IMPL_EFFORT = effort("IMPL_EFFORT", config.implement?.effort);
  REVIEW_EFFORT = effort("REVIEW_EFFORT", config.review?.effort);
  MODELS_LINE =
    `implement ${IMPL_MODEL}/${IMPL_EFFORT} · review ${REVIEW_MODEL}/${REVIEW_EFFORT}` +
    (CROSS_REVIEW ? ` · cross-review ${CROSS_REVIEW_MODEL}/${CROSS_REVIEW_EFFORT}` : "");
};
configureModels();

// The built-in tools a sandbox pass loads. Every tool's schema sits in the prompt prefix and is paid
// again on every turn; across hundreds of recorded passes only these were ever used. Glob and Grep are
// left out on purpose: Linux native builds of Claude Code drop them and give Bash embedded `bfs` and `ugrep`.
export const BASE_TOOLS = ["Bash", "Read", "Edit", "Write", "TaskStop"];

/** The tools a pass loads: the base set, Skill for a kept skill or command, ToolSearch for a kept MCP server (its tools are deferred), then each `tool:<Name>` entry. */
export const toolsFor = (keep: readonly string[]): string[] => {
  const tools = [...BASE_TOOLS];
  if (keep.some((id) => id.startsWith("skill:") || id.startsWith("command:"))) tools.push("Skill");
  if (keep.some((id) => id.startsWith("mcp:"))) tools.push("ToolSearch");
  for (const id of keep) if (id.startsWith("tool:") && !tools.includes(id.slice("tool:".length))) tools.push(id.slice("tool:".length));
  return tools;
};

let TOOLS: string[];
// loadProject() calls this with the project's `lean.keep`; like the models, read it after the project has loaded.
export const configureTools = (keep: readonly string[] = []) => {
  TOOLS = toolsFor(keep);
};
configureTools();

// Claude Code's own range for CLAUDE_CODE_AUTO_COMPACT_WINDOW, in tokens; src/config.ts refuses a value outside it.
export const AUTO_COMPACT_MIN = 100_000;
export const AUTO_COMPACT_MAX = 1_000_000;

let AUTO_COMPACT_WINDOW: number | undefined;
// loadProject() calls this with the project's `autoCompactWindow`; unset passes nothing, so Claude Code's own default applies.
export const configureAutoCompact = (window?: number) => {
  AUTO_COMPACT_WINDOW = window;
};

// Claude Code's own shape for "no attribution": no Co-Authored-By or Claude-Session commit trailers and no PR footer.
// The object form, not `false`: older Claude Code versions refuse a boolean here, and a project may pin one.
// `includeCoAuthoredBy` too: a version older than the `attribution` object ignores it and reads only this key.
export const NO_ATTRIBUTION = { attribution: { commit: "", pr: "", sessionUrl: false }, includeCoAuthoredBy: false };
let ATTRIBUTION = true;
// The run calls this with its resolved `attribution` (`resolveSettings`). A `--settings` flag sits above the
// branch's own `.claude/settings.json`, so a branch's settings cannot turn the trailers back on.
export const configureAttribution = (on: boolean) => {
  ATTRIBUTION = on;
};

// Where the kit's flags go in Sandcastle's claude command: right after `--output-format stream-json`, which both of
// its shapes carry - 0.14.0's, which ends in ` -p -`, and the later one that drops that tail (upstream 7fdca8c6).
const STREAM_JSON = " --output-format stream-json";

/**
 * Sandcastle's claude command with `flag` inserted after `--output-format stream-json`. Refuses a command of
 * another shape (not claude's, no stream-json output, or a ` -p -` that is not its end), naming `what` and the
 * function to update: a flag put in the wrong place, or dropped, must never run passes without it.
 */
const withFlag = (command: string, flag: string, what: string, fn: string): string => {
  const at = / --output-format stream-json(?= |$)/.exec(command)?.index;
  const strayTail = command.includes(" -p -") && !command.endsWith(" -p -");
  if (!command.startsWith("claude ") || at === undefined || strayTail) {
    throw new Error(
      `Sandcastle's claude command no longer has the shape the ${what} needs (starts with "claude ", carries "${STREAM_JSON.trim()}", any " -p -" at its end): update ${fn} in src/agents.ts. Command: ${command}`,
    );
  }
  const after = at + STREAM_JSON.length;
  return `${command.slice(0, after)} ${flag}${command.slice(after)}`;
};

/**
 * Sandcastle's claude command with `--tools '<list>'` (`withFlag`): an unknown tool name in `--tools` is ignored
 * silently by Claude Code, and a Sandcastle update that moved the command's shape must never run passes without the cut.
 */
export const withTools = (command: string, tools: readonly string[]): string => withFlag(command, `--tools '${tools.join(",")}'`, "--tools allow-list", "withTools");

// The schema as the command carries it: compact, read on the host when the first command is built (the file is also
// mounted at /etc/claude-code, but the flag takes the schema itself).
let REPORT_SCHEMA_JSON: string | undefined;
const reportSchemaJson = () =>
  (REPORT_SCHEMA_JSON ??= JSON.stringify(JSON.parse(readFileSync(new URL("../container/report.schema.json", import.meta.url), "utf8"))));

/**
 * Sandcastle's claude command with `--json-schema '<schema>'` (`withFlag`), as `withTools` adds `--tools`: a flag put
 * in the wrong place would run every pass without the report and record "no result" for it.
 */
export const withSchema = (command: string, schema: string): string => withFlag(command, `--json-schema ${shq(schema)}`, "--json-schema flag", "withSchema");

// Where the sandbox has the schema file: `MANAGED_SETTINGS` (src/sandbox.ts, which imports this module) and the file's name;
// `test/report-schema-codex.test.ts` holds the two together.
const SANDBOX_REPORT_SCHEMA = "/etc/claude-code/report.schema.json";

/**
 * The library's codex command with ` --output-schema <file>` appended (before the kit's readout suffix, which `codexAgent` adds
 * after it). Refuses a command that does not start with `codex exec `, as `withTools` refuses another shape of claude's: a
 * flag put on a command it does not belong to must never run passes without the report.
 */
export const withOutputSchema = (command: string): string => {
  if (!command.startsWith("codex exec ")) {
    throw new Error(`Sandcastle's codex command no longer has the shape the --output-schema flag needs (starts with "codex exec "): update withOutputSchema in src/agents.ts. Command: ${command}`);
  }
  return `${command} --output-schema ${SANDBOX_REPORT_SCHEMA}`;
};

/** The completion signal the library looks for by default, and the schema's only value for `signal`. */
export const COMPLETION_SIGNAL = "<promise>COMPLETE</promise>";

/** The report as the schema shapes it. */
export type Report = {
  signal: typeof COMPLETION_SIGNAL;
  unmet: { assessed: boolean; items: { who: "agent" | "person"; text: string }[] };
  changelog: string[];
  followups: string[];
  ungated: string[];
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const exactKeys = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every((k) => k in v);
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/**
 * A `structured_output` as a report, or why it is none. Claude Code validates against the schema it was given, but
 * strict mode cannot say two things the kit needs (`signal` only the completion signal is in the schema; "assessed: false
 * means no items" is not), and a Claude Code that skipped validation must not be trusted for the shape.
 */
export const reportFrom = (value: unknown): { report: Report } | { missing: string } => {
  const invalid = (what: string) => ({ missing: `invalid: ${what}` });
  if (!isRecord(value) || !exactKeys(value, ["signal", "unmet", "changelog", "followups", "ungated"])) return invalid("not an object with the report's five fields");
  if (value.signal !== COMPLETION_SIGNAL) return invalid("signal is not the completion signal");
  const { unmet } = value;
  if (!isRecord(unmet) || !exactKeys(unmet, ["assessed", "items"]) || typeof unmet.assessed !== "boolean" || !Array.isArray(unmet.items)) return invalid("unmet is not {assessed, items}");
  const items = unmet.items.every((i) => isRecord(i) && exactKeys(i, ["who", "text"]) && (i.who === "agent" || i.who === "person") && typeof i.text === "string");
  if (!items) return invalid("an unmet item is not {who, text}");
  if (!unmet.assessed && unmet.items.length) return invalid("unmet is not assessed but has items");
  if (!strings(value.changelog) || !strings(value.followups) || !strings(value.ungated)) return invalid("changelog, followups and ungated are not lists of strings");
  return { report: value as Report };
};

/** What the capture knows of a pass (`ReportCapture.read`): the last iteration's facts, and every iteration's reports. */
export type ReportFacts = {
  /** The last iteration's report, when a valid one came. */
  report?: Report;
  /** Every iteration's valid report, oldest first, the last iteration's included: a follow-up or changelog line an earlier iteration gave is still filed (`saidOf`). */
  reports: Report[];
  /**
   * Why none did. Claude: `no result line`, `no structured_output`, `retries exhausted` or `invalid: <what>`. Codex: `no agent message`,
   * `not JSON`, `invalid: <what>` or, when the stream held a `turn.failed`, `failed: <its error code>`.
   */
  missing?: string;
  /** The `StructuredOutput` tool calls seen. A Codex pass has no such calls, so it leaves this out. */
  tries?: number;
  /** The `result` line's `num_turns`. */
  turns?: number;
  /** From the moment the completion signal armed the library's grace window to the `result` line (Codex: the last `agent_message`) or, cut off, the pass's end. Absent when the signal never came. */
  gapMs?: number;
  /** The longest stretch with no line from that moment on, to the `result` line or the pass's end: what a completion timeout must exceed. */
  silenceMs?: number;
  /** No `result` line followed the signal (Codex: no `agent_message` holding a valid report came at or after it). */
  cutOff?: true;
};

/** The events of one stream line as the library's parser gives them; the capture reads only these two. */
type StreamEvent = { type: string; text?: string; result?: string };

/**
 * Keeps, from one pass's stream, the reports and the timing the schema's rollout needs measured (#820). `begin()` when the
 * pass starts a run of the agent (a usage-limit retry starts a fresh list), `reset()` at each command (each iteration
 * starts clean, and keeps the finished one's report if it saw a line), `line()` for each stream line with the events the
 * library parsed from it, `finish()` when the pass returns or throws, `read()` for the facts. The clock is a parameter for a test.
 */
export const reportCapture = (now: () => number = Date.now) => {
  type State = {
    lines: number;
    accumulated: string;
    structured?: { value: unknown };
    subtype?: string;
    sawResult: boolean;
    tries: number;
    turns?: number;
    signalAt?: number;
    resultAt?: number;
    lastLineAt?: number;
    silenceMs: number;
    endedAt?: number;
  };
  const fresh = (): State => ({ lines: 0, accumulated: "", sawResult: false, tries: 0, silenceMs: 0 });
  let s = fresh();
  // The finished iterations' valid reports, oldest first.
  let kept: Report[] = [];
  const found = (): { report: Report } | { missing: string } => {
    if (!s.sawResult) return { missing: "no result line" };
    if (s.subtype === "error_max_structured_output_retries") return { missing: "retries exhausted" };
    if (!s.structured) return { missing: "no structured_output" };
    return reportFrom(s.structured.value);
  };
  return {
    begin() {
      kept = [];
      s = fresh();
    },
    reset() {
      // An iteration that saw no line (a command built and never run) gave nothing to keep.
      if (s.lines > 0) {
        const f = found();
        if ("report" in f) kept.push(f.report);
      }
      s = fresh();
    },
    line(raw: string, events: readonly StreamEvent[]) {
      const at = now();
      s.lines++;
      for (const e of events) {
        if (e.type === "text" && typeof e.text === "string") s.accumulated += e.text;
        else if (e.type === "result" && typeof e.result === "string") s.accumulated += e.result;
      }
      let isResult = false;
      if (raw.includes('"type":"result"') || raw.includes("StructuredOutput")) {
        try {
          const parsed = JSON.parse(raw) as { type?: string; subtype?: string; structured_output?: unknown; num_turns?: unknown; message?: { content?: unknown } };
          if (parsed.type === "result") {
            isResult = true;
            s.sawResult = true;
            s.subtype = parsed.subtype;
            s.structured = parsed.structured_output === undefined || parsed.structured_output === null ? undefined : { value: parsed.structured_output };
            if (typeof parsed.num_turns === "number") s.turns = parsed.num_turns;
          } else if (parsed.type === "assistant" && Array.isArray(parsed.message?.content)) {
            for (const block of parsed.message.content as { type?: string; name?: string }[]) if (block?.type === "tool_use" && block.name === "StructuredOutput") s.tries++;
          }
        } catch {
          // A line that is not JSON is no result.
        }
      }
      // The library arms its grace window on the first line after which the text and result events, accumulated, hold the signal.
      if (s.signalAt === undefined) {
        if (s.accumulated.includes(COMPLETION_SIGNAL)) {
          s.signalAt = at;
          s.lastLineAt = at;
        }
      } else if (s.resultAt === undefined) {
        s.silenceMs = Math.max(s.silenceMs, at - (s.lastLineAt ?? at));
        s.lastLineAt = at;
      }
      if (isResult && s.resultAt === undefined && s.signalAt !== undefined) s.resultAt = at;
    },
    finish(at: number = now()) {
      s.endedAt ??= at;
    },
    read(): ReportFacts {
      const last = found();
      const facts: ReportFacts = { ...last, reports: [...kept, ...("report" in last ? [last.report] : [])], tries: s.tries, ...(s.turns !== undefined ? { turns: s.turns } : {}) };
      if (s.signalAt !== undefined) {
        if (s.resultAt !== undefined) {
          facts.gapMs = s.resultAt - s.signalAt;
          facts.silenceMs = s.silenceMs;
        } else {
          const end = s.endedAt ?? now();
          facts.gapMs = end - s.signalAt;
          facts.silenceMs = Math.max(s.silenceMs, end - (s.lastLineAt ?? s.signalAt));
          facts.cutOff = true;
        }
      }
      return facts;
    },
  };
};
export type ReportCapture = ReturnType<typeof reportCapture>;

// `codex exec --output-schema` (#822) makes the pass's last `agent_message` the JSON report and nothing else; the earlier
// ones are prose. A refused schema fails before any model turn: an `error` line, then `turn.failed` whose `error.message`
// is the API's 400 body as a JSON string, with `"code":"invalid_json_schema"` in it (#821's probe).
const FAILURE_CODE = /\\?"code\\?"\s*:\s*\\?"([A-Za-z0-9_.-]+)/;
const failedReason = (line: { error?: { message?: unknown }; message?: unknown }) => {
  const raw = line.error?.message ?? line.message;
  const message = typeof raw === "string" ? raw : "";
  // The code is read from anywhere in the message: at the top of the body, nested under `error`, or after a text prefix.
  return `failed: ${FAILURE_CODE.exec(message)?.[1] ?? (message.slice(0, 80).trim() || "turn failed")}`;
};

/**
 * `reportCapture`'s counterpart for a Codex pass, with the same four calls and the same facts: the report is the last
 * `agent_message` parsed as JSON and checked by `reportFrom`. The signal's moment is the first line after which the
 * parsed `text` and `result` events hold the signal, as the library arms its grace window. The pass is cut off when
 * the signal came and no `agent_message` holding a valid report came at or after it (the signal in a prose message, a
 * silence, and the library ended the pass before the JSON message). A Codex pass has no `tries` or `turns`.
 */
export const codexReportCapture = (now: () => number = Date.now): ReportCapture => {
  type State = {
    lines: number;
    accumulated: string;
    lastMessage?: { found: ReturnType<typeof reportFrom>; at: number; silenceMs: number };
    reportLine?: number;
    failed?: string;
    signal?: { line: number; at: number };
    lastLineAt?: number;
    silenceMs: number;
    endedAt?: number;
  };
  const fresh = (): State => ({ lines: 0, accumulated: "", silenceMs: 0 });
  let s = fresh();
  // The finished iterations' valid reports, oldest first.
  let kept: Report[] = [];
  return {
    begin() {
      kept = [];
      s = fresh();
    },
    reset() {
      // An iteration that saw no line (a command built and never run) gave nothing to keep.
      const last = s.lastMessage?.found;
      if (s.lines > 0 && last && "report" in last) kept.push(last.report);
      s = fresh();
    },
    line(raw: string, events: readonly StreamEvent[]) {
      const at = now();
      const line = s.lines++;
      for (const e of events) {
        if (e.type === "text" && typeof e.text === "string") s.accumulated += e.text;
        else if (e.type === "result" && typeof e.result === "string") s.accumulated += e.result;
      }
      let message: string | undefined;
      if (raw.startsWith("{") && (raw.includes('"agent_message"') || raw.includes('"turn.failed"'))) {
        try {
          const parsed = JSON.parse(raw) as { type?: string; item?: { type?: string; text?: unknown }; error?: { message?: unknown }; message?: unknown };
          if (parsed.type === "item.completed" && parsed.item?.type === "agent_message" && typeof parsed.item.text === "string") message = parsed.item.text;
          else if (parsed.type === "turn.failed") s.failed ??= failedReason(parsed);
        } catch {
          // A line that is not JSON is no message.
        }
      }
      if (s.signal === undefined) {
        if (s.accumulated.includes(COMPLETION_SIGNAL)) {
          s.signal = { line, at };
          s.lastLineAt = at;
        }
      } else {
        s.silenceMs = Math.max(s.silenceMs, at - (s.lastLineAt ?? at));
        s.lastLineAt = at;
      }
      // The silence up to and including this message: the figure of the last one is the pass's, as later lines are after the report.
      if (message !== undefined) {
        let found: ReturnType<typeof reportFrom>;
        try {
          found = reportFrom(JSON.parse(message));
        } catch {
          found = { missing: "not JSON" };
        }
        s.lastMessage = { found, at, silenceMs: s.silenceMs };
        // A later prose message invalidates the final report, but cannot undo a report's arrival.
        if ("report" in found) s.reportLine = line;
      }
    },
    finish(at: number = now()) {
      s.endedAt ??= at;
    },
    read(): ReportFacts {
      let found = s.lastMessage?.found ?? { missing: "no agent message" };
      if ("missing" in found && s.failed) found = { missing: s.failed };
      const facts: ReportFacts = { ...found, reports: [...kept, ...("report" in found ? [found.report] : [])] };
      if (s.signal !== undefined) {
        const last = s.lastMessage;
        if (last && s.reportLine !== undefined && s.reportLine >= s.signal.line) {
          facts.gapMs = last.at - s.signal.at;
          facts.silenceMs = last.silenceMs;
        } else {
          const end = s.endedAt ?? now();
          facts.gapMs = end - s.signal.at;
          facts.silenceMs = Math.max(s.silenceMs, end - (s.lastLineAt ?? s.signal.at));
          facts.cutOff = true;
        }
      }
      return facts;
    },
  };
};

// One capture per agent, found from the agent object a pass was given.
const captures = new WeakMap<object, ReportCapture>();
/** The capture of the agent a pass was given (none for an agent the kit did not make). */
export const passReport = (agent: object): ReportCapture | undefined => captures.get(agent);

// Session capture is off: Sandcastle would otherwise copy every sandbox
// transcript into the host's ~/.claude/projects/, where it shows up in
// `claude --resume`. The .sandcastle/logs stream is the record.
//
// With capture off Sandcastle reports no usage for Claude at all: it reads it
// only from the captured session, and then only the last message's (the
// context size, not the spend). Every pass would go unmeasured. The stream's
// closing `result` line carries what the whole `claude -p` process spent,
// per model in `modelUsage` (subagents included), so it is read from there.
//
// Auto memory is off and the tools are cut to TOOLS: both are fixed prompt prefix paid on every turn,
// and a sandbox's memory directory dies with its container, so nothing it wrote would be read again.
// Sandcastle (0.14.0 on) puts this env on each Claude command as `export KEY='value'; ` and refuses a key the sandbox's
// own env also names, so `sandboxEnvFor` (src/sandbox.ts) leaves these keys out of the container's.
export const claudeEnv = (): Record<string, string> => ({
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  ...(AUTO_COMPACT_WINDOW === undefined ? {} : { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(AUTO_COMPACT_WINDOW) }),
});

// A review or resolve pass runs with a 5-minute prompt cache: its longest gap between turns is a few minutes, so the
// 1-hour cache Claude Code chooses on a subscription (a write billed at 2x input, against 1.25x) never paid for itself.
// An implement or repair pass waits on long test runs, minutes past five, so it keeps Claude Code's own choice.
// Claude Code 2.1.242 on reads the variable (`5m` or `1h`); an older one ignores it.
export const CACHE_TTL_KEY = "CLAUDE_CODE_PROMPT_CACHE_TTL";
const SHORT_CACHE = { [CACHE_TTL_KEY]: "5m" };

const claude = (model: string, effort: Effort, passEnv: Record<string, string> = {}) => {
  const provider = claudeCode(model, { effort, captureSessions: false, env: { ...claudeEnv(), ...passEnv } });
  const capture = reportCapture();
  const agent = {
    ...provider,
    buildPrintCommand(options: Parameters<typeof provider.buildPrintCommand>[0]) {
      const printed = provider.buildPrintCommand(options);
      // Each command is one iteration: the capture keeps the finished one's report and describes the last one's facts.
      capture.reset();
      const tooled = withTools(printed.command, TOOLS);
      const command = ATTRIBUTION ? tooled : withFlag(tooled, `--settings ${shq(JSON.stringify(NO_ATTRIBUTION))}`, "--settings flag", "claude");
      return { ...printed, command: withSchema(command, reportSchemaJson()) };
    },
    parseStreamLine(line: string) {
      const events = provider.parseStreamLine(line);
      capture.line(line, events);
      const usage = line.includes('"type":"result"') ? resultUsage(line) : undefined;
      return usage ? [...events, { type: "usage" as const, usage }] : events;
    },
  };
  captures.set(agent, capture);
  return agent;
};

type Usage = {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
  cache_creation?: { ephemeral_1h_input_tokens?: unknown; ephemeral_5m_input_tokens?: unknown };
};
type ModelUsage = {
  inputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheReadInputTokens?: number;
  outputTokens?: number;
  cacheCreationEphemeral1hInputTokens?: unknown;
  cacheCreationEphemeral5mInputTokens?: unknown;
};

const count = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
/** The cache writes' split by TTL, on the usage object only for a count that is there and numeric (`runTokens` reads it). */
const splitUsage = (h1: number | undefined, m5: number | undefined) => ({
  ...(h1 === undefined ? {} : { cacheCreationEphemeral1hInputTokens: h1 }),
  ...(m5 === undefined ? {} : { cacheCreationEphemeral5mInputTokens: m5 }),
});

const resultUsage = (line: string) => {
  try {
    const r = JSON.parse(line) as { type?: string; usage?: Usage; modelUsage?: Record<string, ModelUsage> };
    if (r.type !== "result") return undefined;
    const models = Object.values(r.modelUsage ?? {});
    if (models.length) {
      const sum = (k: "inputTokens" | "cacheCreationInputTokens" | "cacheReadInputTokens" | "outputTokens") => models.reduce((n, m) => n + (m[k] ?? 0), 0);
      // A split count summed over the models that give it; none of them giving it is no count.
      const split = (k: "cacheCreationEphemeral1hInputTokens" | "cacheCreationEphemeral5mInputTokens") => {
        const given = models.map((m) => count(m[k])).filter((n): n is number => n !== undefined);
        return given.length ? given.reduce((a, b) => a + b, 0) : undefined;
      };
      return {
        inputTokens: sum("inputTokens"),
        cacheCreationInputTokens: sum("cacheCreationInputTokens"),
        cacheReadInputTokens: sum("cacheReadInputTokens"),
        outputTokens: sum("outputTokens"),
        ...splitUsage(split("cacheCreationEphemeral1hInputTokens"), split("cacheCreationEphemeral5mInputTokens")),
      };
    }
    const u = r.usage;
    if (!u) return undefined;
    return {
      inputTokens: u.input_tokens ?? 0,
      cacheCreationInputTokens: u.cache_creation_input_tokens ?? 0,
      cacheReadInputTokens: u.cache_read_input_tokens ?? 0,
      outputTokens: u.output_tokens ?? 0,
      ...splitUsage(count(u.cache_creation?.ephemeral_1h_input_tokens), count(u.cache_creation?.ephemeral_5m_input_tokens)),
    };
  } catch {
    return undefined;
  }
};

/** A ticket's own choice of implementer, from its `model:` and `effort:` labels. */
export type Override = { model?: string; effort?: Effort };

// The model id ends up in the agent command that runs in the container, so
// only characters a shell reads as plain text get through.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]*$/;

// Refuses on the host, before any sandbox starts: a bad label costs nothing then.
export const ticketOverride = (ref: string, labels: string[]): Override => {
  const out: Override = {};
  let modelLabel: string | undefined;
  let effortLabel: string | undefined;
  for (const label of labels) {
    if (label.startsWith("effort:")) {
      const level = label.slice("effort:".length);
      if (!(EFFORTS as readonly string[]).includes(level)) {
        throw new OperatorError(
          `NOT STARTED: ${ref} has the label "${label}" - expected effort:low, effort:medium, effort:high, effort:xhigh or effort:max. Fix or remove the label.`,
        );
      }
      if (effortLabel !== undefined && effortLabel !== label) {
        throw new OperatorError(`NOT STARTED: ${ref} has the labels "${effortLabel}" and "${label}" - keep one.`);
      }
      effortLabel = label;
      out.effort = level as Effort;
    } else if (label.startsWith("model:")) {
      const id = label.slice("model:".length);
      if (!MODEL_ID.test(id)) {
        throw new OperatorError(
          `NOT STARTED: ${ref} has the label "${label}" - it names no usable model. Use a model id such as model:claude-opus-5-5, or remove the label.`,
        );
      }
      if (modelLabel !== undefined && modelLabel !== label) {
        throw new OperatorError(`NOT STARTED: ${ref} has the labels "${modelLabel}" and "${label}" - keep one.`);
      }
      modelLabel = label;
      out.model = id;
    }
  }
  return out;
};

// The text after a ticket in the run's start line and in `sandcastle queue`; empty without a label.
export const implementNote = (o: Override) => (o.model || o.effort ? ` [implement ${o.model ?? IMPL_MODEL}/${o.effort ?? IMPL_EFFORT}]` : "");

export const implAgent = (o: Override = {}) => claude(o.model ?? IMPL_MODEL, o.effort ?? IMPL_EFFORT);

/** The resolve pass's agent: the implementer's model and effort, with the 5-minute prompt cache (`SHORT_CACHE`). */
export const resolveAgent = (o: Override = {}) => claude(o.model ?? IMPL_MODEL, o.effort ?? IMPL_EFFORT, SHORT_CACHE);

/**
 * One readable line for an agent that failed. The library's error is "(FiberFailure) AgentError:
 * claude-code exited with code 1:" with the cause on the next line as `[claude-code:<code>] {json}`;
 * the first line alone hid the cause, the whole thing broke the run pane's line mid-JSON. From Sandcastle 0.13.0 an
 * error the agent reported in its stream (claude's `result` with `is_error`, codex's `turn.failed`) is
 * "<agent> reported an error:" with the cause as plain text on the next line, which is kept: the crashed note said
 * nothing without it. So is the first plain-text line after "exited with code N:" (the process's stderr; JSON is not).
 * Redacted, then cut at a word, not mid-word.
 */
export const agentFailure = (error: unknown) => {
  // Redacted before anything is cut, so a credential the kit registered cannot survive as the part of it a cut left.
  const text = redact(error instanceof Error ? error.message : String(error)).replace(/^\(FiberFailure\)\s*/, "").replace(/^\w*Error:\s*/, "");
  const [line, ...rest] = text.split("\n");
  const first = line.replace(/:\s*$/, "");
  const code = text.match(/\[[\w-]+:([a-z_]+)\]/)?.[1];
  if (code) return cutAtWord(`${first} - ${code.replace(/_/g, " ")}`);
  // After "exited with code N:" the rest is the process's stderr, or (stderr empty) the stream's own JSON: only a
  // plain-text line is kept, so the note says why `claude` died (a bad key, an unknown model) when it said so.
  // The first line that is not JSON: Sandcastle's stdout fallback can end in a plain-text line after the stream's own.
  const next = /reported an error:\s*$/.test(line)
    ? rest.find((l) => l.trim())?.trim()
    : /exited with code \d+:\s*$/.test(line) ? rest.map((l) => l.trim()).find((l) => l && !/^[[{]/.test(l)) : undefined;
  const cause = next && !/^[[{]/.test(next) ? next : undefined;
  return cutAtWord(cause ? `${first}: ${cause}` : first);
};

// Runs the review with REVIEW_MODEL, and once more with IMPL_MODEL if it throws - but not for a prompt that could
// not be expanded (GitHub's failure or a setup problem, not the model's): the other model would read the same ticket and fail the same way.
export const reviewWithFallback = <T>(
  label: string,
  run: (agent: ReturnType<typeof claudeCode>, model: string) => Promise<T>,
): Promise<T> =>
  run(claude(REVIEW_MODEL, REVIEW_EFFORT, SHORT_CACHE), REVIEW_MODEL).catch((error) => {
    if (REVIEW_MODEL === IMPL_MODEL || promptExpansionLine(error) !== undefined) throw error;
    console.log(
      `${label}: ${REVIEW_MODEL} review failed (${agentFailure(error)}); ` +
        `the agent log's last line has the real cause. Reviewing with ${IMPL_MODEL}.`,
    );
    return run(claude(IMPL_MODEL, REVIEW_EFFORT, SHORT_CACHE), IMPL_MODEL);
  });

// Codex's `exec --json` stream has no rate limits (its events are the thread, the turns and the items), and
// with `captureSessions: false` the session that does carry them - `rate_limits` on each `token_count` event -
// stays in the sandbox, out of the host's ~/.codex, and goes with it. So the pass's command, once `codex exec`
// has ended, prints that session's last `rate_limits` as one more stdout line (`CODEX_RATE_LIMITS_READOUT`),
// which the raw stream carries into the pass's `.jsonl` sidecar like any other line, and `watchUsage` reads it
// there. The exit code is codex's own; the library's parser drops the line as it does any it does not know.
const codexAgent = (model: string, effort: Exclude<Effort, "max">) => {
  const provider = codex(model, { effort, captureSessions: false });
  const capture = codexReportCapture();
  const agent = {
    ...provider,
    buildPrintCommand(options: Parameters<typeof provider.buildPrintCommand>[0]) {
      const printed = provider.buildPrintCommand(options);
      // Each command is one iteration: the capture keeps the finished one's report and describes the last one's facts.
      capture.reset();
      const command = withOutputSchema(printed.command);
      return { ...printed, command: `${command}; rc=$?; ${CODEX_RATE_LIMITS_READOUT}; exit $rc` };
    },
    parseStreamLine(line: string) {
      const events = provider.parseStreamLine(line);
      capture.line(line, events);
      return events;
    },
  };
  captures.set(agent, capture);
  return agent;
};

// The cross-family pass is a second opinion, not a gate: if it fails, or returns without a valid report, the
// branch still has the Opus review and still has to pass the gates. It never holds a ticket (a Claude review that
// returns with no report does: `noReportHold`, src/burndown.ts).
// Session capture is off so its sessions stay out of the host's ~/.codex.
export const crossReview = async <T>(
  label: string,
  run: (agent: ReturnType<typeof codex>) => Promise<T>,
): Promise<T | undefined> => {
  if (!CROSS_REVIEW) return undefined;
  const agent = codexAgent(CROSS_REVIEW_MODEL, CROSS_REVIEW_EFFORT);
  try {
    const result = await run(agent);
    const facts = passReport(agent)?.read();
    if (!facts?.report) {
      console.log(`${label}: ${CROSS_REVIEW_MODEL} cross-review gave no report (${facts?.missing ?? "no report"}); continuing without it.`);
      return undefined;
    }
    return result;
  } catch (error) {
    // The capture's own reason ("failed: invalid_json_schema") names a refused schema; the library's error says only that the turn failed.
    const reason = passReport(agent)?.read().missing;
    const cause = reason?.startsWith("failed: ") ? reason.slice("failed: ".length) : agentFailure(error);
    console.log(`${label}: ${CROSS_REVIEW_MODEL} cross-review failed (${cause}); continuing without it.`);
    return undefined;
  }
};
