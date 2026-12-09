import { relative, resolve } from "node:path";
import {
  appendRunEvent,
  dataDir,
  finishRun,
  releaseComments,
  setRunStartSha,
  startRun,
} from "./db.ts";
import { exec } from "./exec.ts";
import { headSha, prepareWorktree, seedIgnored } from "./git.ts";
import type { AgentRun, PullRequest, Repo, ReviewComment, RunEvent, Side } from "./types.ts";

const ALLOWED_TOOLS = [
  "Read",
  "Edit",
  "Write",
  "Glob",
  "Grep",
  "Bash(git add:*)",
  "Bash(git commit:*)",
  "Bash(git status:*)",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
];

export function worktreePathFor(pr: PullRequest): string {
  return resolve(dataDir, "worktrees", pr.owner, pr.repo, String(pr.number));
}

/**
 * Starts an agent run on every unsent comment of `pr` and returns it without waiting for it to finish.
 * Returns null when the PR already has a running run or has no unsent comments.
 */
export function sendToAgent(pr: PullRequest, repo: Repo): AgentRun | null {
  const started = startRun(pr.id, worktreePathFor(pr));
  if (!started) return null;
  void execute(started.run, started.comments, pr, repo);
  return started.run;
}

async function execute(run: AgentRun, comments: ReviewComment[], pr: PullRequest, repo: Repo): Promise<void> {
  try {
    await prepareWorktree(repo.clonePath, run.worktreePath, `kaizen/pr-${pr.number}`, pr.headRef);
    await seedIgnored(repo.clonePath, run.worktreePath);
    setRunStartSha(run.id, await headSha(run.worktreePath));
    const env = await agentEnv(run.worktreePath);
    const outcome = await runClaude(run.id, run.worktreePath, env, buildPrompt(pr, comments));
    const endSha = await headSha(run.worktreePath);
    if (outcome.ok) {
      finishRun(run.id, { status: "succeeded", endSha, result: outcome.result, error: null });
    } else {
      releaseComments(run.id);
      finishRun(run.id, { status: "failed", endSha, result: outcome.result, error: outcome.error });
    }
  } catch (e) {
    releaseComments(run.id);
    finishRun(run.id, { status: "failed", endSha: null, result: null, error: (e as Error).message });
  }
}

function location(c: ReviewComment): string {
  const at = (side: Side) =>
    side === "new"
      ? `at commit ${c.commitSha.slice(0, 7)}`
      : c.baseSha
        ? `at commit ${c.baseSha.slice(0, 7)}`
        : "of the base version";
  const removedBy = c.baseSha ? `removed by commit ${c.commitSha.slice(0, 7)}` : "this PR removed";

  if (c.startSide === null || c.startLine === null) {
    return c.side === "new" ? `line ${c.line} ${at("new")}` : `line ${c.line} ${at("old")}, a line ${removedBy}`;
  }
  if (c.startSide === c.side) {
    const lines = `lines ${c.startLine} to ${c.line} ${at(c.side)}`;
    return c.side === "new" ? lines : `${lines}, lines ${removedBy}`;
  }
  const end = (side: Side, line: number) =>
    side === "new" ? `line ${line} ${at("new")}` : `removed line ${line} ${at("old")}`;
  return `from ${end(c.startSide, c.startLine)} to ${end(c.side, c.line)}`;
}

export function buildPrompt(pr: PullRequest, comments: ReviewComment[]): string {
  const items = comments.map((c, i) => {
    const body = c.body.split("\n").map((l) => `   > ${l}`).join("\n");
    return `${i + 1}. ${c.path}, ${location(c)}\n${body}`;
  });

  return [
    `You are addressing review comments on pull request ${pr.url} ("${pr.title}"), branch ${pr.headRef} into ${pr.baseRef}.`,
    "The working directory is a checkout of the PR branch. Commit on the current branch; the reviewer pushes it.",
    "Line numbers can be stale if the branch moved since the comment.",
    "The tools mise pins for this checkout are on PATH: run project commands directly, not through `mise exec`.",
    "",
    "Comments:",
    ...items,
    "",
    "For each comment:",
    "- Change the code to address it, then commit only that change with a message that says what changed.",
    "- If it needs no code change, or you disagree with it, change nothing and say why in your final reply.",
    "",
    "Do not push. End with one line per comment number saying what you did.",
  ].join("\n");
}

/**
 * Installs the tools mise pins for `cwd` and returns the environment `mise env` gives there, for the agent to run in.
 * Throws with mise's error when an install or the config fails.
 */
export async function agentEnv(cwd: string): Promise<Record<string, string>> {
  const base: Record<string, string | undefined> = {
    // Inherited CLAUDE* variables would make the agent run as a child of whichever session started this server.
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("CLAUDE"))),
    // Worktrees sit outside the user's trusted clone; this trusts their config for Kaizen's processes only.
    MISE_TRUSTED_CONFIG_PATHS: cwd,
  };
  await exec(["mise", "install", "--quiet"], { cwd, env: base });
  const miseEnv: Record<string, string> = JSON.parse(await exec(["mise", "env", "--json"], { cwd, env: base }));
  return { ...base, ...miseEnv } as Record<string, string>;
}

type Outcome = { ok: true; result: string | null } | { ok: false; result: string | null; error: string };

async function runClaude(runId: number, cwd: string, env: Record<string, string>, prompt: string): Promise<Outcome> {
  const proc = Bun.spawn(
    [
      "claude",
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", "acceptEdits",
      "--disallowedTools", "Bash(git push:*)",
      "--allowedTools", ...ALLOWED_TOOLS,
    ],
    { cwd, env, stdin: new Response(prompt), stdout: "pipe", stderr: "pipe" },
  );

  let result: string | null = null;
  let isError = false;
  const stderr = new Response(proc.stderr).text();

  for await (const line of lines(proc.stdout)) {
    let message: StreamMessage;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    for (const event of toEvents(message, cwd)) appendRunEvent(runId, event.kind, event.text);
    if (message.type === "result") {
      result = message.result ?? null;
      isError = message.is_error === true;
    }
  }

  const code = await proc.exited;
  if (code !== 0) return { ok: false, result, error: (await stderr).trim() || `claude exited with ${code}` };
  if (isError) return { ok: false, result, error: "The agent ended with an error" };
  return { ok: true, result };
}

async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) yield line;
    }
  }
  if (buffer.trim()) yield buffer.trim();
}

type ContentBlock = {
  type: string;
  text?: string;
  name?: string;
  input?: Record<string, unknown>;
};

/** The fields this runner reads from `claude -p --output-format stream-json` messages. */
type StreamMessage = {
  type: string;
  message?: { content?: ContentBlock[] };
  result?: string;
  is_error?: boolean;
};

/** Maps an assistant message to text and tool events; the final result is kept on the run instead. */
export function toEvents(message: StreamMessage, cwd: string): Omit<RunEvent, "seq">[] {
  if (message.type !== "assistant") return [];

  return (message.message?.content ?? []).flatMap((block): Omit<RunEvent, "seq">[] => {
    if (block.type === "text" && block.text?.trim()) {
      return [{ kind: "text", text: block.text.trim() }];
    }
    if (block.type === "tool_use" && block.name) {
      return [{ kind: "tool", text: `${block.name} ${describeInput(block.input ?? {}, cwd)}`.trim() }];
    }
    return [];
  });
}

function describeInput(input: Record<string, unknown>, cwd: string): string {
  if (typeof input.file_path === "string") return relative(cwd, input.file_path);
  if (typeof input.command === "string") return input.command;
  if (typeof input.pattern === "string") return input.pattern;
  return JSON.stringify(input).slice(0, 200);
}
