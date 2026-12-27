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
| `sandbox.enabled` | `true` | agents' Bash, mise, test check of pull requests | `false` runs them without the sandbox. Each run then logs "Not sandboxed". |
| `sandbox.allowedDomains` | none | agents' Bash, mise, test check of pull requests | Hosts added to the sandbox's network allowlist. |
| `checks` | none | checks | Only under `repos`. The steps **Run checks** runs. See [Checks](#checks). |
| `plan` | none | plans | Only under `repos`. The plan whose slices agents work through. See [Plan](#plan). |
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

The agents' Bash commands, mise and the test check of pull requests run in [Anthropic's sandbox runtime](https://github.com/anthropics/sandbox-runtime). The agents of a [plan](#plan) do not: they work in Claude Code's auto mode.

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

## Checks

With `checks`, a pull request's *Rounds* tab shows **Run checks**. It needs Docker with Compose.

```json
{
  "repos": {
    "acme/app": {
      "checks": {
        "compose": "/Users/me/.config/kaizen/checks/app/compose.yml",
        "steps": ["install", "lint", "e2e"],
        "env": ["NPM_TOKEN"]
      }
    }
  }
}
```

| Key | Effect |
|---|---|
| `compose` | Absolute path of a compose file. Keep it outside the repository, so that a pull request cannot change it. |
| `steps` | Services of that file. Kaizen runs each with `docker compose run`, in this order, and stops at the first that fails. |
| `env` | Names of environment variables the compose file gets. Agents do not get them. |
| `lock` | Optional. Lets the slices of a [plan](#plan) change packages: see below. |

The compose file gets the path of an export of the PR's head, without `.git`, as `CHECKOUT`. Kaizen removes the containers when the checks end and keeps the volumes, so use volumes for caches. After you change a Dockerfile, build its image again with `docker compose build`.

The sandbox does not apply to these containers. The compose file sets their limits:

- Put the steps that run the PR's code on a network with `internal: true`, which has no internet access.
- Give a token only to a step that runs no code of the PR or its packages, for example `pnpm install --ignore-scripts --ignore-pnpmfile`.
- Mount only `CHECKOUT` and volumes.

With `lock`, Kaizen updates the lockfile before the checks when a slice changes the manifest or the lockfile:

```json
"lock": { "step": "lock", "manifest": "web/package.json", "lockfile": "web/pnpm-lock.yaml" }
```

`step` is a service of the compose file that updates the lockfile in `CHECKOUT` and runs no code of a package, for example `pnpm install --lockfile-only --no-frozen-lockfile --ignore-scripts --ignore-pnpmfile`. Kaizen commits that one file, and the slice's page lists the packages that changed.

## Plan

With `plan`, *Plans* in the top bar lists the plan's slices, where **Start slice** gives the next one to an agent.

**New plan** writes a plan and this entry for you: see [Write a plan](#write-a-plan). To use a plan you already have, add the entry yourself.

```json
{
  "repos": {
    "acme/app": {
      "plan": {
        "branch": "me/migration",
        "path": "docs/PLAN.md",
        "skill": "migration",
        "tests": ["tests/"]
      }
    }
  }
}
```

| Key | Effect |
|---|---|
| `branch` | Each slice's branch starts from this branch, and its pull request merges into it. |
| `path` | The plan, a Markdown file on that branch. |
| `skill` | Optional. A skill in `.claude/skills` of that branch that the agent follows. |
| `tests` | Optional. Path prefixes of the tests that guard the work. Kaizen warns you when a slice changes or deletes one that existed before. |

The plan needs a table with the columns `Slice` and `Status`, and `#` for the slice's number. A `PR` column can link to the slice's pull request.

```markdown
| # | Slice | Status | PR |
|---|---|---|---|
| 1 | Type safety | done | [#12](https://github.com/acme/app/pull/12) |
| 2 | Navigation | todo | |
| | **Release** | todo | |
```

Slices go in order, one at a time. A slice is done when its status is `done` or its pull request is merged. A row without a number stops the plan until its status is `done`.

The agent works in a worktree and commits there. It stops to ask when a decision is yours. When it reports the slice as done, Kaizen runs the repository's [checks](#checks) and sends a failure back to it, up to three attempts in all. Kaizen pushes nothing until you click **Open draft pull request**. While that pull request is open you can still reply to the agent on the slice's page, and **Push to pull request** adds its new commits. When the slice changes more in a mise config than versions of tools in mise's registry, the page asks for your approval before the agent goes on. The checks do not run when the slice changes a file that can send a token of `checks.env` to another host, such as `.npmrc`.

The agent runs in Claude Code's [auto mode](https://code.claude.com/docs/en/permission-modes), without the sandbox: it can run commands and read files and the web as you, and a classifier refuses what looks unsafe. Commands that start with `git push`, `gh pr create` or `gh pr merge` are refused; other ways to push are left to the classifier. Its environment holds no tokens beyond the names in `env`, but it can read credentials in your files.

**Continue in terminal** opens the agent's session as a normal Claude Code session in a tab of the Rex session that runs Kaizen. It is in auto mode too, but can ask you. The slice's page shows that tab live under **Terminal**, and you can work in either: the terminal takes the size of the one you use. **Hand back** closes the tab, and the agent and the checks go on from there.

### Write a plan

**New plan** on *Plans* asks for a repository with a local clone, a new branch and a goal. Kaizen creates the branch from the default branch and opens a Claude Code session in a tab of the Rex session that runs Kaizen, in auto mode, as for a slice. There you write these files with the agent, for a branch `me/checkout`:

- `docs/plans/checkout/PLAN.md`: the slices. Its line `Tests that guard the work:` gives the entry's `tests`, as path prefixes in backticks.
- `docs/plans/checkout/NOTES.md`: decisions and findings.
- `.claude/skills/checkout/SKILL.md`: the skill that agents follow on each slice. Kaizen writes it whole.

**Hand back** closes the tab and shows the committed plan, its slices and what keeps it from being created. **Create plan** pushes the branch and adds the entry to `agents.json`; Kaizen pushes nothing before that. It keeps the file's other keys, but may change its layout.

A repository has one plan at a time: a new one can start when every slice of the current one is done, and its entry replaces the old one. Kaizen does not write the compose file for [checks](#checks).
