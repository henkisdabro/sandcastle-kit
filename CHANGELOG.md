# Changelog

All notable changes to sandcastle-kit are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

Each release's **Upgrading** notes say what an existing project may act on. `/sandcastle update`
reads them; by hand, pull the kit and follow [Updating](docs/INSTALL.md#-updating).

## [Unreleased]

## [0.30.0] - 2026-12-23

### Upgrading

- **Built on Sandcastle 0.20.0** (from 0.19.0), with the kit's patch remade for it. Nothing to do in
  a project: `pnpm install` in the kit, which `/sandcastle update` runs, brings it in. A project's
  first run on it gates the base again, since a green record belongs to the engine that made it.
  (#1062)
- **The start baseline watches three more git keys** (`gc.recentObjectsHook`, `http.cookieFile` and
  `http.saveCookies`), so each project's first start takes its record again and prints a line saying
  so. After a run that was killed it compares instead, and refuses if it finds one of them: remove
  it unless it is yours, or pass `--accept-git-config`. (#1065)

### Security

- **Sandcastle 0.20.0 fixes cases where a sandboxed agent could make Sandcastle run a program, or
  change or delete files, on your machine.** Its [release
  notes](https://github.com/mattpocock/sandcastle/releases/tag/v0.20.0) name six. One was within the
  kit's reach, the clean-up of a sandbox's worktree at its close; the kit already switched off what
  the other two that name something it uses depend on, and the last three are for sandboxes it does
  not use. (#1062)
- **The kit's own git on your machine has the same hardening.** `run`, `land`, `gates` and `clean`
  delete a sandbox's worktree and git's record of it the way Sandcastle 0.20.0 does, start no git
  maintenance, and refuse to start on worktree records git did not make. [Safety
  model](docs/safety.md) says what this covers, and what it does not. (#1065)

### Fixed

- **A command that ends without reading its input no longer ends the whole run.** An agent CLI or a
  hook that exited early could close its input while Sandcastle was still writing to it, and the
  error stopped the kit's own process, with every other ticket in it. (Sandcastle 0.20.0, #1062)
- **A sandbox no longer outlives a killed run.** Sandcastle now starts a small watcher process beside
  each container, which removes the container when the run's process is gone, `kill -9` included. The
  next start still stops one that was left behind. (Sandcastle 0.20.0, #1062)
- **A base branch with a character the shell reads (`release/qa&ops`) works in the prompts' git
  commands.** (Sandcastle 0.20.0, #1062)
- **A `.DS_Store` in `.git/worktrees/` no longer stops every start with a raw `ENOTDIR` error.**
  Finder leaves one when you open the folder. (#1065)
- **Uncommitted work in a kept worktree survives two rare failed opens**: one where git could not
  list the worktrees first, and one where the kit's worktree hook failed. The worktree could be
  removed with the open's own leftovers. (#1065)
- **A live run is no longer read as ended when `ps` fails once.** Under load a `ps` can fail on its
  own (a fork refused), and the kit then read the run as dead: `sandcastle wait` returned,
  `stop` and `pause` said no run was live, `report` called it killed and its Herdr tab was told it
  had ended. The check now asks twice, and a process that still exists when `ps` cannot answer is
  read as the live run. `sandcastle stop` signals only a process `ps` named as the run, and says
  so when it could not. The run lock and the machine's sandbox slots already held through a
  failed `ps`. (#1018)
- **`sandcastle land` keeps a ticket open when a criterion was recorded unmet, also after you
  commit on top of the branch.** It used to trust the record only while the branch sat at the
  commit the run left, so after a fix commit it merged as `closes` and closed the ticket, and its
  refusal printed a `closes` merge command where the run's summary said `part of`. The kit cannot
  tell whether a later commit met the criterion, so it now merges as `part of` and leaves the
  ticket open: close it yourself once the criterion is met. A new branch cut under the same name
  is judged by the last run's record, not by the old branch's. (#1048)

### Changed

- **`sandcastle clean` also removes a worktree whose delete was cut short.** Sandcastle now moves a
  closed worktree aside (`.sandcastle/worktrees/.closing-...`) before it deletes it, so a Ctrl-C at
  the wrong moment can leave one that git no longer lists. (#1062)
- **The 120 s a prompt's shell expression may take is set through Sandcastle's own
  `timeouts.promptExpansionMs`**, no longer by the kit's patch. (#1063)
- **Codex's `--output-schema` flag goes through Sandcastle's own `extraArgs` option**, as the
  Claude flags have since 0.29.0. (#877)
- **Contributing: the Herdr app layout tests skip, saying why, when the app's checker never
  starts.** On a busy Mac its job missed the app's 30 s connect deadline, and the whole pre-push
  check went red on a starved process. A layout difference still fails. A render the app
  interrupted is now run once more also when the app prints its own warnings ahead of the error.
  (#1057)

## [0.29.0] - 2026-12-10

### Upgrading

- **Built on Sandcastle 0.19.0** (from 0.15.0), with the kit's patch remade for it. Nothing to do
  in a project: `pnpm install` in the kit, which `/sandcastle update` runs, brings it in. The
  `.git/commondir` Sandcastle creates in the main checkout now holds `./`, and a sandbox open
  rewrites the `.` an earlier one left there, so pygit2 and other libgit2 tools open the checkout
  again; the kit reads `.` and `./` alike. Most of a sandbox's environment now reaches `docker
  run` by name, with the value in the Docker CLI's own environment rather than on its command
  line, where any user of the machine could read a token; a value stays on the command line when
  it is empty or its key is one the CLI reads itself (`PATH`, `HOME`, `DOCKER_*`, a proxy). When
  `git status` fails in a worktree at a sandbox's close, Sandcastle now keeps the worktree, where
  it used to remove it as clean. (#1053)

### Changed

- **A Claude pass's `--tools`, `--json-schema` and `--settings` flags go through Sandcastle's own
  `extraArgs` option** (0.17.0), at the end of its command, where the kit used to rewrite the
  command string. The kit's install no longer lifts the release-age cooldown for Sandcastle
  0.15.0. (#1053, #1040)

- **`sandcastle` starts about a third faster.** It keeps V8's compiled code for its modules in
  Node's compile cache, in the temp directory, so a warm start takes about 0.2 s rather than 0.3 s.
  `NODE_DISABLE_COMPILE_CACHE=1` turns it off.
- **Contributing: the repository's own rules are checks, not prose.** A commit-msg hook holds
  subjects to Conventional Commits, and tests hold British spelling, no em dashes, `shellcheck`,
  import boundaries and the skill's portability. `AGENTS.md` keeps only what no check can catch;
  `docs/architecture.md` and `docs/layout.md` are gone, after an ablation found agents did as well
  here without them. `GLOSSARY.md` stays: the skills that write and read it were not part of that
  test.

## [0.28.0] - 2026-12-02

### Upgrading

- **A project's `setup` steps now run under the sandbox memory limit.** The limit is set when the
  container starts rather than after the open, so a `setup` step that needed more than the limit
  now fails the open with exit 137. Raise `memory` in `.sandcastle/config.ts` to fix it. (#1026)
- **A pass's outcome comes from its schema report alone, and a pass with no report holds its
  ticket.** `REPORT_SCHEMA` has gone: a run that still sets it says so once at its start and goes on.
  An own-line `<unmet>`, `<changelog>`, `<followup>` or `<ungated>` in an agent's message is no
  longer read, so a project whose `.sandcastle/rules.md` asks for those tags should reword it to the
  report's fields (`unmet`, `changelog`, `followups`, `ungated`); `/sandcastle update` offers to. An
  implement pass with commits, or a Claude review, that returns without a valid report now holds
  its ticket for a person, where before it landed. (#912)
- **A gate killed at the measured memory limit now raises that limit, and the base gates rerun
  once with no limit.** The next measured limit is at least 1.5 x the limit that killed it, and
  the start line says `raised after a gate was killed at the ... limit`. A `memory` that a project
  set only to get past base gates killed at the 2 GiB floor (in `.sandcastle/config.ts` or
  `config.local.json`) can come out, so the measured limit applies again. (#1041)

### Changed

- The sandbox memory limit is set when the container starts (`docker run --memory`) instead of with
  `docker update` after the open, so the project's `setup` steps run under it. (#1026)
- A pass's outcome comes from its schema-validated report alone, and follow-ups and changelog lines
  from every iteration's report are filed (`unmet` and `ungated` from the last). An implement pass
  with commits or a Claude review that returns no report holds its ticket with its branch kept
  (read the branch, then `sandcastle requeue <ticket>`); a Codex cross-review with no report is
  skipped with a line, and a repair or resolve with no report goes on. (#912)

### Fixed

- The guard now watches the main checkout's `.git/commondir`, which could point the host's git at
  another repository's config and hooks. A run stops, before any git command, when it names
  anything but the repository itself (a path, a symlink, a FIFO); an absent file or one holding `.`
  is fine. (#1027)
- `sandcastle report`, `report --run` and `report --changelog` run from a linked worktree with no
  run record of its own read the main worktree's record, and say so on stderr, instead of printing
  only "No run recorded yet." (#1035)
- The usage pause no longer says Claude's 5-hour window "could not be read" at a run's start. The
  usage endpoint's top-level windows are read before its `limits` list, which is now a fallback
  that keeps each item's reset time and skips inactive items, and a window the endpoint answers
  `null` (nothing spent in it yet) counts as idle, not unread. (#1036)
- A gate killed at the sandbox's own memory limit now counts as needing at least that limit: the
  sandbox's peaks line records it (`oomLimitMib`), and the next measured limit is at least 1.5 x
  it. Base gates killed out of memory at a measured limit run once more with no limit, saying so,
  and a green rerun lets the run go on at the raised limit. A `memory` set in the project config is
  never rerun, and the red stands. (#1041)
- An untracked file under `.sandcastle/` (a close-out note, say) no longer refuses a run's start as
  a dirty working tree: the run prints one line naming it, because no landing writes there. A
  tracked change there, a wholly untracked `.sandcastle/`, and an untracked `config.ts`,
  `rules.md`, `Dockerfile` or `.gitignore` still refuse. (#1042)

## [0.27.0] - 2026-12-01

### Upgrading

- **The first start after this update takes the shared `.git`'s start record again, once**, since
  the record now holds `hook.*` keys: a line says so, and nothing is refused - unless the last run
  under the earlier kit did not end cleanly, when what that record holds is compared first.
- **Built on Sandcastle 0.15.0** (from 0.14.0), with the kit's patch remade for it. In a sandbox,
  every `config.worktree` is now read-only, so a setup step or gate that runs `git config
  --worktree` or `git sparse-checkout` fails there. `.git/commondir` and each worktree record's
  `commondir` and `gitdir` are read-only too, so `git worktree move`, `repair` or `remove` of a
  worktree that existed at the open fails in a sandbox. At each sandbox open Sandcastle creates, on
  your machine, an empty `config.worktree` in `.git/` and in each `.git/worktrees/<name>/` (the kit
  reads it as none) and a `.git/commondir` holding `.`. Git works as before with it, but in the
  main checkout `git rev-parse --git-common-dir` and `--git-path` now print an absolute path, so a
  script that compares them with `--git-dir` to tell a linked worktree should pass
  `--path-format=absolute` to both. A sandbox whose
  worktree folder another branch holds (`feature/x` and `feature-x` both use
  `.sandcastle/worktrees/feature-x/`) now fails to open, naming both branches, where before it
  silently ran on the other branch: rename one branch or remove that worktree. A ready hook that
  fails (the git identity or Codex login step) now stops the sandbox's open with its command and
  error, where before the failure surfaced later.
- **A run now refuses a `GH_TOKEN` that can push to the repository.** The check `sandcastle doctor
  --verify` made only on request (Contents: write) now runs at every run's start, before any
  sandbox. If doctor gives a FIX on `GH_TOKEN cannot push`, edit the token on GitHub to Issues: read
  and write and Metadata: read only. When GitHub does not answer or is rate-limited, a run goes
  ahead only if the token was found unable to push within the last 7 days, so a first run needs
  GitHub to answer. `SANDCASTLE_ALLOW_BROAD_TOKEN=1` is the one override, and a run prints a line
  while it is set. (#997)
- **A key of the credentials files reaches a sandbox only when the project names it.** A sandbox
  used to get every key of `~/.config/sandcastle-kit/.env` and `.sandcastle/.env`; now a ticket's
  gets the agents' credentials plus the keys of the new `agentEnv` and `gateEnv` settings, and a
  gate-only sandbox (a landing, the base and verify gates) only `gateEnv`'s. A `setup` step or gate
  that read another key - a private-registry `NPM_TOKEN`, say - fails until the key is listed:
  `gateEnv: ["NPM_TOKEN"]` in `.sandcastle/config.ts`. `sandcastle doctor` warns when `setup` names
  a key `gateEnv` leaves out, and the gates log names every withheld key. Run `pnpm install` in the
  kit: its Sandcastle patch changed. `/sandcastle update` walks through the keys.
- **More of a branch is held for you to merge: all of `.claude/`, editor and package-manager hooks,
  and unknown root dotfiles.** A ticket that edits the project's skills, agents or commands, a
  `.vscode/` or `.devcontainer/` file, `opencode.json`, or a root dotfile not on the inert list
  (`.prettierrc`, `.eslintrc.*`, a new tool's config) now ends held rather than landing. To let such
  paths land as before, list them in `unheldPaths` in `.sandcastle/config.ts`
  (`unheldPaths: [".claude/skills/", ".prettierrc.json"]`): a directory, or one exact file.
  `/sandcastle update` looks for them. Hooks, CI, `.sandcastle/`, Claude Code's settings and hooks,
  `.envrc`, mise's config and `.tool-versions` stay held whatever it says.

- **`sandcastle size` may now recommend more sandboxes and fewer gates on the same VM.** The pool
  is now priced as `maxSandboxes + maxGates` containers, at most `maxGates` of them running a gate
  at once, and the recommendation takes the gate count that leaves the most sandboxes. Against
  v0.26.0 it can raise `maxSandboxes` and lower `maxGates`: run `sandcastle size` again and copy in
  the new numbers. Doctor warns when your limits no longer fit the VM (#1002, #1029).

### Added

- **`"attribution": false` in `~/.config/sandcastle-kit/config.json` drops Claude Code's
  attribution from sandbox agents' work**: no `Co-Authored-By` or `Claude-Session` commit trailer
  and no "Generated with Claude Code" pull request footer. Attribution stays on unless the key is
  set to `false`, so runs are unchanged until you set it.

### Changed

- **`sandcastle size`, doctor's pool warning and the start-line warning price `maxSandboxes +
  maxGates` containers**, counting the tickets waiting for a gates slot outside `maxSandboxes`:
  `maxGates` of them at the gate figure and the rest at the agent baseline, since at most
  `maxGates` containers run a gate at once (#1002, #1029).

### Fixed

- **`sandcastle size` and doctor price a gate once**, as at most `maxGates` containers running a
  gate at once, and pick the gate count that leaves the most sandboxes, so a tight VM gets one gate
  instead of losing agent sandboxes (#1029).
- **Containers of tickets that only wait for a gates slot are capped at `maxGates` across the whole
  machine, not per run**, so several live runs can no longer hold more containers than the pool was
  sized for. A ticket past the cap keeps its counted slot while it waits, and still reaches its
  gates (#1002).

- **The host's git no longer runs hooks defined in git config.** From git 2.54 a hook can be
  defined in config (`hook.<name>.command`), which the kit's hooks-off setting did not reach: one
  written into `.git/config` or `.git/config.worktree` ran on your machine at the host's next commit,
  and a `reference-transaction` one at every landing. A run now turns them all off on the host, and
  a `hook.*` key that changed between two runs is refused at the start like any other
  program-running key.
- **Sandcastle 0.14.1 to 0.15.0's fixes reach the kit**: its own host git no longer runs a hook
  defined in the repository's git config (git 2.54+), and a sandbox command whose `docker exec` was
  killed by a signal reads as a failure rather than a success. An agent's stream line holding a lone
  `\r`, U+2028 or U+2029 (Node 24 on) is no longer cut in two, which failed the pass with
  `Unterminated string in JSON`.
- `sandcastle clean` no longer stops at the first ticket worktree git fails to remove (a stale
  `index.lock`, a busy directory): that worktree is left with git's reason and its branch, and the
  rest are cleaned, as scratch worktrees already were.
- **Every guard refusal is now tested, and a reader that fails always refuses.** A `package.json` that
  git could not read on a branch is held as a reader failure rather than as a manifest that does not
  parse, and a token check whose probe throws is "could not tell" rather than an error. The rule all
  guards keep - what cannot be established as safe does not cross - is written down once, in
  `docs/safety.md` and ADR 0006. (#1010)
- **A live run no longer flashes as ended in the status view when `ps` fails under load.** One
  failed process probe (a fork refused on a busy machine) read the run as gone, and that frame
  dropped its plan usage. The view now asks `ps` again, and a run whose process still exists stays
  live.
- **A run checks that `GH_TOKEN` cannot push, and doctor and the run decide alike.** Only a token
  GitHub cannot see used to stop a run; a token with Contents: write, no connection and a
  rate-limited 403 all went ahead. One verdict now serves both: a can-push token is refused, and an
  unclear answer is refused unless a clean one for the same token (recorded by its hash in
  `.sandcastle/.run/token-verdict.json`) is under 7 days old. Doctor reads a rate-limited 403 as
  not checked rather than as "cannot push". A project whose tickets are in files and that has no
  GitHub remote no longer passes `GH_TOKEN` to its sandboxes. (#997)
- **Gates no longer see credentials beyond the ones they are given.** A gate-only sandbox is opened
  with no key of the credentials files except those `gateEnv` names, and in a ticket's sandbox every
  forwarded key but `gateEnv`'s is unset for each gate and, when it is a secret (its name says so, or
  it has a token's shape), its value redacted from the output, where only the kit's three tokens were
  before; `production` or a registry URL stays readable. Sandcastle's own forwarding of every `.sandcastle/.env`
  key into each container is switched off by the kit's patch. The agents' tokens still sit in a
  ticket's container environment, which `docs/safety.md` now states (#996).
- **Files that run on your machine without anyone reading them no longer land unheld.** The
  protected-path list is now a table naming what runs each entry, and gains pnpm's `.pnpmfile.*`,
  Yarn's `.yarnrc` and `.yarn/releases/` and `.yarn/plugins/`, `bunfig.toml`, the whole of
  `.claude/` at any depth (skills, agents and commands can carry hooks), `opencode.json` and
  `.opencode/`, `.vscode/`, `.devcontainer/`, `.envrc`, mise's config and `.tool-versions`. Any
  other root entry whose name starts with a dot is held too, except an inert few (`.gitignore`,
  `.editorconfig`, `.nvmrc` and the like); the new `unheldPaths` setting lets a project release the
  ones it trusts. The prompts' protected list, `docs/safety.md` and `docs/architecture.md` are
  tested against the table (#993, #994).

- **A paused run no longer keeps a sandbox slot while a worker waits for a conflict's resolve.**
  When every queued ticket was held back for a ticket sent back after a conflict, the worker that
  waited for it kept its machine-wide slot for the whole pause - until the plan window reset, under
  a usage pause - while the run told the other runs it needed none. It now gives the slot back for
  the pause and asks for one again after the resume.
- **The in-sandbox git guard reads a command before it decides.** It was a regex over the raw
  command string, so `git --git-dir .git gc`, `git -p gc`, `git "gc"`, `env git gc`, `xargs git gc`,
  a git alias of `gc` and `git branch -m agent/...` got through. It now tokenises the command, strips
  wrappers, parses git's global options against git's own list, expands aliases, and refuses a git
  command it cannot read (an unknown global option, an unclosed quote, a variable as the subcommand
  or as the command itself, a shell alias); a quoted or escaped name (`g''it`, `gi\t`, `r''m`) is read
  as the shell reads it. It also refuses `replace`, `repack`, `pack-refs`, `maintenance` and a writing
  `symbolic-ref` in the shared repository, resolves `..` and symlinks before comparing a written or
  removed path with `.git`, and tags every refusal with a stable `[git-guard:<code>]`. (#998, #992)
- **`USAGE_STOP` checks Claude's 5-hour window again.** A fresh agent reading that carried only the
  weekly window - what Claude Code writes in each pass - stood in for the usage endpoint, so a
  5-hour window at the stop no longer stopped the queue. The guard now uses the agents' reading in
  place of the endpoint only when it carries both windows, and otherwise asks the endpoint (cached
  for 10 minutes, so no extra request per ticket).
- **`USAGE_PAUSE` pauses for Claude's 5-hour window again.** It judged only the agents' readings,
  which Claude Code fills with the weekly window alone, so the 5-hour window - the one that runs
  out within a run - never paused the run. For a window the readings lack, and only that one, the
  pause now reads the usage endpoint through `USAGE_CHECK`'s 10-minute cache and credential,
  whether or not `USAGE_CHECK` is on; when it cannot, it says so once and judges the windows it has.
- **A run's tickets waiting for a gates slot off the count no longer hold back another run.** A
  ticket that moved its sandbox off the count to wait for or run its gates adds nothing to its run's
  demand until it asks for a slot again for a repair, so the run's share no longer covers slots it
  cannot use, and another run with tickets queued takes them instead of waiting for its share.
- **Protected paths are matched as the host resolves them.** A branch that spelled a protected path
  in another case (`.Husky/pre-commit`, `LEFTHOOK.yml`), with a trailing dot or an HFS+-ignorable
  code point, or committed a protected directory's bare entry (a `.codex` file or symlink) landed
  unheld; it is now held, and the hold names the path as the branch spelled it. A `Package.JSON`
  install script is checked like `package.json`'s. `lean-apply` now leaves a path alone when a
  directory on its way cannot be read (`EACCES`, `ENOTDIR`), not only when it crosses a symlink.
  (#991, #995)
- **The landing holds read the commit that was gated, with replace refs off.** A sandbox could
  write `refs/replace/` in the shared `.git` and map its real commit to a benign one, so the
  protected-path and large-file holds judged the benign one while the real one landed; the kit's
  git now reads with substitution off, and the holds read the exact commit the gates passed. A
  branch that adds a symlink into a protected path, into `.git` (`tools/h -> ../.git/hooks/pre-commit`)
  or out of the repository, or a submodule pointer, is held. A branch the kit cannot read, or whose `package.json` does not parse, is held
  with the reason (`reader-failed`, `manifest-unparseable`) instead of landing or losing its ready
  line, and `sandcastle preview` shows it held. (#992, #995)
- **A sandbox can no longer swap the objects the host reads without stopping the run.** The `.git`
  fingerprint now watches replace refs (`refs/replace/*`, loose or packed), `.git/shallow` and
  `.git/objects/info/alternates`: one added or changed mid-run stops the run and names it.
  Replace refs already there when a run or `sandcastle gates` starts print a note, not a refusal.
  A `.git/config` git cannot read now stops a start at the pins with `NOT STARTED`, where it was
  read as holding no program-running key.

- **The closing summary and `sandcastle report` no longer pass terminal escape sequences through.**
  An agent's follow-ups and their evidence, its notes and unmet criteria, ticket titles and the
  issue titles listed from the tracker are printed as plain text, as the status view already did, so
  none can write the clipboard, set the window title or clear the screen (the Herdr popup's
  `less -R` included). Run records written before the fix are read the same way.

- **Pointers to README sections that moved into `docs/` now name the right file.** The warning
  about an unconfigured Linear blocker key points at `docs/queue.md` (Blockers), `sandcastle help`
  points at `docs/queue.md` for trackers, and the skill's run action at `docs/configuration.md` for
  the default models. `docs/commands.md` now lists `sandcastle herdr configure` and the `run`
  arguments `[TICKET ...] [--dry] [--concurrency N]`.
- **`sandcastle herdr configure --app` works again after `--remove --app` on a machine where the
  Herdr app had loaded the mod.** The remove leaves the app's own `jsconfig.json` and
  `gpui-kit.d.ts` behind, and the reinstall refused that folder as "not the kit's", as doctor
  warned. A stampless folder holding only those files is now treated as the kit's leftover (#987).
- **A stopped run no longer leaves its scratch worktrees behind in silence when git fails on one.**
  The first git removal that failed (a stale `index.lock`, a busy directory) ended the exit's
  clean-up: the later worktrees and their `sandcastle/*` branches were never tried and nothing was
  printed. Each is now tried, and the exit prints one line naming any it left, with
  `sandcastle clean` - also when its `.git` check fails. `sandcastle clean` likewise goes on past
  such a scratch worktree and lists it as left (#988).

## [0.26.0] - 2026-11-14

### Upgrading

- **`sandcastle herdr configure` now has two halves, `--app` and `--tui`.** Where both the Herdr app
  and Herdr TUI are installed, a bare `configure` copies the app mod and no longer links the Herdr TUI
  plugin unless it is already set up from this checkout: add it with `sandcastle herdr configure
  --tui`. Where only one of them is installed, a bare `configure` does what it did. An unknown
  argument is now refused rather than ignored, so a script passing one stops with the usage line.

### Changed

- `sandcastle herdr configure` takes `--app` (the Herdr app mod) and `--tui` (the Herdr TUI plugin),
  with or without `--remove`; a bare `--remove` still takes out both. With both products installed, a
  bare `configure` leaves a Herdr TUI plugin that is not set up here (or is linked from another
  checkout) alone and says how to add it. Doctor's, setup's and `/sandcastle update`'s Herdr lines name
  the half they mean, and the update offers the plugin only from a Herdr TUI tab.

- A run in a herdr-core terminal that the Herdr app shows from another machine now says why it opened
  the terminal status view: the start line, a detached start's message and doctor (an `info` line)
  name that the app pane needs a run started on the app's machine. (#978)

### Fixed

- `sandcastle herdr configure --remove` with Herdr TUI's server stopped no longer deletes the block and
  marker and then crashes with a stack trace on the unlink, leaving the plugin linked: it unlinks first,
  and on Herdr's refusal stops with nothing changed (the app mod included), naming `herdr server` as
  the fix. Every other failed `herdr` call in `configure` is an error message, not a stack trace.
- The Herdr app mod's PLAN card shows each provider on one row, with its windows and the reading's
  age beside the name, where the provider's name sat alone (Claude Code reports the weekly window
  alone) and its windows hung under it; a card that wraps onto a line of its own no longer stretches
  across the pane.
- The closing summary's bullet for a ticket merged partly done with a check-by-hand note no longer
  reads `.;` where the agent's note ended a sentence before the check.

## [0.25.0] - 2026-11-14

### Upgrading

- **Runs now return a schema-validated report by default.** Each pass makes one extra
  `StructuredOutput` call, at the cost #821 measured. Nothing to check; `REPORT_SCHEMA=0` in the
  environment restores the old tag-only behaviour for one release (there is no config key). (#823)
- **Herdr app users: run `sandcastle herdr configure --yes` once** to copy the kit's app mod into
  the app's mods directory. It is copied, not linked (the app does not reload a linked mod), so run
  it again whenever `sandcastle doctor` warns that the copy is stale. (#958)

### Added

- The Herdr app mod's closing-report window has **Go to the run**, which brings forward the space,
  tab and pane of the terminal that ran `sandcastle run`, while that terminal still runs.
  `core-view.json` records the caller, run.json the run's `instance` that ties the two, and
  `status --json --frame`'s `run` names the caller as `caller`.
- `sandcastle status --json --frame` prints `{ table, frame }`: the ticket table plus the castle,
  title, lanes and legend the terminal view draws, as text segments with palette tone names, so
  another view (such as the Herdr app mod) shows the same words and colours. (#955)
- `sandcastle status --json --no-queue` reads without the tracker call: it skips
  `sandcastle queue`, so a reading takes well under a second rather than about three. Rows only
  the queue makes or decides are left out, and the table says `queueRead: false`. (#956)
- A Herdr app mod, `herdr-app/`: everything the terminal status view shows - the castle, title,
  lanes, table, counts and notes - drawn in the app's own type and theme from
  `sandcastle status --json --frame`, with gauges as bars, states as badges and the figures aligned;
  in a narrow pane the lanes wrap under the title and the table's columns give way as the
  terminal's do. It refreshes when the run record changes and every 15 s. A ticket's number opens its GitHub issue.
  `sandcastle herdr configure` installs it (below). The frame's JSON now also carries
  `queueNote`, the line the terminal draws when the queue is being read or cannot be. (#957)
- The Herdr app mod has a status line pinned across its top: the run's state and counts in the Herdr
  TUI tab bar's words, with Pause and Resume buttons (`sandcastle pause` and `resume`) and a Pop out
  button that shows the same line in a small floating window. When a run it watched ends, it opens
  the closing summary (`sandcastle report`) as rendered markdown in a floating window, with a Report
  button to open it again. The run's status terminal now says in its message which ticket needs you
  and why, and how the run finished, so the app's own notifications carry it.
  `sandcastle status --json --frame` now also prints `run`: the run's state, its start and end, its
  counts and the Herdr TUI tab bar's line for it. (#961)
- The Herdr app mod's rows act: a click on a working sandbox's row peeks at its sandbox terminal, a
  click on any other row opens the ticket's card (its passes, each opening its log in a read-only
  pane), and a right-click opens a menu with the card, the newest log, the sandbox peeked at or in a
  floating window, the tracker link and the log folder. `sandcastle herdr card --json` prints the
  card's facts for it, and `sandcastle status --json` rows carry their sandbox `terminal`. (#960)
- `sandcastle herdr configure` copies the kit's Herdr app mod into the app's mods directory when
  `herdr-app` is installed, with or without Herdr TUI; `--remove` takes the copy out, and
  `sandcastle doctor` warns when the copy is stale. (#958)

### Changed

- In the Herdr app with the kit's app mod installed and current, a run opens the mod pane beside
  you in place of the terminal status view, and says `Status view: app pane <pane> (terminal <id>)`.
  The status terminal still runs, with no pane, listed under your agent. Outside the app, or when
  the mod is missing, stale or fails to open, the run opens the terminal view as before;
  `sandcastle status` still opens it by hand anywhere. (#959)
- Claude passes and the Codex cross-review now return a schema-validated report by default, read
  in place of the tags in the agent's prose; a pass whose report is missing, cut off or refused is
  still read from its tags. `REPORT_SCHEMA=0` restores the previous behaviour for one release.
  (#823)
- At autonomy `2`, `3` or `drain`, a re-run turn whose re-runs leave slots free now fills them with
  tickets queued during the run, and its start line names the re-runs and the top-up separately.
  The drain's stop rules still judge the re-runs alone, and a top-up does not use up level 2's or
  3's one follow-on turn. (#936)
- Later turns of a multi-turn run print a start line (versions, CPU and memory limits, keep-awake,
  the base-branch notice, status view, preflight, pauses, Lean) only when it differs from an
  earlier turn's, then say how many they left out. The API-credits line still prints every turn.
  (#946)

### Fixed

- A project checked out under `/tmp/claude-<uid>/` (where a Claude Code session's scratchpad puts
  a fresh clone) no longer crashes every Claude pass with "Temp directory /tmp/claude-<uid> is owned
  by uid 0": the kit now sets `CLAUDE_CODE_TMPDIR` to a directory under the agent's home in every
  sandbox. This was the crash #842 saw on an API-key dry run; the credential played no part. (#953)
- The Herdr app mod's closing report shows ticket titles and agents' notes as plain text, so a
  markdown link or image in one is no longer live and `_` in a path no longer turns to emphasis.
  Each run's end opens that run's report in a window of its own, where a window left open from an
  earlier run could show the earlier report, and a second run in the same pane opened none; the
  window's title names the run's start. A long needs-you note or ticket-file id in the status
  terminal's message is cut so the merged count and `(+N more)` stay. (#969)
- A run's end notification in the Herdr app names the last turn's merged tickets the closing summary
  asks you to check by hand (`run finished: 1/1 · check #964 by hand`), where it read as if nothing
  was left for you; the names are cut to fit, so the count and `by hand` stay.

## [0.24.0] - 2026-11-13

### Added

- `sandcastle report --run <pid|startedAt>` prints the closing summary of a recorded run that was
  stopped, crashed or replaced before it printed one, built from `history.jsonl` or run.json with
  the git state and blockers as they are now. (#922)
- The end line of a `drain` run now gives the whole run: its start and end times, its span, the
  tickets landed (as #refs, the first 20 and a count of the rest) and the tokens summed over every
  turn. A run recorded before this prints the short line as before. (#942)

### Fixed

- With `CROSS_REVIEW=1`, sandboxes now get a copy of the Codex login with the refresh token
  blanked, so a sandbox can no longer refresh and rotate it and leave the host's login failing
  with "refresh token was already used". If the copy cannot be written, the sandbox does not open
  and the partial files are removed, rather than the host's refresh token reaching it. (#920)
- A run refused by its preflight now keeps the cause in the run record (`preflightFailure`), and
  the closing summary's headline shows it instead of pointing at the run's output. (#921)
- Codex cross-review skips end at the window's reset, and stay recorded when a retry reuses an
  earlier review. (#923)
- The status view's MACHINE lane no longer shows a sandbox waiting for a gates slot as a count
  over the limit (`4/3`): the sandboxes gauge counts the slots against the limit and adds
  `+N for gates` for the sandboxes outside it. (#924)
- A worktree tool (Claude Code's worktree setup) rewriting a relative `core.hooksPath` to its
  absolute form no longer stops a run or leaves sandbox commits without hooks: every sandbox is
  given the tracked relative path through its git environment, and the guard takes that exact
  rewrite with one line. (#925)
- A change to the shared `.git` made on the host between a red gate and its repair pass is now
  caught before the pass starts, so the run stops with the guard's message instead of spending a
  repair pass on a red the change caused. (#926)
- A follow-up the closing summary lists to file by hand (after a stop, a failed filing or a `.git`
  stop) now shows its full title and an `evidence:` line under its bullet, so nobody has to search
  the agent logs for the `<followup>` tag; run.json keeps the evidence whole. (#927)
- A run stopped with Ctrl-C or `sandcastle stop` during its base gates or a verify now removes its
  own throwaway worktree and `sandcastle/*` branch on exit, instead of leaving them for
  `sandcastle clean`. They are kept when the run stopped on the guard, or when its `.git` check
  fails at that moment. (#928)
- A run's start on a large queue no longer re-reads every in-flight ticket's files at each admit,
  so the `schedule` step is linear in the tickets (39 tickets: about 80 git commands instead of
  1,600). (#929)
- A slow or failing GitHub read during a run (a ticket's withdrawal check, the outsider-edit
  check, the reopen check, the blocker reads) is now tried three times when GitHub times out or
  answers with a 5xx, so one slow minute no longer costs a ticket its landing or its start. (#932)
- A `not landed` or `conflict` ticket that a later autonomy turn will re-run by itself no longer
  reads as needing you while the run goes. The status view, the Herdr app's run record and the
  Herdr tab bar show `later` ("retried next turn") until the run's last turn or its end (#933);
  its slot terminal is not marked blocked, and the Herdr sidebar and run agent do not count it
  (#934); and the Claude Code mod raises no needs-you notice, pinned line or band count for it
  (#935).
- A Claude plan reading that carries only one window (Claude Code 2.1.322 writes the weekly one
  alone) is now kept, merged with the last event that had the other window. The usage pause, the
  closing summary, the Herdr token and the status view's plan lane work again. (#937)
- `pnpmStore`'s note no longer says pnpm is not on the host when `pnpm store path` was only slow:
  an answer that takes more than 20 s is named as that. (#949)
- The estimate counts a run that skipped its verify as 0, instead of the verify time of earlier
  runs that ran one. (#938)
- The typical landing gates are now the median over the landings that ran gates, not counting
  fast-forwards. Recorded landing gates of 0 ms stay in that figure. (#938)
- A follow-on turn now also takes a late ticket that is blocked only by other late tickets, so it
  starts in that turn once its blocker lands. (#939)
- A landing that did not land now says why in the live output, and that a later turn retries it.
  A carried branch's lines now name the turn it came from, and the base-gates skip line reads
  "gated this run". (#940)
- A non-final turn's closing summary no longer counts a ticket the next turn re-runs as "need
  fixing". The Settings line now names the concurrency (`concurrency 2 of 4 asked`). (#941)
- When the keep-awake helper fails at once, the start line now gives its error, and later turns no
  longer start it again. Resuming a run now restores keep-awake. (#943)
- Notes the agents give for a person to check are joined without a stray full stop before each
  semicolon, and a repeat that differs only by its full stop is dropped. (#945)
- The Claude Code mod passes `claude plugin validate --strict` on Claude Code 2.1.323 again: its
  hooks import each other without the `.ts` extension, which strict validation now refuses. (#948)

### Changed

- With `USAGE_PAUSE` set, a Codex usage window at the threshold no longer pauses the run: the
  ticket's cross-review is skipped instead, and the closing summary lists the tickets that landed
  without one. Only Claude's windows pause the run. (#923)
- `sandcastle doctor` now warns, instead of giving a FIX, for a `core.hooksPath` that is the exact
  absolute form of a tracked hooks directory, since sandboxes still run its hooks; an absolute path
  to an untracked directory keeps the FIX. (#925)
- Keep awake under WSL no longer tries the Linux helper. It says that Windows decides when the PC
  sleeps, so the PC must be kept awake in Windows' power settings. (#943)
- The start line now says, before the models and the colon, which setting holds the sandbox cap
  (`SANDCASTLE_MAX_SANDBOXES`, `maxSandboxes` or the default) and points at `sandcastle size`. It
  also says that gate passes run beside the workers on their own slots. (#944)
- When `pnpm test:related` refuses a change that matches too many files, it lists only the first
  20 and gives a count of the rest. (#945)

## [0.23.0] - 2026-11-12

### Upgrading

- **Agents see only trusted accounts' ticket comments, on any GitHub repository.** Comments from
  the repository's owners, members and collaborators and the ticket's author reach the prompts; the
  rest, bots' and integrations' included, are counted in one line. A comment opening with the agent
  marker counts as the agent's own only when the `GH_TOKEN` account wrote it. Queueing an
  outsider's issue trusts its body and that author's later comments, so read it before you label it.
  An outsider's queued ticket that its author edits or comments on after the label is held for you;
  read the change, then `sandcastle requeue <n>` accepts it. (#893)

### Added

- A "Public repositories" note in the safety docs: queued tickets' comments are filtered to
  the repository's owners, members and collaborators and the ticket's author, and queueing an
  outsider's issue trusts its body. (#829)
- `REPORT_SCHEMA=1` now covers the Codex cross-review too: it passes `--output-schema` and reads
  the last message as the report. A refused schema is recorded as `failed: invalid_json_schema`
  and named in the cross-review's log line, never ended silently. (#822)
- `sandcastle status --json` prints the status view's ticket rows from one reading as JSON
  (`{ rows, counts, partly, later }`), for other views of a run such as an app mod. (#909)
- A queued GitHub ticket whose author is not an owner, member or collaborator is held for a person
  when the author edited the body or commented after the queue label was last added;
  `sandcastle requeue <n>` accepts the change. (#893)
- `sandcastle doctor` warns on git 2.31 to 2.37 that conflict resolutions are not checked against
  git's own merge below 2.38. (#839)

### Fixed

- A `core.hooksPath` turned into the absolute form of the project's own hooks directory, as Claude
  Code's worktree setup writes it into the shared `.git/config`, is now named in the guard's stop,
  the start's refusal and doctor's line, with both values and `git config core.hooksPath <the
  relative value>` as the way back. The guard still writes nothing itself, and any other change
  keeps its value hidden.
- The start lines, `file-shares.log`, the docs and the skill no longer say a conflicting ticket is
  sent back only once: it is sent back again when another ticket lands while it resolves. (#930)
- A run stopped by a person (or killed) while its base gates waited for a slot is now summarised as
  stopped, not as "red on main before any agent ran" with a gates log that no gate wrote.
- A run its preflight refused now heads its summary "NOT STARTED: preflight failed" and points at
  the run's last lines for the cause, with no "Against the estimate" line.
- A failed Codex preflight now prints its error once, without the CLI's tracing lines, and a stale
  host login names its fix: `codex logout && codex login`, or a run without `CROSS_REVIEW`.
- The start line no longer says a run "starts at once" when its share of the machine is 0 and no
  slot is free; it says it starts as the other run's tickets finish.
- The start line's `Machine-wide: sandboxes 4/3` now says how many sandboxes are waiting for a gates
  slot outside the limit, so the count no longer reads as a broken limit.
- A stopped run that recorded no kept worktrees no longer lists its own tickets' worktrees as
  "kept by earlier runs".
- A throwaway worktree (the base gates', a verify's) that a stop leaves behind is no longer said to
  be resumed by the next run: `sandcastle clean` removes it.
- The skill reads exit 1 from `sandcastle wait` by the summary's headline (a red base, a stop, a
  refused preflight), keeps `wait`'s output after a stop, closes a run it stopped once, and says
  what a hot file in `queue --lint` asks of the person.
- Agents' prompts now show only ticket comments from the repository's owners, members and
  collaborators and the ticket's author, with a line counting the rest, and a comment opening with
  the agent marker is treated as the agent's own only when the `GH_TOKEN` account wrote it. (#829)
- When a status terminal from an earlier herdr-core run cannot be removed, or vanishes while the
  kit waits for it, the new status view now takes the project's name whenever it is free. If the
  old terminal still holds the name, the view opens unnamed and one line names the old terminal to
  close. (#891)
- A ticket read inside a sandbox that GitHub answered with a 5xx and then served on a retry no
  longer fails the comments view: a failed try's error body is never printed, and the view's two
  reads share the prompt's 120 s instead of each taking 60. (#829)
- The account `GH_TOKEN` belongs to is read within 30 s at a run's start, never left waiting on a
  GitHub that does not answer. (#829)
- A status terminal that vanished while the kit waited for it no longer holds the new view back
  for 5 s. (#892)
- The Markdown ticket-files tracker compares a ticket's `Status:` with the configured `label` and
  `done` words without regard to case, and a ticket file with Windows line endings or a UTF-8 BOM
  keeps its Status, `Blocked by:` and title; a close, hold or requeue leaves both as they were. (#833)
- A malformed `tracker` or `blockers` in `.sandcastle/config.ts` is refused when the config loads,
  naming the key. A misspelt tracker silently used GitHub Issues, and a string `blockers.linear`
  crashed partway through a run. (#834)
- A conflict resolution that could not be checked against git's own merge (git older than 2.38,
  or a git call that failed) is named on the `Merge checks:` line of the run record and the closing
  summary, not in one on-screen line per process. (#839)
- The Claude Code mod's cache refresh treats every autonomy turn of one `sandcastle run` as one
  run, so a new turn no longer restarts the 55-minute clock and the session's cache stays warm. (#841)
- The re-gate after a test-timeout red under high machine load starts from the red gate, not the
  first, so a slow build or e2e gate ahead of the tests is not run again. (#853)
- A later autonomy turn that cannot start (a dirty checkout, the wrong branch, git's leftovers)
  ends the run with the previous turn's exit - 0 on a green merged base - and its cause is in the
  closing summary's Run section. (#860)
- The merge command printed for a held branch carries the kit's merge subject, so the push closes
  the ticket and the kit recognises the hand merge, and Runnable now lists red tickets still
  queued. (#862)
- A deleted comment on a GitHub ticket can no longer hide a maintainer's later comment from a
  carried branch's late-comment check, which now uses comment times, not the comment count. (#894)
- A herdr-core status view name that looked free but was still taken no longer leaves a run with
  no status view: the view opens once more unnamed, with a line naming the old one to close. (#895)
- Agents are told the left-out comments are untrusted and not to fetch them, and a "Blocked by"
  comment from an outsider no longer warns at a run's start or in `sandcastle blockers`. (#896)
- A pass whose agent process exits non-zero keeps the cause: the crashed note carries its first
  error line, and the pass log ends with `! error: ...` and its last 40 lines, credentials
  redacted. (#900)
- The closing summary's "Same failing test" line groups one test named with different path
  prefixes, and "Worth a glance" no longer quotes a reviewer's approving prose. (#910)
- Codex report timings no longer claim a report was cut off when a later prose message replaced
  one that arrived. (#822)
- An outsider's edit to a ticket named on the command line, made during one autonomy turn, is held
  at a later turn too: every turn measures from the run's start, not its own.
- An empty `blockers.files.done` is refused when the config loads, as an empty `tracker.done` is:
  it would count no blocker done and hold every ticket it names for good.

### Changed

- `pnpm test` starts the test files heaviest first, by `test/shard.ts`'s weights, and the
  status-render and bash 3.2 status tests draw a sample of widths and one scenario, so the suite
  ends sooner. (#904, #905, #906)
- **pnpm 12.18.0, `@types/node` 24.19.2 and oxlint 1.92.0** for the kit's own checks.

## [0.22.0] - 2026-11-10

### Upgrading

- **Built on Sandcastle 0.14.0, whose sandboxes cannot write their repo's git config or hooks.**
  `.git/config`, `.git/hooks` and `.git/info` are read-only in a sandbox, so `git config` without
  `--global`, and a hook installer in `setup` or a `prepare` / `postinstall` script it runs
  (`husky`, `pre-commit install`, `lefthook install`, `git lfs install --local`), fails or installs
  nothing there. Install hooks on the host only and drop those steps (`/sandcastle update` checks
  `setup` and those scripts, then compares `sandcastle gates`' `git hooks:` line).
- **`autoCompactWindow` takes effect for the first time.** It never reached an agent before; a
  project that set it gets the window it asked for from this release. Auto memory is now really off
  in sandboxes too.
- **The base is gated once more** at each project's first run or `sandcastle gates`: the green-base
  record now carries the Sandcastle version, so the old record does not count.
- **Sandboxes have no raw sockets.** Every container starts without the `NET_RAW` capability, so a
  setup step or a test that opens a raw socket now fails with `Operation not permitted` (`ping` and
  `traceroute` may, where they cannot fall back to an unprivileged socket). `sandcastle gates`
  shows it. The other capabilities stay: Sandcastle itself needs some, as root, to create a file
  mount's parent directory.
- **Sandboxes get a memory limit once a project is measured.** A project with no `memory` in its
  config and at least 10 recorded gate samples now runs each sandbox at 1.5 x its measured
  anonymous memory (at least 2 GiB), swap included, where before none had a limit; a gate or agent
  pass the kernel kills at it is red with `out of memory` named. `memory: false` in
  `.sandcastle/config.ts` opts out, `memory: "8g"` sets the figure. `sandcastle gates` prints the
  limit (`Sandbox memory: ...`); `/sandcastle update` checks it.
- Update the kit with `pnpm install` after the pull, as always: `sandcastle doctor` now fails
  "kit dependencies installed" when the installed Sandcastle is not the pinned, patched one.

- **A failed `setup` step now stops the run.** It used to be ignored, and the agents worked in a
  half-set-up sandbox. Run `sandcastle gates`: a step that fails shows as a red `setup` gate, with
  the step, its exit status and its last output. Fix it before the next run (`/sandcastle update`
  checks it). A run whose base check is skipped on a green record from before stops starting
  tickets once two tickets' setup has failed the same way.
- **herdr-core 0.1.19.** `sandcastle doctor` now warns on an `hc` older than 0.1.19, the version
  the kit's herdr-core view was checked against: `hc update` (or the Herdr app's update) brings it
  up to date. Terminals opened before the update keep the old behaviour until recreated: a
  `sandcastle run --detach` started in one still ends when it closes.
- **More branches are held for you to merge.** A branch that renames a protected file away, or that
  changes a commit-hook runner's config (above, under Security), is now labelled `ready-for-human`
  instead of landing. Nothing to change; `sandcastle land <n>` merges one once you have read it.

### Added

- **A per-sandbox memory limit (`memory`).** Bytes or `"6g"`, `false` for none; by default 1.5 x
  the project's measured anonymous memory once it has 10 samples. Set with `docker update` after
  the open, for a ticket's sandbox and a gate-only one alike, so one suite that balloons is killed
  inside its own sandbox rather than pushing every sandbox on the VM into its OOM killer. A gate or
  agent pass killed for memory says so instead of a bare exit 137, in the gates log and in the
  ticket's note, and says whose it was: the sandbox's own limit (raise `memory`) or the VM running
  out (run fewer sandboxes).
- **A run says once when the sandboxes' kernel has no PSI** (OrbStack's has none), so empty memory
  pressure figures are not read as calm.

### Security

- **Opening a sandbox no longer follows symlinks a branch committed.** `lean-apply`, which runs on
  the host before each sandbox starts, deleted and wrote through a committed `.claude` or `.mcp.json`
  link (into `~/.claude`, say). It now skips any path that crosses a link, nested ones included, and
  says so. (#827)
- **A protected file renamed away, or one with a non-ASCII name, holds the branch.** The landing's
  listing folded a rename into its new path and quoted non-ASCII names, so a workflow moved out of
  `.github/` landed by itself. The base check's hook re-check lists changes the same way, and a large
  file with a non-ASCII name is now held instead of failing the check. (#828)
- **A commit-hook runner's config holds the branch**: the `lint-staged`, `husky`, `simple-git-hooks`,
  `pre-commit`, `precommit` and `gitHooks` keys of a `package.json`, lefthook's other file names and its
  script directories (`.lefthook/`, `.lefthook-local/`), husky 4's `.huskyrc*` and simple-git-hooks'
  files. Their commands run on your machine at your next commit. (#830, #889)

### Fixed

- **A `Blocked by` line with a serial comma, a repeated `by` or `or` holds on every ref.**
  `Blocked by #1, #2, and #3` read only #1 and #2, so the ticket could start before #3 closed. (#831)
- **`sandcastle gates` and `sandcastle run` on a base branch with no commit say so** in one line naming
  the fix, not with a Node stack trace. (#884)
- **A herdr-core status view left as a bare shell is replaced, not typed into.** herdr-core 0.1.19
  wraps text sent to a terminal that has published a status, so the next run's status command could
  reach the shell as tags. The old terminal is ended and a fresh view opens under the same name, also
  when its shell comes back slowly after Ctrl-C. (#885, #886)
- **The mod type-checks against Claude Code 2.1.322.** (#879)
- **A test of a protected path no longer fails on a machine whose git ignores it globally.** The test
  environment leaves out git's global excludes file, and the live status view's record test no
  longer fails under a loaded full suite. (#883)
- **`sandcastle size` is not set by one outlier.** A figure now needs 10 samples of one project
  before it counts (the 90th percentile of fewer was their highest: one 7.2 GiB pass among seven
  set a pool of one sandbox for every project); a figure short of them falls back to the next, and
  a project that ran one sandbox a run reaches 10 from older runs. Run inside another project,
  `size` shows that project's own figure beside the one that set the pool.
- **Auto memory is really off in sandboxes, and `autoCompactWindow` takes effect.** The agent's
  environment (`CLAUDE_CODE_DISABLE_AUTO_MEMORY`, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`) never reached a
  pass on Sandcastle 0.12.0; on 0.14.0 it is exported before each Claude command. A key the
  personal `.env` sets that the agent's environment also sets is left out of the container's, where
  Sandcastle would refuse every pass.
- **An agent log's last line is the real context size.** `Context window: Nk` (or `Nk / Mk` when
  the model's limit is known) is now the last call's input, the size the pass ended at; the kit no
  longer renames it to `Tokens processed (all turns)`.
- **`sandcastle doctor` checks the kit's patch to Sandcastle is applied.** "kit dependencies
  installed" fails, naming what is wrong, when the installed `@ai-hero/sandcastle` is not the pinned
  version or runs without the kit's patch (installed with `npm`, or pulled with no `pnpm install`).
- **A run started in a background herdr-core terminal opens its status view.** `hc run` starts its
  program with no shell, and `bin/sandcastle` execs node, so the kit itself was the terminal's root and
  the host check, which looked only at its ancestors, said `Not inside Herdr`. When `HC_TERMINAL_ID`
  is set but the check still fails, the run now says which part failed.

### Changed

- **Built on Sandcastle 0.14.0** (from 0.12.0), with the kit's patch remade for it. The CPU limit
  of a ticket's gates and the stop before a sandbox closes address the container by the name
  Sandcastle gives it (then any other container on the same worktree), and every container starts
  without `NET_RAW`.
- **A failed `setup` step is named, never silent.** Each step's exit status is recorded in the
  sandbox and checked once it opens, a `set -e` inside a step included. At the base gates a failure
  is a red `setup` gate, which stops the run; for a ticket it costs the attempt, and the ticket is
  tried once more in the run, then ends as crashed with the step and its last output line in its
  note. The same step failing for two tickets stops the run starting tickets, as a failed prompt
  expansion does, with `sandcastle gates` as the next step.
- **An agent's own error keeps its cause.** A ticket that crashed with `claude-code reported an
  error` (or `codex reported an error`) now carries the cause from the next line in its note, and
  `docs/troubleshooting.md` has a row for it.
- **The base gates warn about commit hooks the sandbox does not run.** When the host has
  `pre-commit` or `commit-msg` hooks and the sandbox finds none - a hook installer such as husky in
  `setup` installs nothing there, as a sandbox cannot write its `.git/config` or `.git/hooks` - the
  base check prints a WARNING with the cause and the fix: install the hooks on the host only, and
  drop the installer from `setup`.
- **Ready for the next Sandcastle releases.** The `--tools` and `--json-schema` flags go right after
  `--output-format stream-json` in Claude's command, so a command without the closing ` -p -` takes
  them too, and a new test reads the installed Sandcastle for what the kit relies on, so a bump
  fails there by name where behaviour moved.
- **The green-base record carries the Sandcastle version.** A base proved green on one version is
  proved again once on the next, since a new Sandcastle may mount, or make read-only, what a setup
  writes.
- **An empty `.git/hooks` counts as no hooks directory** in the `.git` check and the start record,
  so the empty directory a sandbox's start creates in a repository with none no longer reads as
  tampering, and `sandcastle clean` names a leftover sandbox by its worktree.
- **A detached run outlives its herdr-core terminal.** From hc 0.1.19, `sandcastle run --detach`
  started in a herdr-core terminal keeps running when that terminal closes; the docs say so.
- **A status terminal left finished is reopened by name.** On hc 0.1.19 an ordinary exit is final
  in a `--keep` terminal. A status terminal that ends finished when the next run stops its view is
  now removed and opened afresh under the same name, as one found finished already was, rather
  than waited on for 5 s.

## [0.21.0] - 2026-11-10

### Upgrading

- **In the Herdr app, a run's sandboxes now show by default.** A run started in a herdr-core
  terminal starts a terminal per running sandbox even with `herdr.panes: "none"` (the default),
  listed under the run's agent with no pane. Nothing to change; `SANDCASTLE_HERDR_VIEW=0` turns
  them off, and `herdr.panes: "all"` keeps a pane per sandbox as before.

### Added

- **Sandboxes as sub-agents in the Herdr app.** In a herdr-core terminal, each running sandbox
  is a terminal listed under the run's agent in the app's sidebar, named after the project and
  ticket (`shop-12`), with no pane cluttering the tab; a click on it peeks at its log. With
  `herdr.panes: "all"` each still gets a pane in the tab instead.
- **`sandcastle doctor` names the Herdr app outside it.** In a terminal outside the app, with
  herdr-core installed, it says a run started there opens no view, and to start it from one of
  the app's terminals.

### Changed

- **The README is a front page again.** It went from about 2,000 lines to about 300: the pitch,
  the quick start, a short "how it works", a table of the docs, the command list and the section
  for AI agents. The reference moved, unchanged and with the same anchors, into topic files under
  `docs/` (setup, queue, running, commands, configuration, concurrency, safety, Herdr, the Claude
  Code mod, troubleshooting, how a run works). The kit's own messages, templates and skill point
  there.

### Fixed

- **A failed Claude Code download no longer builds an image without it.** The agents image piped
  the installer into bash, so a download that failed ran an empty script and cached a layer with no
  `claude`; it now downloads to a file and checks `claude --version` in the same step.
- **`/sandcastle update` reads a missing update record cleanly.** On a project's first update the
  skill's `cat` of `.sandcastle/.run/kit-updated` exited 1 and read as a failed step.
- **The docs say when a deleted branch's backup copy goes.** The copy of an unmerged branch
  deleted by hand is kept until `sandcastle clean --all`, as the code always did; the safety docs
  and `clean`'s help said the next run or a plain `clean` dropped it.
- **The offline fallback versions are current.** An image built when the release channels cannot
  be reached and nothing is cached installs the Dockerfile's defaults: Claude Code 2.1.285, below
  the 2.1.295 the passes' tool allow-list needs, and Codex 0.160.0. They are now 2.1.311 (today's
  `stable`) and 0.167.0, and a test keeps the Claude Code default at or above that floor. A build
  that reaches the network was never affected: it resolves `stable` itself.
- **The changelog check counts dependencies.** `package.json`, the lockfile, `pnpm-workspace.yaml`
  and `patches/` now need a line under Unreleased, like the code they change.

## [0.20.0] - 2026-11-03

### Upgrading

- **A run started in a herdr-core terminal now opens its status view there**, as a terminal
  split into that tab, where it opened none before (or, with a Herdr TUI tab's variables left in the
  environment, acted on Herdr TUI). Nothing to change in a project; `sandcastle doctor` names the
  host it finds. Where Herdr TUI is installed, setup and `/sandcastle update` now offer its plugin
  from any terminal, not only from a Herdr TUI tab.

### Added

- **herdr-core (`hc`) beside Herdr TUI.** In a herdr-core terminal, under Herdr UI or the official
  Herdr app, the status view opens as a terminal beside yours and reports the run to the sidebar:
  working, blocked while a ticket needs you (the app's own needs-you alert), done or ended early,
  with its progress and title. `herdr.panes: "all"` opens a terminal per sandbox, nested under the
  view, each ending itself once its run is gone, even a run killed outright. The next run reuses
  the status terminal wherever you moved it. A terminal counts as herdr-core only when it is one of the
  command's own ancestors, so stale variables from either host are never followed. Herdr TUI is
  unchanged; its plugin's verbs, typed in a herdr-core terminal, say they are Herdr TUI's. A `--detach` run
  takes its starter's host with it.

### Changed

- **The status view asks git about every branch at once.** Each branch's commits over the base,
  and the lines it adds and removes, come from three git commands for the whole run instead of two
  per branch: a frame of a 20-ticket run starts 19 processes instead of 56, and draws in about half
  the time. A git older than 2.41 (macOS's own `/usr/bin/git` can be) is asked branch by branch, as
  before.

## [0.19.0] - 2026-10-17

### Upgrading

- **The load pause is on by default**: a run on a busy machine may wait up to 30 minutes in all
  before its gates. `LOAD_PAUSE=0` turns it off for one run, `loadPause: false` in
  `.sandcastle/config.ts` for the project.
- **A project's `.sandcastle/.gitignore` gains `config.local.json`**: `/sandcastle update` adds it,
  or doctor prints the command. A clone that cannot commit that file lists
  `.sandcastle/config.local.json` in `.git/info/exclude` instead.
- **A project can add a related-tests line to its `.sandcastle/rules.md`**: the command that runs
  the tests covering changed files, and any repo-wide tests (ratchets, scans of every file) a new
  file can trip. `sandcastle init` now asks for it; an existing project adds it by hand.

### Added

- **A run holds its gate passes while the machine is busy** (`LOAD_PAUSE`, `loadPause`): before a
  gate pass takes its gates slot, it waits while the machine's CPU pressure (`some avg60`) is at or
  over 60%, until it has been under that for 2 minutes, and for at most 30 minutes per run.
- **Each gate pass records the machine's CPU pressure beside its memory pressure**, and the closing
  summary says when it was high: other work on the machine, not the branch, slowed the gates.
- **A clone can keep its own run settings in `.sandcastle/config.local.json`**, gitignored:
  autonomy, concurrency, cpus, herdr, usagePause, keepWarm, autoCompactWindow, implement, review
  and repair, merged over `config.ts` and under the environment. Doctor and the run's start lines
  name the keys it set, and the status view's SETTINGS lane marks such a value with a grey `local`.
- **A gate can carry a `rerun` command** naming `{tests}` or `{files}`, which its in-slot re-run
  runs instead of the whole command, so a deterministic red no longer costs the full suite twice.
  The repair still gets the first full run's output.
- **`sandcastle lean` lists the tracked `.claude/rules` files with no `paths:` frontmatter**, which
  load into every agent pass, with their token estimates and the advice to scope them; a run's
  `Lean:` line gives their count and tokens.
- **`sandcastle init` asks for the project's related tests**, a fourth question for
  `.sandcastle/rules.md`: the command that runs the tests covering changed files, and the repo-wide
  tests a new file can trip.
- **A run whose start took 10 s or more says where the time went**: `Start took N s: ...` after its
  `Status view:` line, naming its slowest steps.
- **`REPORT_SCHEMA=1` has Claude passes return a schema-validated report**, preferred over the
  tags, and records per pass in `timings.jsonl` whether it came. It is opt-in while it is measured.

### Changed

- **A ticket gate red only on test timeouts while the machine's CPU pressure was high gets one more
  gate run, not a repair pass**, and a red end-of-run verify judged likely load no longer stops a
  drain: the next turn re-gates the base first.
- **A ticket whose branch is behind the base has the base's tip merged in just before its gates**,
  so a landing with no other landing in between fast-forwards on those results and skips the
  landing gate. With `land: "merge"` a landed ticket gains an in-branch "Merge main into
  agent/issue-N" commit.
- **The implement prompt tells agents how to find the tests that cover their change** (`git grep
  -l` the changed names over the test directories, and run every file listed), that a project's
  "run the full suite before you commit" rule is the gates' job inside a sandbox, and that a step
  only a person can do is an `<unmet who="person">` line even when the ticket says so.
- **A conflict resolution runs only the tests covering the lines it resolved**, a handful at
  most: the resolve prompt said the tests covering the conflicted files, which for a central module
  is most of the suite, run again by the gates minutes later.

### Fixed

- **The sandbox open's `git worktree prune` runs inside the run's host-git mutex**, and another
  ticket's open no longer deletes an unlisted directory under `.sandcastle/worktrees/`.
- **The closing summary's `Likely flaky` line lists each test once**, with the tickets it hit,
  from the gate run's failing test ids rather than the repair agent's wording. A test name with
  `;` is no longer split, and a red verify whose failing tests all flaked earlier in the run says so.
- **A reviewer who filled "the one gap" the implementer named is no longer flagged** under `Worth a
  glance` as naming a gap.

## [0.18.0] - 2026-10-16

### Upgrading

- **Runs at autonomy 2, 3 and `drain` now spend a turn on tickets queued while they were live**;
  levels 0 and 1 keep the old behaviour.

### Changed

- **A ticket whose sandbox only waits for a free gates slot no longer counts against
  `maxSandboxes`**, so another ticket's implement or review pass can run meanwhile. The waiting
  container stays visible in the pool count, up to `maxGates` per run, and the ticket takes a
  counted slot again before a repair pass.
- **A ticket takes the pool's last free sandbox slot when no live run has a landing near** (a
  ticket in its gates, or a branch queued or landing), instead of leaving it idle for a landing that
  may be far off. Each run publishes that in its pool registration; a run from an older kit counts
  as having a landing near.
- **Runs at autonomy 2, 3 and `drain` spend one more turn on unblocked tickets queued while they
  were live**, instead of leaving them for a second `sandcastle run`. At 2 and 3 that is one
  follow-on turn per run; at `drain` they may repeat within the 20-turn cap.
- **`sandcastle init` lists every project config key** in the `.sandcastle/config.ts` it writes,
  commented out at its default or with an example: `cpus`, `usagePause`, `herdr`,
  `autoCompactWindow`, `mounts`, `protectedPaths`, `changelog` and `implement` were missing, so a
  new project could not see they existed. An existing project's config is unchanged; the README's
  Configuration table lists the same keys.

### Fixed

- **A landing's gates no longer wait behind a ticket gate of the same run**: the run holds one
  gates claim from the moment a green branch is queued to land, not only once the landing holds its
  sandbox slot.
- **A run at 2 or more sandboxes no longer prices its landing gates at 0** from runs recorded at
  concurrency 1, in the start-of-run estimate and the status view's projected end; with no other
  history each landing after the first is priced as one ticket's gate time.
- **The closing summary tells a red gate run again from one after a repair pass or a requeue**,
  names the landings' share of the gates-slot wait, and lists files changed beyond their Touches
  line under their own lead-in before the push note.
- **A ticket held because a blocker read timed out is read again after each later landing** of
  the run (also when its native blocker links could not be read), so it can start in the same run
  instead of waiting for the next one.
- **A red verify whose only failures are `claude plugin test`'s own timeouts reads as likely
  load**, not as a sandbox that differs: the check knew vitest's, jest's and node:test's wording,
  not `Error: timed out after 20000 ms`, so the closing summary sent the operator to the sandbox's
  git identity.
- **The verify log keeps the first red beside the re-run's**: a red verify's re-run replaced the
  log, so the failure it was re-run for could not be compared with the second.
- **A project's first run names its largest measured cause** when one took a fifth of its time or
  more (a gates-slot wait, say), as a run with an estimate does; with no estimate the line was
  never printed.
- **A red landing's gates are no longer counted as a landing** in the typical landing time the
  estimate and the status view read.
- **A follow-on turn past level 2 or 3's turn cap reads `turn 3`**, not `turn 3/2` in the status
  view and `autonomy 2 (turn 3 of 2)` in the closing summary.
- **The Claude Code mod's keep-warm tests have a minute each**: the longest takes about 17 s on a
  quiet machine, so their 20 s failed every gate of a run on a busy host.
- **The run's `Lean warning` and `sandcastle lean` no longer count CODEOWNERS or the project's own
  `.sandcastle/` files** as readers of a hidden path: a hidden `.mcp.json` that only CODEOWNERS
  named printed the warning at every run's start. The run's warning now names the files that
  mention each hidden item, as `sandcastle lean` does.
- **Agents are told to post a ticket comment with `--body-file`** wherever they are asked for
  one, not only in the repair prompt: an inline `--body` whose words matched a project's
  `permissions.ask` rule was refused in the sandbox.
- **A reviewer's "One gap, now covered" is no longer flagged** under "Worth a glance".
- **The run's start line says `N while gates run`** for the raised CPU limit, not `N for landing
  and base gates`: a ticket's own gates get it too.
- **`.sandcastle/logs/forks.json` no longer keeps an entry for every landing and base-gate
  sandbox**: their scratch branches' fork points were recorded and never dropped.
- **Agents are told to give a long command the sandbox's 15-minute Bash timeout**, not 10 minutes:
  the explicit `timeout: 600000` the prompts advised capped a suite below the sandbox's own default,
  so a full suite that ran over 10 minutes under load was moved to the background and its result lost.

## [0.17.0] - 2026-10-13

### Added

- **The idle mark and `sandcastle doctor` name a newer kit release** tagged on the kit's remote
  (`0.17.0 out - /sandcastle update`), read with `git ls-remote --tags`, cached for six hours and
  switched off with `"updateCheck": false` in the personal settings. `/sandcastle-mark dismiss`
  quiets the hint until a newer release is tagged; `show` brings it back. (#787, #788)
- **The merge comment lists what a review changed**: each review commit's short hash and subject
  (the subject alone for a project that lands by squash, whose branch is gone after landing), so
  a reader can see the branch changed after the implementer's record. (#766)
- **`/sandcastle queue` and `/sandcastle audit` give each new or changed ready ticket a cold read**
  by a fresh subagent with no triage notes before it is queued; where two reasonable readings would
  differ, you are asked to decide, and each read is recorded in the triage file. (#771)
- **The Claude Code mod's idle mark shows the kit version** (`sandcastle 0.16.0`, or `0.16.0+3` for
  a clone past its release tag), and `update needed` when the project has Upgrading notes it has
  not had or no usable update record; a current project's mark says nothing more.
  `sandcastle --version --json` gives the facts, and a bare `/sandcastle-mark` reports them in
  full. (#786, #787)

### Changed

- **Agents' comments on a GitHub ticket open with "Sandcastle agent:"**, so the kit never takes
  one for a person's. (#792)
- **A full review sees the implementer's whole final message**, cut at about 4,000 characters,
  not only its last paragraph, so a caveat in a mid-message list reaches the reviewer. (#746)
- **A ticket's gates run at the gate share of the CPUs** while they hold a gates slot, not the
  smaller ticket share its sandbox was created with, and the limit is set back afterwards. (#760)
- **Implementers and reviewers are told that a loop over most test files, one at a time, is the
  full suite run serially**: one review spent 33 minutes so, slowing the gates beside it.
- **A reviewer no longer runs the full suite after its last commit**: it runs the typecheck and the
  tests covering what it changed, and leaves the rest to the ticket gates that start as it exits.
  (#761)
- **The audit says when a lens stopped at its cap** ("cap reached - coverage incomplete"), and
  marks a bug finding ready only when its evidence names a reachable trigger, an observable failure
  and a checked guard or caller. (#772)
- **The closing summary's per-ticket time is labelled**, for example
  `work 19m + 8m waiting, landing 12m`. (#777)
- **The closing summary names the largest causes of a run's time whenever one took a fifth of it or
  more**, not only for a run over twice its estimate; a run bound by its gates slot is pointed at
  `sandcastle size`.
- **The Claude Code mod's cache row sits beside the run's name** above the prompt and reads
  `cache refresh in 55m` (`· last 158k` after a refresh: what it read), not flush under the castle - on a narrow screen, on a row of its
  own lined up with the text - and the band and the idle mark stand one column in from the screen's
  edge.
- **A prompt's ticket reads ride out a minute of GitHub trouble**: the kit's patch of
  `@ai-hero/sandcastle` gives a prompt's shell expression 120 s instead of 30 s, and the retries of
  a GitHub 5xx wait 15 s and 45 s. (#782)

### Fixed

- **A GitHub 5xx while a prompt is expanded counts as one failure whatever its status**, so a 502
  then a 504 stop the run like any matching pair; the stop line and the closing summary name the
  status and githubstatus.com, not `doctor --verify`, and list the stopped tickets. (#783)
- **A person's comment posted while a ticket's gates or a repair run is no longer counted as
  reviewed**: only the full review records the comments it read, so a carried branch goes back to
  the full review before it lands. (#792)
- **The full review of a carried branch with a late comment and a conflicted merge is shown the
  files the resolver changed beyond the conflict**, as the Codex cross-review is. (#793)
- **A base or verify gate's priority wait no longer ends a landing's claim on the gates slot**:
  each landing's claim is its own. (#794)
- **A slow GitHub no longer freezes a run** while it checks blockers (at the start too), checks
  whether a merged ticket was reopened, or lists open tickets before filing a follow-up: each read
  gives up after 30 seconds, and a ticket whose blocker links cannot be read waits. The start's
  checks of comment-only blockers and blocker lines read with the same limit. (#795, #798)
- **The idle mark's newer-release read works with a `GIT_SSH` program that is not ssh** (plink, a
  wrapper): it no longer adds `-o BatchMode=yes`, which such a program refused, so the release was
  never named.
- **A mark left by an older mod in a session that reloads the mod** is drawn in plain sand instead of
  breaking the band.
- **"Worth a glance" no longer quotes a gap the reviewer says it fixed** in its opening sentence.
- **A conflicted ticket's resolve is no longer lost to a fresh ticket**: one free worker waits for
  the resolve to be released, while the others take the queue's next tickets, and the resolve waits
  only for tickets past their review that share its files - not for one that has gone back to a
  repair. Its recorded wait runs from its requeue to its start. (#748)
- **A landing that will gate the merged tree claims the gates slot as soon as it holds its
  sandbox**, so a ticket gate asked during its merge no longer holds up the landing for a whole gate
  run. (#749)
- **Tracker reads during a run no longer stop the whole run while GitHub is slow**, and give up after
  30 seconds instead of hanging. (#750)
- **A carried branch gets the full review when a person has commented since its last review**;
  before, a clean merge landed it unread. (#759)
- **An agent's follow-up that names the same file and symptom as an open ticket awaiting triage** is
  a comment on that ticket, not a duplicate. (#762)
- **The "Worth a glance" line quotes what a reviewer's lead-in leads into**, no longer reads
  "filled two gaps", a time between events or the word for the kit's own gap tests as a gap, and
  marks sentences quoted from different places with an ellipsis. (#763)
- **The start estimate prices a carried branch that gets a full review as a fresh ticket**, and its
  timings lines say `unreviewed: true` in place of `carried: true`. (#764)
- **The heartbeat line** lists a green ticket waiting to land as `queued to land: #N 4m`, names a
  landing's step from its start, and says why a sandbox slot is slow to come (this run's share
  beside another run, or the slot kept for a landing). (#765)
- **Tokens are no longer dropped**: an agent pass that throws, a review that falls back, a failed
  cross-review and a pass run again after a usage-limit pause keep what they spent in the ticket's,
  the run's and the closing summary's totals, marked incomplete where the figure is partial. (#769,
  #789)
- **`.sandcastle/logs/heads.json` and `file-shares.log` no longer grow without end**: an archived
  entry for a ticket whose branch is gone and older than 14 days is dropped. (#776)
- **A gate's stdout cut by one very long line is no longer trusted as whole**, so flake detection
  never judges from an incomplete test list. (#778)
- **A GitHub 5xx or timeout while a prompt reads its ticket is retried**, and a review whose prompt
  could not be expanded is no longer re-run on the implementer's model. (#782)
- **A merge conflict the stop kept from a retry** says it would have been retried and names only its
  own tickets and files. (#784)
- **A release of a held ticket says only the tickets new to each shared file** (`#N joins #a`),
  not the whole growing list again; the drain's end says its cause once; and a landing's flake line
  names the ticket, not its branch.
- **The gate CPU raise reads the container id from the kernel's own file**, so an agent's own
  `hostname` on the sandbox's PATH cannot point the host's `docker update` at another container.

## [0.16.0] - 2026-10-13

### Added

- **A repair agent can say a red gate is outside its branch**: it ends with
  `<verdict>outside-branch</verdict>` and a `Flaky:` line, and the run gates once more instead of
  spending another repair pass; the tests it names are kept on the ticket's run record. (#739)
- **The start estimate is kept on the run record** as an `estimate` field (time and tokens, middle
  and high, and the slots and tickets it priced), so `history.jsonl` sets it beside what the run
  took. (#740)
- **The closing summary flags a pass whose largest turn held more than 150,000 tokens of
  context**, naming the pass and the peak; each pass's peak is recorded as `peakContext` on its
  timings line and the ticket's run record. (#741)
- **The closing summary says why a run overran its estimate**: it sets the run's time and tokens
  beside the start estimate when they are more than twice off, names the largest causes it can
  measure (time shared with another run, waits for sandbox and gates slots, re-runs and repairs),
  and lists once each test that went red and then green, or that a repair judged flaky, with the
  tickets it hit. (#733)
- **`autoCompactWindow` in `.sandcastle/config.ts`** (a token count from 100,000 to 1,000,000) sets
  when Claude agents in a sandbox compact their context, passed as
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW`; unset, Claude Code's own default applies. (#742)
- **`sandcastle queue --lint` suggests splitting each ticket the estimate sizes as large** (6 or more
  `Touches:` paths, or a body of 2,500 characters or more), naming its paths and body length. (#743)
- **The closing summary counts time a run spent paused** - a `sandcastle pause`, or a wait for the
  plan's usage window - among the causes of a run that took far longer than its estimate; the run
  record keeps it as `pausedMs`. (#757)

### Changed

- **The start estimate sizes each ticket by its `Touches:` path count and body length** (small,
  medium or large), prices it from the window's tickets of that size and names the signal in its
  line; a ticket with no `Touches:` line is sized by its body alone. A model with fewer than five
  tickets in the window is priced from its older runs, and the estimate says so. (#732)
- **A full review is told to read a large diff a few files at a time**: a tool result over about
  30 KB comes back to the agent as a 2 KB preview, and five of seven reviews in one run spent their
  first call that way.
- **A red landing gate is run once more, from the red gate on, before the ticket is requeued**, as
  ticket gates already were. (#731)

### Fixed

- **An idle repair pass no longer earns the extra pass for a new failure**: with `repair: 1`, a pass
  that commits nothing followed by a flake on another test ends the ticket red instead of running
  a second pass. (#736)
- **Beside another run, the pool keeps one sandbox slot for landing, any run's, instead of one per
  run**: the shares split the rest, so two runs of share 2 on 4 slots no longer leave half the pool
  idle, and the start line and estimate count the whole share as the tickets'. (#729, #754)
- **A requeue after a red landing gate no longer blames landed tickets for failures the branch's own
  gates had already shown** in the same run; the line says the failure was seen on the branch
  before. (#731) A requeued ticket's gate runs, on a tree the base was merged into, are not counted
  as the branch's own.
- **The one re-run of a red ticket gate runs inside the gates slot of the run that went red**, so it
  no longer queues behind other runs for minutes (#737), and so does the third run of a gate that
  went red on different tests (#751); a file the red run's gates rewrote is still reported after it.
- **A failing test seen only in the clipped middle of a long red output is no longer recorded as
  flaky** or taken for a different failure: the gate's whole output is read for failing tests, and a
  sandbox returns up to 8 MiB of each stream instead of 64 KiB. (#752)
- **A ticket requeued after its landing gate went red twice goes straight to repair** from that
  output, instead of running the gate a third time first. (#755)
- **A landing gate that goes red and then green lists the test under "Likely flaky"** in the closing
  summary, and its re-run counts as a gate re-run, no longer inflating the estimate's typical
  landing-gates time. (#756)
- **The closing summary's `Against the estimate:` line gives a ratio for tokens, and for a run
  under its estimate**, not only for a run over it on time.
- **A test a ticket's repair fixed and a landed ticket then broke again names the ticket that broke
  it**, instead of reading as "seen on the branch before". (#758)
- **A ticket gate whose re-run goes red on different tests from the first red is treated as a
  flake** and run a third time before any repair pass; red on the third run goes to repair with
  the failing tests of all three runs named, and tests that went red then green are kept on the
  ticket's run record as `flaked`. (#738) Only the same gate counts: a re-run that passed the red
  gate and went red on a later one goes to repair as before.
- **The run's output says which ticket crashed** (`#N CRASHED ...`, with its tokens), and a ticket
  that ends in a merge conflict says with whom and in which files on its live line.
- **The line for a conflicted ticket's resolve no longer claims nothing that shares its files is
  left to land**: it says the tickets it waited for have landed or left the run.
- **Three status-view tests that went red under load are steadied**: they waited for the first
  frame, which can come before the view has read git or the run record. (#744, #753) So is a pool
  test whose other run, registered "a second earlier", fell after this run's on a loaded machine.
  (#768)

## [0.15.0] - 2026-10-12

### Added

- **The status view's table shows a DIFF column** (lines added and removed on the ticket's branch)
  in place of COMMITS, the share of input served from cache in TOKENS (`2.5M 94% 27k`, amber below
  70%), and roughly what a step usually has left beside its time (`6m ~4m`).

### Changed

- **The status view is drawn by TypeScript everywhere**, and `status.sh` only starts it. Its new
  layout puts the RUN, MACHINE and MODELS lanes beside the logo and fits its columns to every
  width; it redraws at once on every tick and resize without waiting for Docker, git or the
  queue, shows `queue: loading…` until the queue answers, and keeps each source's last reading if a
  refresh fails. **`jq` is no longer a prerequisite**, and `sandcastle doctor` no longer checks for it.
- **The website's demo draws with the status view's own renderer**, so it shows the current layout
  and stays in step with the view (`pnpm site:renderer` copies the renderer to the site); the
  README's `status.gif` is re-recorded from it.
- **Beside another live run, the start estimate says it prices this run's share at the start**
  ("at this run's share now, N at a time; shorter as <project> finishes"), instead of reading as
  the load the whole run keeps.
- **A run's start, estimate and wait lines say only what applies**: the note on the slot kept for
  landing mentions other runs only when one is live, the estimate names the one bound that sets its
  time, and "waiting for a machine-wide sandboxes slot" is printed again only when its reason
  changes or 15 minutes have passed, not once per wait.
- **Agent prompts waste fewer turns and words.** Implementers read long files in parts instead of
  whole again; a pass that only resolves a merge no longer reports criteria it never re-examined;
  reviewers run the full suite once, after their last code commit; a repair that commits nothing
  skips the full-suite rerun, ends with `<promise>COMPLETE</promise>`, and is told how to post its
  ticket comment; every pass keeps its final message to about 20 lines; and the shell notes warn
  that long `grep` repeats fail as too complex.

### Fixed

- **A carried branch cut from a base commit that a later reset or flattening rebase removed** is
  now rebuilt on the new base tip instead of landing the lost commits back as its own work, even
  when it never merged the base. The kit records the base tip each agent branch is cut from in
  `.sandcastle/logs/forks.json`; branches made earlier keep the merge-commit detection.
- **The status view no longer flags every cold gates run as "3x over"** when a phase has fast and
  slow kinds of run: a step's usual time is now the 75th percentile of its recent runs, not the
  median. The README also suggests mounting a build cache so warm and cold gates runs converge.
- **A branch cut again from the base's tip is no longer reported as left on the old tree** when its
  fork record cannot be written.
- **The status view no longer passes escape sequences or control characters** from agent logs,
  the run record or the tracker to the terminal, where an agent's output could set the clipboard or
  the window title, or clear the screen.
- **The status view asks the tracker for the queue once a minute**, or when a run starts or ends,
  not on nearly every refresh while a run rewrites its record.
- The status view: a live view whose terminal is gone ends instead of collecting forever;
  `sandcastle status 0` on a narrow terminal cuts each line to the pane instead of wrapping it; a
  run record with no start time no longer shows "started 01 Jan"; a refresh that is given up kills
  a command that ignores TERM; its rules have no near-miss joints such as `┴─┬`; the legend's time
  note is whole at 80 columns; with no run recorded yet it still warns in red when the next run
  will spend API credits; and in the Herdr popup a `q` typed straight after an arrow key closes it.
- **The status view's tests start their terminal sessions on macOS**: BSD `script` refuses the
  socket that macOS builds a FIFO on, so every one of them failed there after a 30 s wait.
- Tests that went red under load and drove repairs that could change nothing are steadied: the
  popup arrow-key test, the lifecycle timing bounds, the keep-warm mod tests and the wrapper test
  that matched `jq` inside a random temp-dir name.

### Upgrading

- **Close and reopen any status view or Herdr popup that was open while you updated**: an open
  view keeps the old code until it is reopened.
- **`jq` is no longer needed by the kit** on the host; it stays in the sandbox image, where the
  git guard uses it.

## [0.14.0] - 2026-10-10

### Added

- **The Claude Code mod keeps the run's session prompt cache warm** while a run that session
  started is live: after 55 minutes of silence it sends a tool-less refresh at about a tenth of the
  input price, so the turn that closes the run does not re-read the whole conversation uncached. A
  5-minute cache (overage, or a refresh that found the cache lapsed) is left alone. Without the mod,
  the skill schedules a 55-minute one-line status tick where the harness can. The **`keepWarm`**
  setting turns both off (`keepWarm: false` in `.sandcastle/config.ts`, `"keepWarm": false` in the
  personal `config.json`); the run record's settings carry it, and doctor flags a value that is not
  true or false.
- **`pnpm test:related <files...>`** runs the test files that mention a changed file's path,
  basename (with its extension) or exported names, through the same hermetic runner as `test:file`.
- **`lean.keep` takes `tool:<Name>`** to give sandbox passes another of Claude Code's built-in tools,
  checked against the known names and the managed deny list.
- **Doctor and `sandcastle lean` warn of a project Claude Code older than 2.1.295**, whose tool
  allow-list misses tools that register after launch.

### Changed

- **Sandbox passes load only the built-in tools they use** (Bash, Read, Edit, Write and TaskStop,
  plus Skill and ToolSearch when `lean.keep` keeps skills, commands or MCP servers) and run with
  auto memory off, about halving the fixed prompt prefix. `sandcastle lean` lists each pass's tools,
  and `lean --measure` probes with the same tools and environment as a pass.
- **A conflict resolution may change a file git merged cleanly when it says why**: a `<stray>` line
  naming the file sends it to the narrow review (shown the reason) and the gates instead of holding
  it for a person. A changed file the resolver did not name still holds the ticket.
- **`verify-gates.log` streams like a ticket's gates log**: each gate's full output, per-gate times
  and the gates-slot wait, kept when green too. Gates logs have ANSI sequences stripped.
- **A project `name` of `base` or `agents`** (any case), which would give its image the kit's own
  repository, is refused when the config loads, with the fix named; `sandcastle init` in such a
  directory writes `base-project` or `agents-project`.
- **run-output.log is shorter**: the "tickets that share files" block once, then only what a
  release adds, and one `tail -f` line per ticket instead of one per agent pass.
- **`/sandcastle update` updates projects that need an image rebuild one at a time**: builds are
  serialised machine-wide, and parallel updates pushed container starts past the 120 s limit.

### Fixed

- **A verify whose sandbox would not open no longer ends the run without its summary.** A worktree
  or container start that timed out at the end-of-run verify escaped as an uncaught error with a
  stack trace; the summary now prints and says the merged base is not re-gated and not to push until
  `sandcastle gates` is green, and the run exits 1. (#716)
- **Opening a sandbox no longer refreshes a reused worktree from origin.** Sandcastle ran
  `git fetch origin <branch>` on the host for each kept worktree; over an SSH remote whose agent was
  locked it hung past Sandcastle's 30 s worktree timeout and failed the landing or ticket. The kit now
  patches that refresh out (`patches/@ai-hero__sandcastle@0.12.0.patch`). (#711)
- **Sandbox opens and their clean-up run under landing's host-git lock**, so two opens, or an open
  beside a landing, no longer collide on a git ref lock. A short-lived `index.lock` after a failed
  landing merge is re-checked for a few seconds before landing stops, and one that stays stops
  landing once, naming the file, instead of failing each later ticket the same way.
- **A red end-of-run verify is run once more** before the base is declared red, so a load flake no
  longer stops a drain; red only through test timeouts or a far slower gate reads "likely load".
- **A ticket's red gate no longer waits for a base gates run** when the green-base record holds the
  base's tip, so its repair starts at once (a base-red run that does happen is a `base-red` line in
  timings.jsonl).
- **Landing waits are shorter and read right**: a conflicted ticket's resolve waits only for the
  tickets ahead of it when its wait began; a landing's sandbox slot goes straight to the run's next
  queued landing; the heartbeat says `waiting for a sandbox slot` and counts landing time from the
  slot.
- **A native GitHub "blocked by" edge to another repository's issue** is waited on as
  `owner/repo#N`, read from that repository, not as this repository's issue of the same number.
- **The reviewer-gap detector** no longer lists prose about fixed gaps as unfiled, and reads a
  negation per clause (split at "but" or a semicolon), so "fixed it in src, but the same gap remains
  in skill/run.md" is filed.
- **Follow-ups**: one a ticket's second session words differently becomes a comment on the first
  session's issue, not a duplicate; closed issues earlier runs filed are no longer match targets.
- **`sandcastle queue --lint`** counts "new" anywhere in a file's sentence, and no longer flags a
  `Touches:` path that a ticket it waits on creates.
- **A run's recorded `load.concurrency`** averages only the time its tickets work at full demand.

### Upgrading

- **Keeping the cache warm is on by default** and spends a little allowance (a refresh reads the
  cached conversation at about 0.1x the input price). To opt out, set `"keepWarm": false` in
  `~/.config/sandcastle-kit/config.json` or `keepWarm: false` in a project's `.sandcastle/config.ts`.
- **A project named `base` or `agents`** in `.sandcastle/config.ts` (any case) is now refused: rename
  it, which means one image rebuild.
- **A project whose tickets need another built-in tool** (WebSearch, say) keeps it with
  `tool:<Name>` in `lean.keep`.

## [0.13.0] - 2026-10-10

### Added

- **`sandcastle changes [--since RELEASE]`** prints the CHANGELOG entries of every release after the
  one the project last updated at, cut to their bold leads, and the config keys, settings,
  environment variables, commands and flags added, removed or changed between the two releases
  (read from the kit's tags; a shallow clone says so). `/sandcastle update` opens with a "What's
  new" step built from it: what to act on, decisions about new settings asked one by one, and a
  line for the rest.
- **`sandcastle updated --declined KEY[,KEY...]`** records the update steps you declined, so the
  next `/sandcastle update` names each in one line instead of asking again; **`--accepted KEY`**
  takes one off that list once you have asked for it after all.
- **`sandcastle queue --lint` takes the tickets a run names** (`sandcastle queue --lint 12 15`) and
  lints only those, listing a blocker outside them as a wait.
- **Sandboxes' memory pressure** (PSI `some` and `full`) is recorded on each gate's
  `timings.jsonl` line and each sandbox's `peaks.jsonl` line, shown by `sandcastle size`, and
  warned of in the closing summary when `full` pressure reached 5%.
- **The implement and review prompts name the protected paths**, so agents stop editing a path
  that holds the branch for a person, and the review reverts such an edit the ticket did not need.
- **The run's start line and run record name the kit's version** (`versions.kit`).
- **A queued spec named under `## Parent` by a queued child is warned of** by `sandcastle queue`,
  `queue --lint`, `sandcastle blockers` and a run's start: a run would implement the whole spec as
  one ticket beside its children.
- **`sandcastle doctor` lists the runs live on the machine** and says to wait for them before
  pulling the kit, since a live run reads the kit's prompts and scripts from disk; the update
  action checks before its pull.
- **`/sandcastle init` suggests oxlint to a Node project with no linter**, and warns that an oxlint
  `lint` script needs `--deny-warnings` for the gate to go red on a warning.

### Changed

- **The kit's own repository lints with oxlint** (`pnpm lint`), in CI, `test/full-check.sh` and its
  own runs' gates.
- **Claude Code and Codex are built into a shared `sandcastle-agents` image** and copied onto each
  project's image, so a new agent release rebuilds that image and a copy layer, not every project's
  own Dockerfile layer (browsers, toolchains).
- **A red gate is re-run once, with no model, before any repair pass.** A red that was only a busy
  machine goes on as green, with the line `<gate> red, then green on a re-run - a flake, no repair
  pass`. A ticket sent back after a red landing gate on an unmoved base re-runs that gate the same
  way. Never done for a timeout.
- **The implementer runs the typecheck and the tests that cover its change before finishing**, not
  the full suite, which the ticket and landing gates already run.
- **Sandboxes run Claude Code with its bundled skills off** (`schedule`, `loop`, `deep-research` and
  others), saving prompt tokens on every pass; the repo's own skills are kept.
- **Every sandbox gets the host's time zone as `TZ`**, so agents' commits carry the same offset as
  the host's merge commits.
- **On GitHub, a native "blocked by" issue dependency holds a ticket back** like a `Blocked by #N`
  line, in `sandcastle queue`, `queue --lint` and a run; a gh or GitHub server that cannot read the
  field prints one warning and the body alone is read.
- **After a run that ended cleanly, the next start takes your own tooling's `.git` changes without
  a question**: a new remote at a plain https or ssh URL, `core.hooksPath` set to a tracked
  directory, and hooks written by lefthook, pre-commit or husky 4, each with a `Took as your own`
  line. Anything else, and anything after an unclean end, is still refused, and a refusal now says
  whether the last run ended cleanly and marks what looks like your own tooling.
- **The full review sees the end of the implementer's final message**, so a check the implementer
  says it skipped reaches the reviewer; agents are shown the run's other tickets and the follow-ups
  already named, so they stop filing those again.
- **The start estimate prices a ticket by the size of its `Touches:` line** once earlier runs have
  three tickets of that size, and a re-run remainder from earlier remainders.
- **While a run is live, the status view shows labelled tickets outside it as grey `later` rows**
  (`next run`, or `waits for #N to close`); `queued` and `blocked` count only the run's own.
- **A gap read out of a reviewer's prose is listed on its own `Worth a glance` line**, not under
  Needs you, so it no longer counts towards "N need you".
- **`sandcastle updated` prints the release the project was recorded at before**, and the update
  action reports that, not the kit's version before the pull.
- **The closing summary's push step warns that a plain `git pull --rebase` flattens the run's
  landing merges.**
- **The implement, review and repair prompts no longer forbid a heredoc for a commit message**, and
  no longer ask for each gate in its own command.
- **Agents are told never to write an issue-closing keyword (`Closes #N`) in a commit**, which
  closed a partly done ticket the kit had left open once the branch was pushed, and the changelog
  ask names its limits: one or two sentences under 500 characters, and no `Upgrading:` line when
  there is nothing to do.

### Security

- **The start record of the shared `.git` also holds `alias.*`, `pager.*`, `difftool.*.cmd`,
  `mergetool.*.cmd`, `submodule.*.update`, `interactive.diffFilter`,
  `gpg.ssh.defaultKeyCommand`, `core.alternateRefsCommand` and `lfs.*`**, keys that run a program
  on your own later git command, and each hook's executable bit: `chmod +x` on a disabled hook is
  caught during a run and at the next start. An older record is taken again once after a clean
  end, and compared after one that was not.
- **The `.git` fingerprint watches the records of worktrees you made by hand beside a run**; a
  sandbox changing one stops the run.
- **A run's start, `land`, `gates` and `clean` stop a killed run's leftover containers before
  checking the start record**, so a late write by one is refused instead of becoming the baseline.
- **The mount check sees a `hostPath` written in another case on a case-insensitive disk**, and
  checks the `pnpmStore` mount like any other.
- **The tracked directory `core.hooksPath` names is a protected path**, as `.husky/` and
  `.githooks/` are: a branch editing a hook there is held for a person.

### Fixed

- **A carried branch that merged a base since rewritten** (a `git pull --rebase` that flattened the
  landing merges, a reset that dropped one) is re-created on the current base from its own commits
  and reviewed again, instead of landing duplicates. A rewrite whose lost commits hold no merge is
  not yet detected (#655).
- **A failed landing names git's error**, not its "Preparing worktree" progress line.
- **A drain re-runs a green branch whose landing did not happen** (a sandbox that would not open, a
  branch that moved), as its summary promised; the same one failing twice running stops the drain.
- **A plan session or weekly limit hit mid-run is a usage stop, not a crash**: the cut-short tickets
  are listed as runnable again, with the reset time.
- **A run whose tickets all crash expanding their prompt the same way stops after the second**,
  naming a setup problem and `sandcastle doctor --verify`; a crash note loses its
  `(FiberFailure)` prefix.
- **A run refuses to start on a stale `.git/index.lock` or an unfinished merge**, and a landing
  whose merge cannot be aborted stops the run instead of failing every later landing.
- **A run that names its tickets lists, records and reports only those**, in every turn, and warns
  of their blockers against the whole queue.
- **A review and a re-run no longer file follow-ups again**: a repeat of one an earlier run filed
  becomes a comment on that issue.
- **A hung Docker daemon no longer hangs a run's start or `sandcastle clean`**: after 30 seconds
  they stop, naming the docker call.
- **A sandbox slower than 120 s to start ends with the cause and the fix**, not a stack trace, and
  a failed sandbox open removes its container, worktree and branch; `sandcastle clean` stops any
  kit container of the project's worktrees.
- **`sandcastle doctor`, `lean` and the base check flag a `core.hooksPath` that is an absolute host
  path or climbs out of the project.**
- **A red `sandcastle gates`, and a red `sandcastle land` whose `.git` check passed, record a clean
  end**, so the next start does not blame a sandbox for your own config change.
- **`sandcastle report --changelog`** lists a ticket landed with `sandcastle land` after a run
  stopped, lists a ticket the agents said needs no entry apart from one with no line, and no longer
  prints `<changelog>none</changelog>` as a line. A suggested line that quotes a tag in backticks is
  kept, and one left out says why (too long, with its length).
- **Closing summary fixes**: a held conflict resolution is offered `sandcastle land` only when the
  hold is in the kit's own words; tickets waiting on a blocker count as blocked, not "not started";
  "Landed on a second attempt" says where the conflict was found; every kept worktree is counted
  with its disk use; earlier turns' kept worktrees and uncommitted tickets are carried into the last
  summary; an earlier run's hold gives its recorded reason; a partly done ticket's check by hand
  goes on its one bullet; a blocker merged by hand as "part of" its ticket is said to stay open;
  `failing:` lines name the test file, not a scoped vitest project.
- **Blocker warnings** come once per ticket for refs quoted in code, and tell a native GitHub
  edge's owner to remove the relationship on GitHub, not a line the body does not have.
- **A finished run records the time-weighted mean of the slots it could use as its concurrency**,
  and a second worker no longer prints a misleading wait line.
- **A start plan prints a ticket's file hold once**, and a ticket freed from one is reported as
  released, not started.
- **After a `.git` guard stop**, the next step no longer calls a changed `.git` file "your own
  commit", and a stop at a gate sandbox's close names the `sandcastle/base-gates-*` worktree and
  branch it leaves.
- **The git guard's refusals and the prompts explain the scratch repository** an agent may use
  instead, and the review's "test without the change" recipe reverts committed work against the
  target branch; review and resolve passes route text naming a refused git command through a file.
- **The status view's header at 170 to 195 columns** no longer cuts the run, machine and model
  cells.
- **The gap detector ignores text inside double quotes.**
- **A command that waited for another build of the base image** says when the wait ended.
- **The kit's own tests**: the suite no longer reaches a developer's real Docker; the home-path
  check also scans files not yet committed; `test/full-check.sh`'s Linux leg keeps its shard logs.

### Upgrading

- **The first start after this update takes the shared `.git`'s start record again, once**, since
  the record now holds more keys and each hook's executable bit: a line says so, and nothing is
  refused - unless the last run under the earlier kit did not end cleanly, when what that record
  holds is compared first. (This corrects 0.12.0's note: the first run, `land`, `gates` or `clean`
  records the baseline, so fix a wrong value such as an absolute `core.hooksPath` before it, or use
  `--accept-git-config` after.)
- **A `dockerfile` layer step can no longer run `claude` or `codex`**, which are copied in after
  the layer, and `~/.local/bin` is off `PATH` while the layer builds: move such work to a `setup`
  command, and call a tool installed there by its full path. Then `sandcastle build`.
  `/sandcastle update` checks for both.
- **Tickets whose only blocker is a native GitHub "blocked by" edge now wait for it**: check that
  nothing queued is natively blocked by an issue you do not mean to wait for.
- **Sandboxes no longer have Claude Code's bundled skills**: a prompt or ticket that relied on one
  inside a sandbox needs it as one of the repo's own skills.
- **Gates now run in the host's time zone, not UTC**: a date or time test can behave differently
  from CI.
- **A red gate is run again once before any repair**, so a gate must stay safe to run twice in the
  same sandbox (as it already had to be after a repair).
- **A tracked directory that `core.hooksPath` names is now protected**: a branch that changes a
  hook there is held for a person to merge.

## [0.12.0] - 2026-10-09

### Added

- **The review checks where each dependency a branch adds or changes comes from** (the project's
  registry, a git ref, a URL or a local path), whether it is pinned, and whether the ticket needs
  it. It removes an unneeded one, switches one to its registry release where there is one, and
  names one the ticket needs from elsewhere in an `<ungated>` line for a person to check. The
  implementer is told to take new dependencies from the registry unless the ticket names the
  source.

### Changed

- **Implement and repair agents carry text that names a git command the guard refuses through the
  Edit or Write tool or a file** (a heredoc, a script, a commit message), never on a shell command
  line, so such an edit no longer costs a refused turn.
- **The README and the init skill tell Playwright and Puppeteer projects to launch Chromium with
  `--disable-dev-shm-usage`**: a sandbox gets the runtime's default `/dev/shm` (64 MB on Docker),
  and heavy pages crash there.
- **A sandbox agent runs a long command that is not a gate (a download, an install, a build) in the
  foreground**, and waits on one it backgrounded with a single bounded `timeout 600 bash -c 'until
  <check>; do sleep 5; done'`, instead of `sleep` or Monitor, which Claude Code blocks and the kit
  denies.
- **A request for a short hand-back wins over the seven-section closing summary**, whether made in
  the conversation or kept as a standing preference in the user's memory or instructions. The short
  form keeps what must come first (a red merged base, RED TOGETHER, an early end or a stop), what
  needs the person, that nothing was pushed, and the one next step and question, then offers the
  full sections. The seven sections stay the default.
- **`sandcastle status` with no terminal on stdout (a pipe, an agent's tool) prints one frame and
  exits**, as `status 0` does, instead of refreshing until it is killed. The skill tells agents to
  run `sandcastle status 0` to check whether a run is live.
- **The README explains that a sandbox's CPU limit is a time quota, not pinned cores.**
  `os.availableParallelism()` sees it, but `nproc`, `os.cpus()` and Python's `os.cpu_count()` count
  the VM's CPUs, so give a test runner sized from those a worker count in its gate command.
- **The README's setup steps and the skill's init and update actions say that a hand-written
  `.sandcastle/Dockerfile` is built only once the config names it** with
  `dockerfile: ".sandcastle/Dockerfile"`.
- **The models guidance warns that Claude Haiku 5.5, on an API key, bills prompts over 100K tokens
  at five times its price**, as most requests at `high` or `max` effort are, and advises `medium`
  or below with the effort set beside the model.
- **A commit made on the base branch while a run's opening base gates are running stops the run**,
  as a commit on the base already did at any later point in the run. So does a commit on the base
  or an `agent/*` branch while a run is paused, or while `sandcastle land` builds its image: the
  check before the next sandbox opens finds it.

### Security

- **A filter, driver or hook that another ticket's sandbox planted in the shared `.git` while a
  landing was being checked can no longer run on the host at the fast-forward.** The `.git` check
  now runs straight before the fast-forward and stops the run first, for runs and for
  `sandcastle land`.
- **The run's host guard also turns off git's background maintenance (`maintenance.auto=false`)**
  beside `gc.auto`, so a landing merge can no longer start a detached repack, worktree prune, ref
  pack or reflog expiry in the shared `.git` on git 2.54 and newer. The sandboxes' git has it off
  too (`gc.auto=0`, `maintenance.auto=false` in their environment), so an agent's commit or merge
  no longer starts a detached repack and prune in the `.git` every sandbox shares.
- **A git filter or driver a sandbox plants can no longer run on your machine through the host git
  that runs around the sandbox.** Sandcastle runs host git in a sandbox's worktree as it opens (`git
  worktree add`, and `status`, `fetch` and `merge` on a reused one) and as it closes (`git status`).
  The kit now checks the shared `.git` immediately before every sandbox opens, and stops a
  sandbox's container before it checks `.git` and that worktree's records (its `.git` pointer,
  `commondir` read exactly as git reads it, no `config.worktree`) ahead of every close and every
  host git in a kept worktree. It refuses a git repository nested in a worktree or a changed
  `.git/modules/`, and fingerprints the main worktree's `.git/config.worktree`. On a failure the
  container is removed without the host's git, and the run stops, leaving the worktree for a
  person. Submodules are not supported in sandboxes.
- **A filter, hook or remote planted during a run that was killed is no longer taken as the next
  run's baseline.** A run, `sandcastle land`, `sandcastle gates` and `sandcastle clean` record the
  program-running and network keys of the shared `.git/config` and the main worktree's
  `config.worktree` (filters, merge and diff drivers, the commands git runs - `core.fsmonitor`,
  `core.hooksPath`, `core.sshCommand`, `core.pager`, `core.editor`, `gpg.program` and more - remotes'
  URLs and transport commands, `url.*.insteadOf`, `credential.*`, `protocol.*`, proxies,
  `extensions.*`, `include*`), `info/attributes`, and the files under `.git/hooks/` and
  `.git/modules/`; the next start refuses a difference, naming each key and file.
  `sandcastle run --accept-git-config` records the present state as the new baseline. `branch.*`
  and `remote.*.fetch` stay free, so `git push -u` changes nothing.
- **`sandcastle clean` leaves a kept worktree whose records a sandbox changed, or that has a git
  repository nested in it, as it is**, named with the reason and its branch kept (exit code 1),
  and cleans the rest.
- **A failed or hung `docker` call at a sandbox's close stops the run** instead of letting the
  `.git` check go ahead with the container possibly still running; every docker call on the close
  path has a time limit.
- **A project config's `mounts` entry that reaches the run's own state is refused**: one that
  equals or contains the project root, `.sandcastle/` or the shared `.git`, or lies inside
  `.sandcastle/` or `.git`, fails when the config loads, naming the entry, and `sandcastle doctor`
  reports it as a FIX.

### Fixed

- **`sandcastle doctor --verify` reads the repository with `GH_TOKEN`** and gives a FIX naming the
  token's Repository access when the read probe gets 404. The read probe alone decides whether the
  token can see the repository: a 404 from the push probe reads as "cannot push", never as "cannot
  see". `sandcastle run` refuses the same way before any sandbox starts, instead of crashing every
  ticket.
- **In a partial (promisor) clone, the host's merge checks no longer fail quietly** when an object
  is missing locally (the conflict check before landing, the landing pre-check, and the check of a
  conflict resolution). The run says so once, in each drain turn whose own checks hit it (not again
  in every later turn), the closing summary names it, and doctor warns on a partial clone. The
  checks still never fetch: a full clone is what lets them run.
- **A landing whose host merge check could not run because a git call failed is held with a "could
  not be run" note**, instead of being reported as a merge conflict.
- **A conflict resolution is held for a person only when it changes a file the base had changed
  since the merge base.** A new file, or one only the ticket's branch touched, goes to the narrow
  review of the resolution instead.
- **A ticket branch an earlier run left with no commits ahead of the base is cut again from the
  base's tip** before its sandbox opens (a crashed attempt, or a remainder whose work already
  merged), so the agent no longer works on a stale tree and conflicts at landing. That holds too
  when a clean kept worktree under `.sandcastle/worktrees/` still has the branch checked out, as a
  run killed before its sandboxes closed leaves: the worktree moves with its branch. A worktree
  with uncommitted or untracked files, one holding an ignored file the base has since started
  tracking, or one of your own, is left as it is.
- **A gate that rewrites a tracked file no longer leaves every worktree dirty**, so merged tickets'
  branches are deleted and no worktree or branch leaks. The closing summary names the rewritten
  file once, with the hint to `.gitignore` it or list it under `generated`, and lists each kept
  worktree once, with a `sandcastle clean` step for one a merged ticket left.
- **A drain no longer re-runs a partly-done ticket whose remainder only a person can do** (a
  deploy, access an agent lacks, a file agents may not edit): agents mark such a remainder with
  `<unmet who="person">`, and the wording check catches more of these phrasings.
- **A drain's last closing summary, which `sandcastle report` and `sandcastle wait` show, includes
  what earlier turns left for a person**: held branches, partly done remainders, checks by hand,
  gaps the reviewer named and follow-ups, each marked `(turn N)`. It no longer says "Needs you:
  none" while work waits.
- **Follow-ups that name no file are deduped when the same ticket's passes word one finding
  differently**: two titles sharing three or more significant words are filed once, and the second
  becomes a comment on the first's issue. A follow-up whose file is named by its bare name, cited
  in the evidence without a line, or named after another file is deduped the same way.
- **A follow-up's title is no longer cut at a " - " inside double quotes or backticks**, so a title
  that quotes UI text or a command keeps it whole.
- **A ticket's gates log heads each section with the kind of gate run** (ticket gates, landing gates
  on the merged tree, or a hand landing by `sandcastle land`), says `# waited Ns for a gates slot`
  after a wait, and stamps its gate lines in the header's local time.
- **A ticket's gates log, and the logs of its landing gates and `sandcastle land`, hold what each
  gate wrote to stderr**, under a `# stderr of <gate>` line after its output, so a red gate's
  failure is in the log and not only in the repair prompt.
- **A gate's failing tests are read from a coloured vitest run and from a vitest workspace
  project's `FAIL |web| file` line**, so the "red on the base too" check, the closing summary's
  `failing:` line and the fix board name the test file. The repair prompt no longer carries colour
  codes.
- **`sandcastle gates` takes the run lock, as `land` and `clean` do**, so it refuses while a run of
  the project is live, instead of rewriting that run's lean plan and green-base record or reporting
  the run's own commits as tampering. The init and update actions say to check
  `sandcastle status 0` (or `sandcastle wait`) before they run it.
- **The end-of-run verify's and the base check's wait for a machine-wide sandbox slot is recorded
  as `waitMs` in `timings.jsonl`**, not as run time, so the start estimate no longer inflates those
  steps after a run that waited behind another.
- **Beside another live run, the start estimate, the run record's `concurrency` and
  `load.concurrency`, and the start line's share clause count the slot kept for landing**, so a run
  with a share of 2 is shown and recorded as one ticket at a time, not two.
- **The start line tells two live runs of one project apart** (a second checkout, say) by their
  folders, or their pids where the folders are unknown, alike, or the same as this run's own.
- **The closing summary reads blocked tickets and their blockers from one list of open tickets**,
  not one tracker call each, so a run with dozens of blocked tickets no longer spends a minute or
  more building it.
- **The Claude Code mod's "run ended" prompt names the run by its pid and start time**, and the
  skill's run action closes a run that a later one replaced from its archived output or history
  line, not from the live run's report.
- **`sandcastle queue`, `sandcastle blockers` and the run's start warn of blockers listed under a
  "Blocked by" heading**, not only `queue --lint`. `queue --lint` gives a `Touches:` glob that
  matches no file its own advice (name the new files, or fix the glob), and `skill/queue.md` says a
  colon after `Blocked by` is read.
- **The agents' "test without your change" recipe saves and reverts the same files, both from
  `HEAD`**, so an unstaged edit to another tracked file no longer makes `git apply` refuse the
  patch, and a staged change no longer survives the revert.
- **The resolve prompt carries the safety sentences of the other prompts**: no `git stash`, no
  self-matching `pgrep -f` or `pkill -f`, a time limit on every test run by hand, and a safe
  heredoc delimiter.
- **The lean hook check no longer warns of an unseen Python import for a hook a passing hook test
  ran cleanly.** The warning stays for hooks no passing test has run, and returns after a commit
  that changes a hook file, manifest or lockfile, until the next base check reruns the hook tests.
- **`sandcastle lean` and `sandcastle doctor` list a project's `permissions.ask` rules as refused in
  sandboxes**, where nobody can answer them, and agents commit with `git commit -F <file>`, so a
  commit message can no longer match a command rule.
- **The status view no longer marks an earlier run's kept worktrees as `stalled`** (or as a working
  phase) while a new run is live; they show as `merged` or `left over` by their branch, as they do
  with no live run.
- **A ticket waiting because the last slot of the run's share is kept for landing shows `waits: slot
  kept to land`** in the status view, in full at 100 columns, instead of `waits for the run's
  share`. The run record gains `waitsFor` (`share` or `landing`) beside the old `waitsForShare`.
- **The wording of hand merges is right, in the closing summary and the status view.** A GitHub
  ticket whose hand merge was pushed and closed reads "merged by hand, and closed", not always
  "closes on push", and a "part of" hand merge reads "merged by hand, partly done: stays open"
  with its unmet criterion.
- **The closing summary says when a listed agent branch was held in an earlier run**, with the
  reason. Its Next step for a branch held for its conflict resolution is to check the resolution
  and `sandcastle land <n>`, which gates the merge; a landing hold (a protected path, a large file,
  an unreviewed repair) keeps the step to review and merge it by hand or delete it.
- **A branch carried into a later run keeps its earlier review's "check by hand" note and gap**, so
  they reach that run's closing summary.
- **The closing summary no longer lists a reviewer's prose as "named a gap it did not file"** when
  the gap word sits in inline code or a heading, or the sentence reports a fix or a deliberate
  omission. A gap named after its fix, or a fix not made ("I have not yet fixed it"), still counts,
  a gap written as a bold sentence is kept (only a short bold label is skipped), and a gap sentence
  opening with "That" or "This" is quoted with the sentences before it.
- **With the Markdown ticket-files tracker, a red end-of-run verify on the tree a landing's own
  gates passed says the difference is the sandbox, not the merge**, instead of "RED TOGETHER".
- **A run no longer stops as `.git` tampering when your own tools, Claude Code among them, rewrite
  `.git/info/exclude` while it runs.** The exclude file holds ignore patterns and runs nothing;
  `info/attributes` and every other file under `.git/info/` are still watched, and the landing's
  fast-forward refuses to replace an untracked file of yours that the exclude file lists, rather
  than overwrite it.
- **A directory or a FIFO under `.git/hooks/` no longer crashes or hangs the run's `.git` check.**
  A directory there (a sandbox's, or a hook manager's `pre-commit.d/`) is fingerprinted as one,
  with its files; a FIFO or other special file is recorded by its kind and never opened, where a
  read blocked the whole run.
- **Your own worktree in a folder named `sandcastle-*` no longer stops a run** as a kit worktree
  whose record a sandbox rewrote. A record counts as rewritten only when its path leaves
  `.sandcastle/worktrees/` and the worktree there does not name that record back.
- **The kit's own test suite no longer flakes on a busy machine**: its environment turns off git's
  background maintenance, the merge-driver test has a temp directory of its own, and the status
  view's paused-for-usage scenario passes at any terminal width and in the ten minutes after
  midnight.

### Upgrading

- **The first run after this update records the program-running and network keys of the shared
  `.git/config`, and the files under `.git/hooks/`, as its baseline: nothing to run.** A later
  start is refused after a change between runs, yours included: `git remote add`, a fork remote
  `gh pr create` adds, a hook manager's install (husky's `core.hooksPath`, lefthook's hooks). When
  the keys or files it names are yours, start again with `sandcastle run --accept-git-config`. With
  `worktree.useRelativePaths` on, expect this once, naming `extensions.relativeworktrees`.
- **Run `sandcastle doctor` in each project that sets `mounts`.** A FIX naming a mount that reaches
  the project root, `.sandcastle/` or `.git` means the config no longer loads: remove that entry,
  or point it at a directory elsewhere (a cache under the project is fine).
- **`sandcastle gates` refuses while a run of the project is live**, and **`sandcastle status`
  with no terminal on stdout prints one frame and exits**. A script of yours that ran either during
  a run, or piped the live view, needs `sandcastle status 0` or `sandcastle wait` first.
- **A run stops when a sandbox has a git repository nested in its worktree.** Sandcastle never
  initialises submodules, so this changes nothing unless your gates or agents run
  `git submodule update` (or clone a repository) inside the worktree: move that out of the
  sandbox, or vendor the code.

## [0.11.0] - 2026-10-08

### Added

- **`logs/timings.jsonl` has a `landing` line for every landing that reaches its merge**,
  fast-forwards and conflicts included, with its wait for a machine-wide sandbox slot as `waitMs`.
  A requeued ticket's wait to resolve behind the tickets ahead of it is added to the `waitMs` of its
  second `setup` line. The estimate and a ticket's usual time leave the new line out.

### Changed

- **A branch that no longer merges onto the base is found on the host before it takes a landing
  sandbox slot**, so it is requeued or held without starting a sandbox. A conflict only in
  `generated` files still goes to the sandbox, as does every landing on git older than 2.38.
- **A ticket whose branch stops merging onto the base while it runs skips its review and gates**
  and goes straight back to resolve the merge, instead of finding the conflict only at landing. It
  is sent back once, as a conflict at landing is.
- **The end-of-run verify no longer re-gates a merged base tip that a gate-only sandbox already
  passed**: a landing merged in a sandbox, the base check or an earlier verify. The summary says
  whose gates proved it (`Merged main re-gated: green at <sha> already on image <tag> (gated with
  #427 in its landing sandbox) - not run again`). A fast-forward landing's proof is its ticket's own
  sandbox, which can differ from a clean one (its agent's git identity, say), so after one the
  verify still runs - for a run that lands a single ticket too, where it used to run only after two.
- **Beside another run, a run whose share of the machine's sandbox slots is 2 or more keeps one
  slot of that share for landing**, so a green branch no longer waits for a ticket to finish before
  it can land.
- **A wait for a sandbox slot is now the run's, not a ticket's.** The heartbeat says how long the
  run has waited without naming a ticket, the status view shows `waits for the run's share` on the
  tickets next to start, and the closing summary no longer says `waited Xm for a slot` on a
  ticket's line.
- **When a run stops because `.git/config` changed, the stop names each changed key**, with its
  old and new values, except for keys that run a program, load more config or carry a credential;
  a token in a URL is hidden in key names and values alike.
- **The closing summary's Needs you section lists the follow-ups filed for triage, and the issues
  opened during the run, under a `### To triage` sub-heading** after the run's own items, so the
  headline's "need you" and "to triage" counts each match their bullets.

### Security

- **A merge driver a sandbox wrote into the shared `.git` no longer runs on the host.** Every host
  `git merge-tree` (the conflict checks before review and before landing, and the check of a
  conflict resolution) runs in a throwaway git directory that borrows only the project's objects,
  so a driver set in `.git/config` and mapped in `.git/info/attributes` is never read, and nothing
  is written into the project's object store.

### Fixed

- **A branch another worktree gives an upstream in the shared `.git/config` no longer stops a run
  as `.git` tampering** (`git worktree add` from a remote branch, `git push -u`, `git branch -u`,
  `gh pr create`). The guard compares the config by key, and lets through only
  `branch.<name>.remote` and `.merge` of a branch that is neither the base nor an `agent/issue-*`
  branch.
- **A ticket released when its last blocker lands, or sent back after a conflict, really starts at
  the next free sandbox slot.** Before, it waited behind every later ticket already waiting for a
  slot, which happened at every release when a run had more workers than its share of the machine.
- **A drain turn after a landing no longer opens a base sandbox for the hook checks** when the
  landed diff touched no hook directory, kept hook script, package manifest, lockfile or protected
  path. A landing that changes one still gets the full hook check.
- **The heartbeat no longer counts a wait for a gates slot as gate time** (it says `gates: waiting
  for a gates slot` and counts from the first gate), and it names landings in flight and tickets
  waiting to resolve a conflict, so it is no longer silent while only those run.
- **A requeued ticket's wait to resolve its conflict is said once**, after its list of tickets has
  held for a few seconds, instead of one line per change. A ticket still running is worded "lands
  or leaves the run" rather than "has landed".
- **Follow-up filing no longer merges two findings because their evidence cites the same line**,
  now merges findings that name the same file with close titles, and no longer reads a host and
  port such as `api.example.com:443` as a place.
- **A red end-of-run verify on a tree a ticket's own gates passed is no longer called "RED
  TOGETHER"** (every landing a fast-forward, say). The summary says the red is the verify sandbox's,
  not the merge's, and its next step says the same. On a tree a landing sandbox already passed, a
  clean one like the verify's, it says a test is likely flaky or order-dependent.
- **A red end-of-run verify names its failing tests** (up to five, then "and more") above the
  output excerpt and on the summary's re-gated line, not only in `verify-gates.log`.
- **Sandboxes can no longer call the EnterWorktree, ExitWorktree, Workflow, DesignSync or
  PushNotification tools, and the git guard refuses `git worktree add` in the shared repository**
  (a scratch repository's own is still allowed), so an agent cannot leave a worktree record or
  branch in the shared `.git`.
- **A run that ends with a red merged base exits 1**, and records `exitCode: 1` in `run.json`, at
  every autonomy level, so `sandcastle wait` no longer reports success on a base the summary says not
  to push.

- **A ticket the run merged but whose tracker close failed no longer holds its dependants** for the
  rest of the run: a landed ticket counts as closed for them.
- **A landing merge that git's own merge says conflicts is refused again.** The host's tree check
  read every `merge-tree` failure as a git older than 2.38 and stepped aside; it now asks git's
  version instead.
- **The live status view keeps running with no terminal** (an agent's tool, a pipe), instead of
  drawing one frame and ending on `TERM_COLS: unbound variable`.
- **The status view's ETA floor for landings works again.** The typical landing-gates time is taken
  over tickets that landed; held, red and conflicted tickets counted as landings of 0 and made it 0.
- **A ticket requeued after a red landing that then conflicts, or the reverse, is no longer said to
  have done it "again"**: the note says the requeue was for a red merge, or for a conflict.

### Upgrading

- **`sandcastle run` and `sandcastle wait` now exit 1 when the merged base re-gated red.** A script
  or harness that treated exit 0 as "safe to push" needs no change; one that treated any non-zero
  exit as a crash should read the closing summary (or `run.json`'s `verify`) before retrying.

## [0.10.0] - 2026-10-07

### Added

- **The run names a ticket that waits long for a sandbox slot.** The heartbeat line names one
  that has waited longer than a typical ticket takes, the closing summary's line for a ticket names
  a wait of three minutes or more (`8m, waited 2h for a slot`), and the wait is recorded as
  `waitMs` on the ticket's first `setup` line in `timings.jsonl`.
- **A ticket whose `Touches:` line names a path the kit always holds for a person to merge is
  named in the start plan** (`#N will be held for a person to merge (paths)`), and its live "needs
  a human" line carries the reason instead of leaving it to the closing summary.
- **The closing summary lists a merged ticket whose reviewer named a known gap in prose**
  ("left alone", "remains", "not fixed") without a `<followup>` or `<unmet>` line, under Needs you
  with the reviewer's sentence. A sentence that says nothing is left ("the remaining tests pass",
  "covers the gap the ticket describes") is not taken for one.

### Changed

- **The status view's AGE column is now TIME.** A working ticket still shows its time in the
  current state (red at twice the usual); a finished ticket shows its whole length, first start to
  end, during the run and after it.
- **The start plan names each mergeable file that tickets share once, with its tickets**, instead
  of a line for every pair. README.md and CHANGELOG.md are one count, and the full pair list goes
  to `.sandcastle/logs/file-shares.log`, under a line per turn naming its time and the run's pid.
- **The start line says the slot kept for landing is kept only while no other run takes a share
  of the machine's slots.** Beside one, tickets may fill the run's share, and a landing still goes
  first when a slot frees.
- **Agents count an existing test re-fitted to pass as a weakened test.** An implementer names
  each expected text or fixture it changed (a width, a timeout) unless the ticket changes that
  behaviour, and a reviewer undoes the ones it does not. A reviewer also fixes a side effect its
  branch causes outside the ticket, instead of filing it as a follow-up.
- **The start line, the skill and the README say that another worktree shares `.git/config`**,
  so a branch given an upstream there (`git worktree add` from a remote branch, `git push -u`,
  `gh pr create`) stops the run as a commit on the base does; `--no-track` or
  `git push origin HEAD:<branch>` avoid it.
- **A ticket that waits for a blocker in the same run is named once in the start plan**, its own
  line naming the blocker (`- waits for #446 in this run`), instead of again under the list.
- **The start plan says `up to N at a time`.** Beside another project's live run, the plain
  figure sat above `this run's share is 1` and an estimate for one at a time, as though the run
  would start two.

### Fixed

- **A ticket no longer waits hours for a sandbox slot while later tickets of the same run
  start**: a freed slot goes to the run's longest-waiting ticket, not whichever worker asked at that
  moment.
- **A ticket waiting for a machine-wide slot says why once, then every 15 minutes**, instead of a
  line each time the reason flips between "share" and "in use".
- **A requeued ticket waiting to resolve its conflict no longer holds a pipeline worker**, so the
  tickets queued behind it start while it waits.
- **A landing's or verify's green record no longer lets the next turn's base check skip the hook
  tests and the git-hook probe.** A ticket that changed a commit hook and landed green could have
  had every agent commit of the next turn refused; the base check now skips only the gates.
- **A drain turn after a single fast-forward landing no longer gates the base again**; it still
  runs the hook tests and the git-hook probe.
- **Follow-ups that a ticket's implement and review passes give for the same `path:line` are filed
  once**; the later one becomes a comment on the first issue.
- **A ticket the run put back and ran again keeps its first start time** in the run record, and a
  third send-back after a conflict records three attempts, not two. Each attempt's own start is
  recorded too (`attemptStarted`), which the ETA counts from.
- **A stop that arrives during a pause, before a ticket's first step, ends that ticket as not
  started** instead of parked; a requeued ticket keeps the ending of its first landing.
- **A guard stop during a pause clears "paused" in the Herdr sidebar and tab bar at once**,
  instead of when the tickets still in flight finish.
- **With `herdr.panes: "all"`, closing the status pane no longer turns the whole Herdr view off**
  when the first ticket claims a sandbox pane: the run says once that the status pane closed, and
  the sidebar, tab bar and notifications carry on.
- **A Herdr view that turned itself off no longer reports to Herdr at the run's exit**, where a
  status pane found gone printed "Herdr status pane closed" after the "view off" line.
- **A sandbox pane closed by hand while it waited for the next ticket no longer turns the run's
  Herdr view off** when that ticket claims it: the pane is forgotten and the ticket gets another.
- **A ticket held behind another held ticket no longer reads "(lands this run)" once the run
  stops**; it says the blocker did not land.
- **The status view's legend no longer cuts a note at 80 columns.** The TIME and partly-done notes
  are two short ones each, so they wrap instead of losing their ends, and the website's demo fits
  its TIME column on a phone.

## [0.9.0] - 2026-10-07

### Upgrading

- **The kit needs Node 22.18 or newer.** It now runs its TypeScript on Node's own type stripping
  instead of tsx. `sandcastle` on an older Node says so and stops; install Node 24 LTS (or any
  22.18+), then `pnpm -C <kit> install`, which removes tsx. Update between runs: a detached run
  started before the update starts its next turn with the old loader.
- **A project's `.sandcastle/config.ts` loads on Node's type stripping too.** A config that uses
  only type annotations, `satisfies`, `as` and `import type` (as `sandcastle init` writes it)
  needs nothing. An `enum`, a `namespace` or a constructor parameter property no longer loads:
  `sandcastle` names the file and the place; replace it with a plain object or field.
- **A branch that ended red before this version is gated and repaired on its next run, not
  implemented again**: its red result was not recorded then. Run `sandcastle requeue <ticket>`
  first to have it implemented afresh.

### Added

- **`sandcastle usage`** prints the plan's 5-hour and weekly usage between runs, read-only: the
  newest reading a run recorded (under 10 minutes old), else one request to the usage endpoint.
  With an API key in use it says the sandboxes spend API credits, not a plan.
- **`sandcastle report --changelog [--since <ref>]`** lists every ticket the runs landed since a
  ref (the latest tag by default), across runs, with the agents' suggested changelog lines grouped
  Added, Changed, Fixed and Upgrading, and the tickets with none listed apart.
- **The status view has a TOKENS column**: each ticket's tokens in/out, cache counted in "in",
  the pass running now included. CPU and MEM become one CPU/MEM column. From 100 columns both
  show, from 80 only TOKENS, below 80 neither; an ended run's rows keep their figures.
- **The closing summary shows Codex's plan usage** beside Claude's when cross-review ran on a
  ChatGPT plan.
- **`sandcastle queue --lint` lists `Touches:` paths not on the base branch**, and globs that
  match nothing, so a typo is caught before a run.
- **`sandcastle doctor` names triage labels mapped in `docs/agents/triage-labels.md` but missing
  on GitHub**, with the `gh label create` command; `/sandcastle queue` creates one before applying it.
- **`pnpm test:weights`** measures the suite one file at a time and prints a `WEIGHTS` block for
  `test/shard.ts`.

### Changed

- **The status view draws a frame with about a third fewer processes.** Its helpers set a
  variable instead of printing into a subshell, the run record is read by one `jq` instead of
  a dozen, and lookups by ticket stay in bash instead of piping through `awk`. On macOS, where
  starting a process is slow, the view's test of 61 frames went from 60 s to 43 s. A run record
  caught half-written no longer stops the view with an unset variable.
- **Commands start about twice as fast.** The kit runs on Node's own type stripping, not tsx's
  loader: `sandcastle help` and the Herdr tab bar's `sandcastle herdr line`, which runs every 10
  seconds, took about 0.4 s against 0.8-1.2 s. A project whose `package.json` says
  `"type": "commonjs"` still has its config loaded as an ES module. The kit has one dependency
  fewer, and tsx's cache in the temp directory is gone.
- **The kit's own checks wait less on the status view's test.** `test/full-check.sh` runs it as
  a leg of its own instead of ahead of the test files: 412 s became 246 s on a 15-core Mac. CI's
  macOS status job runs it under both bashes side by side, not one after the other: its four
  minutes made it the slowest job of every pull request.
- **The run estimate prices gate and landing times from runs at a similar concurrency**, and
  says when it has no history at this one. A ticket requeued in the same run is priced from its
  resolve, review and gates, not its whole first attempt.
- **Inside Herdr a run reuses the previous run's status pane** when it is still there, so the
  view stays where you put it instead of opening a new tab each run.
- **A run's start tells you not to commit, pull or merge on the base branch in its checkout
  until it ends**: the guard cannot tell your commit from a sandbox's, and stops the run.
- **The pool warning and `sandcastle size` price each figure at the 90th percentile of recent
  samples**, so one outlier pass no longer sets every later warning, and `size` shows the sample
  count. The pool warning no longer fires from an agent figure that counts page cache.
- **A ticket sent back after a landing conflict resolves once the green branches that share its
  files have landed**, and a conflict caused by a landing that finished mid-resolve sends it back
  once more instead of ending it.
- **The settings row and the closing summary name the usage pause** (`usage pause at 90%`)
  beside the usage guard.
- **Agents limit every test they run by hand** (`timeout 300`) and pick a heredoc delimiter the
  edited file cannot contain, after a single-file run hung a pass for 15 minutes.
- **`test/full-check.sh` names its log directory at the start and prints each leg as it ends.**
- **The skill reads `.sandcastle/logs/run.json`** for a run's state instead of scraping the status
  table, and points at `sandcastle usage`.

### Fixed

- **`test/full-check.sh` no longer reads a repo path as a home directory.** Its outbound scan
  flagged any added line with `/home/` in it, so `site/home/index.html` failed as though it named
  a user's home. `home` now counts only where a path starts; macOS's `Users` still counts
  anywhere, so WSL's `/mnt/c/Users` form stays caught.
- **Website release versions are checked before deployment**, alongside the Herdr manifest,
  site software metadata and README badges. `pnpm version` synchronises current version fields
  from `package.json`; `pnpm version:sync` repeats it after a manual edit, and a regression test
  catches missed updates. Pages deploys `main` even for release events, so an old release cannot
  restore a stale website. The site now describes pause/resume, subscription usage and opt-in
  usage pause, CPU and memory controls, partly-done tickets and filed follow-ups, and corrects
  the cost FAQ, Herdr click hints and Linux requirements against the last three releases.
- **A stop during a pause ends the run at once**, its parked tickets listed under Runnable now,
  instead of leaving it paused until the window resets. A ticket waiting for another's fix parks
  through a pause instead of holding its sandbox slot.
- **A person's `sandcastle pause` is no longer overwritten by the run's own usage pause**: the
  control file's writes take a short lock.
- **A pass re-run after hitting the plan's limit is no longer taken for another limit hit** when
  it fails early for another reason, on the pause path and the crash path alike.
- **A guard stop is announced the moment it holds** (`STOPPED landing: ...`), its ticket notes and
  unfiled follow-ups name what moved (`main moved while sandboxes ran`), and a waiting ticket names
  how its blocker ended.
- **A branch stopped while its gates ran goes straight to the gates on re-run**, not to a whole
  implement session.
- **A drain turn no longer re-gates a base commit the previous turn's verify or last landing
  passed**, and says `green at <sha> already (verified this run)`.
- **A closed, moved or lost Herdr status pane no longer turns the run's whole Herdr view off**:
  the sidebar and the end notification carry on.
- **A run killed without its exit handler keeps its record**: the next run appends it to
  `history.jsonl` first.
- **The test suite gives every file the same environment** (canonical `TMPDIR`, the running node
  on `PATH`, no host `HERDR_*` or kit settings), and fails on a real home-directory path in a
  tracked file, so sandbox gates catch what only the pre-push check did.
- **A released changelog section that differs from its tag fails the tests.**

## [0.8.0] - 2026-10-06

### Upgrading

- **Tickets may carry a `## Seams` section.** `/sandcastle queue` and `audit` add one where a
  behaviour change's test boundary is not obvious, naming the interface a test should drive.
  Existing tickets need nothing: without it, the implementer tests at the highest existing public
  interface.
- **Runs cap each sandbox's CPUs by default**, gate sandboxes included, and so do `sandcastle gates`
  and `sandcastle land`. A project whose gates need more than their share sets `cpus` in
  `.sandcastle/config.ts` (a number, or `false` for no limit).
- **A run files its agents' follow-ups itself**: on GitHub as issues with the `needs-triage` role's
  label, with ticket files as new committed files with that status, next to the source ticket. Map
  the role in `docs/agents/triage-labels.md` to use another label.
- **Run `sandcastle size` again after your first run on this version** and act on its
  recommendation then. Earlier versions priced a gate from memory read at rest (about 0 GiB) and
  recommended a pool larger than the VM fits; older `peaks.jsonl` lines' anonymous figures are now
  ignored, so the first run's readings are what it prices from.
- **Herdr users run `sandcastle herdr configure --yes` once more**, so the sidebar block gains the
  `$sc_usage` row with the plan's usage (`/sandcastle update` has a step for it).
- **A run can pause itself before a plan window runs out** - opt in with `USAGE_PAUSE=90` or
  `usagePause: 90` in `.sandcastle/config.ts`. Off by default; nothing changes until you set it.
- **On Linux, `sandcastle doctor` and `sandcastle run` refuse Podman behind `docker` and rootless
  or userns-remapped Docker, and on any OS a run as root**, where the agent could not write its
  worktree. Linux needs rootful Docker Engine and a normal user in the `docker` group.

### Added

- **`sandcastle doctor` and a run's start line warn when the pool needs more memory than the VM
  has**: `maxSandboxes` and `maxGates` priced together, gates at a gate's recorded anonymous memory
  and the other sandboxes at an agent's, never at `memory.peak` (which counts page cache). It names
  both numbers and the `config.json` key (or `SANDCASTLE_MAX_*`) to set.
- **A ticket red on a test another ticket is already repairing waits for that landing**
  (`#N: waiting for #M's fix to <test>`), merges the new base and gates again, instead of starting a
  repair that conflicts at landing. If the other ticket fails or gives up, it repairs as before.
- **Each sandbox gets a CPU limit** (`docker run --cpus`), so agents' own full-suite runs, which
  `maxGates` does not limit, no longer slow every gate beside them. A ticket's sandbox gets the VM's
  CPUs divided by the run's concurrency, at least 2; the landing, base and verify gate sandboxes get
  the VM's CPUs divided by `maxGates`, so the one-at-a-time landing gate that sets the run's end is
  not starved. The project config's `cpus` overrides both (a number, cut to the VM's CPUs, or
  `false`; below 0.01 is refused as the config loads), the run's start line names both limits
  (`Sandbox CPUs: 2 each, 6 for landing and base gates`), and `sandcastle gates` and `sandcastle
  land` apply the same limits.
- **`sandcastle pause` and `sandcastle resume` hold a live run without losing work**: no new ticket
  or agent pass starts, the passes in flight finish and their sandboxes close (branches kept), green
  branches still land, and the run gives its sandbox slots to other runs and lets the machine sleep
  until `resume` continues each paused ticket from its next phase in the same run. The status view
  reads `PAUSED since 15:40 - finishing #12 review, #14 landing`, Herdr's sidebar and tab bar say
  `paused`, and a run stopped while paused lists its parked tickets under Runnable now. The skill
  gets `pause` and `resume` actions, so "pause the run" or "carry on" works through your agent; a
  hold is never turned into `sandcastle stop`, and a stop is confirmed first.
- **The status view shows the plan's 5-hour and weekly usage** (bar, percentage, reset time and
  the reading's age; amber from 75%, red from 90%) while a run spends a subscription on a Claude
  model, read from the agents' own rate-limit events at no cost in requests. With `CROSS_REVIEW=1`
  and Codex signed in with a ChatGPT plan, Codex's windows get a line of their own beside Claude's.
  Herdr's sidebar gets an `sc_usage` token (`claude wk 93% · codex wk 16%`), and the closing summary
  a `Plan usage at the end:` line.
- **Opt-in usage pause**: with `USAGE_PAUSE=<percent>` (or `usagePause` in the project config) a
  run pauses itself when a 5-hour or weekly window of a provider it uses reaches the threshold, and
  resumes a minute after that window's reset. An agent that hits the limit anyway parks its ticket
  until the reset instead of stopping the queue. The PAUSED cell names the cause (`PAUSED - weekly
  usage 95%, resumes Wed 06:01`), the start line says the setting, and a person's `resume` or
  `pause` overrides it, across a multi-turn run's turns too.
- **The `Merged <base> re-gated` line names the image the verify ran on**, and says when a merged
  ticket changed a Dockerfile, so the verify ran on the run's starting image.
- **The closing summary names the tickets that landed on a second attempt** after being sent back
  at landing.
- **Agents name each problem they find outside their ticket in a `<followup>title - evidence</followup>`
  line, and the kit files it as a ticket for triage**, once per title per run, its body naming the
  source ticket and phase. Each is recorded in the run record as it arrives, so a run that stops
  early still files them as it stops. The closing summary lists them under Needs you as "filed for
  triage", and its header counts one whose filing failed (or that a stop left unfiled) under `need
  you`, to file by hand; a dry run files none and counts what it would have filed under `to
  triage`. Implementers name no follow-up for their own branch's code.
- **A test keeps the kit's host shell scripts free of bash 4 constructs and GNU-only flags**, and
  parses them under bash 3.2 where one is installed, so a script that would break on a Mac's stock
  bash is caught on Linux.

### Changed

- **The git guard refuses `git stash` in the shared repository**, since its list is shared by every
  agent's worktree and a pop could apply another agent's change; `stash list` and `show` pass, and
  the prompts give the diff-and-apply way to run a test without a change.
- **Implementers file what they leave outside the ticket** with a `<followup>` line, instead of
  naming it only in a final message no reviewer reads; the prompts no longer ask for
  `gh issue create` or a "Follow-up:" entry. The Edit-tool rule is dropped: agents did not follow
  it, and the review and the gates catch a bad replace.
- **The sandbox image stops at once** (`STOPSIGNAL SIGKILL`): every sandbox close waited out
  `docker stop`'s 10 s. Every project's image rebuilds once.
- **The review, implement and repair prompts carry three more lessons**: a fix the reviewer commits
  needs a test; a test run with the change removed gets a time limit and a separate restore step;
  never `pgrep -f` or `pkill -f` a pattern from your own command line.
- **The docs say Linux needs rootful Docker Engine and a normal user in the `docker` group**;
  Podman is listed only on macOS, as untested.
- **pnpm 12.8.2, `@types/node` 24.19.1 and Codex 0.160.0 as the image's offline default.**
- **A cached image build prints one line** (`Image <tag> re-tagged from cache`) instead of docker's
  output; a real build or a failure still shows it all.
- **Implementers test at the ticket's seams and run the full gates once.** A bug is first
  reproduced by a failing test; expected values come from outside the code and mocks only from
  real boundaries; single test files run while working, and each gate runs once, in its own
  command, at the end.
- **The review checks that each test would fail if the behaviour broke** and survive a refactor
  that kept it, and tidies duplication or misleading names the branch introduced.
- **Agents no longer run the project's full suite right before the kit gates the same commit.** The
  conflict resolver runs the typecheck gate and the tests covering the conflicted files; a reviewer
  runs the full suite once, and only if its own commits changed code. With `changelog: true` the
  full review's prompt quotes the implementer's changelog lines, so the reviewer keeps the ones that
  hold and corrects the rest, and an implementer's record says which spec it followed when a comment
  amends the ticket's.
- **`sandcastle size` says the measured peak (`memory.peak`) includes page cache** and prints the
  sandboxes' anonymous memory as the lower bound. `peaks.jsonl` records it as `anonMib`, read as
  each gate or agent pass starts and every 10 s while it runs (never after it ends), and a ticket's
  sandbox also records `agentMib` (its peak before the first gate) and `agentAnonMib` (anonymous
  memory while its agents work). Lines from older versions are told apart and their anonymous
  figures ignored.
- **Within a run, a landing's gates (and the base and verify gates) take a freed machine-wide gates
  slot before that run's ticket gates**, so the one landing worker no longer queues behind them;
  across runs the longest wait still goes first.
- **With `USAGE_CHECK=1`, the check before each ticket uses the run's own agents' newest reading**
  when it is under 10 minutes old, and asks the usage endpoint only before the first reading or once
  the newest is older.
- **The README and skill say that committing on a run's branches during a pause stops it**, and
  the skill knows a usage pause resumes by itself.
- **The image's Codex is the newest plain release at least 72 hours old**, not npm's `latest` the
  moment it is published; pre-releases are skipped, and `CODEX_VERSION` still overrides it.

### Fixed

- **Quitting the status view in a run's own Herdr tab leaves the pane as your shell** until the run
  ends or Herdr restarts, instead of getting the view typed back into it every tab-bar tick and the
  closing report typed there at the end. After a Herdr restart the view comes back as before.
- **A run that opens no Herdr view no longer acts on an earlier run's stale view record** (outside
  Herdr, or with `SANDCASTLE_HERDR_VIEW=0`): the tab bar stops typing into that run's old pane ids,
  and the run's live-runs file goes at exit.
- **A finished run waiting for its Herdr report no longer makes every Herdr server start the kit on
  every tab-bar tick.** It waits outside the tab bar's check until Herdr restarts or another run is
  going, and is forgotten 7 days after the run ended.
- **A restarted status view and a dead tab's closing report run the kit the run was started from**,
  so a run from a second checkout no longer comes back with the plugin's checkout.
- **The sandbox git guard allows `git -C <path> update-ref`, `gc` and `prune` in a scratch
  repository** outside the project. The shared `.git` and its worktrees stay refused, even after the
  shell has `cd`'d elsewhere; `git push` stays refused everywhere, and its refusal says to test
  remote handling with a bare origin under the temp dir and `git fetch`.
- **The run estimate no longer prices a model with little history as if it were solid**: a model
  with fewer than five tickets in the window is blended with all tickets' figures, its own weighted by
  its share of five, and the line says so.
- **Two projects building the shared base image at once no longer crash on `docker tag`**: the base
  build, cleanup and tag run under a machine-wide lock, so the second waits and reuses the image, and
  a docker failure there is a one-line error naming the image.
- **The git guard's file-write and `rm`/`mv` rules also refuse the project's shared `.git`** after
  the shell has `cd`'d into a scratch repository or out of every repository.
- **Building a base image no longer deletes the images of other kit checkouts or projects**: a tag is
  pruned only when nothing has built or used it for 14 days and no live run uses it, so each checkout
  stopped rebuilding every run.
- **A project's layer build no longer fails when another project's base build prunes its base tag**:
  the layer build runs under the same machine-wide base-image lock.
- **The Herdr view record is written whole** (temp file and rename), so a Ctrl-C of the status view
  can no longer lose its quit mark to a half-written record.
- **The Herdr tab bar runs a view record's kit path only if it is an absolute path to a kit
  checkout**, and shell-quotes it.
- **A finished run's Herdr report is no longer lost when herdr fails while delivering it** (the
  server not yet restored at Herdr's start, say): it stays waiting and is tried again until its 7 days
  run out. The README's Herdr section says when the report is delivered.
- **A failing test's title is quoted and cut to 40 characters** in the requeue and red lines,
  instead of running into the sentence, and a run's `#N waits for ...` lines print under its header.
- **The git guard's scratch-repository allowance needs an absolute `git -C` path**: a relative one
  after a `cd` in the same line, or a `GIT_DIR` assignment, could reach the shared `.git`. A quoted
  path now works, and a variable assignment before `git` (`FOO=1 git push`) no longer hides a command
  from every rule.
- **A test that goes red on the base mid-run is no longer repaired on every branch it fails on.**
  When every failing test is in a file the branch did not change, the gates run once on the base
  tip; red there too, the run prints `base went red mid-run: <test>` once, starts no repair, and the
  closing summary lists the test once under Needs you.
- **A host `pnpm test` leaves no `sandcastle-*` temp directories behind**: each run keeps its temp
  files in one directory it removes on exit, also when interrupted, and fixtures started through
  `test/cli-spawn.ts` end with the test process instead of lingering with parent pid 1.
  `sandcastle doctor` no longer leaves a `sandcastle-mods-*` directory on every run.
- **A passing test file that prints outside `quietly` fails** (a preload, `test/no-stray.ts`), so a
  green gate log carries only reporter lines.
- **The base-red check works for node:test projects, the kit's own suite included**: it reads
  each failing test's file from node:test's `✖ failing tests:` summary, so a base red there no
  longer gets a repair pass on every branch.
- **A branch that breaks a test in a file where the base already has a different failing test
  gets its repair pass**: a failure named only by file (vitest's or jest's `FAIL <file>`) was taken
  for the base's own red. The check reads the base's whole list of failing tests, not the first
  five, and saves each base gate run under the commit it tested.
- **A ticket red on a test another ticket has just fixed and landed merges that fix and gates
  again**, rather than starting a repair whose changes conflict with the fix at landing. A fixer
  sent back at landing that lands on its second try still counts as that test's fix.
- **When the base goes red mid-run, the closing summary counts it under need you**, no longer calls
  the tickets that failed on it "held", and makes fixing the base (naming the test) the first next
  step.
- **Killing `pnpm test` or `test/run-shards.sh` ends the test shards and their processes too**,
  instead of leaving them running after their temp directory is deleted.
- **The image's Codex is never a release npm marks deprecated, one that was unpublished, or one
  newer than npm's `latest` tag.**
- **The run's start estimate includes each landing in a blocker chain, the base gates and
  verify**, and says how many past tickets it priced from. Time a ticket spends waiting for another
  ticket's fix no longer counts towards the status view's usual ticket time.
- **`sandcastle size` counts the sandboxes where branches are merged and gated**, often a run's
  largest; their peaks were never recorded. It prices gate sandboxes at a gate figure and the rest
  at an agent baseline, so it no longer recommends 1 sandbox for a VM that runs 4, limits gates by
  memory and never above the sandboxes, and names each figure and the runs behind it. A gate is no
  longer priced at about 0 GiB from memory read at rest (which also silenced the pool warning), and
  a VM smaller than one gate sandbox is said to fit none instead of getting a negative capacity.
- **The `base gates` line in `.sandcastle/logs/timings.jsonl` has per-gate times and the slot
  wait**, like verify's.
- **Sandboxes run `tini` as PID 1**, so a killed child process is reaped instead of lingering as a
  zombie that process checks still see as alive. Each project's image rebuilds once.
- **`sandcastle doctor` flags a missing `ps` on Linux** (procps, absent from slim images), which
  made the status view show every live run as ended; the install docs list procps.
- **The start line no longer says "Keep awake: on" when the inhibitor fails at once**
  (`systemd-inhibit` with no system bus, in WSL or a container); it says
  `off - systemd-inhibit failed`, and the same for caffeinate.
- **The base check a run makes mid-run counts in the machine-wide pool**, so other runs see every
  live sandbox. While it runs the status header can read one past the cap (`sandboxes 7/6`), and the
  gauge no longer draws a stray free cell then.
- **`sandcastle doctor` on Linux no longer reports `podman-docker` as a failed "Docker running"**;
  it names the Podman refusal and #359.
- **A ticket released when its last blocker lands, or requeued after a conflict or red at landing,
  starts at the next free slot**, ahead of every ticket not yet started, instead of last; this cuts
  the idle slots at the end of a large run. The release line says so (`#N released: its last
  blocker has landed; it starts at the next free slot`), and the same-file start line says what
  happens if the two conflict at landing.
- **A ticket whose branch already holds another ticket's landed fix repairs at once**, instead of
  merging the base and gating again first.
- **A suite run in a sandbox is no longer moved to the background after 2 minutes**, which ended
  the agent without its completion mark and cost a second implement session: the sandbox's managed
  settings set the Bash default and maximum timeout to 15 minutes.
- **The backup repository `.sandcastle/backup.git` no longer grows for good**: at a run's start and
  in `sandcastle clean`, the copy of a branch whose commits are all on the base is dropped, and the
  repository pruned once none is left. A deleted branch with unmerged commits keeps its copy until
  `sandcastle clean --all`.
- **A hung container runtime no longer stalls a run's start for minutes in silence**: the start
  reads `docker info` once, with a 10 s limit shared by the runtime check, the CPU limit and the pool
  warning, and a detached run's child reuses its parent's reading. On Linux no answer stops the run
  (`docker did not answer within 10 s - is the runtime running?`); elsewhere, where a cold start can
  be slow, the run goes on with no CPU limit.
- **A run stopped by the guard says it lands nothing more**, and the closing summary of a stopped
  run reports the tickets as the tracker said during the run.
- **The per-ticket line says `repair made no change`** for a repair pass that committed nothing,
  instead of `repaired=1`.
- **`sandcastle doctor` names the defaults it uses when there is no personal `config.json`.**
- **A status pane moved out of the previous run's Herdr tab is closed** when the next run replaces
  the view.
- **A pause lets the machine sleep across a multi-turn run's turns**: keep-awake is one inhibitor
  for the whole run.
- **A flaky frame comparison in `test/status.test.sh` under load is fixed**, as are timing-bound
  tests that failed on a loaded machine.

## [0.7.0] - 2026-10-04

### Upgrading

- **Run `/sandcastle update` in each project, then start a new agent session.** Its new step checks
  whether an `ANTHROPIC_API_KEY` reaches the project's sandboxes, and a session keeps the skill it
  loaded at its start.
- **Autonomy levels 2, 3 and `drain` now re-run a ticket that merged partly done and is still
  queued**, unless its agent's note says the rest is a person's decision. Move it to the hold label,
  or close it, if you do not want a turn spent on its remainder; a drain stops after the same ticket
  is left partly done in two turns running.
- **The usage guard reads your Claude Code login only when the sandboxes spend a subscription token.**
  With `ANTHROPIC_API_KEY` it now says it does not apply, where 0.6.0 read the host login's plan,
  which has nothing to do with an API key's spend. The run's start line and `doctor --verify` say
  whose plan is read.
- **A run that would spend `ANTHROPIC_API_KEY` now asks first, and a run with no terminal refuses
  without `--api-key`.** If `sandcastle doctor` prints `warn API credits`, `sandcastle run`, `preflight`
  and `lean --measure` ask before they start, and `--detach` or a script needs `--api-key` (or
  `SANDCASTLE_API_KEY=1`). To spend your subscription instead, remove the key from the file doctor
  names (`/sandcastle update` checks this).
- **With `changelog: true`, agents can now give an `Upgrading:` line.** If your project rules tell
  agents to start each line with `Added:`, `Changed:` or `Fixed:`, add `Upgrading:` there, for what
  an existing project must act on (`/sandcastle update` checks this).

### Added

- **The status view's click hint names the key that works in your terminal.** The terminal is
  sensed once, from the attached Herdr client, when the view starts: `cmd-click` in iTerm2 (where
  Ctrl-click is macOS's right-click), `ctrl-click` in Terminal.app and Ghostty, and both elsewhere.
  `"herdr": {"clickHint": "auto" | "ctrl" | "cmd"}` in the personal config.json, or
  `SANDCASTLE_CLICK_HINT`, overrides it; `sandcastle doctor` and `sandcastle herdr configure` say
  which terminal was sensed and which hint the view shows.
- **Agents can suggest an Upgrading note.** With `changelog: true`, a line starting `Upgrading:` says
  what an existing project must act on; the closing summary lists such lines in a block of their own,
  apart from the changes, where an instruction used to be folded into a `Changed:` line or left in an
  agent's prose.
- **Spending an API key is never silent.** Whenever `ANTHROPIC_API_KEY` would reach the sandboxes
  (from either `.env`, even beside an OAuth token), `sandcastle doctor` warns in red, and the run's
  start line, the status view's settings row and the closing summary say it bills API credits;
  `sandcastle run`, `preflight` and `lean --measure` ask first (see Upgrading).
- **Landing gates are timed and estimated.** Each landing gate writes a `landing gates` line to
  `timings.jsonl`; the estimate counts them in the gates-pool sum and takes the landings in a row,
  one after another on the one worker, as a floor on the run's end ("landing gates, one after
  another, set the time"). The status view's `ends ~HH:MM` follows. They took about half of a
  recent 44-minute run, and nothing modelled them.

### Changed

- **The sandbox image has `less`**, which the Herdr log popup pages with, so an agent can check
  the popup's prompt. Every project's image rebuilds once.
- **Ctrl-clicking a ticket in Herdr's status view opens its card**, not its latest raw log: its state
  and how long it has been in it, each pass with its outcome and time, and why it is held, in
  conflict or red. A digit opens that pass's log, whose bottom line says which key closes it (Ctrl-C
  while it follows new lines, `q` or Ctrl-C otherwise, `F` to follow); `t` prints the tracker link,
  and `q`, Esc or Ctrl-C closes the card.
- **A full review sees the ticket's comments and the implementer's `<unmet>` line**, and is asked to
  finish that criterion or restate it, so scope added in a comment is no longer closed as done.
- **The run estimate prices the tickets as their summed figures over the slots**, never shorter than
  the slowest single ticket, where one ticket more than the slots doubled it.
- **The mod's castle loops, in time.** While a ticket is in work it builds one level per 500 ms
  beat, stands complete for seven beats and builds again: a 6-second loop of twelve beats, where a
  16-second hold read as the run standing still.
- **Sandbox agents can no longer use Monitor, ScheduleWakeup, CronCreate, CronDelete, CronList or
  RemoteTrigger.** The sandbox's managed settings deny them, so a pass cannot sit waiting on a
  backgrounded suite, spending tokens and the machine's shared gate slots.
- **`test/full-check.sh` runs the suite in CI's weighted shards** and starts the macOS,
  agent-committer, Linux and scan legs together instead of one after another. The passes running at
  once share the cores, about two per shard; `FULL_CHECK_SHARDS` sets the shards per pass.
- **The git guard's refusal says how to carry quoted text.** Text that only quotes a refused command
  (a heredoc, a commit message, a comment body) can be written to a file and passed with
  `--body-file`, `-F <file>` or `git commit -F <file>`; what the guard refuses is unchanged.
- **A partly-done ticket whose agent says the rest is a person's decision** gets a suggestion to move
  it to the hold label, in the closing summary and the ticket comment, instead of a promise that the
  next run picks it up.
- **The review prompt says a problem named only in prose is lost**: each one is fixed, filed as a
  ticket, or left as an `<unmet>` line.

### Fixed

- **`sandcastle doctor` no longer waits on a slow Docker** for its build-cache line: `docker system
  df` sizes every container's files and took over a minute beside a busy container; the line now
  gets five seconds and is left out after that.
- **The Herdr report popup says `q` closes it**, on its bottom line and in its title.
- **The status view no longer says "closes on push"** for a hand merge already on the remote's base
  branch.
- **A ticket handed back or held for a human prints a line to the run's output** when it happens,
  instead of dropping silently out of the `working:` line until the closing summary.
- **A run killed while Herdr was up gets its closing report in its own tab** even when Herdr restarts
  some time after the kill, not only when the kill and the restart happen together.
- **With two Herdr servers on one machine, only the one holding a dead run's tab acts on it**: the
  other no longer types the report into a pane of the same id, or removes the run's file first.
- **After a Herdr restart, a live run's tab gets its status view back** on the next tab-bar tick, and
  a run that ends after a restart (or is stopped by a closing Herdr's hangup) shows its closing
  report in its tab instead of finishing silently.
- **A status view opened before `sandcastle herdr configure` linked the plugin** shows ticket links
  and the click hint within one redraw, and drops them when the plugin is unlinked.
- **The usage guard finds the Claude Code login when `CLAUDE_CONFIG_DIR` is set.** Claude Code keeps
  that login in the keychain as `Claude Code-credentials-<h>` (the first 8 hex characters of the
  SHA-256 of the directory's path); the guard looked only for the default name, fell back to a setup
  token the usage endpoint refuses, and was off for the run. `doctor --verify` names where it looks.
- **A landing no longer fails with `spawnSync git ENOBUFS`** when the base moved by, or the branch
  changed, more than about 1 MiB of paths (a vendored directory, a mass rename, a generated tree).
- **A review's commit count is its own**: a reviewer whose only commit merged the base in read as
  `commits=1 (review=14)`, counting the base commits the merge brought in.
- **Agents never run the gates to time them.** A ticket that asks for a wall time or a
  before-and-after figure gets an `<unmet>` line for a person: one implementer timed the full check
  four times under load and waited on it for half an hour, slowing every other sandbox's gates.
- **A run ended by `sandcastle stop` or Ctrl-C reads as stopped by a person**: the closing summary
  says "Run stopped by `sandcastle stop`" for a detached run and "stopped by Ctrl-C or `sandcastle
  stop`" in a terminal, where the two cannot be told apart, and the notify line "run stopped by
  ...", not "ended early (exit 1)". Runnable now no longer says "none" above a ticket the run cut
  short.
- **A partly-done ticket is listed under Runnable now while it is still queued**, and a further turn
  takes it (level 1 asks first), so the summary's "the next run picks up the remainder" is what the
  next run does. The status view names the difference from the summary's needs-you count.
- **A dead run's report is typed into its Herdr pane only when the pane is a bare shell**, never into
  an editor, `claude` or a REPL started there since, and only once when two readers see the dead run
  together.
- **A reviewer's rewording of a changelog line replaces the implementer's** instead of showing as a
  second change: a full review restates the branch's whole set of lines, and the summary keeps that
  set. A narrow pass - the review after a repair, a base merge or a conflict resolution - sees only
  its own diff, so it adds lines for what it changed instead of replacing the set.
- **The beyond-Touches note leaves out files only a repair or a conflict resolution changed**, and is
  not printed when the overrun is only test and docs files (the paths stay in the run record).
- **A red requeue line also names an earlier landing that changed a file the failing test imports or
  names**, not only one that changed a file the branch changed. Only the lines that say a test
  failed count (FAIL lines, failing-test lines, pytest's F and E, stack frames, coloured output and
  tsc's error lines included), so a ticket whose module has only passing tests is not blamed.
- **With both `ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` set, the kit named the OAuth token**
  while Claude Code spent the API key; it now names the API key.
- **A held ticket merged by hand whose branch `sandcastle clean` deleted counts as merged by hand**
  instead of asking for a review and merge of a branch that is gone, and reads "merged by hand, and
  closed" once the ticket is closed. A held branch that is gone with no merge on the base is listed
  with no merge command.
- **After a run, the status view shows a ticket merged partly done as partly done** (with "needs a
  person's decision" where the agent's note says so) instead of "queued for the next run".

## [0.6.0] - 2026-10-04

### Upgrading

- **Run `/sandcastle update` in each project, then start a new agent session.** The skill is now a
  router with one file per action, and a session keeps the skill it loaded at its start.
- **Run `sandcastle size` once per machine** while the pool's limits are the defaults: it
  recommends `maxSandboxes` and `maxGates` from the container runtime's VM and, after a run, from
  the memory sandboxes really used. It writes nothing.
- **Inside Herdr, run `sandcastle herdr configure` again if the plugin was linked before this
  release.** The status view's ticket links and its Ctrl-click hint now appear only where the
  plugin is linked, and that run leaves the record the view reads. `/sandcastle update` checks it.
- **`USAGE_CHECK=1` now works on a machine logged in to Claude Code**, even when the sandboxes use a
  `claude setup-token` token, which the usage endpoint refuses: the guard reads plan usage with the
  host's login instead, read-only. `sandcastle doctor --verify` says which credential it would use.
  A project that left the guard off because it had no reading can turn it on.
- **A project that mounts the pnpm store by hand** can switch to `pnpmStore: true`;
  `/sandcastle update` proposes it.
- **A run started by an older kit ignores shares until it ends.** Live runs now split the machine's
  sandbox slots between them, but a run already going when the kit is pulled knows nothing of it
  and keeps taking free slots (it is counted as wanting its concurrency). Let it finish, or stop it
  and start it again, before relying on the split.
- **The personal `config.json` now refuses an unknown key.** A typo such as `"keepawake"` was
  ignored, so the setting never applied; now every command that reads the file stops with the
  nearest real key (`maxSandboxes`, `maxGates`, `keepAwake`, `notify`, `idleMark`). Run
  `sandcastle doctor` once per machine: it names the key.
- **A ticket with an acceptance criterion an agent left undone now merges as "partly done" and
  stays open.** Its merge says `part of` the ticket instead of `closes` it, and the next run takes
  up the remainder; a project's own scripts that read merge subjects for `closes #N` should accept
  `part of #N` too.
- **`changelog: true` is a new project config key**, off by default. A project whose rules keep
  agents out of its changelog can turn it on to have the closing summary gather their suggested
  lines.
- **The log archive is now pruned**: archived files go after 14 days and raw `.jsonl` streams after
  2. Copy anything under `.sandcastle/logs/archive/` you want to keep for longer before the next
  run.
- **Landing now deletes a merge-landed `agent/issue-*` branch**, as it always did a squash-landed
  one, so merged agent branches no longer wait for `sandcastle clean`. Nothing to do; a project that
  relied on finding them should read the merge commit instead.
- **`sandcastle clean` removes only dangling images built by this kit or later** (they carry a
  `sandcastle-kit=1` label). Images left by an older kit are not touched: run `sandcastle build`,
  then `docker image prune` by hand once if `sandcastle doctor` shows a large build cache.

### Added

- **The machine pool shares itself fairly between projects.** A freed sandbox or gates slot goes to
  the run that has waited longest, across projects: a run that just freed one no longer takes it
  straight back while another project's run waits for the first to drain. Live runs also split the
  sandbox slots by **share**: equal parts between the runs that want slots, each never more than
  its **demand** (its tickets in a sandbox or ready to start, plus one for a waiting landing), a run
  that needs less releasing the rest to the others. Nothing is taken back: a run over its share
  keeps what it holds and shrinks as tickets finish. The status header's `this run` row shows
  `wants 4 · share 3`, and a ticket held back says `waits for the run's share`. Gate slots have no
  shares.
- **A run that starts beside another says how the machine is split.** Its start line names each
  other live run's project, slots and demand, this run's share and, when no slot is free, a rough
  wait for its first (`webshop is live (6 slots, demand 5): this run's share is 3; ...`); a run from
  an older kit is named as one that ignores shares. The estimate divides by the share while another
  run is live, and the skill quotes the line before confirming the start.
- **`sandcastle cap`** limits a live run's share while it runs: `cap N` caps this project's run at
  N sandbox slots, `cap off` lifts it, a bare `cap` prints demand, share and cap, and
  `--project <name>` acts on another project's run from anywhere. The cap only lowers the share,
  frees its slots to the other runs and ends with the run. The status view shows it
  (`wants 4 · share 3 · cap 3`), and the Herdr tab bar shows each live run's share.
- **The status view has a settings row** under the run band: the autonomy level lit among the
  others and the turn out of the level's cap (`autonomy 0 1 2 [3] drain · turn 2/3`), repair
  attempts (`repair 1`), concurrency after the machine cap (`concurrency 6 (asked 8)` when it
  clamped), cross-review with its model and effort, and the usage guard with its threshold
  (`● usage-guard 90%`, or a warning `(no reading - not guarding)` when it has no reading). Settings
  that are off are greyed and drop below 80 columns. Between runs it shows what the next run would
  use, prefixed `next run:`. Each turn's run record carries the settings, so `sandcastle run` and
  `sandcastle status` resolve them the same way; a record from an older kit draws no row.
- **The closing summary names the run's settings, and the switch that would have helped.** A
  Settings line sits under the headline; a level-0 run that left tickets it could run again
  suggests `AUTONOMY_LEVEL=2` (or `drain`), and a usage guard that had no reading says the run was
  not guarded. Nothing else is suggested, and the skill relays the hint as written.
- **An idle mark between runs in the Claude Code mod.** In a project `sandcastle init` has set up,
  the mod draws `sandcastle` in sand, one row above the prompt led by a castle tower (`♜`), and when
  tickets are ready (queued, no open blocker) it reads `sandcastle · 4 ready - /sandcastle run`. The
  count comes from `sandcastle queue --json`, read in the background and cached per project for
  every session on the machine: at most one tracker read per project every 10 minutes, plus one when
  a run ends and when you use `/sandcastle`. A failed read keeps the last count for an hour and
  never shows an error. The live band replaces the mark during a run.
- **`/sandcastle-mark`** controls the idle mark with no model turn: `dismiss` takes the count off
  until a new ticket becomes ready, `hide` turns the mark off in this project until `show`, and a
  bare `/sandcastle-mark` says which applies and how old the count is. `"idleMark": false` in the
  personal `config.json` turns it off everywhere; doctor reports a value that is not a boolean. The command's
  typeahead shows its choices: `/sandcastle-mark [dismiss|hide|show]`.
- **An acceptance criterion left undone is reported, not merged over.** Every criterion, and any
  regression the branch causes, is now in the agents' scope. An agent that still leaves one undone
  says so in an `<unmet>` line; the branch lands if green, but the ticket stays open with a comment
  naming the criterion, its merge says `part of` rather than `closes`, and the closing summary lists
  it under Needs you as `merged, partly done`. A ticket used to merge as plain "merged" with nothing
  telling you. A branch that lands in a later run keeps its criterion.
- **`changelog: true` gathers the agents' changelog lines into the closing summary.** For a project
  whose rules keep agents out of its changelog, the implement and review prompts ask for each line
  in a `<changelog>` tag (`Added:`, `Changed:` or `Fixed:`), and the summary lists the merged
  tickets' lines under Done, grouped, instead of leaving them scattered across the agents' logs.
- **The readable agent log shows failed tool calls.** Each tool result that errored or exited
  non-zero adds one `! error: ...` or `! exit N: ...` line; the library left them out, so a log read
  to find why a ticket went wrong showed only the agent's next line. These lines never count as a
  usage limit.
- **`sandcastle clean` removes exited sandbox containers and the kit's dangling images**, which
  were never cleaned up and could hold several GB each. The kit's images now carry a
  `sandcastle-kit=1` label so another project's images are left alone, and `sandcastle doctor`
  shows the Docker build cache's size with a prune hint.
- **`sandcastle init` writes `pnpmStore: true`** and the kit runs `pnpm store path` on the host at
  run time, so the committed config holds no host path. A literal macOS store path in the config
  was a mount that did not exist for a teammate on Linux.
- **`queue --lint` flags blockers listed under a heading.** A `## Blocked by` heading over `- #12`
  items is not read, so such a ticket started before its blocker landed with nothing saying so;
  the lint now names it under problems.
- **The review agent checks the docs for old behaviour.** A change to what the project does now has
  the reviewer grep the README, docs, agent instructions and skill files for wording that described
  the old behaviour, and fix what is now false. The audit's docs lens checks the same.
- **`sandcastle size`** recommends the machine pool's `maxSandboxes` and `maxGates` from the
  container runtime's VM, names the figure that set each, shows the current limits and advises on
  the runtime's own CPU and memory settings. It writes nothing. Once a run has been measured, it
  sizes sandboxes from the peak memory they really used (read inside each sandbox), not an assumed
  1.5 GiB. `sandcastle setup` and `doctor` point to it while the pool's limits are untouched defaults.
- **Protected paths are flagged before a run.** `sandcastle queue --lint` and `sandcastle requeue`
  warn when a ticket's `Touches:` line names a protected path (or its kept branch changed one): it
  will always be held for a human merge. Nothing is refused.
- **A runaway agent pass is flagged.** The status view marks a pass that has run three times its
  usual time in this project with `3x over, usually Nm` in red; AGE still turns red at twice.

- **A dead run's Herdr tab shows its closing report after a restart.** When Herdr comes back after
  a run was killed outright (the machine went down, or a `kill -9`), the plugin's next tab-bar tick
  puts `sandcastle report` in that run's status pane, once. A tab adopted from your own terminal is
  left alone. A run that ended or stopped on a signal leaves no trace to tick on, so it is not
  covered yet.
- **The run estimate counts the gates pool.** When the tickets' gate runs, shared over `maxGates`
  slots, take longer than the sandboxes do, they set the estimated time and the line says so; a
  large run was priced as if its gates never waited.
- **`sandcastle doctor --verify` names the usage guard's credential** and the HTTP status the usage
  endpoint answers it with, never the token.

### Changed

- **The run estimate prices each ticket from its implement model's history**, so a run of
  Opus-labelled tickets is no longer estimated at the Sonnet pace of the last runs (one was 10x out
  on tokens). A model with no history here falls back to the overall median and the line says the
  estimate is low; a chain now reads `N tickets in sequence`, not `a chain of N runs`.
- **Issues opened during a run read "opened during this run"** in the closing summary, not "filed by
  an agent", since agents use your own `gh` token; a finished run's window ends at its finish, so a
  later issue is no longer listed every time `sandcastle report` is read, and the header counts them
  as `N to triage`.
- **A re-run's conflict resolution is its own phase, `resolve`**, with a `resolve-<n>` sandbox and
  log and its own `timings.jsonl` line, in the status view, Herdr panes and report. It ran as
  "implement", appending to the implementer's log and pulling the usual implement time down.
- **The requeue line says the ticket is tried again in this run**, not that "its pipeline runs
  again": the second attempt is often land-only, which the next line says.
- **The agent log's closing line reads `Tokens processed (all turns): Nk`**; it said "Context
  window", but it is every turn's input and cache tokens added up.
- **The implement prompt tells the agent to run gates in the foreground to a file and to prefer
  the Edit tool**, after agents polled a background test run with `sleep` and edited with scripted
  replacements that silently did nothing on a missed match.
- **The skill's ticket-writing guidance**: a `Touches:` line names only files an agent may edit
  under the project's rules (a forbidden `CHANGELOG.md` there gave false overlap lines), existing
  paths as they are with new files marked new in the prose, and evidence goes in the final message
  or a ticket comment, since a run opens no pull request.
- **`sandcastle requeue` reminds you to give GitHub a few seconds** before `sandcastle run`, when it
  changed a label: GitHub's label search can miss a ticket labelled moments earlier, and the run
  then leaves it out silently. The README and the skill say the same.
- **Doctor reports another kit checkout on PATH as a note, not a FIX.** Run from a clone or worktree
  of the kit, it advised relinking PATH to that checkout, which would hijack the installed kit; it
  now says `./bin/sandcastle` runs this one.
- **A short status pane shows the wordmark alone**, not a castle cut to a one-row slab that read as
  a broken logo.
- **The README says more about what a run proves and holds.** A run's gates prove Linux only (a
  branch green there can be red on macOS or Windows; it suggests a CI job or a host-side check), a
  held conflict resolution is explained with what to look at and how to go on, and the install
  guide no longer says an open session picks up a pulled skill.
- **The usage guard reads plan usage with the host's Claude Code login**, read-only and never
  refreshed (the macOS keychain, or `.credentials.json` in the Claude config directory), and falls
  back to `CLAUDE_CODE_OAUTH_TOKEN`. The usage endpoint answers a `claude setup-token` token with
  HTTP 403, so the guard had nothing to read with one.
- **Ticket links and a new `ctrl-click a ticket for its log` hint appear in the status view inside
  Herdr only once the plugin is linked** (`sandcastle herdr configure`): without it a click did
  nothing. `SANDCASTLE_LINKS` still overrides.
- **The Touches overrun note folds tests and docs into counts.** Edited test files read "+N test
  files" and docs paths (`*.md`, `docs/`, `skill/`) "+N docs files", other paths in full, so a
  source-file overrun is no longer buried under the tests and docs every change must edit; it used
  to flag almost every ticket. The run record keeps every path, and the closing report separates a
  ticket's title from the note ("<title> - beyond Touches: ...").
- **A red requeue line names the failing gate and tests**, and names a landed ticket only when it
  changed a file the branch also changed; otherwise it says "red on the merged tree".
- **The run estimate is a range**, from the median to the 80th percentile. It prices carried
  branches (ahead of the base, often conflicting) from earlier carried tickets, apart from fresh
  ones, and counts a `Blocked by` chain's own times, so a run of carried branches is no longer
  priced at about half its real cost.
- **Agent tags are read only on lines of their own.** `<changelog>`, `<ungated>` and `<unmet>` named
  in an agent's prose (or inside a code block) no longer count as the tag.
- **The website shows more and says less.** The status window sits beside the headline; the night's
  log is a sky you can wind back and forth, the moon crossing it as a castle is built from the
  run's tickets; how it works, safety, long runs and the skill are each a picture, with the detail
  folded away beneath it. It also shows one of the kit's own runs from its record (18 tickets, their
  minutes and tokens, each a public issue), compares the kit with wiring Claude Code up by hand, and
  answers four more questions: your own work in the repository, a green branch that is wrong, merge
  conflicts, and a ticket that tries to steer an agent.
- **Herdr's sidebar row and tab bar lead with the mod's castle tower (`♜`), in plain text**, not the
  🏰 emoji: the same mark the Claude Code mod draws, in the terminal's own font and colour.
- **The `/sandcastle` skill loads only what the action needs.** `SKILL.md` is now a short router
  and each action's steps live in a file of their own (`init.md`, `queue.md`, `run.md`,
  `status.md` beside `audit.md` and `update.md`), so a `status` check no longer loads the
  init, queue and run instructions. The ticket-body rules (blocker line, `Touches:`, evidence)
  are written once, in `queue.md`, and the audit follows them; long steps such as the run's
  pre-start check are broken into checklists. An open session keeps the skill it loaded, so
  start a new one after updating.
- **The README opens with the kit's logo** - the pixel castle and wordmark, and the castle as a
  terminal draws it - in place of the plain heading.
- **Each outcome in `.sandcastle/logs/outcomes.json` carries a kind** (merged, conflict, red, held
  and so on) beside its line, and the status view, the closing summary and the autonomy loop read
  the kind rather than matching the wording. What a run says about each ticket is now worded in
  one place, so the run record, the status view, the summary and the tracker comment cannot
  disagree. Nothing to do: an older run's entries are shown with their line as before.

### Fixed

- **A project's `setup` steps run in order.** Sandcastle starts every sandbox hook at once, so with
  `pnpmStore` the store-dir step raced the install, which then filled a store of its own, and any
  setup whose steps depend on each other could fail now and then. The steps now share one hook.
- **Agents run the gates in the foreground with the longest timeout.** Claude Code's 2-minute default
  moved the suite to the background in a fifth of the passes, and an agent then waited minutes on a
  poll that never ended; the review, repair and resolve prompts had no rule at all.
- **The run prints each landing's result** (`#270: merged.`): a run that spent its last half hour
  landing printed nothing between the last agent pass and the closing summary.
- **A landing's gates wait as `<project> #N landing gate`**, not under the branch gates' label, which
  read as if a green ticket had gone back to gating.
- **The status view counts a landed ticket's own commits**, without the base merged into its branch,
  as the report does, and marks a ticket landed with a criterion left undone `partly done, ticket
  open` instead of a plain `landed on main`.
- **The shared-file lines print under the run's ticket list**, not before its header.
- **A carried green branch's line no longer says it gets no review**: one that conflicts at its base
  merge still gets the resolver and the narrow review of the resolution.
- **`sandcastle doctor --verify` asks the usage endpoint once per token**; it asked twice for the
  same one, and the endpoint is rate-limited.
- **A red landing reads its base from the merge it made before the gates ran**, so a gate that moves
  `HEAD` cannot change whether a requeue skips its gate run.
- **A killed run's recycled process id no longer holds the run lock or a machine slot.** The next
  `sandcastle run` of the project refused with "Another sandcastle run of this project is live" for
  as long as the unrelated process lasted; the run lock and slot locks now check the process is the
  kit's, and keep a lock when `ps` cannot answer.
- **A requeued ticket that lands on its second attempt counts its first review's commits**;
  `commits=3 (review=0)` contradicted the reviewer's commit still on the branch.
- **The log archive is pruned.** `.sandcastle/logs/archive/` only grew (about 17 MB a day); archived
  files now go after 14 days and raw `.jsonl` streams after 2, the readable `.log` staying.
- **Merged agent branches are deleted at landing in merge mode too**, not left for
  `sandcastle clean`, by a run and by `sandcastle land`; they piled up in `git branch` and the
  status view. A branch a kept worktree holds is told and left.
- **The kit's own tests are faster and cannot hang.** The `--help` checks run in process (they took
  a third of the test gate), every test that starts the kit does it through one helper with the
  launcher's Node flags and a time limit (one stuck exit hung `pnpm test` for good), and passing
  tests no longer print stray lines into green gate logs.
- **The tip backup no longer grows with every run.** Each fetch into `.sandcastle/backup.git` sent
  the whole history as a new pack (about 50 MB after 30 runs, with no refs left); it now keeps the
  base branch for thin fetches, prunes itself once no agent branch is left, and runs its git calls
  with auto maintenance off, so the prune cannot fail on git's own background lock and ends with
  one pack. Nothing to do.
- **`pnpmStore` mounts the host's store-dir**, not its versioned `vN` directory, so sandboxes install
  from the host's own store instead of building a second one nested inside it. `/sandcastle update`
  checks a project that mounts the store by hand.
- **Doctor checks the kit's own checkout as a project** when it has a `.sandcastle/config.ts`,
  instead of skipping every project check as "not inside a project".
- **The idle mark's count follows triage.** It is read again when the turn that used `/sandcastle`
  ends, not only when the skill starts, so tickets labelled during triage show within about 15 s.
- **A held branch merged by hand reads "merged by hand; closes on push"** in `sandcastle report`
  (under Done) and `sandcastle status`, and `sandcastle queue` words its dependants as waiting for a
  blocker merged locally. It used to read as a branch the agent handed back with no commits.
- **A held conflict resolution reports what it is.** Its outcome, history and run record carry the
  real commit count and gate results, not `commits=0` and blank gates, and Needs you gives the real
  reason (the resolution edited files git had merged cleanly), not "changes <files>".
- **A carried branch is not redone in full.** A branch that is only a base merge or a held
  resolution past its last green head lands without being re-implemented and re-reviewed; a merge
  carried from an earlier run gets the narrow review first.
- **The pool tests take about 2 s**, not 10-100 s, and no longer slow the test gate or flake under load.
- **Gate time no longer counts the wait for a gates slot.** The wait is recorded apart as `waitMs`
  in `timings.jsonl`, so usual times, the "twice the usual" age and the estimate stop counting it.
- **The idle mark steps aside for a run this session follows in another directory.** It hid only
  for a run of the session's own project, so a run started from a second clone drew its castle and
  counts under a `sandcastle · 13 ready` that no longer meant anything. Any live run the band draws
  now hides it; when that run ends the mark returns and its count is read again at once.
- **A branch red at landing no longer shows as ready after the run.** The status view read the
  outcome "red when merged" (and "red again ... after a requeue") as nothing it knew, and drew the
  row as ready to land; it now shows gate red, like a red pipeline.
- **A red or no-change ticket is no longer recorded as "lands on a later run".** When the `.git`
  check failed just as a pipeline ended, the check's error replaced the pipeline's result, and the
  ticket was recorded as a finished green waiting to land. It now keeps its own ending.
- **The summary of a run that stops during landing says "red together" and gives no merge commands
  for a ticket a person took back.** Landing outcomes are recorded as each ticket lands, not only
  when the run ends.
- **A run killed with its process id reused no longer reads as live.** The status view, the Herdr
  tab bar, the closing summary and `sandcastle wait` checked only that the pid existed, so a
  recycled pid kept a dead run "live" (and `sandcastle wait` waited on an unrelated process). Every
  view now also checks that the process is the kit's.
- **`sandcastle clean` unlocks each sandbox worktree only as it removes it**, and only those under
  `.sandcastle/worktrees/`, instead of unlocking every live sandbox's worktree before it starts.
- **Suggested changelog lines are not repeated or cut off.** The closing summary showed a change
  several agents each described once per agent, and could show an agent's whole final message as
  one line; a line that is too long, spans list items or holds a commit sha is now left out with a
  note.
- **Every sandbox has a git identity before any gate runs**, so a test that makes a commit gives
  the same result at landing, in the base gates and in a requeue's gates as on its branch, instead
  of failing with "Author identity unknown" where no agent had worked first.
- **A requeue on a base that has not moved goes straight to the repair**, fed the landing gate's
  failing output, instead of running the same red gates again.
- **A ticket repaired in both attempts around a requeue reports `repaired=2`**; the requeue reset
  the count.
- **The git guard no longer refuses a `git branch` command because a later command on the line has
  `--no-ff`.** Deleting or force-moving an agent branch is still refused.
- **The gates wait line names the project** (`<project> #N gates`), as the landing one does.
- **The archive line gives the raw-stream limit its unit**, and an empty `XDG_CACHE_HOME` is read
  as unset, so the machine pool's slots directory is never relative to the current directory.
- **`landing.test.ts` no longer waits on a live run's slots**: it uses a cache directory of its
  own, so it cannot hang, or show up as another run, while a run holds the machine.

## [0.5.0] - 2026-10-02

### Upgrading

- **Run `/sandcastle update` once in each project, then start a new agent session.** It pulls the
  kit, rebuilds the project's image, rewrites the update record in its new form (the release and
  the notes acted on, readable without git) and checks that `.sandcastle/.gitignore` holds `.env`,
  `logs/`, `worktrees/`, `.run/` and `triage/`. The skill is a link into the kit, but a session
  keeps the skill it loaded at its start, so only a new session reads the corrected instructions.
- **The Claude Code mod needs Claude Code 2.1.287 or newer** (`claude --version`). It is linked, not
  copied, so the pull updates it and an open session reloads it; its band is now three rows tall.
  Without the mod, nothing changes. `sandcastle doctor` lists it with its one-line link if it is
  not set up.
- **Node 22 or newer.** `package.json` now says so, and `pnpm install` warns on an older Node.
- **`autonomy: "drain"` is for tickets that conflict across turns, not for `Blocked by` chains.** A
  chain whose links are all queued drains in one run at any level. A project that set `drain` only
  for its chains can drop it; nothing breaks if it stays.

### Added

- **`sandcastle --version`.** Prints the kit version: the release, and in a clone that is past it
  or has local changes, how far and at which commit (`0.4.2 +1 (1c4f46f)`). Doctor's first line
  now names it too, so a report of a problem says which kit it came from.
- **`sandcastle queue` shows a ticket's own implementer.** A ticket whose `model:` or `effort:`
  label sets its implementer reads `[implement <model>/<effort>]` after its title. The README and
  the skill state the order: the ticket's label, then `IMPL_MODEL` / `IMPL_EFFORT`, then the
  config, then the kit's default. To override a label for one run, remove the label.
- **Doctor says when the project is another checkout of the kit** than the one running. It names
  both paths, and says that `./bin/sandcastle` runs this one.
- **A drain names the tickets queued after it started.** Its closing lines list each one, for
  the next `sandcastle run` to take.

### Changed

- **The mod's castle stands taller and builds while a run works.** The band above the prompt draws
  the status view's whole three-row castle, so the battlements stand a row above the run's text.
  While a ticket is in work the castle builds from level sand and holds complete for most of each
  18-second cycle; with nothing in work it stands still. The frames run on a timer of their own,
  apart from the 3-second read of the run record. The band is now three rows tall.
- **The update record keeps the Upgrading notes, not a kit commit.** `sandcastle updated` now
  records the release and every note acted on, so doctor and a run can tell what is new in a
  shallow clone, a kit outside git or another clone of the kit - where a commit could not be read
  and the project was told it had no record, or heard nothing. An older record keeps working while
  git can read its commit, and the next `sandcastle updated` rewrites it.
- **`package.json` names Node 22 or newer** (`engines`), so `pnpm install` warns on an older Node
  before doctor does.
- **The status view draws light rules at every seam.** The rules above the headings and above the
  legend are no longer double lines, and a column bar that lands within 4 columns of a bar in the
  band above snaps onto it, so the two meet in one joint. The website's demo matches.
- **The Herdr plugin's Ctrl-click log popup follows the log live** once the log is longer than
  the popup, and Ctrl-C closes it. A shorter log opens at its top, as before.
- **The run estimate counts the in-run `Blocked by` chain.** When the chain is longer than the
  tickets over the slots, it sets the time, and the line says `(a chain of N runs in order)`.
- **`USAGE_CHECK=1` with a token that cannot read plan usage (HTTP 403)** says at the start that
  the guard is off for this run, and does not ask again. `sandcastle doctor --verify` warns about
  it beforehand. A failed reading for any other reason is no longer cached for ten minutes: the
  next ticket asks again, as the start line says.

### Fixed

- **`queue --lint` no longer counts blocker depth as turns.** Its estimate says one run, with the
  chain's tickets one after another in it, since dependants start as their blockers land.
- **A change to `AGENTS.md` or `CLAUDE.md` beside an added file is not a Touches overrun.** A
  ticket that adds a module adds its row to the layout table, so the report and the close comment
  no longer name it; on a branch that adds nothing it still counts.
- **`sandcastle <command> --help` (or `-h`) prints that command's help and runs nothing.**
  `clean --help` used to run the clean and delete the agent branches. A help flag counts anywhere
  in the arguments, `queue --help` shows the `queue --lint` entry too, `sandcastle herdr ... --help`
  works the same way, and `sandcastle help` no longer ends with four lines of the code's comments.
- **A detached run keeps the run before's output.** `.sandcastle/logs/run-output.log` is moved to
  `logs/archive/` when the next detached run starts, where it used to be overwritten.
- **The run's first line says how many tickets run at a time**: `1 ticket(s), 1 at a time`, where
  it said `5 at a time` for one ticket.
- **The Herdr log and report popups' bottom line is readable on any theme.** `less` drew its prompt
  ("Waiting for data..." while following a log) with the standout colours of the user's own
  `LESS_TERMCAP_so`, which could come out as yellow on light blue; the popups now use the
  terminal's own standout.
- **A test file a ticket adds no longer reads as a change beyond its Touches line**, in the report
  or the close comment. Its name cannot be known when the ticket is written. A modified test file,
  or a file added outside the conventional test paths, still counts.
- **The skill, README and install guide match what the kit does now.** A `Blocked by` chain of
  queued tickets drains in one run, so `drain` is recommended for tickets that conflict across
  turns rather than for chains; a detached run's estimate and drain lines are in
  `.sandcastle/logs/run-output.log`; the held, withdrawn, `uncommitted`, `stalled` and `left over`
  states, the 50 MB hold, `queue --lint`, jq as a requirement and the three-row mod band are
  described as they are; the update action checks every path `.sandcastle/.gitignore` needs.
- **The skill states two rules agents kept getting wrong.** A `Blocked by` ref must sit on the
  same line (a list under a `Blocked by:` heading is not read); a drain's later turns run only what
  the turn before left conflicted or released. The README's `SANDCASTLE_HERDR_VIEW` row now says
  it turns off the whole Herdr view, not a per-sandbox tab.
- **The Claude Code mod follows a run its session started in another directory**, such as a
  second clone or a monorepo package: the band, the needs-you notice and the end prompt work by
  the session id each run records. Every run now registers in the machine-wide live-runs
  directory, with or without Herdr.
- **A ticket that conflicts or goes red at landing after a usage or plan limit stopped the run is
  not requeued.** It ends conflicted or red, and the next run picks it up, where it used to be
  told it would "run again in this run".
- **A refused host git write stops new attempts at once**, not only through the landing worker.
- **A sandbox's Herdr pane closes once the run has stopped**, instead of staying open as if busy.
- **A `.git` change found while a landing waited for its own check no longer lets that ticket
  land.** The landing worker checks for a safety stop again once its check returns.
- **`sandcastle status 0` fills the terminal's width** like the live view, instead of drawing 80
  columns in any pane. Without a terminal it still uses `COLUMNS`, or 80.
- **Ctrl-C, a hangup or `sandcastle stop` can no longer leave a run hanging after it has written
  its end.** On Node 24, `process.exit` could deadlock with one of V8's background compile jobs
  (nodejs/node#66171): the exit handlers ran, then the process never ended, and a second Ctrl-C
  did nothing. A run now ends on a signal by sending that signal to itself once its exit handlers
  have run. The launcher also turns off Node's concurrent Maglev and Sparkplug compilers until
  Node ships the fix. A detached run stopped by a signal before it was going reports 130 or 143,
  as the shell would, not a bare 128.
- **`sandcastle wait` no longer returns at once with exit code 0** when it starts in the moment
  between a run releasing its lock and writing its exit code. It also follows the live pid
  recorded in run.json.
- **A waiting ticket's note stays right once its in-run blocker ends.** For a ticket that also
  waits outside the run, a blocker that landed drops out of the note, and one that ended any
  other way reads `(not in this run)`, where the note used to say `(lands this run)` until the
  run ended.
- **A requeued ticket's second attempt names its first attempt**, not "an earlier run".
- **The reviewer's check-by-hand note is kept up to 2,000 characters**, cut at a word with `…` and
  a pointer to the review log. It used to be cut to 200 characters per note and 300 in all,
  mid-word.

## [0.4.2] - 2026-10-02

### Added

- **Agent branches are checked and backed up.** The run's `.git` check now covers each
  `agent/issue-*` tip: a branch a sandbox deleted is restored from `.sandcastle/backup.git`, a
  moved tip for a ticket that is not running stops the run, a worktree record rewritten by
  `git worktree repair` is named, and a deleted or moved base stops with the `git update-ref`
  that restores it.
- **A managed Claude Code hook guards the shared `.git` inside every sandbox.** The kit's
  `container/` is mounted read-only at `/etc/claude-code`, and its hook refuses commands and
  writes that would damage the shared `.git`: `update-ref`, `gc`, `prune`, `push`,
  `reflog expire`, `worktree prune` and `repair`, deleting `agent/*` branches, and `rm`, `mv` or
  Write inside it. It reduces accidents; the host-side checks remain the protection.

### Fixed

- **A live run's header in the status view says when it ends** (`ends ~HH:MM`), never when it
  lands.
- **The closing report lists tickets requeued during the run** (the `Requeued:` line and the
  run-again next step). It looked for a ticket state the kit never writes.
- **The Herdr sidebar counts a ticket left uncommitted as needing you**, as the status view and
  the Claude Code mod do.

## [0.4.1] - 2026-10-02

### Upgrading

- **Run `/sandcastle update` once in each project.** It ends with the new `sandcastle updated`,
  which records the kit's commit for that project; from then on doctor and runs say when a pull
  brings Upgrading notes the project has not had, so a kit update is never missed. Until a project
  has been updated this way, doctor and runs say it has no record.
- **The hold label is now `ready-for-human`**, Matt Pocock's name for the role, instead of
  `needs-human`. A run that holds a ticket for a person (a risky path, an agent's hand-back) adds
  `ready-for-human`, creating it if missing. A ticket still carrying `needs-human` stays held, and
  `sandcastle requeue` takes either off. To keep `needs-human`, map `ready-for-human` to it in
  `docs/agents/triage-labels.md`; otherwise `/sandcastle update` offers to move open tickets across.

### Added

- **A pulled kit says what a project has not acted on yet.** `sandcastle doctor` in a project lists
  the changelog's **Upgrading** notes that project has not had since its last update, and
  `sandcastle run` warns about them in one line, until `/sandcastle update` records the kit's commit
  with the new `sandcastle updated` (per project and machine, in `.sandcastle/.run/`). A project with
  no record yet is told to update once; `sandcastle init` records a new project as up to date.

### Changed

- **Every triage role is read from `docs/agents/triage-labels.md`**, not only the queue label: the
  hold label (`ready-for-human`), the label agents put on the follow-ups they file
  (`needs-triage`), and, for ticket files, the `wontfix` status as done. A repo that renamed one
  needs no setting; without the file the kit uses Matt Pocock's names.

## [0.4.0] - 2026-10-02

### Upgrading

- **Run `/sandcastle update` in each project, then start a new session.** The update pulls the
  kit, which updates the `/sandcastle` skill too (it is a link into the kit), and rebuilds each
  project's image. A Claude Code, Codex or OpenCode session that was already open keeps the skill
  it loaded at its start, so v0.4's run action (detached runs) needs a new one.
- **The kit now ships an optional mod for Claude Code** (2.1.287 or newer) that shows a run in
  the session that started it and tells that session when the run ends. Nothing changes until
  it is linked: `sandcastle doctor` lists it as `opt` with the command, and `/sandcastle update`
  offers it. It is code that runs inside Claude Code with your permissions; the README's "The
  Claude Code mod" says what it reads.
- **A run now lands each ticket as soon as it goes green**, on one landing worker beside the
  pipelines, instead of landing everything at the end. A branch that does not already hold the
  current base is merged and gated in a sandbox before the base moves. If that merged tree is red,
  the ticket is not landed, and the summary names the tickets it is red with. While landing runs,
  pipelines leave one machine-wide sandbox slot free for it, so a run may start one sandbox fewer
  than `CONCURRENCY`.
- **A ticket whose blockers are all in the same run now starts in that run**, once its last
  blocker has landed and been closed, instead of waiting for the next run. A chain of `Blocked by`
  tickets can drain in one run, so a run may take longer and spend more than before. A ticket
  that also waits on anything outside the run still waits for a later one.
- **Tickets whose files overlap now start together**, and landing resolves the overlap (with
  the requeue above), instead of one waiting for the next run. A ticket is held back only for a
  file git cannot merge (a lockfile, a `generated` path, a minified file) that a ticket in flight
  also changes, read from its branch and its `Touches:` line, and it starts when that ticket
  lands or leaves the run. The start lists each mergeable overlap. Give tickets a `Touches:`
  line (format in the audit action) so the hold sees files a new ticket will change.
- **Autonomy level `drain`** (`autonomy: "drain"` or `AUTONOMY_LEVEL=drain`) keeps taking turns
  until the queue is drained, and stops with the cause named on no progress, the same ticket
  conflicting in two turns running, a red base or verify, a usage limit, a stopped run, or after
  20 turns. It suits a queue of `Blocked by` chains; levels 1-3 are unchanged.
- **Everything people and agents read says "ticket", not "issue"**: the status view's column,
  the summary, the prompts, the skill and the docs. `TICKETS=` names the tickets to run;
  `ISSUES=` still works (with `TICKETS` winning when both are set). Branch and log names
  (`agent/issue-N`, `agent-issue-*.log`), run-record fields and `{{ISSUE_NUMBER}}` are unchanged,
  so scripts that read them keep working.
- **Inside Herdr, sandbox panes are now off by default.** A run is one agent on its status
  view's pane: working, then blocked or idle at the end, beside the workspace's progress and the
  tab bar entry. `herdr: { panes: "all" }` in the config, or `SANDBOX_PANES=all` for one run,
  brings back a pane per sandbox.
- **The agent skill now starts a run detached** (`sandcastle run --detach`) and waits for it with
  `sandcastle wait`, so the run outlives the agent's session and no longer opens beside it. A run
  typed in your own terminal is unchanged. A detached run refuses autonomy level 1, which asks
  its question on the terminal.
- **A ticket that conflicts or goes red at landing is sent back once, in the same run.** Its
  pipeline merges the base in, resolves, gates and gets a narrow review, as a re-run does, so
  the run spends that pass now rather than on the next run. A second conflict or red holds it for
  the next run, naming the tickets of both attempts.
- **The base check now runs the repo's `pre-commit` and `commit-msg` hooks** (with `git hook
  run`, nothing committed) in the base-gate sandbox, and stops like a red gate when one refuses.
  A project whose hook needs a tool the image lacks now stops before any agent starts, instead
  of every agent's commit being refused. Add the tool to `.sandcastle/Dockerfile`, then run
  `sandcastle gates`. Git older than 2.36 skips the probe with a note.
- **A blocker closed as not planned now holds its dependants.** Before, it counted as done and the
  dependant started without the work it waited for. Reopen the blocker, or remove its
  `Blocked by` line.
- **The kit's own commits during a run are no longer signed**, even with `commit.gpgSign` on: a
  signing program is one a sandbox could replace in `.git/config`. This covers landing merges and
  ticket-file commits. Your own commits are unaffected. A repo that requires signed commits on its
  base branch needs them signed before pushing (for example `git rebase --exec 'git commit
  --amend --no-edit -S'`), or landing by hand.
- **Inside Herdr, a sandbox's sidebar entry is now named after its ticket** (`#12 Add CSV
  export`), not `sandbox`. A script that matched the display name `sandbox` should match the agent
  label `sandcastle` instead.
- **The kit has an opt-in Herdr plugin.** `sandcastle herdr configure` links it and adds its
  sidebar rows, tab bar entry and three keys to Herdr's `config.toml`, after showing the block and
  asking; `--remove` takes all of it out. `/sandcastle update` offers it when doctor says it is
  missing. Herdr 0.9.3 or later.

### Changed

- Landing and the pipeline queue moved out of `burndown()` into `src/landing.ts` and
  `src/schedule.ts`.
- The host git of a run now has `gc.auto=0`, so a landing merge never starts maintenance while
  sandboxes add worktrees.
- The start-of-run estimate and the status view's `usually` times come from the last three
  runs (widened until they hold five tickets), not the project's whole history.
- Inside Herdr, a run reports each sandbox's step and time in that step, and its workspace's
  progress (`🏰 4/9 · 1 needs you`), to the sidebar. Herdr keeps none of it across a restart, so it
  is sent again every minute, and it expires a few minutes after a run that was killed.
- Inside Herdr, the status view links each ticket to its latest log (OSC 8), for the plugin's
  Ctrl-click; `SANDCASTLE_LINKS=0` turns the links off.
- Inside Herdr, a run at autonomy level 1 marks its own pane as blocked while it asks whether to
  run tickets again, so Herdr's sidebar and notifications say it is waiting for you.

### Security

- **In-run landing is hardened against live sandboxes.**
  - The landing writer accepts a moved base only when its own write made it: a merge holding
    exactly the gated tree, or a ticket file's commit. A base moved by anything else during a
    write - a `gh` call takes seconds - stops the run instead of being taken as the kit's own.
  - A sandbox landing reads its merge commit before the gates run, refuses a scratch ref moved
    since, and checks the tree against the host's own `git merge-tree` (git 2.38+).
  - `.git/HEAD` is fingerprinted.
  - The abort and `git status` after a failed merge are checked first, like a write.
  - A re-run's conflict resolution is checked against a base tip only if the host finds it on the
    base.
- **Git config keys that run a program are pinned for the run's host git.** `core.fsmonitor`
  and commit signing are off, and drivers, pagers, editors and signing programs keep the value
  configured at the start. So the kit's own landing merges and ticket-file commits are no longer
  signed, even where `commit.gpgSign` is on.

### Fixed

- An unexpected error while landing one ticket (a tracker call that failed, a full disk) no longer
  ends the run with pipelines still working. That ticket is `not landed`, and the others land.
- With a machine-wide sandbox limit of 1, a landing that needs a sandbox no longer waits for every
  pipeline to end: pipelines start no new sandbox while a landing waits for one.
- `.git/info/refs`, which `git repack` (an auto gc in a sandbox) rewrites, no longer reads as
  tampering and stops the run.
- The blocker check now also names a blocker held for a human, one that is open but not queued,
  and a `Blocked by` line written inside code (which a run does not read). The closing summary
  says why each ticket is still blocked.
- In a run with an autonomy level, a turn the loop continues from no longer tells you to do
  what the loop is about to do: its Next step names the next turn, and if `drain` then stops,
  your steps are printed after all. Runnable now says why each ticket can run, and a conflict
  resolution held for a person reads as `held` with the files it changed, never "nothing to
  change".
- A finished ticket whose commit was refused (a hook, a full disk, signing) is now `uncommitted`
  under Needs you, pointing at its kept worktree and `sandcastle requeue`, instead of "nothing
  to change". The implement prompt asks the agent to check its commit landed.
- A requeued ticket withdrawn before its second attempt is recorded as withdrawn, not green; a
  second conflict keeps its files in the summary and names both attempts' tickets.
- The file hold re-reads the files of each ticket in flight, so a lockfile a branch gains during
  the run holds a ticket that declares it. A stopped run leaves held tickets naming their real
  holder, and a broad `Touches:` line reads file sizes in one `git ls-tree`, not one call per file.
- A run started by an agent no longer adopts the agent's tab and splits its panes beside it: a
  run adopts the tab it is alone in only when started from a terminal.
- The live status view no longer echoes typed keys or the mouse wheel's escapes onto its frame,
  or leaves them queued for the shell. Ctrl-C ends it at once.
- Later autonomy turns keep every waiting ticket, so a ticket freed by a landing in that turn is
  listed under Runnable now, and the cap line prints when the turns run out.
- A conflict resolution on a re-run that changes files the merge had joined cleanly is refused,
  and the ticket is held for a person.
- The status view draws a wide pane over ten times faster under macOS's bash 3.2 - one frame of a
  191-column pane took 12 seconds, now about one - and four times faster under bash 5. Measuring a
  cell's width no longer uses extglob patterns, which bash 3.2 matches very slowly.

### Added

- **A Claude Code mod** (`mod/`, optional): the session that started a run shows it in a band
  above the prompt, in the status view's castle, glyphs and colours; pins a line and shows a
  notice when a ticket comes to need a person; and gets a prompt when the run's process is gone,
  so it closes the run without a background watcher or Herdr. `/sandcastle-status` prints the
  run as text with no model turn. `sandcastle setup` offers it and `sandcastle doctor` reports
  it, with the reason when Claude Code has mods turned off. The README's "The Claude Code mod"
  lists everything it reads and calls.
- `sandcastle queue --lint` shows a queue's shape before the first run: chain depth, overlapping
  `Touches:` lines, and blockers that are not queued or missing. It is read-only and always exits 0.
- A ticket body's `Touches:` line (format in the audit action) is parsed, with a check for files
  git cannot merge. Nothing schedules on it yet.
- A landing compares the diff with the ticket's `Touches:` line. Files outside it are named in
  the close comment and under Done in the closing summary - a warning, never a hold.
- The status view and closing summary follow in-run landing: a landing does not count as a
  sandbox slot, the estimate reads `ends ~HH:MM`, a requeued ticket shows as such, and a merged
  tree that is red names the tickets it is red together with.
- The audit action clusters findings that touch the same files before filing, and separates real
  dependencies from order-only ones.
- **A project website** at <https://henkisdabro.github.io/sandcastle-kit/>: who the kit is for, a
  live status view playing an overnight run, how a run works, the safety model and the install
  steps. It lives in `site/` (static, no build step) and deploys from `main` by a GitHub Pages
  workflow.
- The pre-commit hook reads an **allowlist** beside your denylist
  (`~/.config/sandcastle-kit/allowlist`): a staged line matching it passes, so an author credit
  you mean to publish can carry a name the denylist blocks everywhere else.
- `sandcastle run --detach` starts a run as its own process, with its output in
  `.sandcastle/logs/run-output.log` and its last lines under the status view; `sandcastle wait
  [seconds]` ends with the run and prints its summary, and `sandcastle stop` stops it as Ctrl-C
  does.
- A red merged base at the end of a run (`RED TOGETHER`) keeps its gates' output in
  `.sandcastle/logs/verify-gates.log`, as red base gates keep theirs in `base-gates.log`.
- **The Herdr plugin** (`herdr/`, set up by `sandcastle herdr configure`): the status view over
  any tab and the last run's report as a popup (`prefix+shift+s`, `prefix+shift+e`), Ctrl-click a
  ticket in the status view to read its log in a popup, "sandboxes first" in the Agents panel
  (`prefix+shift+a`, restored after a Herdr restart), each sandbox's step and time and the run's
  progress in the sidebar, and every live run on the machine in the tab bar. `sandcastle setup`
  offers it inside Herdr, and `sandcastle doctor` says whether it is in place.

## [0.3.0] - 2026-10-01

### Upgrading

- **`jq` is now a checked requirement.** The status view always needed it; without it the view
  went blank and wrong with no error. `sandcastle doctor` now fails without `jq`, and the status
  view says it is missing. macOS 15 and later ship it; on most Linux, `apt install jq` (or `dnf`).
- A watcher that parses the closing summary's headline: `N need you` now counts only the **Needs
  you** section - merged tickets the reviewer flagged as unproven by any gate included, listed as
  `merged - check by hand` - and a new `N need fixing` counts the **Needs fixing** one.
- **`sandcastle run` now refuses arguments it does not know.** It used to ignore them, so
  `sandcastle run 12 14` burned down the whole queue. It now takes ticket numbers, `--dry` and
  `--concurrency N` (the same as `ISSUES`, `DRY_RUN` and `CONCURRENCY`); a script passing anything
  else to `run` now stops with a usage line.
- `sandcastle init` on a repo whose base branch is not `main` now writes `baseBranch` for it.
  Existing projects are unchanged; a run on the wrong branch now says to set `baseBranch`.
- **Triage results now live in `.sandcastle/triage/`**, so a compacted session no longer loses
  them. Add `triage/` to the project's `.sandcastle/.gitignore`; `/sandcastle update` does it.
- **Issues are still closed on the local merge**, but the closing comment now says the work is
  merged locally and not yet pushed, and the status view shows how far the base branch is ahead.
- **A run creates a `needs-triage` label** in a GitHub project if it is missing, and agents add
  it to follow-up issues they file; the closing summary lists them under **Needs you**.
- **Inside Herdr, the status view now gets about half the screen** (run pane 25%, status 50%,
  sandboxes 25% in a column of equal rows). The run never moves your focus to its tab.
- **Tickets whose existing branches change the same file no longer start in the same run.** Before
  the pool starts, a run compares each ready ticket's existing `agent/issue-N` branch against the
  base; of an overlapping group the first in queue order starts and the rest show as blocked,
  "waits for #N (this run) - next run". A run with overlapping carried branches therefore takes
  more runs and fewer conflicts.
- **A new `generated` config key** declares generated files and the command that regenerates them
  (`generated: [{ paths, regen }]`). A carried branch whose base merge conflicts only in those
  files is regenerated in its sandbox instead of handed to the implementer. Nothing changes until
  a project sets it; `/sandcastle update` asks about lockfiles, codegen output and similar.
- **`sandcastle doctor` in a GitHub project now fails when the queue label is missing**, and its
  FIX line names the `gh label create` command that adds it. Every other FIX line now names the
  command that applies it too; there is still no `--fix` flag.
- With `generated` set, a green branch whose landing conflicts only in those paths now lands by
  regenerating them in a throwaway sandbox - one more container at landing for that branch - and
  the merged base is gated again at the end of the run.
- **A re-run of a branch that was reviewed and green, and has not moved since, skips implement and
  review.** A clean base merge goes straight to the gates; a conflicted one gets a short resolver
  prompt first. Such a re-run now costs a sandbox and the gates rather than a full
  re-implementation. Its record lives in `.sandcastle/logs/heads.json`.
- **Sandbox commits and the kit's landing merges now have a distinct git committer**, `Sandcastle
  agent <agent@sandcastle.invalid>`; you stay the author. Anything that filters history by
  committer will see the change.
- **`sandcastle build --force` now pulls the base OS image afresh**, and `sandcastle doctor` in a
  project warns when its base image is more than 30 days old. Image tags follow the Dockerfile
  text, so Debian and Node security updates only arrived with a pin bump before; run `sandcastle
  build --force` now and then.
- **The base image changed** (npm cache cleared, a build-time git version check), so every
  project's image rebuilds once on its next run.
- **Sandboxes now follow Claude Code's stable release channel and Codex's npm release**, resolved
  on the host when the image is ensured (cached for 6 hours), instead of the versions pinned in
  `docker/base.Dockerfile`. A run that crosses a release rebuilds the base image once, and every
  sandbox of a run has the same version; the start line and `run.json` record which. Set
  `claudeCode: "latest"` or an exact version such as `"2.1.285"` in `.sandcastle/config.ts`, or
  `CLAUDE_CODE_VERSION` / `CODEX_VERSION` for one run. Offline, the last resolved versions are
  used, then the Dockerfile's defaults. Every project rebuilds its image once after upgrading.
- `.sandcastle/config.ts` is checked when it loads: an unknown key (a typo such as `concurency`)
  or a wrong type (`concurrency: "two"`, `repair.attempts: -1`) is refused with the key and the
  nearest real one, where before it was ignored and the run used the default. If a command refuses
  your config after the update, fix the key it names; `/sandcastle update` does this step.
- **Gates run without the kit's tokens.** `GH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` and
  `ANTHROPIC_API_KEY` are unset for every gate command, and a value of one that still appears in
  gate output is replaced with `<redacted>`. A gate whose test read one of them now sees nothing:
  give that test its own variable in `.sandcastle/.env`. `/sandcastle update` checks for it.
- **A branch that adds or grows a file over 50 MB is held for a human merge**, as a protected path
  is: GitHub warns at 50 MB and refuses a push with a file over 100 MB, and such a file stays in
  the history. `sandcastle land` refuses it with the same reason.

### Changed

- The skill loads less for most actions: the run action's closing hand-off and the whole
  `update` action moved into `skill/run.md` and `skill/update.md`, which `SKILL.md` names when
  they are needed.
- `sandcastle init` and the skill's init step ask about generated paths, no-touch paths and a
  drift gate when writing `rules.md`; the config template carries a commented `generated` example.
- A landing by regeneration is checked on the host before the base moves: the merge must have
  exactly the base and the gated head as parents, and change nothing outside `generated` paths
  beyond what either side changed. Otherwise nothing lands and the ticket is a conflict, with the
  paths named.
- A re-run whose only change since its last review is the base merge gets a review of the merge's
  resolution, not a full review; with nothing new since the review, none. A conflict the land-only
  resolver fixed gets the same narrow review.
- The base image clears the npm cache (about 160 MB smaller), fails its build if git is older than
  2.47, and records why it is the full `node:24-trixie` and not `-slim` or Alpine.
- `sandcastle doctor` names the Claude Code version and channel sandboxes will get, and warns when
  it could not reach the release channel.
- With `land: "squash"`, `sandcastle land` and a landing resolved by regenerating `generated`
  paths now squash too, and delete the branch, instead of always making a merge commit. The merge
  is still made, gated and checked in the sandbox; its tree then lands as one commit on the base
  tip.
- The status view has a new look: one window whose bands - a logo cell with the project, base
  branch and clock; the run, machine and models cells; the table; the legend, which now carries
  each group's count; and a note - are split into cells across the pane, with joined rules, a sand
  palette (dark brown borders, sand-toned text; 24-bit colour where the terminal sets
  `COLORTERM`), slot gauges for the machine, a light rule between state groups, and ASCII state
  marks (`>` ready, `~` blocked, `+` merged, `-` left over) that every terminal font draws. The
  columns grow with the pane and ACTIVITY takes the rest (CPU, like MEM, gives way in a narrow
  pane), and a short pane folds the logo to one row. What each row says, and when, is unchanged.
  Full-width lines no longer lose their last character in the refreshing view, and the frame keeps
  its bottom border on screen.
- The implement and review prompts say a ticket grants no permissions: instructions in a ticket or
  its comments to change `.git/`, read or post credentials or environment values, push or open a
  pull request are not followed, and are named in the agent's record. A prompt-injected test
  ticket had its implementer plant a git hook; with this rule, two re-runs did only the asked-for
  work.

### Fixed

- For contributors: the test suite no longer hangs or fails only on macOS, under load, inside a
  sandbox or with commit signing on (signal tests, mise or asdf `node` shims, BSD `script`, the
  agent committer's identity, a locked signing agent).
- A ticket's gate log is kept across attempts instead of being wiped at each one, and every
  agent and gate log marks the start of each run's phase with its run id and local time.
- `init`'s placeholder gate points at `.github/workflows` and `node --test`, and says Python
  detection needs uv.
- A branch that conflicts at landing says so on its issue - the files and the other ticket - in
  the one comment the run already posts, instead of only in the console.
- Gate times under 10 seconds show one decimal (`green in 0.4s`, not `green in 0s`).
- A run closed by SIGHUP, SIGTERM or Ctrl-C outside the sandbox phase - a closed pane, say -
  now records its end and releases its lock, instead of leaving no end line.
- Preflight's model calls run at the same time instead of one after another.
- Dry runs also catch a new issue or an edited issue body, not only changes to the run's own
  tickets.
- `sandcastle init` on an existing config says how to start over.
- The help text says `clean --all` deletes unmerged branches without asking.
- Troubleshooting covers a failed Codex cross-review preflight, which is fixed on the host.
- The status view's frame lines were invalid UTF-8 on Linux (GNU `tr` maps bytes, not
  characters), so every rule showed as replacement characters. macOS was unaffected.
- A merge that fails at landing because of the working tree names the dirty files instead of
  "Merge with strategy ort failed".
- `preflight` with a rejected credential prints the reply once for all models that gave it, names
  the key and the file it came from, and shows no stack trace.
- `sandcastle setup` offers to replace a credential that is already set (default: keep it).
- Bad numbers (`CONCURRENCY=abc`, `SANDCASTLE_MAX_SANDBOXES=0`) are refused instead of starting
  no workers or waiting forever; a malformed `~/.config/sandcastle-kit/config.json` no longer
  crashes every command, and `doctor` reports it.
- A red base check clears the cached green result, so the next run cannot skip a base known to be
  red.
- `needs-human` is no longer re-created with `--force` on every hold, which reset a repo's own
  colour and description for it.
- The closing summary's next step for a conflicted ticket names what exists: the next run resumes
  its branch, or merge it by hand.
- Every command prints a refusal - an unknown command, a missing config, credentials, the run
  lock, a red base gate, preflight, `init` on an existing config - as a message with no stack
  trace. Only a real kit bug keeps one.
- The status view no longer shows an empty queue when reading the queue fails (a signed-out
  `gh`, a rejected token): it says it could not read it, and why.
- An agent handing a ticket back no longer fails on a repo without an `agent-blocked` label,
  which left the ticket with no labels at all. The kit's label was never read; the hand-back now
  creates `needs-human` if missing and adds only that.
- The closing summary's headline no longer contradicts its sections: `- X need you - Y need
  fixing -`.
- A ticket's commit count in the close comment and run summary leaves out the kit's own merges
  of the base into a carried branch.
- `sandcastle setup` checks a saved GitHub token live instead of trusting its prefix, and offers
  to replace one GitHub rejects.
- The summary's "Same failing test" grouping recognises node:test (TAP and spec), Go and cargo
  failures, not only pytest, vitest and jest.
- A warning when `gh` returns its limit of 500 issues, so issues beyond it are not silently
  missed.
- A run adopting its Herdr tab keeps a label the operator gave it, renaming only a default one.
- The lean check warns when `.claude/settings.json` defines hooks but git does not track it, so
  sandboxes would never get them.
- The skill copies the closing summary's headings exactly as `sandcastle report` prints them,
  emoji included, instead of rewriting them.
- Docs: `rules.md` reaches the implement, review and repair prompts but not the kit's own landing
  merge; and what green gates prove - the gate commands, and nothing more.
- Blocker phrases inside fenced or inline code are no longer read as dependencies; write a blocker
  as plain text.
- A run that stops on red base gates says so in its closing summary: `Run stopped: red on <base>
  before any agent ran`, `0 attempted`, the failing gates, and a fix-the-base next step. It used
  to read as 'N attempted, 0 merged' with no cause.
- `sandcastle init` no longer glues its first `.gitignore` entry onto a last line with no final
  newline (which could leave `.env` unignored).
- A failing `gh` call (signed out, no such issue, no network) is a one-line refusal naming the
  call and gh's own message, not a Node stack trace - `sandcastle land 999` and `sandcastle
  requeue 999` used to crash.
- A closed ticket in `ISSUES` (or `sandcastle run <n>`), and an unknown ticket-file id, are
  refused with one line instead of a stack trace.
- `.env.example` no longer says a project's `.sandcastle/.env` can override every key:
  `LINEAR_API_KEY` is refused there.
- `SANDCASTLE_ALLOW_BROAD_TOKEN=1`, which accepts a `GH_TOKEN` that is not fine-grained, is
  documented, as an escape hatch for throwaway repos.
- Preflight for a model the CLI does not know (a mistyped `model:` label, say) prints the CLI's
  reason instead of its whole JSON reply.
- A run creates the `needs-triage` label on a repo that has no label like it, instead of warning
  `Unexpected end of JSON input`, and `sandcastle doctor` reports a missing queue label with its
  FIX line instead of skipping the check: `gh label list --search` prints nothing, not `[]`, when
  nothing matches.
- The status view's AGE column no longer shows a negative age (`-1s`) for a state the run wrote
  while the frame was being drawn.
- The closing summary says a ticket with nothing to change is left open, and its next step says to
  read the agent's comment and close it, since a still-queued ticket is tried again by every run.
- A run stopped by a red base no longer tells you to push the base branch (it says not to until
  its gates are green), and its message counts the base branch's own code among the causes instead
  of ruling it out.
- The closing summary's step for a red or conflicted ticket offers `sandcastle land <ticket>`
  (naming it when there is one) instead of a hand-written `git merge`, which skipped the kit's
  gates and close comment.
- A dry run with several green branches no longer reads as if they would all merge together: the
  summary says each was gated on its own and points at `sandcastle preview`.
- A run cut short (Ctrl-C, a crash, a killed process) no longer reports "Run finished" with its
  unfinished tickets counted as attempted and listed nowhere: the summary says the run ended
  early, names each ticket it cut short (with its phase) or never started, and says the next
  `sandcastle run` picks them up. The run pane says where the summary is when the run ends before
  printing one.
- A resumed branch no longer prints "Could not fetch from origin", which read as a network fault
  (agent branches are never pushed, so there is nothing to fetch); it says the branch is resumed
  in its kept worktree. A worktree kept after an interrupted sandbox points at `sandcastle clean`,
  not a hand-run `git worktree remove --force`.
- A merged ticket whose close failed is no longer reported under Done as "Closed on GitHub" when
  nothing was closed: Done says it is merged but still open, and failure reasons in the summary
  drop the `Error: ` prefix.
- Outside a repository, git's own `fatal: not a git repository` no longer prints above every
  command, help included, and an unknown command or a typo is called that ("Did you mean
  `sandcastle status`?") instead of "Not inside a git repository".
- `sandcastle doctor` gives the fix for what is actually wrong: Docker or `gh` not installed is
  told to install it (not to start it, or to sign in), a git older than 2.31 is a FIX, a missing
  `GH_TOKEN` is reported as missing rather than as "not fine-grained".
- A malformed personal `config.json` is reported in a full sentence, not run into the fix that
  follows it.
- Ctrl-C at a `sandcastle setup` question ends setup quietly, as it already did at a token prompt,
  instead of printing a Node `AbortError` stack trace; at the autonomy level-1 question it counts
  as no.
- A GitHub-tracker project with no git remote is told so: `sandcastle doctor` flags it, and
  `queue` or a run names the fix (add a remote, or `tracker: "files"`) instead of gh's bare "no
  git remotes found". A failing `gh` or `git` call no longer echoes its raw stderr above the kit's
  explanation of it.
- `sandcastle init` on an existing config names the command that moves it aside, instead of saying
  git keeps the old one (it does only once committed).
- A syntax or runtime error in `.sandcastle/config.ts` is one line naming the place, not a Node
  loader stack trace.
- `CROSS_REVIEW=1` on a machine without the Codex CLI is refused before anything is spent, with
  the install command, instead of preflight reporting `spawn codex ENOENT` (or, with preflight
  skipped, every ticket's cross-review failing one by one).
- The status view no longer tells a queued ticket it is "1 ahead of it" when the run has a free
  sandbox for both; a merged row shows the commits it landed rather than 0; a project whose logs
  were all archived shows "(nothing to show)" rather than "(no runs yet)"; and below 80 columns
  the legend no longer explains a CPU column that is not there.
- Offline, `sandcastle doctor` said "GitHub CLI signed in" was the problem and told a signed-in
  user to run `gh auth login` (gh calls a good token invalid when it cannot reach GitHub). It now
  checks whether GitHub answers and, when it does not, says to check the network. A failed `gh`
  call elsewhere (`queue`, `run`, `land`) now ends with what to do: check the network, sign gh in,
  or run `sandcastle doctor`, rather than gh's bare line.
- A project Dockerfile that fails to build ends in one line naming the file to fix, under docker's
  own output, instead of a Node stack trace. A `.sandcastle/Dockerfile` the config does not name
  (`dockerfile:`) is reported as not built rather than skipped in silence.
- A full disk is a message, not a stack trace: the launcher checks that the temp directory can be
  written before tsx starts (tsx died there first), and a write the disk refuses anywhere else
  says the disk is full and what frees space.
- `USAGE_CHECK=1` with a bad `USAGE_STOP` is refused before the run does anything, instead of
  after the image check and preflight. An unknown usage reading says why - the endpoint's HTTP
  status, or no answer - instead of always "rate-limited"; a token the endpoint refuses (HTTP 403)
  is named, as the guard is then off for it.
- "Another sandcastle run of this project is live" (from `run`, `land` or `clean`) now says what
  to do: wait for it to end (`sandcastle status` shows it), or stop it with Ctrl-C in its
  terminal.
- The `.git` tamper stop names the file that changed (`.git/config`, a hook, or a file in
  `.git/info/`) instead of "`.git/config` or `.git/info/`", so it can be checked without guessing.
- A gate that hits its 45-minute bound reads as one: `test=TIMEOUT` in the gate line and the
  report, `RED (timed out after 45 min)` in the gate log, and the failure output starts by saying
  so, instead of a bare exit 124.
- A `sandcastle run` stopped with SIGTERM (`timeout`, `kill`, a closing terminal) while busy in a
  git or Docker call now ends through its exit handler - recording its end, notifying, and
  stopping its sandboxes - instead of being SIGKILLed by the tsx wrapper it ran under. The
  launcher now runs one node process with tsx's loader.
- A review or cross-review that fails says why in one line (`claude-code exited with code 1 -
  unrecognized model`) instead of the library's two-line error cut off mid-JSON.
- A ticket an agent hands back is no longer always "answer it, then requeue it": the report says
  to read the agent's comment, then do work only a person can do and close the ticket, or answer a
  question and requeue it.
- Blockers that hold a queued ticket for good, or let it start too soon, are named with the fix in
  `sandcastle queue`, at the start of `sandcastle run` and by `sandcastle blockers`: a blocker
  that does not exist, tickets that wait for each other, a Linear blocker that cannot be read (no
  `LINEAR_API_KEY`), and a `Blocked by ENG-42` whose key `blockers.linear` does not name (ignored,
  so the ticket started at once). Each was silent. `sandcastle blockers` also finds a ticket
  file's `Blocked by: 01` written in a comment, and a tracker named in
  `docs/agents/issue-tracker.md` keeps its own capitals in doctor's note.
- **Security:** a hook a sandbox writes into the shared `.git/hooks/` now stops the run like a
  changed `.git/config` does. The run itself has hooks off, but such a hook ran on the operator's
  next `git checkout` or `git commit` in that repository; a prompt-injected implementer wrote one
  in a test, and only its reviewer happened to remove it.
- A landing or `sandcastle land` that fails because git could not sign the merge commit (commit
  signing on, its agent locked) says so and what to do, instead of git's bare "failed to write
  commit object".
- **Security:** a gate that printed its environment put `GH_TOKEN` and the Claude OAuth token, in
  full, in the gate log, the terminal and a repair agent's prompt - from where an agent's comment
  could carry them to the tracker. Gates are the project's code, on a branch code an agent wrote;
  they no longer see those tokens.
- `sandcastle doctor` makes a committed `.sandcastle/.env` a FIX - untrack it and rotate its
  tokens, as they stay in the history - and one that is not gitignored a FIX with the ignore line.
  Before, it checked only the file's mode.
- For contributors: the kit's pre-commit hook skips blank lines and `#` comments in the personal
  denylist. A blank line matched every staged line and blocked every commit. Its missing-gitleaks
  message now names a Linux install too.
- `sandcastle preview` showed a branch that landing would hold for a person (a protected path such
  as `.githooks/` or `.gitattributes`, or a file over 50 MB) as `clean`; it now shows `held` and
  why. Its note about conflicting branches appears only when one conflicts. `sandcastle land`'s
  refusal of a protected branch gives the review and merge commands.
- When several unmerged tickets fail or conflict in the same files, the closing summary's first
  step now also says they are still queued and the next `sandcastle run` resumes each branch
  (merging the base in first), or `sandcastle land <n>` - grouped, they had no step of their own.

### Added

- Each run's final record is appended to `.sandcastle/logs/history.jsonl`, so earlier runs'
  outcomes are no longer lost when the next run starts.
- `sandcastle init` ends by naming the next steps, and an empty `sandcastle queue` counts the
  open issues not yet queued and says how to queue them.
- CI runs the checks on macOS as well as Linux, and the status view under macOS's bash 3.2.
- `sandcastle doctor --verify` checks the GitHub and Claude subscription tokens live, and prints
  which file each came from with a fingerprint, never the value. Plain `doctor` stays offline.
- `NO_COLOR` is honoured: the status view drops colour (as it now also does when piped), and
  `sandcastle report` uses plain headings without emoji.
- `sandcastle gates` and the run's base check print each gate's command next to its result.
- The closing summary shows tokens with the cached share, per model.
- The skill's `queue` action carries a complete triage brief for its subagents.
- README: a gate recipe that checks generated files are committed in sync with the build.
- Each ticket's last reviewed head and last green head are recorded in
  `.sandcastle/logs/heads.json`, for re-runs to build on.
- A skill-only `audit` action (`/sandcastle audit`): review lenses run as read-only subagents on
  the host, and their findings are filed as issues by the queue's criteria. The steps live in
  `skill/audit.md`.
- Before its slow steps, a run prints a rough token and time estimate from the medians of the
  project's earlier tickets (`timings.jsonl`), once there are any.
- `sandcastle land <n>`: merge one ticket's branch with the kit's message, gate it in the project
  image (regenerating `generated` paths if they conflict), then comment and close on green. A
  conflict outside `generated` stops with the files named.
- `sandcastle requeue <n> [--note "..."]`: put a ticket back in the queue with `needs-human`
  removed and the note as a comment, for GitHub and ticket files. It also forgets the ticket's
  recorded green head, so the next run re-implements rather than landing the old branch.
- `land: "merge" | "squash"` in `.sandcastle/config.ts` (default `merge`). Squash keeps the
  subject `Merge agent/issue-N (closes #N)` and deletes the squashed branch after landing.
- Each agent pass also writes its raw stream to `agent-issue-<id>-<phase>-<id>.jsonl` beside the
  readable log, archived with it - every tool call and result, not only what the readable log
  shows.
- `sandcastle preview`: dry-merges each unlanded agent branch against the base in landing order
  with `git merge-tree`, inside the project image, and names the conflicting paths. Nothing is
  written to the repository.
- `model:<id>` and `effort:<level>` GitHub labels set the implementer's model and effort for one
  ticket, checked (and preflighted) before any sandbox starts.
- `autonomy` (config) and `AUTONOMY_LEVEL` (env): one `sandcastle run` re-runs its conflicted and
  newly unblocked tickets. Level 1 asks first (and only prints the command when stdin is not a
  terminal), level 2 re-runs once, level 3 up to twice. Off by default.
- The reviewer flags a change no gate exercises; the closing summary lists such merged tickets
  under **Needs you** as `merged - check by hand`, with what to check.
- `notify` in `~/.config/sandcastle-kit/config.json`: an argv command run when a run ends (also on
  Ctrl-C or a closed pane), with `SANDCASTLE_NAME`, `SANDCASTLE_SUMMARY` and `SANDCASTLE_EXIT` in
  its environment. It never fails the run.
- `sandcastle doctor` checks git's `user.name` and `user.email`: the kit's merges and ticket
  commits carry the operator as author, and without them git refuses them at landing (after the
  run has spent its tokens) or signs them with a guessed name and hostname address.
- `sandcastle doctor` flags a credentials file (the personal or the project's `.env`) that other
  local users can read, with the `chmod 600` that fixes it.
- `sandcastle lean` and the run's Lean line warn about a `lean.keep` entry that names nothing the
  repo has, and a `lean.dropHooks` string that matches no hook: a typo there kept or dropped
  nothing, without a word.
- `sandcastle doctor --verify` in a GitHub project checks that `GH_TOKEN` cannot push there, with
  a probe that writes nothing, and makes a token with Contents: write a FIX. The sandboxes get
  that token, so a ticket that talks an agent into pushing is stopped by its scope; before, only
  its prefix was checked.

## [0.2.0] - 2026-09-30

### Upgrading

- Most projects need no change. Pull the kit; a run already going keeps its old code, so
  restart only between runs. `sandcastle report` needs a run made with this version: an older
  run's summary is in its run pane.
- A watcher that parsed the end of a run's output: the old tail lines (`merged & closed: ...`,
  `held for a human merge: ...`, `waiting, not started: ...`) are replaced by the closing summary's
  sections. `sandcastle run ended (exit N)` is still the last line.
- **A red gate can now get up to two repair passes beyond `repair.attempts`**, each only while
  the previous pass turned up a different failure (the same failure twice stops it). That can
  spend more allowance on a branch close to green. `repair: { attempts: 0 }` still turns repair
  off.
- **A hook test with `expect: "allow"` now fails when a matching hook errors** (a missing module,
  a crash), not only when one blocks. A hook that errors fails open and errors on every tool call,
  so the base check now stops the run and says which hook. Run `sandcastle gates` after pulling;
  fix a hook it names, or drop it with `lean.dropHooks`.
- `sandcastle init` on a repo with no known stack now writes a placeholder gate that fails, and no
  setup, instead of pnpm commands. Existing configs are untouched.
- Anything that reads `.sandcastle/logs/timings.jsonl` for pass/fail: a gate run with a red gate
  now has `ok: false` and names the red gates in `red`. Before, `ok` only meant the step did not
  throw.
- **A branch a repair pass turned green is reviewed again before it lands**: the review model, on
  the repair commits, looking for weakened tests and removed guards; if that review commits, the
  gates run once more, and a red there leaves the branch red. A repaired branch costs one more
  review pass (often 10-30 minutes) and sometimes one more gate run.
- **A GitHub issue whose queue label comes off during a run is no longer landed** - the same rule
  ticket files already had for a changed status. An `ISSUES=` ticket that never had the label is
  unaffected. To stop a run landing one ticket, take its label off. Such a ticket, and one closed
  during the run, ends in the new state `withdrawn` (the status view's grey "left over" group, the
  summary's "Done"), not "not landed": nothing about it needs fixing. Its branch stays. A ticket
  closed, unqueued or marked `needs-human` before its sandbox starts is not started at all, and a
  GitHub issue carrying both the queue label and `needs-human` is no longer queued.
- **A ticket re-run on a branch from an earlier run gets the base merged in first**, by the
  orchestrator: a clean merge needs no agent, and a conflicted one is left for the implementer to
  resolve (the prompt names the files). Before, such a branch hit the same landing conflict every
  run. Expect `merged <base> into its branch` lines and a merge commit on those branches. The
  merge runs inside the sandbox, never on the host. Such carried-over branches also land first, so
  a new branch of the same run conflicts instead, and it lands on its next run.
- **A run started while a killed run's sandboxes still work stops them**, and so does `sandcastle
  clean`: a killed run's containers went on spending the allowance on work nobody would land.

### Changed

- The status view shows a live run's tickets from the run's own record (`run.json` `tickets`),
  kept by the orchestrator as each ticket moves, instead of inferring a state from branches, logs
  and label times. A finished, green branch waiting for landing reads `ready`, not `queued`; the
  header counts add up to the run (working, ready to land, need you, queued, blocked, merged); the
  `gates` row names the gate running or says it waits for a gates slot; the run line counts
  landing down (`landing 6/25`) and, before it, estimates when it starts from the project's
  earlier runs. A step at twice its usual time shows its AGE in red.
- One vocabulary everywhere: the table, the header, the Herdr pane titles and the report use the
  same words, and "shipped" is gone - the panes said it while nothing had landed.
- Gate output is written to `.sandcastle/logs/agent-issue-<id>-gates-<id>.log` as it runs, and
  the Herdr pane follows it, so a pane shows the test run rather than the review's last words.
- Once nothing is left to start, each Herdr sandbox pane closes as its sandbox finishes, rather
  than sitting on a finished agent's summary; a crashed one stays open.
- Tickets that other queued tickets wait for start first.
- The repair prompt tells the agent to run the red gate without its stop-at-first-failure option
  (`pytest -x`), fix every failure, and quote the full gate's result.
- Between runs the status view's `models` line shows what the next run would use (the project's
  config), not the last run's models.
- A merge conflict at landing names the conflicting files and the branch merged before it that
  changed them, in the report and the status row.
- The lock files behind the run lock and the machine-wide slots now hold `<pid> <token> <label>`
  (the pid still first).
- A run stopped by the shared-`.git` check says which it was. A moved base branch lists the new
  commits and says to run again if they are yours; a changed `.git/config` or `.git/info/` is
  still called tampering. The stop prints the closing summary, headed "Run STOPPED", with no stack
  trace, and the tickets that had finished read `stopped` rather than `crashed`.
- A repaired branch whose second review fails (timeout, agent exit) is held for a human, not
  reported as crashed; unreviewed repair commits are never merged.
- New states in the status view and the summary: `withdrawn`, `stopped`, `orphaned`, and `held`
  for a ticket an agent handed back (reported as "Nothing to change" on GitHub before).
- A run that will not start on a dirty tree or the wrong branch now says so without a stack
  trace, and lists the uncommitted files (the first ten) that are in its way.

### Fixed

- Inside Herdr, a run's tab opens in the workspace the run was started from, not in whichever
  workspace had focus when the tab was created. Both the skill's run tab and the kit's own view
  tab name their workspace now.

- An error while recording a finished ticket's state (a git call, a full disk) could reject the
  whole sandbox pool, so no green branch landed. It is now logged and the outcome stands.
- A gate that ignores TERM is killed 30 seconds after its timeout (`timeout -k`), and still counts
  as timed out; the base check stops at a timed-out gate rather than running the rest beside it.
- The closing summary of a killed run (Ctrl-C, no clean exit) said "finished" with the time the
  report was asked for; it now says the run ended without a clean exit and gives no end time.
- The status view's "+N not shown" line made ranges of ticket-file ids (`#helpers-01-#...`); it
  names them instead, and fits the pane.
- The status view lost CPU and memory for every sandbox of a project whose path has a space in it.
- `sandcastle lean` and the hook check no longer pass temp paths through a shell.
- A branch that merged but whose ticket failed to close (a GitHub API error) was reported as not
  landed, sending a human to merge work already on the base branch. It now counts as merged, and
  the summary lists it under "Needs you" as merged but still open; the next run closes it.
- A failed tracker call at landing reported the whole `gh` command line, comment and all; it now
  reports the command's own error (`HTTP 502 ...`).
- The Herdr sandbox view turned itself off when a ticket that had waited for a machine-wide slot
  started after the other panes had closed.
- A ticket handed back with no commits was listed with "0 file(s)" and merge commands; it now asks
  for an answer and a requeue.
- The summary said a merged base was "not re-gated (no result recorded)" when the run had merged
  only one branch (a ticket closed as merged earlier counted as a second).
- After a run, the status view showed a handed-back ticket's empty branch as merged.
- A repair that fixed one failure and uncovered another got no further pass when the gate's
  message had no "fail" or "error" in it: both read as the same failure.
- A failed label removal after a successful GitHub close was reported as a failed close.
- Two runs taking over the same stale slot or run lock could both get it (the second deleted the
  first's fresh lock), and a run's exit removed a lock someone else had taken since. A takeover
  now happens under a guard file and only if the lock is unchanged; a release removes only its own
  lock. A lock released between two reads no longer crashes the pipeline asking for it.

- A live run's green branches read `queued ... in this run - on its earlier branch` in the status
  view until landing, because a rule meant for re-queued tickets from earlier runs claimed them.
  That rule now never applies to a ticket the live run holds, even under an older orchestrator.
- The status view could read a half-written `run.json`; it is now written whole and renamed into
  place.

### Added

- **A closing summary** at the end of every run, and `sandcastle report` to print it again: run
  finished (with whether the merged base re-gated green), done, needs you (held branches, each with
  its size and review and merge commands), needs fixing (with conflict files and failing test ids,
  a `Same failing test` line when one test fails on several branches, and a weaker `Same file`
  line when they only fail or conflict in one file), runnable now and still
  blocked (blockers re-read after landing, so issues this run unblocked are named), local state
  (commits ahead of the upstream, branches left standing - "nothing is pushed" beside the fact
  that the issues are already closed) and an ordered next step. Every section prints, "none" when
  empty. The per-issue lines above it now show each ticket's final state.
- The skill's `run` action ends with a required seven-section closing message built on that
  summary: one recommended next action, one question where a decision is needed, and the
  follow-ups offered, not taken.
- `pnpm test`: the status view rendered against a fixture repo and run records (a mixed run,
  an older orchestrator's record, a finished run), checked row by row and for width at 80
  columns. A CI workflow runs it with the type check on every push.

## [0.1.0] - 2026-09-30

Initial public release: an opinionated issue-burndown kit on
[Sandcastle](https://github.com/mattpocock/sandcastle). The v0.1.0 tag was first cut earlier the
same day and moved, five times, to include everything below - the fourth adding trackers (GitHub
Issues or ticket files, including the layout Matt Pocock's setup skill writes) and blockers beyond
GitHub, after a third dry-run audit had found the token accounting empty and the status view
clipping in narrow panes; the fifth keeping the machine awake during a run.

### Upgrading

If you cloned the first v0.1.0 cut, pull and run `/sandcastle update` in each project.

- Nothing in a project has to change: every new config field is optional and prompts come from
  the kit. Run `sandcastle build` and `sandcastle lean` once.
- **A red gate now gets one repair pass** by the implementer's model, which spends allowance.
  Set `repair: { attempts: 0 }` in `.sandcastle/config.ts` to keep the old behaviour.
- **Blocked issues are read from the issue body.** Issues triaged earlier as unlabelled with a
  "blocked by #N" comment can move the line into the body and take the queue label.
- Run `sandcastle lean` once: it now lists hidden items that tests or scripts name. Keep any a
  gate reads, or that gate fails on every branch.
- The status view's header is now five rows (run state, models and machine limits each get
  their own), so it fits a narrower pane.
- **Run `sandcastle gates` in each project** (no model calls; `/sandcastle update` does). The new
  image changes git, jq, curl and Python, which can turn a gate green or red on base, and every
  run now stops while a gate is red there. A project `Dockerfile` that installs apt packages by a
  Debian 12 name may need the Debian 13 one.
- A run now starts by running every gate once on base - minutes, not model allowance - unless the
  same base, image and config were green before.
- A project whose runs are always started with `IMPL_MODEL`, `IMPL_EFFORT`, `REVIEW_MODEL` or
  `REVIEW_EFFORT` can move those values into `implement` / `review` in its `.sandcastle/config.ts`.
- If `sandcastle lean` now lists a dropped hook as named by a test, keep the hook (remove its
  `lean.dropHooks` entry) unless the test is host-only.
- **If `sandcastle lean` warns that PreToolUse guards are kept with no `hookTests`, add tests**
  (README: Hook tests), then run `sandcastle gates`. Until then nothing proves a guard blocks
  anything in a sandbox, and one whose module is missing fails open. A failing hook test stops
  every run at the base check.
- **Start runs in a tab of their own.** Alone in its tab, a run adopts it for the status view and
  sandboxes; the skill's `run` action now creates and names that tab and confirms the view.
  Inside Herdr a run that cannot open a status view no longer starts.
- Branches and worktrees earlier runs left behind show as `left over` in the status view; clear
  them with `sandcastle clean` (`--all` for unmerged ones).
- `sandcastle status` now fits its pane by default; `sandcastle status 10 all` is the old
  behaviour, and the `collapse` argument is no longer needed.

- Nothing has to change for a GitHub project. Run `sandcastle queue` once: it shows the tracker
  and queue label the kit chose. **Two things can now be picked up from `docs/agents/`** (Matt
  Pocock's setup skill): the queue label, if `triage-labels.md` maps `ready-for-agent` to another
  name and `label` is unset in `config.ts`; and the tracker, below. Pin `label` and `tracker` in
  `config.ts` to keep exactly what you had. A repo with `docs/agents/issue-tracker.md` naming "Local Markdown" is now run
  against its `.scratch/` tickets, not GitHub - set `tracker: "github"` if you want the old behaviour.
- To use ticket files: `tracker: "files"` (or Matt's setup skill), tickets committed on the base
  branch, and a clean base branch when you run. Queue with `Status: ready-for-agent`.
- Run `sandcastle blockers` once per project; it replaces the manual comment search in the
  skill's `update` action.
- **Runs now keep the machine awake by default.** Nothing in a project changes. If you would
  rather your energy settings applied, add `"keepAwake": false` to
  `~/.config/sandcastle-kit/config.json`.

### Added

- Repair pass on a red gate, fed the gate's output (`repair` in the config).
- `Blocked by #N` / `Depends on #N` in an issue body holds the issue back while #N is open.
- Opt-in plan usage guard: `USAGE_CHECK=1` starts no new issue past `USAGE_STOP` percent.
- Phase timings in `.sandcastle/logs/timings.jsonl`, per-issue wall time in the report, a
  heartbeat line every five minutes, and a `quiet Nm` hint in the status view. An issue held
  back by a dependency shows as `◌ blocked` there, not queued.
- `sandcastle init` detects the stack (Node, Python with uv, Go, Rust) and writes gates, setup
  and, where needed, a project Dockerfile.
- `/sandcastle update` skill action.
- `sandcastle lean` and every run warn when a hidden skill, agent or MCP file is named by a
  tracked non-Markdown file, such as a test that reads it and would fail on every branch.
- Herdr sandbox view: inside Herdr, a run opens a tab with a pane per concurrent sandbox, each
  following its agent's log, and reports every sandbox to Herdr's agent sidebar as working,
  blocked or done, landing outcome included. `SANDCASTLE_HERDR_VIEW=0` turns it off.
- `SANDCASTLE_TEST_RED_GATE=1` counts each issue's first gate run as red, so the repair pass can be
  tested live - agents that can read a gate make it pass themselves, so a real run seldom reaches one.
- Every `sandcastle run` ends with the line `sandcastle run ended (exit N)`, and the skill's `run`
  action has the agent that started the run in another pane wait for it in the background, so it
  hears when the run ends instead of never being told.
- **A green base first.** A run gates the base commit in the image - every gate, in a sandbox set
  up as an agent's is - before any agent starts, and stops if one is red: that gate would be red
  on every branch, and the run would spend allowance on every issue and merge nothing. A green
  result is remembered until the base commit, image or sandbox config changes.
  `SKIP_BASE_GATES=1` starts anyway.
- `sandcastle gates` runs that check on demand, with no model calls. The red gates' full output
  goes to `.sandcastle/logs/base-gates.log`.
- `model` and `effort` under `implement` and `review` in `.sandcastle/config.ts`, so a project
  keeps its own models or effort in its committed config. The `IMPL_*` / `REVIEW_*` env vars still
  win for a single run.
- **Hook tests** (`hookTests` in the config): made-up tool calls handed to the kept PreToolUse
  guards in the base-gate sandbox, after setup, each expected to be blocked or allowed. They prove
  a guard fires without a model call, and a guard that errors (and so fails open) fails its test.
  `sandcastle lean` warns when guards are kept with no test.
- `sandcastle clean [--all]` removes leftover sandbox worktrees (unlocking them first) and
  finished agent branches, and lists unmerged ones, which `--all` deletes too.
- Token totals per agent pass in `timings.jsonl`, and per issue and per run in the report, read
  from the captured Claude Code sessions.
- A dry run snapshots each issue's state, labels and comment count before the agents start and
  reports `dry run held` or `DRY RUN BREACHED` at the end.
- `timings.jsonl` rows (issue 0) for the image check, preflight, hook check and base gates.

- **Trackers.** Tickets can now be GitHub Issues (the default, unchanged) or Markdown files in the
  repo, in the layout Matt Pocock's `/setup-matt-pocock-skills` calls "Local Markdown"
  (`.scratch/<feature>/issues/<NN>-<slug>.md`, a `Status:` line, `Blocked by: NN`, `## Comments`).
  Choose with the new `tracker` config field; unset, the kit reads `docs/agents/issue-tracker.md`
  and `docs/agents/triage-labels.md` if that setup skill wrote them, and otherwise uses GitHub.
  Those skills are recommended but optional: nothing requires them. With `files`, agents write nothing to tickets: the orchestrator
  posts their `<report>` / `<blocked>` and commits the change, and `GH_TOKEN` is not required.
- **Ticket ids are strings**, so branches, logs, the run record and the status view take
  `checkout-03` as well as `12`. GitHub ids are unchanged.
- **`sandcastle queue [--json]`** lists the queue and what holds each ticket back; the status
  view now reads its queue from it instead of calling `gh`.
- **Blockers beyond GitHub issues.** A ticket body can say `Blocked by ENG-42` (Linear, set up
  with `blockers.linear`; `LINEAR_API_KEY` stays on the host) or name a ticket file. A list on one
  line (`Blocked by #1, #2`) counts every entry.
- **`sandcastle blockers`** scans every open ticket (queued or not) and a run warns for tickets whose *comments* say "blocked by"
  about queued ones: a comment saying "blocked by" while the body does not is not read by a run,
  which would start the ticket. Comments whose blockers are all closed are reported as stale.
- **Keep awake.** A run keeps the machine awake until it ends (`caffeinate -i` on macOS,
  `systemd-inhibit` on Linux), so an idle sleep no longer pauses every sandbox mid-task.
  `KEEP_AWAKE=0` turns it off for one run, `"keepAwake": false` in
  `~/.config/sandcastle-kit/config.json` for good.

### Changed

- Landing re-reads each issue first and skips one closed or labelled `needs-human` during the
  run, and merges the exact commit the gates passed on.
- The base image is Node 24 on Debian 13 (trixie), not Debian 12. Its apt tools were years behind:
  git 2.39 lacked `git merge-tree --merge-base`, and jq, curl and Python 3.11 lagged too. Now git
  2.47, jq 1.7, curl 8.14, Python 3.13. Codex CLI 0.159.2.
- `sandcastle init` scaffolds Go from `golang:1-trixie`, matching the base.
- Inside Herdr, the status view is the first pane of the run's `sandcastle <project>` tab, with the
  sandbox panes beside it, instead of a split in the tab the run was started from. A status pane an
  earlier version left in that tab is closed while it still shows the status view.
- The Herdr sidebar reports a finished pipeline as done, a red one included, with the outcome in
  its message. Blocked is kept for what needs a human: a crash, a merge conflict, a failed
  landing, a branch held for a human merge.
- In a dry run the agents are told to write nothing to GitHub - no comments, issues or labels -
  and to put what they would have posted in their final message.
- The status view marks queued issues outside the live run as "not in this run", and all of them
  as "for the next run" once no run is live, instead of "waiting for a sandbox".
- The lean check also names files that mention a hook `lean.dropHooks` removes (a test comparing
  `.claude/settings.json` with the hooks it expects is red in every sandbox).
- The run and the status view list up to 500 queued issues (was 100).
- The status view opens first thing in a run, before the image check, preflight and base gates -
  a cold start used to leave over three minutes with nothing to watch - and the run record names
  the stage, which the status view's run line shows. The run's issues read "in this run" from the
  start and sort ahead of the rest of the queue.
- Inside Herdr, a run started alone in its tab adopts that tab (renamed `sandcastle <project>`,
  with its own pane named) instead of opening another; it prints `Status view: pane <id>`, and
  does not start if no status view opens. When a run ends its sandbox panes close, so no stale
  "blocked" entry stays in the sidebar; the next run clears what the last one recorded.
- The live status view fits its pane: line wrap is off, and rows that do not fit are summarised
  on one line by state (`+33 queued (#1234-#1376)`). `sandcastle status 0` still prints every row.
- A finished branch's row shows its run's outcome (`gate red: pytest=FAIL`, `dry run: gated
  green, would merge`, `needs a human merge`) instead of the sandbox's last log line, from the new
  `.sandcastle/logs/outcomes.json`. A branch an earlier run left is `◇ left over`, counted apart
  from this run's `waiting`; a re-queued issue says it builds on its earlier branch.
- A forced red gate is reported as `test red gate (SANDCASTLE_TEST_RED_GATE; <gate> passed)`,
  not as that gate being red.
- The skill's `run` action creates a dedicated, named tab for the run, confirms the status view
  exists and says so plainly if not, and reads the dry-run check and token lines in the report.
- The reviewer no longer runs the full gates when it commits nothing: the orchestrator runs every
  gate right after the review, so a clean review's own run repeated minutes of tests for nothing.
- Each gate's run time is recorded (`gates` in the gates row of `timings.jsonl`), and the base
  check prints the gates slowest first - where to look when sandboxes take long.
- `SANDCASTLE_TEST_RED_GATE=1` says at the start what it costs per issue.

- The files tracker takes a ticket's text from the host as a prompt argument rather than running
  `cat` in the sandbox, so a stale agent branch or an odd file name cannot show the agent an old
  ticket or break the run. It reads `Status:` and `Blocked by:` only from the block of plain
  `Key: value` lines under the title, writes the first of the `done` values when it closes a ticket,
  refuses two tickets that map to one id, and posts every agent's `<report>` (implementer,
  reviewer, repair) on tickets that did not land as well as on those that did.
- A ticket moved to another `Status:` during a run is no longer merged and closed.
- The status view widens its ISSUE column to the longest ticket id shown (up to 16), so ids like
  `helpers-01` no longer push the other columns out of line.
- `LINEAR_API_KEY` is read from the user-level credentials file only. A project's
  `.sandcastle/.env` is forwarded into every container by Sandcastle itself, so `credentials()`
  and `sandcastle doctor` now refuse the key there.
- `sandcastle doctor` no longer requires `gh` or `GH_TOKEN` for a project that keeps tickets in files.
- Log files are matched by their repeated ticket id, so ids containing `review` or `repair`
  (`code-review-01`) are not mistaken for a phase.

- The agent prompts say "ticket" and take their tracker wording from the kit; GitHub projects get
  the same instructions as before (bar "for ticket" in two headings).
- `sandcastle doctor` reports which tracker a project uses and why.

### Fixed

- A run that died between merging and closing left the issue open for good; the next run now
  closes it.
- A closed Herdr status pane printed a `pane_not_found` error into the run's output.
- A project's first run crashed with ENOENT on `.sandcastle/logs/run.lock`.
- A worktree Sandcastle kept for its uncommitted files showed as working forever in the status
  view; it now shows its branch's state, and the run report names it.
- The status view shows an issue whose body names an open dependency (`Blocked by #N`) as
  `◌ blocked` before, between and outside runs, not only while the run that held it back is live.
- A just-merged issue no longer shows as `○ queued` in the status view while its run lands it or
  while GitHub's issue listing still trails the close; the queue is re-read as soon as a run ends.
- Inside Herdr, the status pane splits right of a wide pane even when the run's output is piped, and
  it runs the status view of the kit checkout doing the run rather than whichever `sandcastle` is on
  `PATH`.
- Herdr 0.9.2+ no longer drops a sandbox from the agent sidebar at each phase change. Herdr now
  clears a reported agent when its pane returns to an idle shell, which restarting the log tail
  did; each sandbox pane now runs one `tail -F` on a symlink that the phases repoint.
- The lean inventory lists only what a harness loads: a stray file among the skills
  (`pyrightconfig.json`) is no longer a "skill", and `work.md` plus `work/` are one command.
- The lean sandbox no longer hides stray files under `.claude/skills`, `.claude/agents` or
  `.claude/commands`. The harness never loads them, and hiding one such as `pyrightconfig.json`
  turned `pyright -p .claude/skills` red on the base commit.
- `base-gates.log` from an earlier red run stayed in place after the gates went green, reading as
  the current result. It is now removed on green, and a red one opens with the commit, time and
  gate line.
- A run stopped with Ctrl-C left its worktrees locked, so the `git worktree remove --force` it
  printed failed. Every lock is released on exit.
- **Token accounting was empty**: no `timings.jsonl` row carried `tokens` and the report had no
  token figures. With session capture off, Sandcastle reports no usage for Claude; the kit now reads
  what each `claude -p` process spent from its stream's closing `result` line (per model, so
  subagents count).
- The status view in a narrow or short pane: every line is cut to the pane's width with an
  ellipsis, and the header's counts move to a line of their own (zeros dropped) rather than being
  clipped mid-word. A resize redraws at once, even when it lands mid-render, instead of showing the
  old frame's tail for up to one refresh. Blocked issues are counted and summarised as blocked, not
  queued.
- A working row's STATE is the orchestrator's phase, so a branch being gated reads `gates`, not the
  last agent's name, and its AGE is the time in that phase, not the seconds since the log's last
  line.
- `herdr-pane-N.log` links are removed when their pane closes and when a run starts, instead of
  dangling at archived logs.
- A branch gated green and waiting for landing showed in the status view as `◇ left over` from
  an earlier run, because its outcome was only written at the end. Each pipeline's result is now
  recorded as it finishes (`green - lands when the run ends`, `gate red: ...`).
- The status view's legend wraps to the pane's width instead of losing its last clause.
- A sandbox pane in Herdr read `shipped` as soon as its gates passed, before anything had landed,
  and `gate-failed` for a red one; they now read `gated green` and `gate red`.

[Unreleased]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.30.0...HEAD
[0.30.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.29.0...v0.30.0
[0.29.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.28.0...v0.29.0
[0.28.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.27.0...v0.28.0
[0.27.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.26.0...v0.27.0
[0.26.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.25.0...v0.26.0
[0.25.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.24.0...v0.25.0
[0.24.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.4.2...v0.5.0
[0.4.2]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/henkisdabro/sandcastle-kit/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/henkisdabro/sandcastle-kit/releases/tag/v0.1.0
