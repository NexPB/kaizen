# kaizen

**Goal:** a local web app for the PR loop: review a diff, send comments to an agent, review what changed, ship.

**Decisions**
- 12-09 server (Bun.serve, :4100) and web (Vite + React, :4101) talk only JSON over `/api`; web imports server types type-only via `@kaizen/server/types`
- 12-09 GitHub through the `gh` CLI, no token handling; the diff is fetched live and parsed on the server so any front end gets line numbers
- 12-09 SQLite and worktrees live in `data/` (override with `KAIZEN_DATA`); tests get a temp dir because opening the DB fails any running run
- 12-09 `bun run dev` needs `--parallel`: `--filter` alone waits for the server, since web depends on it
- 12-09 comments anchor to (path, side old|new, line) plus the head SHA they were written against
- 12-09 agent = `claude -p --output-format stream-json` in a worktree of the user's clone on branch `kaizen/pr-<n>`; commits stay local until approved (user's choice); `git push` is disallowed
- 12-09 runner strips `CLAUDE*` env vars, else the agent runs as a child of the session that started the server
- 12-09 stream-json is mapped to `RunEvent {text|tool}` on the server so the web never parses Claude's format

- 12-09 look = GitHub Primer via `@primer/primitives` CSS variables and `@primer/octicons-react`; app CSS uses no raw colours; rules live in DESIGN.md
- 12-09 PR page tabs: Rounds (default, the signature) and Files changed; the send action sits at the right of the tab row
- 12-09 comments carry `base_sha`: null = the PR's diff; round comments anchor to that run's start..end, and each view shows only its own
- 12-09 only the tip round (endSha = worktree HEAD) can be pushed or discarded; pushing it marks the unpushed rounds under it pushed too
- 12-09 push = forced-refspec fetch, `merge-base --is-ancestor`, plain `git push <sha>:refs/heads/<headRef>`, never `--force`; discard = `reset --hard` + `clean -fd`, comments back to pending
- 12-09 new columns go through `addColumn` (PRAGMA table_info) so existing DBs migrate on start
- 12-09 a second instance runs beside the user's with `PORT=4200 KAIZEN_DATA=… bun src/index.ts` and `KAIZEN_SERVER_PORT=4200 bunx vite --port 4201 --bypass-lock`
- 12-09 agent env = `mise install` + `mise env --json` in the worktree with `MISE_TRUSTED_CONFIG_PATHS=<worktree>`, never `mise trust`; mise is required like `gh` and `claude`
- 12-09 worktrees get the clone's gitignored `deps`/`_build`/`node_modules`/`.env` via `cp -cR` (APFS clone) where missing; what the agent may run comes from the repo's committed `.claude/settings.json`, Kaizen's own list stays git-only
- 12-09 `comment_runs` records every run a comment was sent to and is never cleared; whether a comment was accepted, followed up or discarded is derived from it, `agent_runs.outcome` and round comments' SHAs, not stored
- 12-09 agent reports per comment via `--json-schema`; the CLI puts it in the result message's `structured_output` (and JSON in `result`) through a `StructuredOutput` tool call that needs no allow-listing; reply lives on `comment_runs` (action, reason, commits JSON of full SHAs); entries whose id or commits don't match the round are dropped and logged as run events

**Next:** a real round on PR 216; env prep (seed ~11s first time, `mise install` up to ~11s) shows nothing in the round until the agent's first event
