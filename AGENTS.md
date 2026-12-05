# sandcastle-kit

A TypeScript CLI run by Node's own type stripping (ESM, `.ts` import extensions, no build step).
The repository is public: commit nothing personal (names, tokens, private repos, home paths).

Check a change with `pnpm lint`, `pnpm exec tsc --noEmit`, `pnpm test:file <test file>` for the
tests you touch, and `pnpm test` for the whole suite. Run `./bin/sandcastle`, not the one on PATH.

These the checks cannot catch:

- `sandcastle run`, `preflight` and `lean --measure` spend the user's model allowance: ask first.
- Test a guard (git hooks, protected paths, fingerprint) in a throwaway clone under a temp
  directory, never in a real project.
- A change made by hand goes on a branch cut from `origin/main` and reaches main through a pull
  request the maintainer merges. Releasing follows `docs/releasing.md`.

## Agent skills

### Issue tracker

This repository's own work is tracked in GitHub Issues (`gh`). See `docs/agents/issue-tracker.md`.

### Triage labels

Matt Pocock's five default role names, unchanged (the kit reads this file too). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the root, created when a term or decision settles. See `docs/agents/domain.md`.
