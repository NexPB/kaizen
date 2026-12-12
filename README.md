<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="web/public/favicon.svg">
    <img src=".github/logo.svg" alt="Kaizen" width="96">
  </picture>
</p>

# Kaizen

> [!WARNING]
> Kaizen is vibe coded. Claude Code agents wrote most of it.

Kaizen is a local web app for reviewing pull requests that Claude Code agents write. You comment on diff lines, send the comments to a headless agent in one action, review only what the agent changed, and repeat until the PR is ready to merge.

Comments stay in a local SQLite database. Agent commits stay local until you approve them.

## Requirements

- [Bun](https://bun.sh) 1.4 (`mise install`)
- [`gh`](https://cli.github.com), signed in
- [`claude`](https://docs.claude.com/en/docs/claude-code), signed in

## Run

```sh
bun install
bun run dev
```

Open http://localhost:4101. The API listens on port 4100 and keeps its data in `data/` (set `KAIZEN_DATA` to change this).

## Security

Kaizen runs agents and the PR's own code on your machine, as you, with your `gh` and Claude logins. Use it only on PRs whose authors you trust. [SECURITY.md](SECURITY.md) lists what it runs and how to report a vulnerability.

## Agent config

The comment agent and the code review get the MCP servers and extra allowed tools in `~/.config/kaizen/agents.json` (`$XDG_CONFIG_HOME/kaizen/agents.json` when set). `mcpServers` has the shape of Claude Code's `mcpServers`, and `allowedTools` adds to the permissions of the base branch's `.claude/settings.json`. An entry under `repos` adds to both for one repository, and replaces a server of the same name. Kaizen refuses a stdio server whose `command`, `cwd` or an argument is a relative path, such as `./server.js`, `lib/server.py` or `--config=./mcp.json`: it would name a file of the pull request's checkout. Scoped packages (`@scope/name`), URLs and `docker` or `podman` images pass. Without the file, the agents get no MCP server and no extra tool.

```json
{
  "mcpServers": { "docs": { "type": "http", "url": "https://docs.example.com/mcp" } },
  "allowedTools": ["mcp__docs"],
  "repos": { "acme/app": { "mcpServers": { "db": { "command": "/usr/local/bin/db-mcp" } }, "allowedTools": ["mcp__db"] } }
}
```
