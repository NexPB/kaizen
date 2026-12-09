# kaizen

**Goal:** a local web app for the PR loop: review a diff, send comments to an agent, review what changed, ship.

**Decisions**
- 12-09 server (Bun.serve, :4100) and web (Vite + React, :4101) talk only JSON over `/api`; web imports server types type-only via `@kaizen/server/types`
- 12-09 SQLite and worktrees live in `data/` (override with `KAIZEN_DATA`); tests get a temp dir because opening the DB fails any running run
- 12-09 a comment anchors to (path, side old|new, line) on `base_sha..commit_sha`: base_sha null = the PR's diff, else a round's start..end; each view shows only its own
- 12-09 agent = `claude -p --output-format stream-json` in a worktree of the user's clone on branch `kaizen/pr-<n>`; commits stay local until approved (user's choice); `git push` is disallowed
- 12-09 only the tip round (endSha = worktree HEAD) is pushed or discarded; push = forced-refspec fetch, `merge-base --is-ancestor`, plain `git push <sha>:refs/heads/<headRef>`, never `--force`, and marks the rounds under it pushed; discard = `reset --hard` + `clean -fd`, comments back to pending
- 12-09 a second instance runs beside the user's with `PORT=4200 KAIZEN_DATA=… bun src/index.ts` and `KAIZEN_SERVER_PORT=4200 bunx vite --port 4201 --bypass-lock`; give it its own clone (`git clone --reference <user's clone>`) so worktrees and `kaizen/pr-*` branches never land in the user's clone
- 12-09 agent env = `mise install` + `mise env --json` in the worktree with `MISE_TRUSTED_CONFIG_PATHS=<worktree>`, never `mise trust`; mise is required like `gh` and `claude`
- 12-09 worktrees get the clone's gitignored `deps`/`_build`/`node_modules`/`.env` via `cp -cR` (APFS clone) where missing; what the agent may run comes from the repo's committed `.claude/settings.json`, Kaizen's own list stays git-only; refused calls are only reported, the reviewer edits that file (user's choice)
- 12-09 `comment_runs` records every run a comment was sent to and is never cleared; whether a comment was accepted, followed up or discarded is derived from it, `agent_runs.outcome` and round comments' SHAs, not stored
- 12-09 agent reports per comment via `--json-schema`; the CLI puts it in the result message's `structured_output` through a `StructuredOutput` tool call that needs no allow-listing; reply lives on `comment_runs` (action, reason, commits JSON of full SHAs); entries that don't match the round are dropped and logged as run events
- 12-09 the run log is `RunEvent {setup|text|tool|refused}`, mapped on the server so the web never parses Claude's format; `setup` = Kaizen's own steps (checkout, seed, mise, start agent), logged as each starts; step state comes from order (a failed run whose last event is `setup` failed there), so no status column and old runs need no backfill; each event's `at` (`datetime('now')`, null before it existed) times the steps; `refused` comes from the result message's `permission_denials` (deduped), so a stopped run lists none
- 12-09 stop = an AbortController per run threaded to every spawn (`Bun.spawn` `signal`); a stopped run is `failed` with error "You stopped the round", not a new status, because `agent_runs.status` has a CHECK that would need a table rebuild; a killed seed copy is removed so the next seed redoes it; a failed or stopped run that committed keeps its comments like a successful one, only a run with no commits releases them
- 12-09 uncommitted worktree edits are PR state, not round state: `GET /api/prs/:id/worktree` lists them, a PR-page flash blocks Send until the reviewer discards them (`reset --hard HEAD` + `clean -fd`, ignored deps stay); never reset automatically

**Next:** a pushed round shows the PR's GitHub checks for its commit, live from `gh`, in the setup checks' rows
