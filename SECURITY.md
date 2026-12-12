# Security

## What Kaizen runs

Kaizen runs these on your machine, as you, with your `gh` and Claude logins and the environment variables your agent config passes on:

- agents (`claude -p`)
- the PR's own tests
- tool installs from the PR's mise config (`mise install`)

A PR's code runs when you start a round, a code review or a test check. Use Kaizen only on PRs whose authors you trust.

The API listens on 127.0.0.1 only and accepts only requests from Kaizen's own web app, which it checks with a token made at startup and the Host and Origin headers.

## Supported versions

Only the latest commit on `master` gets security fixes.

## Report a vulnerability

Report it privately: on the [Security tab](https://github.com/NexPB/kaizen/security) of NexPB/kaizen, click "Report a vulnerability". Do not open a public issue.
