# Configuration

## Environment variables

Set these in the shell that runs `bun run dev`.

| Variable | Default | Effect |
|---|---|---|
| `KAIZEN_DATA` | `data/` in the repo | Folder for the SQLite database, worktrees, test checkouts, the API token and the package cache. A relative path is resolved against `server/`. |
| `PORT` | `4100` | Port of the API server. |
| `KAIZEN_SERVER_PORT` | `4100` | Port the web app's proxy sends `/api` to. Set it to the same value as `PORT`. |
| `XDG_CONFIG_HOME` | `~/.config` | Folder that holds `kaizen/agents.json`. Kaizen uses it only when it is an absolute path. |

The web app always listens on port 4101.

## Repository settings

Kaizen stores these per repository. Set them in the web app:

- **Local clone.** The path to your clone of the repository, asked for on the first PR of that repository. The clone's `origin` must be the GitHub repository. Agents work in git worktrees of this clone.
- **Test command.** Set it in the test check field on *Files changed*, for example `mix test`. Kaizen runs it with `sh -c` in a checkout of the PR's head.
- **Trusted authors.** Click **Trust *author* and run** on a head-commit approval to stop asking for that author's pull requests in this repository. Kaizen then runs them as if you wrote them: it trusts every commit on the branch, and still asks you to approve a changed mise config. To remove an author, run `sqlite3 <KAIZEN_DATA>/kaizen.sqlite "DELETE FROM trusted_authors WHERE owner = 'acme' AND repo = 'app' AND login = 'octocat'"`.

## Agent config

What the agents, mise and the test check may use: MCP servers, extra tools, environment variables, `.env` files and sandbox network access. See [agent-config.md](agent-config.md).
