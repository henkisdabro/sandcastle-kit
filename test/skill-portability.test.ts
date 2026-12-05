// skill/ is linked into Claude Code, Codex and OpenCode alike (src/setup.ts), so its text must work in
// all three. test/skill.test.ts and test/skill-split.test.ts hold the frontmatter and the routing;
// these hold the two rules left: a Claude Code tool is named by what it does, with its Claude Code
// name only as the example, and SKILL.md works when a harness leaves `$action` unfilled.
//
//   pnpm test:file test/skill-portability.test.ts

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const SKILL = join(import.meta.dirname, "..", "skill");
const files = readdirSync(SKILL).filter((f) => f.endsWith(".md"));
const read = (f: string) => readFileSync(join(SKILL, f), "utf8");

// Claude Code's own tool names. Codex and OpenCode have no tool by these names, so a bare one
// is an instruction the other two cannot follow.
const CLAUDE_TOOLS = ["AskUserQuestion", "TodoWrite", "TaskCreate", "ScheduleWakeup", "Monitor", "EnterWorktree"];

test("a Claude Code tool is named only as the example, followed by 'in Claude Code'", () => {
  const bare: string[] = [];
  for (const f of files) {
    const flat = read(f).replace(/\s+/g, " ");
    for (const tool of CLAUDE_TOOLS) {
      for (const m of flat.matchAll(new RegExp(`\`${tool}\`(.{0,20})`, "g"))) {
        if (!m[1].startsWith(" in Claude Code")) bare.push(`${f}: \`${tool}\`${m[1]}`);
      }
    }
  }
  assert.deepEqual(bare, [], "name the tool by what it does, e.g. \"the harness's question tool (`AskUserQuestion` in Claude Code)\"");
});

test("SKILL.md handles an action the harness leaves unfilled", () => {
  assert.match(read("SKILL.md").replace(/\s+/g, " "), /the literal `\$action` in a harness that does not fill it in/);
});
