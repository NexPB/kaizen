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
- 12-09 a failed run returns its comments to the unsent pool

- 12-09 look = GitHub Primer via `@primer/primitives` CSS variables and `@primer/octicons-react`; app CSS uses no raw colours; rules live in DESIGN.md
- 12-09 PR page tabs: Rounds (default, the signature) and Files changed; the send action sits at the right of the tab row
- 12-09 a second instance runs beside the user's with `PORT=4200 KAIZEN_DATA=… bun src/index.ts` and `KAIZEN_SERVER_PORT=4200 bunx vite --port 4201 --bypass-lock`

**Seen in the first real run:** the agent wanted `mix format` and couldn't: the allowlist is git-only and worktrees have no `deps/`/`_build`.

**Next:** review the agent's local commits (start..end diff) and approve to push to the PR branch
