// Sandcastle project config - read by sandcastle-kit (https://github.com/henkisdabro/sandcastle-kit).
// Only what differs from the kit's defaults belongs here. Every other key is listed commented out,
// at its default or with an example; the kit's docs/configuration.md says what each does.

export default {
  name: "my-project",
  // baseBranch: "main",
  // label: "ready-for-agent",
  // concurrency: 4,
  // cpus: 2,                               // per sandbox; unset shares the VM's CPUs out, false lifts the limit
  // memory: "6g",                          // per sandbox, swap included; unset is 1.5 x the measured need once known, false lifts it
  // land: "merge",                         // or "squash": one commit per ticket on the base branch
  // autonomy: 0,                           // 1 asks to re-run conflicted and unblocked tickets; 2 or 3 re-run them
  // autonomy: "drain",                     // runs turns until the queue is drained or a stop condition holds (20 at most)
  // usagePause: 95,                        // pause at this % of a plan window and resume after its reset (USAGE_PAUSE)
  // loadPause: 60,                         // hold each gate pass while the machine's CPU pressure is at or over this % (LOAD_PAUSE); false turns it off
  // keepWarm: true,                        // false: the session that started the run stops keeping its prompt cache warm
  // herdr: { panes: "none" },              // "all": a Herdr pane per sandbox (SANDBOX_PANES)

  // Claude Code in the sandbox image follows its "stable" release channel. "latest" follows the
  // faster one; an exact version pins it if a release misbehaves (CLAUDE_CODE_VERSION in the
  // environment overrides this for one command).
  // claudeCode: "latest",                  // or an exact version: "2.1.285"
  // autoCompactWindow: 400000,             // tokens at which a sandbox's Claude agent compacts; unset: Claude Code's default

  // Where tickets live. Unset, the kit reads docs/agents/issue-tracker.md (written by
  // Matt Pocock's /setup-matt-pocock-skills, if you ran it) and otherwise uses GitHub.
  // tracker: "github",
  // tracker: "files",                      // .scratch/<feature>/issues/NN-<slug>.md, `Status:` line
  // tracker: { type: "files", dir: "tickets", done: ["done", "shipped"] },
  // Extra things a ticket may wait for: Linear issues, ticket files. The kit's docs/queue.md -> Blockers.
  // blockers: { linear: ["ENG"] },

  // {{KIT_STACK}}

  // Extra bind mounts; never the project root, .sandcastle/ or .git.
  // mounts: [{ hostPath: "~/.cache/my-tool", sandboxPath: "/home/agent/.cache/my-tool", readonly: true }],

  // Committed files a command writes. A merge conflict only in these is resolved by taking
  // either side and running `regen` in a sandbox. The kit's docs/setup.md -> A gate for generated files.
  // generated: [{ paths: ["dist/site.css"], regen: "pnpm run build:css" }],

  // Keys of the credentials files (.sandcastle/.env, ~/.config/sandcastle-kit/.env) a sandbox may see.
  // Every other key stops at the host: gates and setup get only gateEnv's, agents their own
  // credentials plus agentEnv's. The kit's docs/safety.md -> Credentials.
  // gateEnv: ["NPM_TOKEN"],                // a private-registry install in setup
  // agentEnv: ["SERVICE_KEY"],             // a key an agent's tool needs

  // Paths a branch may not change and still land by itself, on top of the kit's own list.
  // protectedPaths: ["migrations/"],
  // Paths of the kit's own list (not its fixed entries: hooks, CI, .sandcastle/, .envrc) or root dotfiles that may land
  // by themselves: a directory ending in "/" or one exact file.
  // unheldPaths: [".claude/skills/", ".prettierrc.json"],

  rules: ".sandcastle/rules.md",

  // When rules.md keeps agents out of CHANGELOG.md: they give each line in the report's `changelog` field
  // instead, and the closing summary lists the lines of the tickets that merged.
  // changelog: true,

  // Models and effort differ from the kit's defaults only when set here, per agent.
  // IMPL_* / REVIEW_* env vars still override them for one run. Repair uses implement's.
  // implement: { model: "claude-sonnet-5-5", effort: "high" },
  // review: { model: "claude-opus-5-5", effort: "high" },

  // A red gate gets this many repair passes, fed its output. 0 turns it off.
  // repair: { attempts: 1 },

  // Proof that each kept PreToolUse guard blocks what it should: a made-up tool
  // call handed to the matching hooks in the base-gate sandbox (no model call).
  // hookTests: [
  //   { name: "guard refuses X", tool: "Write", input: { file_path: "a", content: "b" }, expect: "block" },
  // ],

  // Sandboxes load NONE of the repo's skills, agents, commands, MCP servers or
  // plugins unless kept here. Keep only what a run literally needs (e.g. a
  // skill rules.md tells agents to use). Every hook is KEPT - they enforce the
  // repo's rules; dropHooks removes host-only conveniences by a substring of
  // their command, each with a comment saying why. `sandcastle lean` checks both.
  lean: {
    keep: [],
    dropHooks: [
      // "rtk hook claude", // host-only token compressor; not in the image
    ],
  },
};
