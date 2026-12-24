import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { type AgentConfig, loadAgentConfig, mcpConfigArgs, type SandboxConfig } from "./agentconfig.ts";
import { askApprovals, NeedsApprovalError, requireApproval } from "./approvals.ts";
import { authorChange } from "./author.ts";
import {
  appendRunEvent,
  dataDir,
  finishRun,
  listRuns,
  recordReplies,
  releaseComments,
  setRunApproval,
  setRunStartSha,
  startRun,
  STOPPED,
} from "./db.ts";
import { exec } from "./exec.ts";
import {
  basePermissions,
  DivergedError,
  fetchBase,
  fetchHead,
  git,
  gitCommonDir,
  headSha,
  listCommits,
  prepareWorktree,
  pullHeadRef,
  resetWorktree,
  seedIgnored,
  withoutGitHooks,
} from "./git.ts";
import { committedMiseConfigChange, miseConfigChange, miseDirs } from "./mise.ts";
import { basePlugin } from "./plugin.ts";
import { cacheEnv, claudeSandbox, confine, sandboxNote } from "./sandbox.ts";
import type {
  AgentReport,
  AgentRun,
  ApprovalAsked,
  PullRequest,
  ReplyAction,
  Repo,
  ReviewComment,
  RunEvent,
  Side,
} from "./types.ts";

// An `Edit` rule also covers Write, and a `Write(path)` rule matches nothing.
export const ALLOWED_TOOLS = [
  "Read(./**)",
  "Edit(./**)",
  "Glob",
  "Grep",
  "Bash(git add:*)",
  "Bash(git commit:*)",
  "Bash(git status:*)",
  "Bash(git diff:*)",
  "Bash(git log:*)",
  "Bash(git show:*)",
];

// git takes any unambiguous prefix of a long option, so `--forc` forces and `--fil` names a message file.
// A short option clustered after others passes, except `-F` after one flag: `-Af` and `-asF` still run.
export const DISALLOWED_TOOLS = [
  "Bash(git push:*)",
  // Forced, `git add` stages an ignored file, such as a seeded `.env`.
  "Bash(git add -f*)",
  "Bash(git add * -f*)",
  "Bash(git add --f*)",
  "Bash(git add * --f*)",
  // git prints the first line of a `--pathspec-from-file` that matches nothing; `--pathspec-f` is ambiguous.
  "Bash(git add *--pathspec-fr*)",
  "Bash(git commit *--pathspec-fr*)",
  // `--output` writes to any path, and `-F`, `-t`, `--file` and `--template` read the message from any file.
  "Bash(git log *--ou*)",
  "Bash(git diff *--ou*)",
  "Bash(git show *--ou*)",
  "Bash(git commit -F*)",
  "Bash(git commit * -F*)",
  ...[..."aeinopqsvz"].map((flag) => `Bash(git commit *-${flag}F*)`),
  "Bash(git commit *--fil *)",
  "Bash(git commit *--fil=*)",
  "Bash(git commit *--file *)",
  "Bash(git commit *--file=*)",
  "Bash(git commit -t*)",
  "Bash(git commit * -t*)",
  "Bash(git commit *--te *)",
  "Bash(git commit *--te=*)",
  "Bash(git commit *--tem*)",
];

const CONFINED = ["--permission-mode", "acceptEdits", "--disallowedTools", ...DISALLOWED_TOOLS];

/** The flags of an agent of a plan: Claude Code's auto mode, less what puts work on GitHub, which the reviewer does. */
export const AUTO_MODE = [
  "--permission-mode", "auto",
  "--disallowedTools", "Bash(git push:*)", "Bash(gh pr create:*)", "Bash(gh pr merge:*)",
];

// Without these, `claude -p` runs the hooks and MCP servers a checkout's `.claude/settings.json` and `.mcp.json` name,
// even in a folder never trusted.
export const NO_PROJECT_CONFIG = ["--setting-sources", "user", "--strict-mcp-config"];

/**
 * What the comment agent and code review get beyond Kaizen's own flags: `args` for `claude`, `allowedTools` to add,
 * and `problems` to log. Call `dispose` once `claude` exits.
 */
export type Session = { args: string[]; allowedTools: string[]; problems: string[]; dispose: () => Promise<void> };

/**
 * Fetches `pr`'s base branch into the clone `cwd` belongs to and returns its permissions, skills, agents and commands
 * as a `Session`, with the MCP servers, tools and sandbox of `loaded`, a `loadAgentConfig` result for `pr`'s repo.
 * Bash runs in that sandbox, apart from `excludedCommands`; with `auto`, for a session with `AUTO_MODE`, there is no
 * sandbox and file tools leave the working directory.
 * Throws `SandboxUnavailableError` when the sandbox is on and cannot start.
 */
export async function openSession(
  cwd: string,
  pr: Pick<PullRequest, "baseRef">,
  { config, problems }: { config: AgentConfig; problems: string[] },
  signal?: AbortSignal,
  { excludedCommands = [], auto = false }: { excludedCommands?: string[]; auto?: boolean } = {},
): Promise<Session> {
  const note = auto ? null : await sandboxNote(config.sandbox);
  const sandbox = !auto && config.sandbox.enabled ? claudeSandbox(config.sandbox, await gitCommonDir(cwd), excludedCommands) : null;
  const permissions = await basePermissions(cwd, pr.baseRef, signal);
  const plugin = await basePlugin(cwd, pr.baseRef, signal);
  return {
    args: [
      ...(auto ? ["--settings", JSON.stringify({ permissions: permissions ?? {} })] : settingsArgs(permissions, sandbox)),
      ...(plugin.dir === null ? [] : ["--plugin-dir", plugin.dir]),
      ...mcpConfigArgs(config),
    ],
    allowedTools: config.allowedTools,
    problems: [
      ...(note === null ? [] : [note]),
      ...plugin.refused.map((path) => `Left out ${path} of ${pr.baseRef}: its frontmatter defines hooks`),
      ...problems,
    ],
    dispose: () => (plugin.dir === null ? Promise.resolve() : rm(plugin.dir, { recursive: true, force: true })),
  };
}

// No path rule matches Glob or Grep, and allowed bare, as here or in the user's or base branch's settings, they read any
// path; these keys refuse every file tool outside the working directory whatever the rules allow.
const WORKING_DIRECTORY_ONLY = {
  blockReadsOutsideWorkingDirectories: true,
  blockWritesOutsideWorkingDirectories: true,
};

/**
 * Returns `--settings` with `permissions`, a `basePermissions` result, file tools kept in the working directory, and
 * `sandbox`, a `claudeSandbox` result, when given.
 */
export function settingsArgs(permissions: Record<string, unknown> | null, sandbox: Record<string, unknown> | null = null): string[] {
  const settings = { permissions: { ...permissions, ...WORKING_DIRECTORY_ONLY }, ...(sandbox && { sandbox }) };
  return ["--settings", JSON.stringify(settings)];
}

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
  const stop = new AbortController();
  stops.set(started.run.id, stop);
  void execute(started.run, started.comments, pr, repo, stop.signal).finally(() => stops.delete(started.run.id));
  return started.run;
}

/**
 * Asks, as pending requests, every approval a round on `pr` would stop for, and returns those not approved yet, so the
 * reviewer decides them all before sending. The round checks again before it runs anything.
 */
export async function roundApprovals(pr: PullRequest, repo: Repo, signal?: AbortSignal): Promise<ApprovalAsked[]> {
  const head = await fetchHead(repo.clonePath, pr, signal);
  const base = await fetchBase(repo.clonePath, pr.baseRef, signal);
  return askApprovals(pr.id, [
    await authorChange(repo.clonePath, pr, pr.headSha, base, signal),
    await committedMiseConfigChange(repo.clonePath, await roundStart(worktreePathFor(pr), head, signal), base, signal),
  ]);
}

/** The commit a round starts from: the worktree's when its unpushed commits build on `head`, else `head`. */
async function roundStart(worktreePath: string, head: string, signal?: AbortSignal): Promise<string> {
  if (!existsSync(worktreePath)) return head;
  const tip = await headSha(worktreePath);
  const builds = await git(worktreePath, ["merge-base", "--is-ancestor", head, tip], signal).then(() => true, () => false);
  return builds ? tip : head;
}

const stops = new Map<number, AbortController>();

/**
 * Kills the setup step or the agent that run `id` is running; the run then fails at that step,
 * and its comments return to pending unless it committed.
 * Returns false when this server is not running the run.
 */
export function stopRun(id: number): boolean {
  const stop = stops.get(id);
  stop?.abort();
  return stop !== undefined;
}

async function execute(
  run: AgentRun,
  comments: ReviewComment[],
  pr: PullRequest,
  repo: Repo,
  signal: AbortSignal,
): Promise<void> {
  const setup = (label: string) => {
    appendRunEvent(run.id, "setup", label);
    signal.throwIfAborted();
  };
  try {
    const loaded = await loadAgentConfig(pr.owner, pr.repo);
    await sandboxNote(loaded.config.sandbox);
    setup(`Check out ${pr.headRef}`);
    await prepareWorktree(repo.clonePath, run.worktreePath, `kaizen/pr-${pr.number}`, pr, signal).catch(
      async (e) => {
        if (!(e instanceof DivergedError)) throw e;
        // Rounds commit only in this worktree, so with every round pushed or discarded, the commits GitHub lacks
        // are pushed ones that a force-push to the branch replaced.
        const unreviewed = listRuns(pr.id).some(
          (r) => r.id !== run.id && !r.outcome && r.startSha && r.endSha && r.startSha !== r.endSha,
        );
        if (unreviewed) {
          throw new Error(
            `${pr.headRef} was rewritten on GitHub after the last round committed. ` +
              "Discard that round's commits, then send the comments again.",
          );
        }
        setup(`Reset to ${pr.headRef}, which was rewritten on GitHub`);
        await resetWorktree(run.worktreePath, pullHeadRef(pr.number), signal);
      },
    );
    const base = await fetchBase(repo.clonePath, pr.baseRef, signal);
    // `prepareWorktree` checked that the fetched pull ref is `pr.headSha`.
    const author = await authorChange(run.worktreePath, pr, pr.headSha, base, signal);
    if (author) {
      setup(`Check your approval of ${pr.author}'s head commit`);
      requireApproval(pr.id, author);
    }
    setup(`Compare the mise config with ${pr.baseRef}`);
    requireApproval(pr.id, await miseConfigChange(run.worktreePath, base, signal));
    setup("Copy ignored dependencies from the clone");
    await seedIgnored(repo.clonePath, run.worktreePath, { envFile: loaded.config.seedEnvFile }, signal);
    const startSha = await headSha(run.worktreePath);
    setRunStartSha(run.id, startSha);
    setup("Install tools with mise");
    const env = withoutGitHooks(await agentEnv(run.worktreePath, loaded.config, signal));
    setup("Start the agent");
    const session = await openSession(repo.clonePath, pr, loaded, signal);
    for (const problem of session.problems) appendRunEvent(run.id, "text", problem);
    const outcome = await runClaude({
      cwd: run.worktreePath,
      env,
      args: [...session.args, "--json-schema", JSON.stringify(REPORT_SCHEMA)],
      permissionArgs: [...CONFINED, "--allowedTools", ...ALLOWED_TOOLS, ...session.allowedTools],
      prompt: buildPrompt(pr, comments),
      onEvent: (event) => appendRunEvent(run.id, event.kind, event.text),
      signal,
    }).finally(session.dispose);
    const endSha = await headSha(run.worktreePath);
    // A round that committed keeps its comments, as a successful one does; discarding its commits releases them.
    const fail = (error: string) => {
      if (endSha === startSha) releaseComments(run.id);
      finishRun(run.id, { status: "failed", endSha, result: outcome.result, error });
    };
    if (signal.aborted) {
      fail(STOPPED);
    } else if (outcome.ok) {
      let result = outcome.result;
      if (outcome.report !== undefined) {
        const made = (await listCommits(run.worktreePath, startSha, endSha)).map((c) => c.sha);
        const { replies, problems } = parseReport(outcome.report, comments.map((c) => c.id), made);
        recordReplies(run.id, replies);
        for (const problem of problems) appendRunEvent(run.id, "text", problem);
        // With a report, `result` is the report's JSON; the replies stand in for it.
        result = null;
      }
      finishRun(run.id, { status: "succeeded", endSha, result, error: null });
    } else {
      fail(outcome.error);
    }
  } catch (e) {
    if (e instanceof NeedsApprovalError) setRunApproval(run.id, e.approval.id);
    releaseComments(run.id);
    finishRun(run.id, { status: "failed", endSha: null, result: null, error: signal.aborted ? STOPPED : (e as Error).message });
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

  if (c.line === null) return c.side === "new" ? `the whole file ${at("new")}` : `the whole file ${at("old")}, a file ${removedBy}`;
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
  const items = comments.map((c) => {
    const body = c.body.split("\n").map((l) => `   > ${l}`).join("\n");
    return `#${c.id} ${c.path}, ${location(c)}\n${body}`;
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
    "  Pass the message with `-m`, never `-F` or `-t`; for several lines, use `-m \"$(cat <<'EOF' ... EOF)\"`.",
    "- If it needs no code change, or you disagree with it, change nothing.",
    "",
    "Do not push. Report on every comment by its # id: `changed` with the SHAs of the commits you made for it,",
    "or `no_change` or `declined` with no commits, and a reason of one or two sentences.",
    "The reviewer can post a reason as a reply to the comment's author on GitHub: write it to that author,",
    "in ASD-STE100 Simplified Technical English.",
  ].join("\n");
}

const ACTIONS: readonly ReplyAction[] = ["changed", "no_change", "declined"];

export const REPORT_SCHEMA = {
  type: "object",
  properties: {
    comments: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "integer", description: "The comment's # id" },
          action: { type: "string", enum: ACTIONS },
          commits: { type: "array", items: { type: "string" }, description: "SHAs of this comment's commits" },
          reason: { type: "string" },
        },
        required: ["id", "action", "commits", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["comments"],
  additionalProperties: false,
};

/**
 * Checks the agent's report against the comments it was sent and the full SHAs of the commits it `made`.
 * Returns a reply per entry that passes, with SHAs expanded, and one problem per entry dropped or comment missed.
 */
export function parseReport(
  report: unknown,
  sentIds: number[],
  made: string[],
): { replies: AgentReport[]; problems: string[] } {
  const entries = (report as { comments?: unknown } | null)?.comments;
  if (!Array.isArray(entries)) return { replies: [], problems: ["The agent's report has no comments list"] };

  const replies: AgentReport[] = [];
  const problems: string[] = [];
  const reported = new Set<unknown>();
  for (const entry of entries as Record<string, unknown>[]) {
    const checked = checkEntry(entry ?? {}, sentIds, made, reported);
    reported.add(entry?.id);
    if (typeof checked === "string") problems.push(`Ignored the agent's report on #${entry?.id}: ${checked}`);
    else replies.push(checked);
  }
  for (const id of sentIds) {
    if (!reported.has(id)) problems.push(`The agent did not report on #${id}`);
  }
  return { replies, problems };
}

/** Returns the reply `entry` describes, or why it cannot be trusted. */
function checkEntry(
  { id, action, reason, commits }: Record<string, unknown>,
  sentIds: number[],
  made: string[],
  reported: Set<unknown>,
): AgentReport | string {
  if (typeof id !== "number" || !sentIds.includes(id)) return "no such comment in this round";
  if (reported.has(id)) return "reported twice";
  if (!ACTIONS.includes(action as ReplyAction)) return `unknown action ${String(action)}`;
  if (typeof reason !== "string" || !Array.isArray(commits)) return "missing reason or commits";
  if ((action === "changed") !== (commits.length > 0)) return `${action} with ${commits.length} commits`;

  const full: string[] = [];
  for (const sha of commits) {
    const matches = typeof sha === "string" && sha.length >= 7 ? made.filter((m) => m.startsWith(sha.toLowerCase())) : [];
    if (matches.length !== 1) return `commit ${String(sha)} is not one this round made`;
    full.push(matches[0]!);
  }
  return { commentId: id, action: action as ReplyAction, reason: reason.trim(), commits: full };
}

// `claude` reads its login under HOME; mise reads its config and installs from the XDG and MISE dirs.
const PASSED_ENV = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "TERM",
  "TMPDIR",
  "TZ",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "MISE_CONFIG_DIR",
  "MISE_DATA_DIR",
  "MISE_CACHE_DIR",
  "MISE_STATE_DIR",
]);

/**
 * Returns the variables of `from` that agents, mise and test checks get: Kaizen's list of what locates the user's
 * tools, login and locale, every `LC_*`, and the names in `extra`.
 */
export function allowedEnv(extra: string[], from: Record<string, string | undefined> = process.env): Record<string, string> {
  const names = new Set([...PASSED_ENV, ...extra]);
  const entries = Object.entries(from).filter(([name, value]) => value !== undefined && (names.has(name) || name.startsWith("LC_")));
  return Object.fromEntries(entries) as Record<string, string>;
}

/**
 * Installs the tools mise pins for `cwd` and returns the environment the agent and test checks run in there:
 * `allowedEnv(env)` plus what `mise env` adds, and with the sandbox on, `cacheEnv()`. Both run in `sandbox`, writing
 * only in `cwd`, mise's own folders and `cacheDir`.
 * Trusts the mise config in `cwd`: call it only after `miseConfigChange` found none or the reviewer approved it.
 * Throws with mise's error when an install or the config fails.
 */
export async function agentEnv(
  cwd: string,
  { env, sandbox }: { env: string[]; sandbox: SandboxConfig },
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  const base = {
    ...allowedEnv(env),
    // Worktrees sit outside the user's trusted clone; this trusts their config for Kaizen's processes only.
    MISE_TRUSTED_CONFIG_PATHS: cwd,
  };
  const dirs = miseDirs(base);
  // On Linux the sandbox leaves a writable path that does not exist yet unwritable.
  for (const dir of dirs) await mkdir(dir, { recursive: true });
  const confined = await confine(sandbox, cwd, dirs);
  try {
    const run = (argv: string[]) => exec(confined.wrap(argv), { cwd, env: confined.env(base), signal });
    await run(["mise", "install", "--quiet"]);
    const miseEnv: Record<string, string> = JSON.parse(await run(["mise", "env", "--json"]));
    return { ...base, ...miseEnv, ...(sandbox.enabled ? await cacheEnv() : {}) };
  } finally {
    await confined.dispose();
  }
}

/** `report` is the structured output, absent when the CLI gave none. */
type Outcome =
  | { ok: true; result: string | null; report?: unknown }
  | { ok: false; result: string | null; error: string };

type ClaudeRun = {
  cwd: string;
  env: Record<string, string>;
  args: string[];
  /** The permission mode, and the tools allowed and refused. */
  permissionArgs: string[];
  prompt: string;
  onEvent: (event: AgentEvent) => void;
  signal: AbortSignal;
};

/** Runs `claude -p` in `cwd` until it exits. */
export async function runClaude({ cwd, env, args, permissionArgs, prompt, onEvent, signal }: ClaudeRun): Promise<Outcome> {
  const proc = Bun.spawn(
    [
      "claude",
      "-p",
      ...NO_PROJECT_CONFIG,
      ...args,
      "--output-format", "stream-json",
      "--verbose",
      ...permissionArgs,
    ],
    { cwd, env, stdin: new Response(prompt), stdout: "pipe", stderr: "pipe", signal },
  );

  let result: string | null = null;
  let report: unknown;
  let isError = false;
  const stderr = new Response(proc.stderr).text();

  for await (const line of lines(proc.stdout)) {
    let message: StreamMessage;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    for (const event of toEvents(message, cwd)) onEvent(event);
    if (message.type === "result") {
      result = message.result ?? null;
      report = message.structured_output;
      isError = message.is_error === true;
    }
  }

  const code = await proc.exited;
  // A command the killed agent started can hold stderr open long after it.
  if (signal.aborted) return { ok: false, result, error: "Stopped" };
  if (code !== 0) return { ok: false, result, error: (await stderr).trim() || `claude exited with ${code}` };
  if (isError) return { ok: false, result, error: "The agent ended with an error" };
  return { ok: true, result, report };
}

export async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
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

type AgentEvent = { kind: Exclude<RunEvent["kind"], "setup">; text: string };

/**
 * The fields this runner reads from `claude -p --output-format stream-json` messages.
 * `parent_tool_use_id` is set on a subagent's messages; a forked skill's is `forked-command-<skill>`.
 */
export type StreamMessage = {
  type: string;
  parent_tool_use_id?: string | null;
  message?: { content?: ContentBlock[] };
  result?: string;
  structured_output?: unknown;
  is_error?: boolean;
  permission_denials?: { tool_name: string; tool_input?: Record<string, unknown> }[];
};

/**
 * Maps an assistant message to text and tool events, and the result message to one `refused` event per distinct
 * tool call the CLI denied; the final result is kept on the run instead.
 */
export function toEvents(message: StreamMessage, cwd: string): AgentEvent[] {
  if (message.type === "result") {
    const refused = (message.permission_denials ?? []).map((d) => describeCall(d.tool_name, d.tool_input ?? {}, cwd));
    return [...new Set(refused)].map((text) => ({ kind: "refused", text }));
  }
  if (message.type !== "assistant") return [];

  return (message.message?.content ?? []).flatMap((block): AgentEvent[] => {
    if (block.type === "text" && block.text?.trim()) {
      return [{ kind: "text", text: block.text.trim() }];
    }
    // The CLI delivers --json-schema output as a StructuredOutput tool call; the run keeps it as the report.
    if (block.type === "tool_use" && block.name && block.name !== "StructuredOutput") {
      return [{ kind: "tool", text: describeCall(block.name, block.input ?? {}, cwd) }];
    }
    return [];
  });
}

function describeCall(name: string, input: Record<string, unknown>, cwd: string): string {
  return `${name} ${describeInput(input, cwd)}`.trim();
}

function describeInput(input: Record<string, unknown>, cwd: string): string {
  if (typeof input.file_path === "string") return relative(cwd, input.file_path);
  for (const key of ["command", "pattern", "url", "query", "skill", "description"]) {
    if (typeof input[key] === "string") return input[key];
  }
  return JSON.stringify(input).slice(0, 200);
}
