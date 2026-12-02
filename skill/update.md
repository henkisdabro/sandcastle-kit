# sandcastle update - bring the kit and this project up to date

Every step is a check that is safe to repeat, so it does not matter which kit version the project
was set up with. Every change to the project or the user's machine is a **proposal**: show it, and
apply it once the user agrees.

A proposal the user declines leaves nothing in the project for its check to find, so the project's
update record keeps it: `declined` in `.sandcastle/.run/kit-updated`, from a step's key (the bold
key beside each proposal below) to the release it was declined at. Before proposing, read it
(`cat .sandcastle/.run/kit-updated 2>/dev/null || true` from the project's root, which prints
nothing and succeeds when there is no file; no file, no `declined` field or a plain commit hash
means none declined). For a declined key, say in one line that the user declined
it at that release and may ask for it now, and do not ask. Step 4 records this update's declines.
Declining is not skipping: every step still runs its check, and only the asking is left out.

1. **The kit.** Its location is doctor's first line. If `git -C <kit> status --porcelain` shows
   local changes, stop and tell the user - never discard them. Then run `sandcastle doctor` and
   look for its `warn N sandcastle run(s) is/are live on this machine` block before pulling: a live run
   keeps its code loaded but reads the kit's `prompts/` and `container/` from disk and starts each status view from
   `status.sh` and `src/status-*.ts`, so a pull changes what its later tickets are built from. If it lists runs, ask the user to wait for
   them (`sandcastle wait` in each project) or to confirm the pull anyway, and go no further until
   they answer. Otherwise
   `git -C <kit> pull --ff-only && pnpm -C <kit> install`, then `sandcastle doctor`. This skill is
   a link into the kit, so the pull may have changed it: re-read SKILL.md and this file before going on.
   - If `sandcastle` stops with `cannot run the kit's TypeScript`, the user's Node is older than
     22.18 (or has type stripping turned off in `NODE_OPTIONS`). Tell them, propose Node 24 LTS
     through whatever installed their Node (doctor's FIX names the usual ones), and go on once
     `sandcastle doctor` runs.
   - **Open status views.** The status view is TypeScript, loaded when it starts: one open during the pull
     (`sandcastle status` in a pane, a Herdr popup) keeps the old code, and the next redraw can show a
     frame the new kit would not draw. Tell the user to close and reopen any they have open; a run's own
     Herdr status pane is replaced by the next run's.
   - **`herdr-plugin`**: if doctor lists `opt  Herdr plugin and sidebar rows` (this is a Herdr TUI tab), recommend
     the kit's Herdr plugin: run `sandcastle herdr configure --tui` (outside a terminal it prints what it would add
     and stops), show the user that block, and once they agree run it again with `--yes`. If doctor lists only
     `info Herdr TUI plugin: not linked` (Herdr TUI is installed, and this is a herdr-core terminal or a plain
     terminal), say once that the plugin serves Herdr TUI's tabs only and the Herdr app does not need it, and offer
     it only if the user says they use Herdr TUI. Either way it edits Herdr's own config, not the project, so it is
     theirs to decline. Never run a bare `sandcastle herdr configure --yes` to add it: with the Herdr app installed
     too, a bare one leaves a plugin that is not set up alone.
   - If doctor lists the Herdr plugin as `ok` but `${XDG_CACHE_HOME:-~/.cache}/sandcastle-kit/herdr-plugin-linked`
     does not exist (the plugin was linked by an older kit), run `sandcastle herdr configure --tui --yes`
     once: it leaves that file, without which the status view shows no ticket links or Ctrl-click
     hint. It replaces its own block, so running it again is safe.
   - If the plugin is linked (doctor lists it `ok`) but the sandcastle block in Herdr's config names
     no `$sc_usage` row (`grep -c sc_usage` on the file `herdr --help` names after `Config:`
     finds none: the block was written by an older kit), run `sandcastle herdr configure --tui --yes`
     once: it replaces its own block, and the sidebar then shows the plan's usage under a run. It is
     optional, and the block is replaced either way, so running it again is safe.
   - **`herdr-app-mod`**: if doctor lists `warn Herdr app mod` with a stale copy (the Herdr app's copy of the kit's
     `herdr-app/` is older than this kit's), run `sandcastle herdr configure --app --yes`: it copies the changed
     files again and leaves the copy alone when nothing changed, so running it again is safe. If doctor lists
     `opt  Herdr app mod`, the app is installed and the mod is not: offer `sandcastle herdr configure --app` (outside a
     terminal it prints what it would copy and stops), and once the user agrees, `--yes`. A `warn` saying the
     folder is not the kit's means a `mods/sandcastle` the kit did not write: tell the user, and leave it.
   - **`claude-mod`**: if doctor lists `opt  Claude Code mod` with an `ln -sfn` command, recommend the kit's mod: it
     shows a live run above the prompt, says when a ticket needs the user, and tells the session
     when the run ends. It is code that runs inside Claude Code with the user's permissions (the
     kit's docs/claude-mod.md says what it reads), so show them doctor's command and run it
     once they agree.
2. **What's new.** From the project's root, run `sandcastle changes` (read-only, no model calls): the
   CHANGELOG entries of every release since this project's last recorded update, up to the kit's
   own, each cut to its bold lead. With no record it prints only the current release's entries and
   says so: ask which release the project was set up with and run `sandcastle changes --since
   <release>`. After the entries it lists the config keys, environment variables, commands and
   flags added, removed or changed between the two releases' git tags (or says a tag is missing).
   `sandcastle doctor` also lists the **Upgrading** notes the project has not had.
   Sort the entries into three tiers and tell the user in this order, leaving out a tier with
   nothing in it:
   1. **Must act.** The **Upgrading** notes, in full from the kit's `CHANGELOG.md` (`sandcastle
      changes` and doctor print only each note's bold lead): they name what an existing project
      has to do. The steps below carry them out, each as a proposal.
   2. **Decisions.** A new setting, or a new default that changes what a run does or spends, that
      the user may want to change (an `Added` or `Changed` entry; the Upgrading notes name some).
      Ask about them one by one, each with a recommendation and why, through the harness's question
      tool (`AskUserQuestion` in Claude Code) where it has one. Never apply one unasked, and ask
      about a choice once: a project config field is edited only in step 3.2, after the user's
      yes, and autonomy comes up in step 3.10.
   3. **Good to know.** Every other entry, one line each: what it does for the user, in plain
      words. No question, no action.
3. **The project** (from its root, if it has `.sandcastle/config.ts`; otherwise skip to 5):
   Every `sandcastle gates` below refuses while a run of the project is live (it never waits): run
   `sandcastle status 0` first, and if a run is live, wait for it with `sandcastle wait` (or
   come back to the gates step once it has ended).
   1. `sandcastle build` - or `sandcastle build --force` when doctor warns that the base image is
      more than 30 days old (it pulls Debian and Node updates) - then `sandcastle lean`: new
      images, and the hook check against them.
      If it refuses the config instead (`unknown key`, `must be ...`: a typo or a wrong type that
      older versions ignored), fix the key it names - it suggests the nearest real one - and run
      it again. A layer step that fails with `claude: not found` or `codex: not found` is step 17's.
      Fix a `HOOK FAIL` as in init.md step 4. Then `sandcastle gates` (no model calls): a new image
      can turn a gate red or green on base. Fix a red gate as in init.md step 6. It also runs the
      repo's `pre-commit` and `commit-msg` hooks in the sandbox: a refused hook means the tool it
      needs is missing from the image, so add it to `.sandcastle/Dockerfile`, then `sandcastle
      build` and `sandcastle gates` again. If the project had no Dockerfile until now, also add
      `dockerfile: ".sandcastle/Dockerfile"` to `.sandcastle/config.ts`: without the key the file is
      never built (`sandcastle build` says "Not built").
      When several projects on this machine need a rebuild, update them one at a time, finishing
      one project's step 3 before starting the next. Image builds are serialised machine-wide, so
      updating projects in parallel only queues the builds, and the extra opens and gates running
      beside them load the machine until container starts pass the 120 s limit and gates run slowly
      enough to turn a base red that CI has green.
   2. **Config.** Compare `.sandcastle/config.ts` with the Configuration tables in the kit's docs/configuration.md. A field
      it leaves out takes the kit's default, so nothing breaks - but name every new default that
      changes what a run does or spends (step 2's decisions and Upgrading notes list them) and ask
      whether to set it explicitly. Edit only the fields the user agrees to, one by one.
   3. **Gates.** Check they still match what CI runs; CI drifts. Run `sandcastle queue`: it names
      the tracker and queue label the kit chose (`docs/agents/` can change either). If that is not
      where this project's tickets live (a repo that moved to `.scratch/` files, or back), set
      `tracker` in the config.
   4. **Blocked tickets recorded the old way.** Earlier triage left blocked tickets with a "blocked
      by" comment, which runs do not read. Run `sandcastle blockers`: it lists open tickets - queued
      or not - whose comment names a blocker the body does not, and marks those whose blockers are
      all closed as stale. For each that is not stale, propose moving the line into the body as
      queue.md's "Writing a ticket body" shows (and, for an unlabelled ticket, adding the queue
      label - only if its spec is otherwise closed). If the project tracks work in Linear or task
      files, check `blockers` in its config covers them.
   5. **Unproven guards** (**`hook-tests`**). If `sandcastle lean` warns that `PreToolUse` guards are kept with no
      `hookTests`, propose tests as in init.md step 4, then `sandcastle gates`.
   6. **Ignored paths.** If `.sandcastle/.gitignore` lacks any of `.env`, `logs/`, `worktrees/`,
      `.run/`, `triage/`, `config.local.json`, append the missing ones (commit it with the other
      project changes in step 4). Without them, files the kit writes show as untracked in `git status`
      (a run still starts with them, but a `git add -A` would commit them). For a clone whose `.sandcastle/.gitignore` is not the
      user's to change, `config.local.json` goes in the exclude file instead: `echo
      .sandcastle/config.local.json >> "$(git rev-parse --git-path info/exclude)"`.
   7. **Leftovers.** `git branch --list 'agent/*'` and `git worktree list`: if either holds
      entries no run is using, show them and offer `sandcastle clean` (never `--all` without a
      yes).
   8. **Generated files** (**`generated`**). If a gate regenerates committed files (the "A gate for
      generated files" recipe in the kit's docs/setup.md, or any gate that runs a build and diffs its output) and `generated`
      is not set in `.sandcastle/config.ts`, propose declaring those paths with the command that
      writes them.
   9. **Gates and the kit's tokens** (**`gate-token`**). Gates run without `GH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`,
      `ANTHROPIC_API_KEY` and `CODEX_API_KEY`. Run `git grep -nE 'GH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY'`
      in the project: if a gate's command or a test it runs reads one, it sees nothing. Propose
      giving that test its own variable in `.sandcastle/.env` (a token scoped to what the test
      needs) and naming it in `gateEnv` (step 25), then `sandcastle gates`.
   10. **Chains and overlaps.** Run `sandcastle queue --lint` (read-only, no model calls).
       - A `Blocked by` chain of queued tickets drains in one run whatever the autonomy level. If
         the lint shows tickets that share an unmergeable file or are likely to conflict, and
         `autonomy` is unset, suggest `autonomy: "drain"` (**`autonomy-drain`**): it re-runs conflicted tickets, and those
         they release, in further turns and names why it stops. It spends more per
         `sandcastle run`.
       - **`touches-lines`**: if queued tickets have no `Touches:` line, say what that costs: a run holds a ticket back
         for a file git cannot merge that another ticket in flight changes, read from each
         ticket's branch and `Touches:` line. A ticket without the line is never held back at the
         start, and holds another back only once its own branch has such a file. Offer to add the lines (queue.md's "Writing a ticket body") to the
         queued tickets the user picks, as an edit to each ticket body.
   11. **Hold label.** The kit holds a ticket for a person with `ready-for-human` (or what
       `docs/agents/triage-labels.md` maps that role to), and still treats the older `needs-human`
       as held. Skip this step if that file maps `ready-for-human` to `needs-human`. Otherwise
       look for open tickets carrying the old one: `gh issue list --state open --label needs-human`
       (GitHub), or `Status: needs-human` under the ticket directory (files). If there are any,
       offer either to move them across (`gh issue edit <n> --add-label ready-for-human
       --remove-label needs-human`, or the `Status:` line), or to keep `needs-human` by mapping
       `ready-for-human` to it in `triage-labels.md`.
   12. **Literal pnpm store mount.** If `.sandcastle/config.ts` has a `mounts` entry whose
       `sandboxPath` is `/home/agent/.pnpm-store` (a host path such as `~/Library/pnpm/store/v11`,
       valid on one OS only, and a versioned directory, so the sandbox's pnpm nests a second
       `v11` store inside the host's), propose replacing it with `pnpmStore: true`, and dropping the
       `pnpm config set store-dir /home/agent/.pnpm-store` line from `setup`: the kit resolves the
       host's store-dir with `pnpm store path` and adds both. Leave any other mount alone. Then
       `sandcastle gates`.
   13. **API credits** (**`api-key`**). If `sandcastle doctor`, from the project's root, prints a `warn API
       credits` line, an `ANTHROPIC_API_KEY` reaches this project's sandboxes, and Claude Code
       spends it before any `CLAUDE_CODE_OAUTH_TOKEN`: runs bill API credits. Tell the user, naming
       the file the line names; that every run now asks first, and that a run with no terminal
       (`--detach`, a script) refuses without `--api-key` (or
       `SANDCASTLE_API_KEY=1`). If they meant to spend their subscription, propose removing the key
       from that file; add `--api-key` to anything that starts runs only on their explicit yes to
       billing API credits.
   14. **Upgrading lines** (**`upgrading-line`**). If `.sandcastle/config.ts` sets `changelog: true` and the project's
       rules file names `Added:`, `Changed:` or `Fixed:` but not `Upgrading:`, propose adding a
       sentence there: a change an existing project must act on gets a line starting `Upgrading:`.
       Without it, agents following those rules never suggest one.
   15. **Config syntax Node cannot strip.** If `sandcastle gates` (or any command) says
       `.sandcastle/config.ts does not load` and names an `enum`, a `namespace` or a parameter
       property, propose replacing it: an object of constants for an enum, a plain field for a
       parameter property. Node runs the config with type annotations removed and nothing else.
   16. **Refused mount.** If `sandcastle doctor`, from the project's root, prints a FIX for
       `.sandcastle/config.ts mounts stay out of the run's own state`, a `mounts` entry reaches the
       project root, `.sandcastle/` or `.git`, and the config no longer loads. Tell the user which
       entry the line names, and propose removing it or pointing it at a directory elsewhere (a
       cache directory under the project is fine). Then `sandcastle gates`.
   17. **Layer steps that call the agents.** Claude Code and Codex are no longer in the base image:
       the kit copies them onto the project's image after the layer named by `dockerfile` is built.
       Read that file (skip this step when the config names none) for a `RUN` step, continuations
       joined, that runs `claude` or `codex` (a plugin install, a login, a version check). It
       finds neither, and `sandcastle build` fails at that step with `not found`. For each, propose
       moving the command to an entry of `setup` in `.sandcastle/config.ts`, which runs in the
       finished image before the agents, or dropping it when it only checked a version. The base
       no longer puts `~/.local/bin` on `PATH` either: a `RUN` step that calls a tool an earlier
       step installed there (`uv`, `pipx`) by its bare name fails the same way; propose its full
       path, `/home/agent/.local/bin/<tool>`. Then `sandcastle build` and `sandcastle gates`.
   18. **Kept built-in tools.** Every `tool:` entry in the project's `lean.keep` must be a known
       name the managed settings do not deny: `sandcastle lean` (or any command that loads the
       config) refuses one that is not, naming the nearest tool. Fix the entry it names. A project
       that keeps skills, commands or MCP servers needs no change: it gets Skill or ToolSearch on
       its own.
   19. **Project name.** A `name` in `.sandcastle/config.ts` that is `base` or `agents`, in any
       case, would give the project's image the repository of one of the kit's own images, so
       every command refuses the config and names the fix. Propose a new name, then
       `sandcastle build`: the new name builds the image once under its own repository.
   20. **Setup steps that fail.** Run `sandcastle gates`. A red `setup` gate means a step of
       `setup` exits non-zero in the sandbox (the line names the step, its exit status and its last
       output): a run would stop at it, so fix the step (or the Dockerfile) as init.md step 6 says
       for a red gate, and run `sandcastle gates` again. A `WARNING: git hook(s) ... run on the host
       but not in the sandbox` means a hook installer (husky, `pre-commit install`, `lefthook
       install`) in `setup` installs nothing there: propose dropping it and installing the hooks on
       the host only, then `sandcastle gates`.
   21. **Read-only git config and hooks in sandboxes.** A sandbox's `.git/config`, `.git/hooks`
       and `.git/info` are read-only, so a step that installs hooks or writes repo config fails or
       installs nothing there. Read `setup` in `.sandcastle/config.ts`, and the `prepare`,
       `postinstall` and `install` scripts of the root `package.json` that a setup step's install
       runs, for a hook installer (`husky`, `pre-commit install`, `lefthook install`,
       `simple-git-hooks`, `git lfs install`) or a `git config` without `--global`. For each, propose
       moving it to the host (run it once there; hooks belong in `.git/hooks` or a tracked directory
       `core.hooksPath` names) and dropping it from `setup` - a `prepare` script the project needs
       elsewhere stays, as husky 9 exits 0 in a sandbox. Then run `sandcastle gates` and compare its
       `git hooks:` line with the hooks the host has (`ls .git/hooks`, `git config core.hooksPath`):
       a hook the host runs that the line shows as `none` is still missing; the base check's
       WARNING names it. Nothing found and no WARNING: nothing to do.
   22. **Sandbox memory limit.** Run `sandcastle gates` and read its `Sandbox memory:` line. A
       limit measured from the project's runs (`1.5 x the ... measured`, or `raised after a gate was
       killed at the ... limit`) or set by `memory` in `.sandcastle/config.ts` is kept unless a gate
       goes red with `out of memory: killed a process at the sandbox's ... limit`. A kill at a
       measured limit raises the next one on its own, and the base gates rerun once with no limit
       (`running them once more with no memory limit`), so only a red that stays red after that
       rerun, or one at a limit set by `memory`, needs an answer: then propose raising `memory`
       (`"8g"`, within the VM `sandcastle size` reports) or, if the suite leaks, fixing the suite;
       `memory: false` lifts the limit. A red `out of memory: the VM ran out` is the VM's, not the
       limit's: propose a lower `maxSandboxes` (from `sandcastle size`), never a higher `memory`.
       `no limit (N of the 10 gate samples ...)` and a green gates run: nothing to do.
   23. **Paths now held** (**`unheld-paths`**). A branch that changes anything under `.claude/`,
       `.vscode/`, `.devcontainer/` or `.opencode/`, `opencode.json`, or a root entry whose name
       starts with a dot (other than `.gitignore`, `.editorconfig`, `.nvmrc` and the inert few the
       kit's docs/safety.md lists) is held for a person. List what the project tracks there:
       `git ls-files | grep -E '^\.|(^|/)\.claude/|^opencode\.json' | cut -d/ -f1-3 | sort -u`. For
       each directory or file that tickets routinely change and nothing on the host runs without a
       person reading it (skills edited as ordinary work, a `.prettierrc.json`), propose adding it
       to `unheldPaths` in `.sandcastle/config.ts`, explaining that a branch changing it then lands
       unread. Skip what `unheldPaths` already lists, and never propose a fixed entry (hooks, CI,
       `.sandcastle/`, Claude Code's settings and hooks, `.envrc`, mise, `.tool-versions`): the
       config keeps them held anyway. Nothing tracked there, or nothing the user wants released:
       nothing to do.
   24. **A token that can push.** A run refuses a `GH_TOKEN` with Contents: write on the
       repository. Ask the user to run `sandcastle doctor --verify` from the project's root (it asks
       GitHub, with no model call). A FIX on `GH_TOKEN cannot push to <repo>` means the next run
       would stop: the user edits the token on GitHub to Issues: read and write and Metadata: read
       only. An `opt ... not checked` line means GitHub did not answer: run it again later, since a
       run that cannot ask GitHub goes ahead only on a clean check of the token under 7 days old.
       An `ok GH_TOKEN cannot push` line, or no GitHub remote: nothing to do.
   25. **Credentials a sandbox no longer gets.** A sandbox gets only the agents' credentials and
       the keys `gateEnv` and `agentEnv` name from `~/.config/sandcastle-kit/.env` and
       `.sandcastle/.env`. List both files' keys (names only - never print a value: `cut -d= -f1`)
       and read `sandcastle doctor` for a `warn \`setup\` names ...` line. For each key other than
       `GH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `CODEX_API_KEY` and
       `LINEAR_API_KEY`, ask what needs it: `setup` or a gate (a private-registry token) goes in
       `gateEnv`, an agent's tool in `agentEnv`, and nothing leaves it on the host. Edit only what the
       user agrees to, then `sandcastle gates`: a gate gone red for a missing key shows
       `# withheld from the gates ...` in its log. No other key, or every one already listed:
       nothing to do.
   26. **Rules that ask for tags the kit no longer reads** (**`report-fields`**). A pass's outcome
       comes from the schema report it returns, so an own-line `<unmet>`, `<changelog>`,
       `<followup>` or `<ungated>` in an agent's message changes nothing, and `REPORT_SCHEMA` has
       gone. If the project's `.sandcastle/rules.md` (and the file `rules` in
       `.sandcastle/config.ts` names, when it is another) mentions one of those four tags, show the
       lines and offer to reword each to the report's field: `unmet` (an item with `who: "person"`
       for what only a person can finish), `changelog`, `followups` (`title - one line of evidence`)
       or `ungated`. A rule about `<promise>`, `<verdict>`, `<stray>`, `<report>` or `<blocked>`
       stays. If `.sandcastle/.env` or the shell profile sets `REPORT_SCHEMA`, offer to remove it.
       No such mention, no such variable: nothing to do. Safe to run again.
4. **Record and commit.** Run `sandcastle updated` in the project, so doctor and runs stop
   listing these notes (it writes only `.sandcastle/.run/`, gitignored). Add `--declined
   <key>[,<key>...]` with the keys of the proposals the user declined this time (`sandcastle updated
   --declined claude-mod,autonomy-drain`): it records them at the kit's release and keeps the ones
   declined before. A step declined before that the user asked for this time and you applied goes in
   `--accepted <key>[,<key>...]`, which takes it off that list. Commit any project file that changed, by the repo's own rules, and report:
   this project's release before and after (`sandcastle updated` prints it as
   `this project: <recorded release> -> <kit version now>`, or says there was no earlier record:
   say so, do not substitute the kit's version before the pull, which another session may already
   have moved), what changed for this project, what the user decided, and in one line
   every key now declined (earlier ones too), so they know what to ask for.
5. **Fresh sessions.** The skill is a link into the kit, so the pull updated it for every
   harness, but a session that was already open keeps the skill it loaded at its start (and a mod
   linked in step 1 loads only in a new session). Tell the user to start a new session (Claude
   Code, Codex or OpenCode) before the next `/sandcastle` action, and to run this update once in
   each other project that uses the kit: the kit is shared, the project steps (3) are per project.
