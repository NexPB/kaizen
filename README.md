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

The comment agent and the code review get the MCP servers and extra allowed tools in `~/.config/kaizen/agents.json` (`$XDG_CONFIG_HOME/kaizen/agents.json` when set). `mcpServers` has the shape of Claude Code's `mcpServers`, and `allowedTools` adds to the permissions of the base branch's `.claude/settings.json`. Kaizen refuses a stdio server whose `command`, `cwd` or an argument is a relative path, such as `./server.js`, `lib/server.py` or `--config=./mcp.json`: it would name a file of the pull request's checkout. Scoped packages (`@scope/name`), URLs and `docker` or `podman` images pass.

The agents, mise and the test check get only `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TERM`, `TMPDIR`, `TZ`, the XDG and mise directory variables, and what mise sets for the checkout. `env` lists more variable names to pass on, with their values from Kaizen's environment, for example a `DATABASE_URL` the tests need or an `ANTHROPIC_API_KEY` that `claude` signs in with. Checkouts get the clone's ignored `deps`, `_build` and `node_modules`, and its `.env` files only with `"seedEnvFile": true`.

The agents' Bash commands, mise and the test check run in a sandbox ([Anthropic's sandbox runtime](https://github.com/anthropics/sandbox-runtime)): they write only in the checkout, temp folders, mise's folders and Kaizen's package cache in `data/cache`, cannot read credentials such as `~/.ssh`, `~/.config/gh` or `~/.claude`, and reach only package registries, GitHub and mise's download hosts. `sandbox.allowedDomains` adds hosts. On Linux the sandbox needs `bubblewrap`, `socat` and `ripgrep` (`sudo apt-get install bubblewrap socat ripgrep`); macOS needs nothing. Without them Kaizen refuses to run; `"sandbox": { "enabled": false }` runs without the sandbox, and the run says so.

An entry under `repos` applies to one repository: its servers replace those of the same name, its `allowedTools`, `env` and `sandbox.allowedDomains` add, and its `seedEnvFile` and `sandbox.enabled` win. Without the file, the agents get no MCP server, no extra tool and no extra variable, checkouts get no `.env`, and the sandbox is on.

```json
{
  "mcpServers": { "docs": { "type": "http", "url": "https://docs.example.com/mcp" } },
  "allowedTools": ["mcp__docs"],
  "sandbox": { "allowedDomains": ["npm.pkg.github.com"] },
  "repos": {
    "acme/app": {
      "mcpServers": { "db": { "command": "/usr/local/bin/db-mcp" } },
      "allowedTools": ["mcp__db"],
      "env": ["DATABASE_URL"],
      "seedEnvFile": true
    }
  }
}
```
