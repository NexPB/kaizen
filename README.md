<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="web/public/favicon.svg">
    <img src=".github/logo.svg" alt="Kaizen" width="96">
  </picture>
</p>

<p align="center">
  <img src=".github/screenshot.png" alt="A review comment with the agent's reply, and in front of it the diff of the commits the agent made, ready to push or discard" width="640">
</p>

# Kaizen

> [!WARNING]
> Kaizen is vibe coded. Claude Code agents wrote most of it.

Kaizen is a local web app for reviewing pull requests that Claude Code agents write. You comment on diff lines, send the comments to a headless agent in one action, review only what the agent changed, and repeat until the PR is ready to merge.

Comments stay in a local SQLite database. Agent commits stay local until you approve them.

In *Plans*, agents work through a plan one slice at a time, and each slice becomes a pull request. See [Plan](docs/agent-config.md#plan).

## Requirements

- [Bun](https://bun.sh) 1.4 (`mise install`)
- [`gh`](https://cli.github.com), signed in
- [`claude`](https://docs.claude.com/en/docs/claude-code), signed in
- For **New plan** and **Continue in terminal**: `rex`, with Kaizen started in a Rex session

## Run

```sh
bun install
bun run dev
```

Open http://localhost:4101. [docs/configuration.md](docs/configuration.md) lists the settings, and [docs/agent-config.md](docs/agent-config.md) what the agents, mise and the test check may use.

## Security

Kaizen runs agents and the PR's own code on your machine, as you, with your `gh` and Claude logins. Use it only on PRs whose authors you trust. [SECURITY.md](SECURITY.md) lists what it runs and how to report a vulnerability.
