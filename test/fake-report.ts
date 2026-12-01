// A fake agent's schema report for a test's fake `run` (`sandbox.run`): the stream lines a pass's agent would have
// parsed, fed to `opts.agent.parseStreamLine` so the kit's report capture (src/agents.ts) sees what it sees in a run.
// A pass whose capture saw no report holds its ticket (`noReportHold`), so every fake `run` of a pipeline test calls
// `feedReport` - by default with a valid empty report - and a test that wants the hold asks for none (`null`).
//
//   run: async (opts) => { ...; feedReport(opts.agent); return { stdout, commits, iterations: [] }; }
import type { Report } from "../src/agents.ts";

export const COMPLETE = "<promise>COMPLETE</promise>" as const;

/** A valid report that says everything is met and nothing else; `over` replaces fields. */
export const emptyReport = (over: Partial<Report> = {}): Report => ({
  signal: COMPLETE,
  unmet: { assessed: true, items: [] },
  changelog: [],
  followups: [],
  ungated: [],
  ...over,
});

/** A Claude pass's `result` line carrying `structured_output` (what `--json-schema` makes Claude Code return). */
export const claudeResultLine = (structured: unknown = emptyReport()): string =>
  JSON.stringify({ type: "result", subtype: "success", is_error: false, result: COMPLETE, num_turns: 1, structured_output: structured });

/** A Codex pass's last `agent_message`: the report as JSON (`codex exec --output-schema`). */
export const codexMessageLine = (structured: unknown = emptyReport()): string =>
  JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: JSON.stringify(structured) } });

/**
 * Feeds `report` to an agent as its stream would, in both families' shapes (each capture ignores the other's lines):
 * a valid empty report by default, nothing for `null` (the pass then has no report). An agent the kit did not make
 * has no `parseStreamLine`, and takes nothing.
 */
export const feedReport = (agent: unknown, report: unknown | null = emptyReport()): void => {
  const parse = (agent as { parseStreamLine?: (line: string) => unknown } | undefined)?.parseStreamLine;
  if (report === null || typeof parse !== "function") return;
  for (const line of [claudeResultLine(report), codexMessageLine(report)]) parse.call(agent, line);
};

/** What a fake agent returns: its final message, or a final message with a report of its own (`report: null`: none). */
export type Answer = string | void | { stdout?: string; report: Report | null };

/** An answer carrying a report: `over` replaces the valid empty one's fields. */
export const reporting = (over: Partial<Report>, stdout = ""): Answer => ({ stdout, report: emptyReport(over) });

/** An `unmet` field with these criteria, each for an agent to finish. */
export const unmetItems = (...texts: string[]): Report["unmet"] => ({ assessed: true, items: texts.map((text) => ({ who: "agent" as const, text })) });

/** Feeds the pass's report (a valid empty one unless the answer carries its own) and returns the pass's final message. */
export const answer = (agent: unknown, said: Answer): string => {
  if (said !== null && typeof said === "object") {
    feedReport(agent, said.report);
    return said.stdout ?? "";
  }
  feedReport(agent);
  return said ?? "";
};
