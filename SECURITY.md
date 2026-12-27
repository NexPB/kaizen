# Security

## What Kaizen runs

Kaizen runs these on your machine, as you, with your `gh` and Claude logins and the environment variables your agent config passes on:

- agents (`claude -p`)
- the PR's own tests
- tool installs from the PR's mise config (`mise install`)

A PR's code runs when you start a round, a code review or a test check. The Bash commands of its agents, mise and the tests run in a sandbox that keeps them out of your credentials and lets them write only the checkout and Kaizen's caches and reach only package registries and GitHub, unless your agent config turns it off. The sandbox does not cover what Kaizen and `claude` run themselves, such as git, and a mise config you approve still installs tools into mise's own folders. Use Kaizen only on PRs whose authors you trust.

The agents of a plan, and the mise installs for them, always run without the sandbox, whatever your agent config says. They work in Claude Code's auto mode: they can run commands, read your files, credentials included, and reach any host as you, and a classifier refuses what looks unsafe. Kaizen refuses their `git push`, `gh pr create` and `gh pr merge`, but matches only how a command starts, so this is not a security boundary. Start a plan only in a repository whose code you trust.

The API listens on 127.0.0.1 only and accepts only requests from Kaizen's own web app, which it checks with a token made at startup and the Host and Origin headers. While a slice is open in a terminal, the app can type into that terminal and no other.

## Supported versions

Only the latest commit on `master` gets security fixes.

## Report a vulnerability

Report it privately: on the [Security tab](https://github.com/NexPB/kaizen/security) of NexPB/kaizen, click "Report a vulnerability". Do not open a public issue.
