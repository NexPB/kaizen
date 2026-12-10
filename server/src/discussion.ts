import { resolve } from "node:path";
import { lines, toEvents } from "./agent.ts";
import {
  appendDiscussionEvent,
  dataDir,
  getDiscussion,
  insertDiscussion,
  latestDiscussion,
  type StoredDiscussion,
} from "./db.ts";
import { checkoutDetached } from "./git.ts";
import type { Discussion, PullRequest, Repo } from "./types.ts";

// Review only reads: anything else, edits included, is refused and reported.
const ALLOWED_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "Agent",
  "Task",
  "Skill",
  "TodoWrite",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
  "Bash(git status:*)",
  "Bash(git blame:*)",
  "Bash(git rev-parse:*)",
  "Bash(git merge-base:*)",
  "Bash(gh pr view:*)",
  "Bash(gh pr diff:*)",
];

export function reviewPathFor(pr: PullRequest): string {
  return resolve(dataDir, "reviews", pr.owner, pr.repo, String(pr.number));
}

// One reply at a time per PR, because a new code review moves the checkout the PR's discussions read.
const replying = new Map<number, number>();

function withState(d: StoredDiscussion): Discussion {
  const { sessionId: _, ...discussion } = d;
  return { ...discussion, running: replying.get(d.prId) === d.id };
}

export function showDiscussion(id: number): Discussion | null {
  const d = getDiscussion(id);
  return d && withState(d);
}

export function showLatestDiscussion(prId: number): Discussion | null {
  const d = latestDiscussion(prId);
  return d && withState(d);
}

/**
 * Starts `/code-review` on the PR's head in a new discussion and returns it without waiting for the review.
 * Returns null while the agent replies in another discussion of the PR.
 */
export function startCodeReview(pr: PullRequest, repo: Repo): Discussion | null {
  if (replying.has(pr.id)) return null;
  const discussion = insertDiscussion(pr.id, crypto.randomUUID(), pr.headSha);
  const command = `/code-review ${pr.number}`;
  appendDiscussionEvent(discussion.id, "user", command);
  replying.set(pr.id, discussion.id);
  const cwd = reviewPathFor(pr);
  void checkoutDetached(repo.clonePath, cwd, pr.headRef, pr.headSha)
    .then(() => reply(discussion, cwd, command, false))
    .catch((e: Error) => appendDiscussionEvent(discussion.id, "error", e.message))
    .finally(() => replying.delete(pr.id));
  return withState(getDiscussion(discussion.id)!);
}

export class DiscussionError extends Error {}

/**
 * Sends `question` to the agent in discussion `id` and returns the discussion without waiting for the reply.
 * Throws `DiscussionError` while the agent replies in the PR, or when a newer code review replaced its checkout.
 */
export function ask(id: number, pr: PullRequest, question: string): Discussion {
  const discussion = getDiscussion(id)!;
  if (replying.has(pr.id)) throw new DiscussionError("The agent is still replying");
  if (latestDiscussion(pr.id)?.id !== id) {
    throw new DiscussionError("A newer code review replaced the checkout this discussion read");
  }
  appendDiscussionEvent(id, "user", question);
  replying.set(pr.id, id);
  void reply(discussion, reviewPathFor(pr), question, true)
    .catch((e: Error) => appendDiscussionEvent(id, "error", e.message))
    .finally(() => replying.delete(pr.id));
  return withState(getDiscussion(id)!);
}

async function reply(discussion: StoredDiscussion, cwd: string, prompt: string, resume: boolean): Promise<void> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("CLAUDE")));
  const proc = Bun.spawn(
    [
      "claude",
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      resume ? "--resume" : "--session-id", discussion.sessionId,
      "--disallowedTools", "Edit", "Write", "NotebookEdit", "Bash(git push:*)",
      "--allowedTools", ...ALLOWED_TOOLS,
    ],
    { cwd, env, stdin: new Response(prompt), stdout: "pipe", stderr: "pipe" },
  );
  const stderr = new Response(proc.stderr).text();
  let failed: string | null = null;
  for await (const line of lines(proc.stdout)) {
    let message: Parameters<typeof toEvents>[0];
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    for (const event of toEvents(message, cwd)) appendDiscussionEvent(discussion.id, event.kind, event.text);
    if (message.type === "result" && message.is_error) failed = message.result?.trim() || "The agent ended with an error";
  }
  const code = await proc.exited;
  if (code !== 0) failed = (await stderr).trim() || `claude exited with ${code}`;
  if (failed) appendDiscussionEvent(discussion.id, "error", failed);
}
