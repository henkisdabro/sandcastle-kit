# 🔒 Safety model

What an unattended agent can and cannot reach, and what holds a branch for a person.


Every guard on this page keeps one rule (ADR 0006): a thing crosses from a sandbox to the host only once
the guard has established, on a normalised reading of it, that it is in a known-safe class.
What a guard cannot read, parse or classify - a git call that failed, a manifest that does not
parse, a token GitHub would not answer for, a command the git guard cannot read - is refused (held,
stopped or denied), never let through, and the refusal says what could not be established and the
one way past it on your side: a merge by hand, `unheldPaths`, or `SANDCASTLE_ALLOW_BROAD_TOKEN=1`.
An override lives on the host or in `.sandcastle/` config, which a branch cannot change unheld, and
a run says so each time one is in force.

Agents run unattended with permission prompts off, inside Docker, as a plain user without raw
sockets (`NET_RAW` dropped). The container is the boundary, and the kit narrows what can cross it:

- 🔑 **Tokens.** Only a fine-grained GitHub token (issues and metadata on chosen repos) enters the
  sandbox. It cannot push, edit workflows or change settings: `sandcastle run` asks GitHub before any
  sandbox starts and refuses a token that can push to the repository, or one whose Repository access
  leaves the repo out (`sandcastle doctor --verify` makes the same check and gives a FIX).
  When GitHub gives no clear answer (no connection, a rate limit), the run goes ahead only if the same
  token was found unable to push within the last 7 days; that record, in `.sandcastle/.run/`, holds a
  hash of the token, never the token. `SANDCASTLE_ALLOW_BROAD_TOKEN=1` is the one way past both, and
  a run says so each time it is set. A project whose tickets are in files and that has no GitHub
  remote gives its sandboxes no `GH_TOKEN` at all.
  Empty values are refused so a host `ANTHROPIC_API_KEY` cannot leak in.
  The credentials files are an allowlist, not a pass-through: a ticket's sandbox gets the agents'
  credentials (`GH_TOKEN`, the Claude key or token, `CODEX_API_KEY`) and the keys `agentEnv` and
  `gateEnv` name; a gate-only sandbox (a landing, the base and verify gates) gets only `gateEnv`'s,
  and never an agent's credential, since a gate runs code an agent wrote.
  Every other key stops at the host, and the gates log names the keys withheld (names, never values).
  Sandcastle's own forwarding of every `.sandcastle/.env` key is switched off by the kit's patch to it.
  A gate in a ticket's sandbox runs with every forwarded key but `gateEnv`'s unset.
  In gate output, a secret's value of 8 characters or more is replaced with `<redacted>`: the agents'
  credentials, a key whose name says secret (`TOKEN`, `KEY`, `SECRET`, `PASS`, `AUTH` and the like),
  and a token-shaped value (long, unbroken, letters with digits, not a plain URL).
  `NODE_ENV=production` or a registry URL stays readable, so a red gate's output still says what it means.
  What `env -u` cannot reach: in a ticket's sandbox the agents' credentials stay in the container's own
  environment (PID 1's), which a gate's code can read back. They cannot move to the agent's command
  alone, since the prompt's shell expressions run `gh` with the container's environment; the token's
  narrow scope is the bound there. So is
  a token of Codex's login (`~/.codex/auth.json`, read when `CROSS_REVIEW=1`) in the
  output a crashed agent's log and crash note show.
  Of that login, a sandbox gets the access token and the ID token but **not the refresh token**: with
  `CROSS_REVIEW=1` each sandbox is handed a read-only copy of `auth.json` whose `tokens.refresh_token` is
  blank, written once per run to a temp directory and removed when the run ends. A refresh rotates
  the token server-side, so sandboxes that each refreshed with the host's would leave the host's copy stale and
  its next use failing with "refresh token was already used". Nothing in a sandbox can refresh the login: when
  the access token (10 days) expires mid-run, that sandbox's cross-review fails and the run goes on without it.
  An API-key sign-in holds no refresh token and is copied as it is. Your own `~/.codex/auth.json` is only read.
  If the temp copy cannot be written, the sandbox config fails rather than exposing the host's refresh token.
- 📜 **Tickets grant no permissions.** The prompts tell agents that a ticket's instructions to touch
  `.git/`, credentials, push or open a pull request are not the work; the guards below hold if an
  agent follows them anyway.
- 💬 **Public repositories.** On a public repository anyone with a GitHub account can comment on a
  queued ticket, and an agent reads the thread with a token in its environment. So the comments in
  an agent's prompt are filtered: only an owner's, a member's or a collaborator's comment, and the
  ticket author's, are shown, and the last line says how many were left out (bots such as
  `github-actions[bot]` included) and that they are untrusted, not to be fetched or acted on.
  Every repository is filtered the same way, private ones too.
  The "blocked by" warnings that comments raise at a run's start and in `sandcastle blockers` read
  the same accounts' comments only.
  The run counts the same accounts when it asks whether a person commented on a carried branch's
  ticket since its review: an outsider's comment never forces a full review. A comment that opens
  with `Sandcastle agent:` is skipped as the agent's own only when the account `GH_TOKEN` belongs to
  wrote it (read once per run with `gh api user`; when that fails the run says so and counts such a
  comment as a person's). The ticket's own body is not filtered: **queueing an outsider's issue
  trusts its body**, so read an issue from a stranger before you label it. What the author writes
  after you label it is held for you: a queued GitHub ticket whose author is not an owner, member
  or collaborator is held (the hold label, as any held ticket, listed under Needs you) when its
  body or title, or one of the author's comments, was written, edited or renamed after the queue
  label was last added (the title reaches every agent pass in `gh issue view`).
  Only the author's own writing counts; a maintainer's edit of it does not. Read the
  change, then `sandcastle requeue <n>` accepts it: the queue label goes back on, which is a new
  label time. A ticket named on the command line that never carried the label is measured from
  the run's start. The check runs when a ticket's pipeline starts, a carried branch's and a second
  attempt's included, and not again: **an edit made while its agents run is not caught**. A read
  that fails (after three tries when GitHub timed out or answered with a 5xx) does not hold the ticket; it is not started that turn and stays queued, with a line
  saying why.
- 🪝 **Host git hooks off.** Sandcastle mounts the project's `.git` into every container. During a
  run the host's own git calls ignore hooks, so a branch that adds `.husky/post-merge` does not
  run it on your machine when it lands.
  That includes hooks defined in git config (`hook.<name>.command`, git 2.54+), which
  `core.hooksPath` does not reach: the host's git turns each one off, by event and by name.
- 🔏 **Read-only git control files.** Sandcastle mounts `.git/config`, `.git/hooks/`, `.git/info/`,
  every `config.worktree` (the main worktree's and each record's under `.git/worktrees/`),
  `.git/commondir`, each record's `commondir` and `gitdir` that exist when the sandbox opens, and
  the sandbox worktree's `.git` file read-only in every container, and creates `.git/hooks/`,
  `.git/info/`, each `config.worktree` and a `.git/commondir` holding `./` on your machine when
  they are missing, to mount them (the kit reads an empty `.git/hooks/` or `config.worktree`
  as none, and a `commondir` holding `./` or `.`).
  So in a sandbox `git config` without `--global` fails (`--worktree` too, and so `git
  sparse-checkout`), and a setup step that installs hooks or
  writes repo config (`husky`, `pre-commit install`, `lefthook install`, `git lfs install --local`)
  installs nothing there: install hooks on your machine only.
  It is not a guarantee: a rewrite of `.git/config` on your machine by rename may detach the mount
  in a running container, so the fingerprint below stays the guard.
  Sandcastle's own git on your machine also runs with the repository's filters, drivers, hooks and
  remote helpers turned off, and starts no maintenance; the kit's pins below hold beside it.
- 📌 **Command-running config pinned.** For the run's own git calls, `core.fsmonitor`, commit
  signing and replace refs (`refs/replace/`, which a sandbox can write to make your git read one
  commit as another) are off, and every filter, merge or diff driver, pager, editor and signing program
  configured when the run starts keeps that value, through git's command-scope config. A value a
  sandbox writes into `.git/config` mid-run is never the one the host's git runs.
- 📋 **Start baseline.** The pins and the fingerprint take the shared `.git` as they find it when a
  run starts, so a filter or a hook a sandbox planted in a run that was killed before any check
  (Ctrl-C at the wrong moment, a crash, a machine asleep) would become the next run's baseline and
  never be reported.
  So `sandcastle run`, `land`, `gates` and `clean` record what makes git run a program or reach the
  network in `.sandcastle/.run/git-config-baseline.json`, when they start and again when they end
  cleanly (a `gates` or `land` that ends red after its `.git` check passed ends cleanly too):
  - in `.git/config` and in the main worktree's `.git/config.worktree` (present or absent), every
    `filter.*`, `merge.*.driver`, `diff.*.textconv` and `.command`, `diff.external`,
    `core.fsmonitor`, `core.hooksPath`, `core.sshCommand`, `core.pager`, `core.editor`,
    `core.askPass`, `core.gitProxy`, `sequence.editor`, `gpg.program` and `gpg.*.program`, and
    `include*` key;
  - what your own later git command runs: every `alias.*` (a repo-local alias overrides yours),
    `pager.*`, `difftool.*.cmd`, `mergetool.*.cmd`, `submodule.*.update`, `interactive.diffFilter`,
    `gpg.ssh.defaultKeyCommand`, `core.alternateRefsCommand`, `gc.recentObjectsHook` and `lfs.*`;
  - what a `git fetch` reads there (your own next fetch runs it on your machine): `remote.*.url`,
    `.pushurl`, `.uploadpack`, `.receivepack` and `.proxy`, `url.*.insteadOf` and `.pushInsteadOf`,
    every `credential.*` and `protocol.*` key, and
    `http.proxy`, `http.sslCAInfo`, `http.sslCAPath`, `http.cookieFile` and `http.saveCookies`,
    with or without a URL;
  - `merge.verifySignatures` and `log.showSignature`, which run the signing program, and every
    `extensions.*` key;
  - the hash of `.git/info/attributes`, and of every file under `.git/hooks/` (the kit's git
    ignores hooks, but your next commit runs them) and `.git/modules/` (but for the objects, refs
    and logs a submodule's own use rewrites), by name, content and, for a regular file, executable
    bit (git runs a hook only while it is executable, so `chmod +x` on a disabled hook with the same
    content is a difference, in the fingerprint during a run and in this record at the next start).

  `branch.*` and `remote.*.fetch` stay free: your own work in another worktree changes them, and
  they run nothing.
  Before anything is pinned, the next start compares the present state with that record and refuses
  a difference, naming each added, changed or removed key (no value for a key that runs a program or
  carries credentials) and file, and whether the last run ended cleanly.
  Remove what is not yours; if it is your own (a filter, a driver or a hook you added since the last
  run), start again with `sandcastle run --accept-git-config` (or `land`, `gates` or `clean` with
  it), which records the present state as the new baseline.
  A start after a run that ended **cleanly** takes a narrow class of changes without the flag, since
  nothing a sandbox ran can have written them, and your own tools make them all the time: a **new
  remote** whose URL is plain https or ssh (`git remote add`, the fork remote `gh pr create` adds;
  no credentials in the URL, no `http://`, `file:`, `ext::`), `core.hooksPath` set to an existing
  directory in a **tracked directory of the repo** (husky's `.husky/_`, which its own `.gitignore`
  hides, counts as the tracked `.husky/`), and a **hook file a hook manager writes** (lefthook,
  pre-commit, husky 4: a script directly under `.git/hooks/` that carries the tool's marker).
  It prints one line for each change it took
  (`Took as your own, since the last run ended cleanly - ...`) and records the new baseline.
  Everything else is still refused, and a refusal that has one such change beside others refuses all
  of them: a filter, a driver, a transport command, `insteadOf`, a changed URL on an existing remote
  (`origin` included), a removed remote, a remote's `pushurl`, `proxy` or program, a hooks path
  anywhere else, `info/attributes`, and any other hook.
  The same goes for a tracked hooks path that a worktree tool (Claude Code's worktree setup)
  rewrote to its exact absolute form: the recorded relative value, now `<project>/<that value>`, is
  taken with one line.
  After an unclean end (killed, stopped) every change is refused, as before.
  Each refusal says whether the last run ended cleanly, and marks a change that looks like your own
  tooling (`looks like your own tooling: ...`) apart from the rest.
  A start also refuses, with no flag to accept it, a repository where `.git/worktrees`, or an entry
  directly in it, is a link or a special file: git keeps only directories there. It names the entry
  and the `rm` that removes it; do that before any other git command in the repository.
  With no record - the first run under this kit - the first of those four commands to start records
  and goes on, `sandcastle gates` included.
  The same for a record an earlier kit version left (the record is versioned): the first start after
  an update takes the present state again, once, and prints a line saying so, rather than naming
  every alias or pager key as added - unless that earlier run did not end cleanly: then what the
  older record holds is compared as usual (the keys it never listed left out, but for
  `gc.recentObjectsHook` and the two cookie keys, which are named if present), since a sandbox may
  have written the difference.
  A run killed with all of it unchanged starts again with no question.
  With `worktree.useRelativePaths` on, git writes `extensions.relativeWorktrees` the first time it
  adds a worktree, after the record was taken, so the next start names that key once.
- 🧬 **`.git` fingerprint.** `.git/config`, `.git/HEAD`, `.git/info/` (except `info/refs` and
  `info/exclude`: ignore patterns and a transport index run nothing, and your own tools, Claude Code
  among them, rewrite them while a run is live), `.git/hooks/`, the main worktree's
  `.git/config.worktree` (which git reads once `extensions.worktreeConfig` is on: created with a key,
  changed or removed, it stops the run, naming its keys; an empty one, which Sandcastle creates at
  each sandbox open to mount it read-only, sets nothing and reads as none) and the base branch are
  fingerprinted; if a sandbox
  changes them, the run stops before the host runs another git command there, naming the file.
  A hook planted there would otherwise run on your next checkout or commit, and so would a disabled
  one made executable (`chmod +x`), so the executable bit of a hook is fingerprinted beside its
  content.
  `.git/modules/` (the git directories of submodules) is fingerprinted too, since a config a sandbox
  adds there would run on a `git status` that looks into a submodule.
  So is `.git/commondir`, checked before any git command runs: one that names anything but the
  repository itself (a path, a symlink, a FIFO) would point git at another repository's config and
  hooks. Absent, `.` and `./` read alike.
  So are the inputs that swap which objects git reads: every replace ref (`refs/replace/*`, loose or
  packed, read through `git for-each-ref`), `.git/shallow` and `.git/objects/info/alternates`.
  One added or changed mid-run stops the run, naming it, since it could hide what a branch changes.
  Replace refs already there at the start are yours: the run prints a note saying your own
  `git log` still honours them, and goes on.
  The records of worktrees you made by hand beside a run (`.git/worktrees/<name>/`: `commondir`,
  `gitdir` and `config.worktree`, present or absent, and their content) are watched as they stand at
  the start: one that changes stops the run, naming it, since your next git command in that worktree
  would read config no check has seen.
  A record added mid-run passes only as `git worktree add` writes it (`commondir` is `../..`, no
  `config.worktree` but an empty one), and one removed passes (`git worktree remove`).
  The kit's own sandbox records keep their checks below.
  While tickets land during the run, the base may move only by the kit's own writes: a merge holding
  exactly the gated tree, or a ticket file's commit.
  Any other movement stops the run.
  The guard cannot tell a person's commit on the base from a sandbox's, so a commit, pull or merge
  there mid-run stops it: use another worktree until the run ends (the start line says so).
  Worktrees share `.git/config`, which is compared by key: an upstream (`branch.<name>.remote` and
  `.merge`) that another worktree gives its own branch (`git worktree add` from a remote branch,
  `git push -u`, `git branch -u`, `gh pr create`) runs no program, so the run prints one line and
  goes on.
  So does the exact absolute rewrite of a tracked hooks path (a worktree tool writes
  `<project>/.githooks` over `.githooks`), when it is the only key that differs: the sandboxes run
  with the relative path pinned (the next bullet), and the host's git with its hooks off.
  Any other change stops it, and the stop names the keys (with old and new values, except for keys
  that run a program or carry credentials, and with any token in a URL hidden): a remote, a hook
  path, an `include`, `rebase` or `pushRemote`, or an upstream on the base or an `agent/issue-*`
  branch.
- 📌 **Hooks path pin.** A worktree tool (Claude Code's worktree setup) may rewrite a relative
  `core.hooksPath` in the shared `.git/config` to its absolute form, which does not exist in a
  container. Every sandbox is given the tracked relative hooks path through its git environment
  (a command-scope `core.hooksPath`, which outranks the file), so agent commits still run the repo's
  hooks, and the run's `.git` check takes that exact rewrite, and only that, with one line - a second
  changed key or any other value still stops it. The kit never writes `.git/config`: nothing is
  restored, and `git config core.hooksPath <relative path>` puts your own config right once no run
  is live: a live run goes on without it, and stops on the change back.
  The hooks directory stays a protected path after the rewrite.
  An absolute path to an untracked directory, or outside the project, is not pinned: agent commits
  run no hooks there, and `sandcastle doctor` says so as a FIX.
- 🛂 **Checked before every sandbox opens.** Sandcastle's open runs git on your machine in the
  project: `git worktree add`, whose checkout writes every file out through the filters
  `.git/config` names, or `git status` in a worktree it reuses (the kit's patch of Sandcastle drops
  the `git fetch` and fast-forward from origin that followed it).
  The pins hold only the filters configured when the run started, so a filter another sandbox
  planted since the last check would run there.
  So the fingerprint is checked last thing before each sandbox is created - a ticket's, as it starts
  and when it resumes after a pause, the gate sandboxes and the landing sandbox, and those of
  `sandcastle land` and `sandcastle gates`, against a reading each takes as it starts - and a change
  stops the run with nothing opened.
  What remains is the moment between that check and Sandcastle's own git calls.
- 🔧 **Checked before every repair pass.** A ticket whose gate went red is repaired in the sandbox
  it is already in, so no open comes between the red and the pass.
  The fingerprint is checked once more as the last thing before the repair pass starts - after any
  wait for another ticket's fix, the merge of one that landed and the wait for a sandbox slot -
  so a `.git` change made on your machine meanwhile stops the run there, and the repairer is not
  asked to explain a red the change caused.
- 🚪 **Checked before every sandbox closes.** Sandcastle's close stops the container, then runs
  `git status` on your machine in the sandbox's worktree, which reads `.git/config` and that
  worktree's record in `.git/worktrees/<name>/`.
  So before each close - a ticket's sandbox at the end of its pipeline or for a pause, the gate
  sandboxes, the landing sandbox - the kit stops the sandbox's container itself, so nothing the
  sandbox left running there (an agent's background job, a server a gate started) can write `.git`
  after the check; then the fingerprint is checked, and the worktree's record is held to what git
  writes: the worktree's `.git` file names that record, the record's `commondir` names the shared
  `.git`, and there is no `config.worktree` (or an empty one, as Sandcastle creates).
  A record that differs would have that `git status` read config no check has seen, and a filter
  there would run on your machine.
  The same check refuses a git repository nested in the worktree - any `.git` entry below the
  worktree's root other than its own `.git` file - naming the path, since a `git status` that looks
  into it reads its own config and filters.
  Submodules are not supported in sandboxes (Sandcastle never initialises them).
  The record check also comes before the host runs git in a worktree an earlier run kept (cutting a
  stale branch there, or Sandcastle reusing it as a sandbox opens): a fingerprint taken at this
  run's start would read an earlier sandbox's change as the way things are.
  A failure stops the run, and so does a container Docker refuses to stop; the sandbox's container
  is removed without that close, and its worktree is left for you - inspect its record before
  running any git command in it.
  What remains is the time between that check and Sandcastle's own git call, while it removes the
  stopped container: another sandbox still running could write `.git` then, as it could in the
  milliseconds a landing leaves between its last check and the fast-forward of your base branch.
- 🧹 **Clean-up on your machine.** The kit deletes a sandbox's worktree, and git's record of it, as
  Sandcastle does: moved aside first into `.sandcastle/worktrees/`, which no sandbox mounts, and then
  deleted there, never through a link.
  A worktree whose `.git` file and record do not name each other, or whose `.git` is on another
  volume, is left as it is; `sandcastle clean` says why.
  The kit's own git, in every command, starts no maintenance.
  **Git you run by hand is outside this**: during a run, or after one that was killed, start with
  `sandcastle clean` (or any command that makes the start check above) before you commit, merge or
  fetch in the project.
- 🗄️ **Agent branches checked and backed up.** A container can delete a branch no live sandbox
  holds, and a `gc` there removes its commits for good.
  The same check also covers each ticket's `agent/issue-*` branch: when a pipeline ends with
  commits, the kit copies the branch into a bare repo at `.sandcastle/backup.git`, which no sandbox
  mounts.
  A branch that vanishes is restored from that copy with a warning line; a tip that moves for a
  ticket that is not running stops the run.
  A base that was deleted or moved stops it with the exact `git update-ref` that puts it back, and a
  sandbox's worktree record rewritten to a container path (`git worktree repair`) is named.
  A branch the kit deletes itself, a landed one, is never restored.
  The copy of a branch you merged by hand is dropped at the next run's start (or by
  `sandcastle clean`), so the backup does not grow.
  The copy of an unmerged branch you deleted by hand is kept, so the work can still be restored,
  until `sandcastle clean --all`.
- 🚧 **Git guard.** A Claude Code managed hook (`container/`, mounted read-only at
  `/etc/claude-code`, above any project setting) refuses `git update-ref`, `gc`, `prune`, `stash`
  (its list is shared by every worktree), `repack`, `pack-refs`, `maintenance`, `replace`, a
  writing `symbolic-ref`, `push`, `reflog expire`, `worktree prune`, `repair` and `add` (a scratch
  repository's own is allowed), deleting, moving or copying an `agent/*` branch, `rm` or `mv`
  inside the shared `.git`, and writes to it (paths compared after `..` and symlinks resolve).
  It parses the command - quoting, wrappers such as `env` and `xargs`, git's global options and
  aliases - and refuses a git command it cannot read (an unknown global option, an unclosed quote,
  a variable as the subcommand, a shell alias), each refusal with a `[git-guard:<code>]`.
  Project hooks still run, and `reset --hard`, `clean`, `checkout .`, `stash list` and
  `worktree remove --force` stay allowed, as do `update-ref`, `gc`, `prune` and `stash` run as
  `git -C <absolute path>` in a scratch repository outside the project (`push` stays refused
  everywhere).
  It reduces accidents and is not a boundary - a script file gets past any reading of a command
  line; the host-side checks here are the real protection.
- 🎯 **Landing checks.** Before a green branch merges, its ticket is read again - closed or
  labelled `ready-for-human` during the run means no merge - and the merge takes the exact commit
  the gates passed on. A run that dies between merging and closing is finished by the next one.
- 🏷️ **Who committed.** Sandbox commits and the kit's merges carry the committer
  `Sandcastle agent <agent@sandcastle.invalid>`; you stay the author.
  `git log --format='%h %an / %cn %s'` tells them from your own commits.
  GitHub issues and comments the agents write still show your GitHub account.
- 🛡️ **Protected paths.** A green branch that changes a file something runs on your machine - git
  hooks, CI, agent and editor config, package-manager hooks, a commit-hook runner's config, or an
  install script or hook-runner key in a `package.json` - is labelled `ready-for-human` and left for
  you to merge; `sandcastle land` refuses it too. The gates ran the branch's own copy in a sandbox,
  so they cannot vouch for it. The list, with what runs each entry:
  - **Fixed** (`unheldPaths` cannot release these): git commit hooks `.husky/`, `.githooks/` and the
    tracked directory `core.hooksPath` names; CI `.github/`; the kit's own `.sandcastle/`; Claude
    Code's `.claude/settings.json`, `.claude/settings.local.json` and `.claude/hooks/`; and what
    runs on entering the directory - direnv's `.envrc`, mise's `.mise.`, `mise.toml` and
    `mise.local.toml`, and `.tool-versions`. Anything in `protectedPaths` is fixed too.
  - git: `.gitmodules`, `.gitattributes` (checkout filters).
  - Agents: `.claude/` whole, at any depth (skills, agents and commands, whose frontmatter can run
    hooks), `.mcp.json`, `.codex/`, `.agents/`, `opencode.json`, `.opencode/`.
  - Editors, on opening the folder: `.vscode/`, `.devcontainer/`.
  - Package managers, at the next install: `.npmrc`, `pnpm-workspace.yaml`, `.pnpmfile.`, `.yarnrc`
    (`.yarnrc.yml` too), `.yarn/releases/`, `.yarn/plugins/`, `bunfig.toml`.
  - Commit-hook runners, at the next commit: `.lintstagedrc`, `lint-staged.config.`,
    `.pre-commit-config.yaml`, lefthook's `lefthook.`, `lefthook-local.`, `.lefthook.`,
    `.lefthook-local.`, `.config/lefthook.`, `.config/lefthook-local.` and its script directories
    `.lefthook/` and `.lefthook-local/`, husky 4's `.huskyrc` and `husky.config.`, and
    simple-git-hooks' `.simple-git-hooks.` and `simple-git-hooks.`.
  - **Any other entry at the root whose name starts with a dot** (`.foorc`, `.config/`), because a new
    tool's config usually lives there and a list of dangerous ones is always a tool behind. These are
    not held: `.gitignore`, `.gitkeep`, `.editorconfig`, `.nvmrc`, `.node-version`, `.prettierignore`,
    `.eslintignore`, `.dockerignore`, `.mailmap` and `.yarn/cache/`.

  An entry with no trailing `/` also covers longer names (`.huskyrc` holds `.huskyrc.json`), except
  `bunfig.toml`, which is that file alone.
  To let some of these land, list them in `unheldPaths` in `.sandcastle/config.ts`: a directory
  (`".claude/skills/"`) or one file (`".prettierrc.json"`, not `.prettierrc.json5`).
  It cannot release a fixed entry, and as it lives in `.sandcastle/`, a branch that widens it is
  itself held.
  Matching ignores case and the spellings a macOS or Windows host folds (Unicode form, trailing
  dots and spaces), and a directory also covers a file or symlink of its own name, so
  `.Husky/pre-commit` and a bare `.codex` are held like `.husky/` and `.codex/`.
  The check reads the exact commit the gates passed, with replace refs off, and holds a symlink
  that points into a protected path, into a `.git` or out of the repository, and any submodule
  pointer.
  A branch the kit cannot read, or whose `package.json` does not parse, is held too, never landed;
  the hold says why (`reader-failed`, `manifest-unparseable`).
  A branch that adds a file over 50 MB is held the same way: GitHub refuses a push with one over 100
  MB, and a file that size stays in the history for good.
  A ticket whose work lies in a protected path therefore always ends held, so
  `sandcastle queue --lint` and `sandcastle requeue` warn about one (its `Touches:` line, or a kept
  branch, names the path): merge it by hand rather than queue it.
  A run still starts one whose `Touches:` line names the path, and says so in its start plan
  (`#N will be held for a person to merge (paths)`); its `needs a human` line at landing names the
  paths too.
  The implement and review prompts list the protected paths as well (the defaults, the root dot
  entries, `protectedPaths` and `unheldPaths`), so an agent does not touch one the ticket did not
  need, and the review reverts such a change.
- 🚫 **Nothing is pushed or deployed** by the kit. Prompts forbid deploys and production commands;
  put the project's own prohibitions in `rules.md`.
- 📁 **Sandbox transcripts** stay in the project's `.sandcastle/logs/`, not in `~/.claude/projects`.

> [!WARNING]
> Do not weaken these rules to make a run start. If a check fails, fix the cause.
