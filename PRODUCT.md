# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

One developer, the owner, using Kaizen at work as the primary tool to create, review and ship pull requests that Claude Code agents write. They read diffs all day and were raised on GitHub's UI.

## Product Purpose

Kaizen closes the loop between reviewing a PR and the agent that fixes it. The reviewer comments on diff lines, sends the comments to a headless agent in one action, reviews only what the agent changed, and repeats until the PR is ready to merge. Success is fewer context switches between GitHub, the terminal and new agent sessions, and less rereading of code already reviewed.

## Positioning

GitHub's review model is one reviewer, one author. Kaizen's unit is the review round: a set of comments at one commit, the agent run that answers them, and the commits it produced. Rounds are what GitHub has no shape for.

## Operating Context

- Runs locally (`bun run dev`, http://localhost:4101) next to a terminal running Claude Code.
- PRs come from GitHub through the `gh` CLI; agents run in git worktrees of the user's own clones.
- The first review pass is usually code-style nits that build familiarity with the code; logic bugs come after. UI/UX testing comes last, then merge.
- Scope ends at merge. CI/CD and release cycles handle deploys.

## Capabilities and Constraints

- Review comments stay local in SQLite and are not posted to GitHub.
- Agent commits stay local until the reviewer approves them; agents cannot push.
- Front end and back end are separate packages that talk only JSON, so either can be replaced.
- Undecided: task-tracker intake, stacked PRs, UI/UX test tooling.

## Brand Commitments

- GitHub familiarity is binding: layout, controls, diff conventions and iconography follow GitHub's Primer so nothing needs relearning.
- Craft bar: GitHub's PR and Files changed views, and Linear for speed, density and keyboard flow.
- Light theme only.

## Product Principles

1. Familiar first: a GitHub user knows where everything is before noticing anything new.
2. The round is the unit: every screen answers "what did I ask, what did the agent do, what changed".
3. Review only the new: never make the reviewer reread code already reviewed.
4. Nothing leaves the machine without approval: comments stay local, pushes wait for the reviewer.
