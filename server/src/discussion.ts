import { resolve } from "node:path";
import { allowedEnv, lines, NO_PROJECT_CONFIG, openSession, toEvents, type Session, type StreamMessage } from "./agent.ts";
import { loadAgentConfig } from "./agentconfig.ts";
import { NeedsApprovalError, requireApproval } from "./approvals.ts";
import { authorChange } from "./author.ts";
import {
  appendDiscussionEvent,
  dataDir,
  getDiscussion,
  getPullRequest,
  insertDiscussion,
  insertGitHubComment,
  latestDiscussion,
  setDiscussionApproval,
  type StoredDiscussion,
} from "./db.ts";
import { ForkTail } from "./forks.ts";
import { checkoutDetached, fetchBase, headSha, withoutGitHooks } from "./git.ts";
import { OutsideDiffError, permalink, postLineComment, postPullRequestComment } from "./github.ts";
import type { Discussion, PullRequest, Repo } from "./types.ts";

// Review only reads: anything else, edits included, is refused and reported.
const ALLOWED_TOOLS = [
  "Read(./**)",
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

// gh reads its token from files the sandbox hides; these two only read the pull request.
const UNSANDBOXED = ["gh pr view:*", "gh pr diff:*"];

export function reviewPathFor(pr: PullRequest): string {
  return resolve(dataDir, "reviews", pr.owner, pr.repo, String(pr.number));
}

// One reply at a time per PR, because a new code review moves the checkout the PR's discussions read.
const replying = new Map<number, number>();

function withState(d: StoredDiscussion): Discussion {
  const { sessionId: _, ...discussion } = d;
  // The agent writes absolute paths into the checkout, which would leak into comments posted on GitHub.
  const checkout = `${reviewPathFor(getPullRequest(d.prId)!)}/`;
  const events = d.events.map((e) => ({ ...e, text: e.text.replaceAll(checkout, "") }));
  return { ...discussion, events, running: replying.get(d.prId) === d.id };
}

/** Returns whether the agent is writing a reply in discussion `id`. */
export function isReplying(id: number): boolean {
  return [...replying.values()].includes(id);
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
 * Starts `/code-review` on the PR's head in a new discussion and returns it without waiting for the review, which stops
 * before the agent starts when the head commit, by an author other than the reviewer, needs the reviewer's approval.
 * Returns null while the agent replies in another discussion of the PR.
 */
export function startCodeReview(pr: PullRequest, repo: Repo): Discussion | null {
  if (replying.has(pr.id)) return null;
  const discussion = insertDiscussion(pr.id, crypto.randomUUID(), pr.headSha);
  const command = `/code-review ${pr.number}`;
  appendDiscussionEvent(discussion.id, "user", command);
  replying.set(pr.id, discussion.id);
  const cwd = reviewPathFor(pr);
  void checkoutDetached(repo.clonePath, cwd, pr)
    .then(() => reply(discussion, cwd, pr, command, false))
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
  void reply(discussion, reviewPathFor(pr), pr, question, true)
    .catch((e: Error) => appendDiscussionEvent(id, "error", e.message))
    .finally(() => replying.delete(pr.id));
  return withState(getDiscussion(id)!);
}

const posting = new Set<string>();

/**
 * Posts `body` on GitHub on lines `startLine` (null for one line) to `line` of `path` in PR `pr`'s diff at the head
 * discussion `id` reviewed, or on the PR's conversation under a link to those lines when GitHub refuses them.
 * Returns the discussion. Throws `DiscussionError` when a comment is already posted or being posted on that line.
 */
export async function commentOnGitHub(
  id: number,
  pr: PullRequest,
  lines: { path: string; startLine: number | null; line: number },
  body: string,
  post = { line: postLineComment, conversation: postPullRequestComment },
): Promise<Discussion> {
  const { headSha, githubComments } = getDiscussion(id)!;
  const key = `${pr.id}:${headSha}:${lines.path}:${lines.line}`;
  const posted = githubComments.some((c) => c.path === lines.path && c.line === lines.line);
  if (posted || posting.has(key)) throw new DiscussionError("A comment on that line is already on GitHub");
  posting.add(key);
  try {
    const comment = { commitSha: headSha, ...lines, body };
    const url = await post.line(pr, comment).catch((e: Error) => {
      if (!(e instanceof OutsideDiffError)) throw e;
      return post.conversation(pr, `${permalink(pr, comment)}\n\n${body}`);
    });
    insertGitHubComment(pr.id, headSha, lines.path, lines.line, url);
  } finally {
    posting.delete(key);
  }
  return withState(getDiscussion(id)!);
}

async function reply(
  discussion: StoredDiscussion,
  cwd: string,
  pr: PullRequest,
  prompt: string,
  resume: boolean,
): Promise<void> {
  const need = await authorChange(cwd, pr, await headSha(cwd), await fetchBase(cwd, pr.baseRef));
  try {
    requireApproval(pr.id, need);
  } catch (e) {
    if (e instanceof NeedsApprovalError) setDiscussionApproval(discussion.id, e.approval.id);
    throw e;
  }
  const loaded = await loadAgentConfig(pr.owner, pr.repo);
  const env = withoutGitHooks(allowedEnv(loaded.config.env));
  const session = await openSession(cwd, pr, loaded, undefined, { excludedCommands: UNSANDBOXED });
  try {
    for (const problem of session.problems) appendDiscussionEvent(discussion.id, "text", problem);
    await converse(discussion, cwd, env, session, prompt, resume);
  } finally {
    await session.dispose();
  }
}

async function converse(
  discussion: StoredDiscussion,
  cwd: string,
  env: Record<string, string>,
  session: Session,
  prompt: string,
  resume: boolean,
): Promise<void> {
  let lastText: string | null = null;
  const record = (message: StreamMessage) => {
    for (const event of toEvents(message, cwd)) {
      // The answer after a forked skill repeats the fork's last message.
      if (event.kind === "text" && event.text === lastText) continue;
      if (event.kind === "text") lastText = event.text;
      appendDiscussionEvent(discussion.id, event.kind, event.text);
    }
  };
  const forks = new ForkTail(discussion.sessionId, record);
  await forks.start();
  const proc = Bun.spawn(
    [
      "claude",
      "-p",
      ...NO_PROJECT_CONFIG,
      ...session.args,
      "--output-format", "stream-json",
      "--verbose",
      resume ? "--resume" : "--session-id", discussion.sessionId,
      // Without a mode, the user's `defaultMode` applies, and `auto` approves calls no rule allows.
      "--permission-mode", "dontAsk",
      "--disallowedTools", "Edit", "Write", "NotebookEdit", "Bash(git push:*)",
      "--allowedTools", ...ALLOWED_TOOLS, ...session.allowedTools,
    ],
    { cwd, env, stdin: new Response(prompt), stdout: "pipe", stderr: "pipe" },
  );
  const stderr = new Response(proc.stderr).text();
  const polling = setInterval(() => void forks.drain(), 1000);
  let failed: string | null = null;
  try {
    for await (const line of lines(proc.stdout)) {
      let message: StreamMessage;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.parent_tool_use_id?.startsWith("forked-command-")) {
        await forks.drain();
        if (forks.tailed) continue;
      }
      record(message);
      if (message.type === "result" && message.is_error) failed = message.result?.trim() || "The agent ended with an error";
    }
  } finally {
    clearInterval(polling);
  }
  await forks.drain();
  const code = await proc.exited;
  if (code !== 0) failed = (await stderr).trim() || `claude exited with ${code}`;
  if (failed) appendDiscussionEvent(discussion.id, "error", failed);
}
