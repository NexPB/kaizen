# Agent config

Kaizen reads `~/.config/kaizen/agents.json` (`$XDG_CONFIG_HOME/kaizen/agents.json` when that variable is set) at the start of each run. A pull request cannot change this file. Without the file, Kaizen uses the defaults below.

A file that is not valid JSON, or not in this shape, fails the run with `<path> is not a valid Kaizen agent config: …`.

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

## Keys

| Key | Default | Applies to | Effect |
|---|---|---|---|
| `mcpServers` | none | comment agent, code review | MCP servers, in the shape of Claude Code's `mcpServers`. |
| `allowedTools` | none | comment agent, code review | Tool rules added to the permissions of the base branch's `.claude/settings.json`, for example `mcp__docs`. |
| `env` | none | agents, mise, test check | Names of more environment variables to pass on, with their values from Kaizen's environment. |
| `seedEnvFile` | `false` | worktrees, test checkouts | `true` copies the clone's ignored `.env` files into each checkout. |
| `sandbox.enabled` | `true` | agents' Bash, mise, test check | `false` runs them without the sandbox. Each run then logs "Not sandboxed". |
| `sandbox.allowedDomains` | none | agents' Bash, mise, test check | Hosts added to the sandbox's network allowlist. |
| `repos` | none | one repository | Keys for one repository, under `"owner/repo"` (case is ignored). |

## Per-repository entries

An entry under `repos` adds to the top-level keys:

- Its `mcpServers` replace top-level servers of the same name.
- Its `allowedTools`, `env` and `sandbox.allowedDomains` are added to the top-level lists.
- Its `seedEnvFile` and `sandbox.enabled` replace the top-level values.

## MCP servers that Kaizen refuses

The agents run in the pull request's checkout, so a relative path names a file of the pull request. Kaizen leaves out a stdio server, and logs why in the run, when:

- its `command` holds a `/` and is not an absolute path,
- its `cwd` is not an absolute path, or
- an argument is a relative path, such as `./server.js`, `lib/server.py` or `--config=./mcp.json`.

These arguments pass: scoped packages (`@scope/name`), URLs, and image names for `docker` and `podman`. Kaizen expands `${NAME}` and `${NAME:-default}` before the check, as Claude Code does. It does not expand `~`.

## Environment

The agents, mise and the test check get only these variables from Kaizen's environment:

`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LC_*`, `TERM`, `TMPDIR`, `TZ`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME`, `MISE_CONFIG_DIR`, `MISE_DATA_DIR`, `MISE_CACHE_DIR`, `MISE_STATE_DIR`

They also get what mise sets for the checkout and the names in `env`. Add `ANTHROPIC_API_KEY` to `env` if `claude` signs in with it, and `HTTPS_PROXY` if it needs a proxy.

Checkouts get the clone's ignored `deps`, `_build` and `node_modules`. They get its `.env` files only with `"seedEnvFile": true`.

## Sandbox

The agents' Bash commands, mise and the test check run in [Anthropic's sandbox runtime](https://github.com/anthropics/sandbox-runtime):

- **Writes** go only to the checkout, temp folders, mise's folders and Kaizen's package cache in `<KAIZEN_DATA>/cache`. Kaizen points the Hex, npm, Bun, Yarn, pip and Go caches there.
- **Reads** of credentials are refused, for example `~/.ssh`, `~/.config/gh`, `~/.claude`, `~/.aws`, `~/.netrc`, shell history and this config file.
- **Network** reaches only these hosts and those in `sandbox.allowedDomains`:
  - npm, Yarn, Bun: `registry.npmjs.org`, `registry.yarnpkg.com`, `repo.yarnpkg.com`
  - Hex: `hex.pm`, `repo.hex.pm`, `builds.hex.pm`
  - PyPI: `pypi.org`, `files.pythonhosted.org`
  - crates.io: `crates.io`, `index.crates.io`, `static.crates.io`
  - RubyGems: `rubygems.org`, `index.rubygems.org`
  - Go: `proxy.golang.org`, `sum.golang.org`
  - GitHub: `github.com`, `api.github.com`, `codeload.github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`
  - mise: `mise.jdx.dev`, `mise-versions.jdx.dev`, `nodejs.org`

On Linux the sandbox needs `bubblewrap`, `socat` and `ripgrep`:

```sh
sudo apt-get install bubblewrap socat ripgrep
```

macOS needs nothing. When the sandbox cannot start, Kaizen refuses the run and names what to install, unless `"sandbox": { "enabled": false }` is set.
