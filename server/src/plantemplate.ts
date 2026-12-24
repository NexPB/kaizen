import type { PlanDraft } from "./types.ts";

/** Starts each comment of the templates that the agent replaces with content. */
export const UNFILLED = "<!-- Fill in";

/** Returns the plan's `name`, the last part of `branch`, and the paths of its files in the repository. */
export function planFiles(branch: string): { name: string; plan: string; notes: string; skill: string } {
  const name = branch.split("/").at(-1)!.replace(/[^\w-]+/g, "-");
  return {
    name,
    plan: `docs/plans/${name}/PLAN.md`,
    notes: `docs/plans/${name}/NOTES.md`,
    skill: `.claude/skills/${name}/SKILL.md`,
  };
}

/** Returns the text a new plan's files start with, by path. */
export function templates(branch: string): Record<string, string> {
  const { name, plan, notes, skill } = planFiles(branch);
  return {
    [plan]: `# Plan: ${name}

${UNFILLED}: what changes and why, in one or two sentences -->

Decisions and findings are in [NOTES.md](NOTES.md). Agents follow the \`${name}\` skill.

## Progress

Status is one of: todo, in progress, in review, done, blocked.

| # | Slice | Status | PR |
|---|---|---|---|

## Branches and releases

- \`${branch}\` is the integration branch. Each slice is a PR into it.
${UNFILLED}: when the integration branch goes to the default branch, and what must not ship half done -->

## Must not break

${UNFILLED}: the behaviour that every slice must keep, one per line -->

Tests that guard the work: ${UNFILLED}: path prefixes in backticks, or "none yet" -->

## Ask the user first

${UNFILLED}: what an agent must not decide alone, one per line -->

## Slices

${UNFILLED}: per slice a "### N. Name" heading, checkboxes for the work, and a "Done when" line -->

## Out of scope

${UNFILLED}: what a reader could expect here but this plan leaves out -->
`,
    [notes]: `# Notes: ${name}

Decisions, findings and follow-ups, oldest first. Add entries at the end. Do not rewrite an old entry: add a new one that replaces it.

\`\`\`markdown
## YYYY-MM-DD · Slice N · Title

**Type:** decision | finding | follow-up
**By:** user | agent
What was decided or found, and why. Name rejected options and evidence.
\`\`\`

---

${UNFILLED}: one entry per decision and finding of the planning, with "Planning" in place of "Slice N" -->
`,
    [skill]: `---
name: ${name}
description: Work on the ${name} plan. Use when asked to start, continue, review or report on this plan or one of its slices. Keeps the plan and the decision notes up to date.
---

# ${name}

The plan and the notes are the shared memory of this work:

- \`${plan}\`: slices, status, what must not break.
- \`${notes}\`: decisions, findings and follow-ups.

## Start

1. Read both files in full.
2. For a progress question, answer from the files and \`git log\`, then stop.
3. Take the slice the user named, or the first one that is not done. Do not start a slice while an earlier one is open, unless the user asks.
4. Set the slice to \`in progress\` in the plan.
5. Check the plan against the code. If they differ, write a finding and correct the plan.

## Work

- Stay inside the slice. Write a follow-up note for anything else you find.
- Keep every item under "Must not break" working.
- Tick a checkbox only after you verify the result.
- Write a note when you make a decision that a reviewer could question, leave the plan, find a surprise in the code, or skip a check. Do not note routine edits.
- Set **By** to \`user\` only for something the user said. State what you did not verify.

## Ask the user first

- to change the scope or a decision marked \`user\`
- to push, open a PR, deploy or merge, unless they already asked for it
- for what the plan lists under "Ask the user first"

## Finish

1. Run the checks the repository has.
2. Confirm the slice's "Done when" line. If it is not met, the slice is not done.
3. Commit the plan and the notes in the same branch as the code.
4. Set the status to \`in review\`, and to \`done\` after the merge.
5. Report what changed, the new notes, what was not verified, and the next slice.
`,
  };
}

/** Returns the prompt that starts the conversation in which the plan is written. */
export function draftPrompt({ branch, baseRef, goal }: Pick<PlanDraft, "branch" | "baseRef" | "goal">): string {
  const { plan, notes, skill } = planFiles(branch);
  return [
    "Write a plan with me for this goal:",
    "",
    goal,
    "",
    `You are in a worktree on ${branch}, just created from ${baseRef}. Three files are there, which no commit holds yet:`,
    `- ${plan}: a template of the plan`,
    `- ${notes}: a template of the decisions and findings behind it`,
    `- ${skill}: what an agent that works on a slice follows. It is complete: leave it as it is`,
    "",
    "Work in this order:",
    "1. Read the code the goal touches, and its tests, CI and release process, before you ask me anything.",
    "2. Ask me the decisions that are mine: scope, order, what users may notice, how it is released. Ask two or three at a",
    "   time, each with your recommendation. Do not ask what the code can answer.",
    "3. Propose the list of slices, and change it with me until I agree. Then fill in the templates.",
    "",
    "Agents do the slices later without this conversation, in order, one pull request each. So a slice must:",
    "- leave the app working and be small enough to review in one sitting",
    "- say what to do in checkboxes, and end with a \"Done when\" line that a command or a look at the app can settle",
    "- come after what it depends on; put the tests that guard the work in an early slice if they do not exist",
    "",
    "Kaizen reads the table under Progress: keep its columns, number the slices from 1, and set every status to todo. A row",
    "without a number, such as `| | **Release** | todo | |`, stops the plan until I set it to done.",
    "It also reads the backticked path prefixes on the line that starts with \"Tests that guard the work:\".",
    `Replace every \`${UNFILLED}\` comment, or delete it when it does not apply. In the notes, set By to user only for what I decided.`,
    "",
    "Change no other file. When I agree with the plan, commit the three files, do not push, and tell me to click Hand back in Kaizen.",
  ].join("\n");
}
