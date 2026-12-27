import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { roundApprovals, sendToAgent, stopRun, worktreePathFor } from "./agent.ts";
import { agentConfigPath, loadAgentConfig, reposWithPlan } from "./agentconfig.ts";
import { decide, trustAuthorOf } from "./approvals.ts";
import { checksState, startChecks, stopChecks } from "./checks.ts";
import {
  dataDir,
  deleteComment,
  editComment,
  getApproval,
  getPullRequest,
  getPullRequestBody,
  getPullRequestDiff,
  getRepo,
  getRun,
  getRunDetail,
  insertComment,
  listComments,
  listOpenPlanDrafts,
  listPullRequests,
  listRepos,
  listRuns,
  listViewed,
  listUnseenDiscussions,
  listUnsentComments,
  getSlice,
  getSliceOfPullRequest,
  listWaitingRounds,
  listWaitingSlices,
  markDiscussionSeen,
  pullRequestIdsByUrl,
  savePullRequestDiff,
  saveRepo,
  setPullRequestArchived,
  setTestCommand,
  setViewed,
  upsertPullRequest,
} from "./db.ts";
import { parseUnifiedDiff } from "./diff.ts";
import { ask, commentOnGitHub, DiscussionError, isReplying, showDiscussion, showLatestDiscussion, startCodeReview } from "./discussion.ts";
import { EditorError, openInEditor } from "./editor.ts";
import { diffRange, isCloneOf, listCommits, uncommittedPaths } from "./git.ts";
import { groupingState, startGrouping } from "./grouping.ts";
import { guarded, refuse, writeToken } from "./guard.ts";
import {
  fetchDashboard,
  fetchLogin,
  fetchPullRequestDiff,
  fetchPullRequestMeta,
  fetchReviewThreads,
  followOutdated,
} from "./github.ts";
import { mirrorTerminal, sizeTerminal, typeInTerminal } from "./mirror.ts";
import { readPlan } from "./plan.ts";
import { continuePlanDraft, createPlan, discardPlanDraft, handBackPlanDraft, PlanDraftError, showPlanDraft, startPlanDraft } from "./plandraft.ts";
import { canonicalUrl, isRepoName, parsePullRequestUrl } from "./prurl.ts";
import {
  approveAndPush,
  discard,
  discardUncommitted,
  isReviewing,
  pushRefusal,
  replyOnGitHub,
  ReviewError,
} from "./review.ts";
import {
  approveSliceMise,
  compareBase,
  continueInTerminal,
  discardSlice,
  handBack,
  openSlicePullRequest,
  replyToSlice,
  settleClosed,
  showSlice,
  SliceError,
  sliceWorktree,
  startSlice,
  stopSlice,
} from "./slice.ts";
import { rex } from "./terminal.ts";
import { startTestCheck, stopTestCheck, testCheckState } from "./testcheck.ts";
import { startTriage, triageState } from "./triage.ts";
import type {
  AgentRun,
  AgentRunDetail,
  CommitDetail,
  KaizenWaiting,
  Plan,
  NewReviewComment,
  PullRequestDetail,
  RunCommit,
  Side,
  TriageStatus,
  Workspace,
  Worktree,
} from "./types.ts";

const port = Number(process.env.PORT ?? 4100);
/** Rex closes a connection that sends it more than 1 MiB, and JSON can take 6 bytes a character. */
const MAX_INPUT = 100_000;
const token = writeToken(dataDir);

function error(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}

function isSide(value: unknown): value is Side {
  return value === "old" || value === "new";
}

function isWorkspace(value: unknown): value is Workspace {
  return value === "work" || value === "personal";
}

function isLine(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

const BAD_COMMENT =
  "Expected path, side (old|new), a positive line or null for the whole file, an optional earlier startSide and startLine, a body, and an optional githubThreadId";

function parseNewComment(input: unknown): NewReviewComment | null {
  const fields = (input ?? {}) as Record<string, unknown>;
  const { path, side, line, startSide = null, startLine = null, body, githubThreadId = null } = fields;
  if (typeof path !== "string" || !path) return null;
  if (!isSide(side) || (line !== null && !isLine(line))) return null;
  if ((startSide === null) !== (startLine === null)) return null;
  if (line === null && startSide !== null) return null;
  if (startSide !== null && (!isSide(startSide) || !isLine(startLine))) return null;
  if (startSide === side && (startLine as number) >= (line as number)) return null;
  if (typeof body !== "string" || !body.trim()) return null;
  if (githubThreadId !== null && (typeof githubThreadId !== "string" || !githubThreadId)) return null;
  return { path, side, line, startSide, startLine: startLine as number | null, body: body.trim(), githubThreadId };
}

// Bun closes a request that is silent for 10 seconds; mise may install tools, and a push or a worktree's removal can be slow.
const SETUP_SECONDS = 255;

const FULL_SHA = /^[0-9a-f]{40}$/;

function expandHome(path: string): string {
  return resolve(path.replace(/^~(?=$|\/)/, homedir()));
}

/** Reads a finished run's commits from its worktree; a run whose worktree is gone has none to show. */
async function commitsOf(run: AgentRun): Promise<RunCommit[]> {
  if (run.status === "running" || !run.startSha || !run.endSha || run.startSha === run.endSha) return [];
  return listCommits(run.worktreePath, run.startSha, run.endSha).catch(() => []);
}

/** Finds the round of PR `prId` that made commit `sha`. */
async function findCommit(prId: number, sha: string): Promise<{ run: AgentRun; commit: RunCommit } | null> {
  for (const run of listRuns(prId)) {
    const commit = (await commitsOf(run)).find((c) => c.sha === sha);
    if (commit) return { run, commit };
  }
  return null;
}

async function review(action: () => Promise<unknown>): Promise<Response> {
  try {
    return Response.json(await action());
  } catch (e) {
    return error(e instanceof ReviewError ? e.status : 502, (e as Error).message);
  }
}

async function onPlanWork(action: () => unknown, status = 200): Promise<Response> {
  try {
    return Response.json((await action()) ?? null, { status });
  } catch (e) {
    return error(e instanceof SliceError || e instanceof PlanDraftError ? 409 : 502, (e as Error).message);
  }
}

/** Keeps those of `items` whose repo is the signed-in user's own, or in the work workspace those that are not. */
async function inWorkspace<T extends { owner: string }>(items: T[], workspace: Workspace): Promise<T[]> {
  if (items.length === 0) return [];
  const login = (await fetchLogin()).toLowerCase();
  return items.filter((item) => (item.owner.toLowerCase() === login) === (workspace === "personal"));
}

async function onTerminal(sliceId: number, action: (blockId: string) => Promise<void>): Promise<Response> {
  const slice = getSlice(sliceId);
  if (slice?.status !== "terminal" || !slice.terminalBlock) return error(409, "The slice is not open in a terminal");
  try {
    await action(slice.terminalBlock);
  } catch (e) {
    return error(502, (e as Error).message);
  }
  return new Response(null, { status: 204 });
}

/** Reads the plans agents.json names in `workspace`; `refresh` asks GitHub first. */
async function listPlans(workspace: Workspace, refresh: boolean): Promise<Plan[]> {
  const scoped = await inWorkspace(await reposWithPlan(), workspace);
  return Promise.all(
    scoped.map(async ({ owner, repo }) => {
      const failed = (why: string): Plan => {
        return { owner, repo, branch: "", url: `https://github.com/${owner}/${repo}`, items: [], next: null, blocker: null, behind: null, error: why };
      };
      const clone = getRepo(owner, repo);
      if (!clone) return failed("Open one of its pull requests and set a local clone first");
      return loadAgentConfig(owner, repo)
        .then(async ({ config }) => {
          const plan = await readPlan(clone, config.plan!, refresh);
          if (refresh) await settleClosed(clone);
          return plan;
        })
        .catch((e: Error) => failed(e.message));
    }),
  );
}

/** Serves PR `id` from the last fetch, or fetches it from GitHub first when `refresh` is set or it was never fetched. */
async function showPullRequest(id: number, refresh: boolean): Promise<Response> {
  let pr = getPullRequest(id);
  if (!pr) return error(404, "Pull request not found");
  let diff = getPullRequestDiff(id);
  const cached = diff !== null && !refresh;
  if (!cached) {
    try {
      const [meta, fetched] = await Promise.all([
        fetchPullRequestMeta(pr),
        diff === null ? fetchPullRequestDiff(pr) : null,
      ]);
      pr = upsertPullRequest(pr.url, pr, meta);
      diff = fetched ?? getPullRequestDiff(id) ?? (await fetchPullRequestDiff(pr));
      savePullRequestDiff(id, diff);
    } catch (e) {
      return error(502, (e as Error).message);
    }
  }
  const files = parseUnifiedDiff(diff!);
  startTriage(pr, files, { retry: refresh });
  const repo = getRepo(pr.owner, pr.repo);
  return Response.json({
    pr,
    description: getPullRequestBody(id),
    files,
    comments: listComments(id),
    repo,
    runs: listRuns(id),
    viewed: listViewed(id),
    triage: triageState(id),
    grouping: groupingState(id),
    testCheck: testCheckState(pr, repo),
    pushRefusal: pushRefusal(pr),
    slice: pr.state === "OPEN" ? getSliceOfPullRequest(id) : null,
    cached,
  } satisfies PullRequestDetail);
}

function badRepoName(): Response {
  return error(400, "Expected a GitHub owner and repository name");
}

function decideRoute(id: number, approved: boolean): Response {
  const approval = decide(id, approved);
  if (approval) return Response.json(approval);
  return getApproval(id) ? error(409, "This request is already decided") : error(404, "Approval request not found");
}

function trustRoute(id: number): Response {
  const approval = trustAuthorOf(id);
  if (approval) return Response.json(approval);
  const asked = getApproval(id);
  if (!asked) return error(404, "Approval request not found");
  if (asked.kind !== "author") return error(400, "Only a head-commit request names an author to trust");
  return error(409, "This request is already decided");
}

const server = Bun.serve({
  port,
  hostname: "127.0.0.1",
  routes: guarded({
    "/api/prs": {
      GET: async (req) => {
        const params = new URL(req.url).searchParams;
        const page = Math.max(1, Math.floor(Number(params.get("page"))) || 1);
        const workspace = params.get("workspace");
        if (workspace !== null && !isWorkspace(workspace)) return error(400, "workspace must be work or personal");
        try {
          const scope = workspace === null ? undefined : { workspace, login: await fetchLogin() };
          return Response.json(listPullRequests(params.has("archived"), page, params.get("q") ?? "", scope));
        } catch (e) {
          return error(502, (e as Error).message);
        }
      },
      POST: async (req) => {
        const { url } = (await req.json()) as { url?: string };
        const ref = url ? parsePullRequestUrl(url) : null;
        if (!ref) return error(400, "Expected a GitHub pull request URL");
        try {
          const meta = await fetchPullRequestMeta(ref);
          const pr = upsertPullRequest(canonicalUrl(ref), ref, meta);
          return Response.json(pr.archivedAt ? setPullRequestArchived(pr.id, false) : pr, { status: 201 });
        } catch (e) {
          return error(502, (e as Error).message);
        }
      },
    },
    "/api/waiting": {
      GET: async (req) => {
        const workspace = new URL(req.url).searchParams.get("workspace");
        if (!isWorkspace(workspace)) return error(400, "workspace must be work or personal");
        try {
          const scope = { workspace, login: await fetchLogin() };
          return Response.json({
            rounds: listWaitingRounds(scope),
            unsent: listUnsentComments(scope),
            discussions: listUnseenDiscussions(scope).filter((d) => !isReplying(d.discussionId)),
            slices: listWaitingSlices(scope),
          } satisfies KaizenWaiting);
        } catch (e) {
          return error(502, (e as Error).message);
        }
      },
    },
    "/api/dashboard": {
      GET: async (req) => {
        const workspace = new URL(req.url).searchParams.get("workspace");
        if (!isWorkspace(workspace)) return error(400, "workspace must be work or personal");
        try {
          return Response.json(await fetchDashboard(workspace, pullRequestIdsByUrl));
        } catch (e) {
          return error(502, (e as Error).message);
        }
      },
    },
    "/api/prs/:id": {
      GET: (req) => showPullRequest(Number(req.params.id), false),
    },
    "/api/prs/:id/refresh": {
      POST: (req) => showPullRequest(Number(req.params.id), true),
    },
    "/api/prs/:id/archived": {
      PUT: async (req) => {
        const { archived } = (await req.json()) as { archived?: unknown };
        if (typeof archived !== "boolean") return error(400, "Expected archived (true|false)");
        const pr = setPullRequestArchived(Number(req.params.id), archived);
        return pr ? Response.json(pr) : error(404, "Pull request not found");
      },
    },
    "/api/prs/:id/github-threads": {
      GET: async (req) => {
        const pr = getPullRequest(Number(req.params.id));
        if (!pr) return error(404, "Pull request not found");
        try {
          const threads = await fetchReviewThreads(pr);
          const repo = getRepo(pr.owner, pr.repo);
          return Response.json(repo ? await followOutdated(repo.clonePath, pr.headSha, threads) : threads);
        } catch (e) {
          return error(502, (e as Error).message);
        }
      },
    },
    "/api/prs/:id/discussions": {
      POST: (req) => {
        const pr = getPullRequest(Number(req.params.id));
        if (!pr) return error(404, "Pull request not found");
        const repo = getRepo(pr.owner, pr.repo);
        if (!repo) return error(409, `Set a local clone for ${pr.owner}/${pr.repo} first`);
        const discussion = startCodeReview(pr, repo);
        if (!discussion) return error(409, "The agent is already replying in a discussion of this pull request");
        return Response.json(discussion, { status: 202 });
      },
    },
    "/api/prs/:id/discussions/latest": {
      GET: (req) => Response.json(showLatestDiscussion(Number(req.params.id))),
    },
    "/api/discussions/:id": {
      GET: (req) => {
        const discussion = showDiscussion(Number(req.params.id));
        return discussion ? Response.json(discussion) : error(404, "Discussion not found");
      },
    },
    "/api/discussions/:id/seen": {
      POST: (req) => {
        markDiscussionSeen(Number(req.params.id));
        return new Response(null, { status: 204 });
      },
    },
    "/api/discussions/:id/messages": {
      POST: async (req) => {
        const discussion = showDiscussion(Number(req.params.id));
        if (!discussion) return error(404, "Discussion not found");
        const { body } = (await req.json()) as { body?: unknown };
        if (typeof body !== "string" || !body.trim()) return error(400, "Expected a body");
        try {
          return Response.json(ask(discussion.id, getPullRequest(discussion.prId)!, body.trim()), { status: 202 });
        } catch (e) {
          if (e instanceof DiscussionError) return error(409, e.message);
          throw e;
        }
      },
    },
    "/api/discussions/:id/github-comments": {
      POST: async (req) => {
        const discussion = showDiscussion(Number(req.params.id));
        if (!discussion) return error(404, "Discussion not found");
        const { path, startLine = null, line, body } = (await req.json()) as Record<string, unknown>;
        const valid =
          typeof path === "string" && path && isLine(line) && (startLine === null || (isLine(startLine) && startLine < line));
        if (!valid || typeof body !== "string" || !body.trim()) {
          return error(400, "Expected a path, a line, an optional earlier startLine and a body");
        }
        try {
          const pr = getPullRequest(discussion.prId)!;
          return Response.json(await commentOnGitHub(discussion.id, pr, { path, startLine, line }, body.trim()), { status: 201 });
        } catch (e) {
          return error(e instanceof DiscussionError ? 409 : 502, (e as Error).message);
        }
      },
    },
    "/api/prs/:id/test-check": {
      GET: (req) => {
        const pr = getPullRequest(Number(req.params.id));
        if (!pr) return error(404, "Pull request not found");
        return Response.json(testCheckState(pr, getRepo(pr.owner, pr.repo)));
      },
      POST: (req) => {
        const pr = getPullRequest(Number(req.params.id));
        if (!pr) return error(404, "Pull request not found");
        const repo = getRepo(pr.owner, pr.repo);
        if (!repo) return error(409, `Set a local clone for ${pr.owner}/${pr.repo} first`);
        if (!startTestCheck(pr, repo)) {
          return error(409, "A check is already running, the repo has no test command, or the diff is not loaded yet");
        }
        return Response.json(testCheckState(pr, repo), { status: 202 });
      },
    },
    "/api/prs/:id/test-check/stop": {
      POST: (req) => {
        const pr = getPullRequest(Number(req.params.id));
        if (!pr) return error(404, "Pull request not found");
        if (!stopTestCheck(pr.id)) return error(409, "No check is running");
        return Response.json(testCheckState(pr, getRepo(pr.owner, pr.repo)), { status: 202 });
      },
    },
    "/api/prs/:id/checks": {
      GET: async (req) => {
        const pr = getPullRequest(Number(req.params.id));
        if (!pr) return error(404, "Pull request not found");
        try {
          const { checks } = (await loadAgentConfig(pr.owner, pr.repo)).config;
          return Response.json(checks && checksState(pr, checks));
        } catch (e) {
          return error(409, (e as Error).message);
        }
      },
      POST: async (req) => {
        const pr = getPullRequest(Number(req.params.id));
        if (!pr) return error(404, "Pull request not found");
        const repo = getRepo(pr.owner, pr.repo);
        if (!repo) return error(409, `Set a local clone for ${pr.owner}/${pr.repo} first`);
        try {
          const { checks } = (await loadAgentConfig(pr.owner, pr.repo)).config;
          if (!checks) return error(409, `${agentConfigPath()} names no checks for ${pr.owner}/${pr.repo}`);
          if (!startChecks(pr, repo, checks)) return error(409, "The checks are already running");
          return Response.json(checksState(pr, checks), { status: 202 });
        } catch (e) {
          return error(409, (e as Error).message);
        }
      },
    },
    "/api/prs/:id/checks/stop": {
      POST: (req) => {
        const id = Number(req.params.id);
        if (!getPullRequest(id)) return error(404, "Pull request not found");
        if (!stopChecks(id)) return error(409, "No checks are running");
        return new Response(null, { status: 204 });
      },
    },
    "/api/prs/:id/triage": {
      GET: (req) => {
        const id = Number(req.params.id);
        if (!getPullRequest(id)) return error(404, "Pull request not found");
        return Response.json({ triage: triageState(id), viewed: listViewed(id) } satisfies TriageStatus);
      },
    },
    "/api/prs/:id/grouping": {
      GET: (req) => {
        const id = Number(req.params.id);
        if (!getPullRequest(id)) return error(404, "Pull request not found");
        return Response.json(groupingState(id));
      },
      POST: (req) => {
        const pr = getPullRequest(Number(req.params.id));
        if (!pr) return error(404, "Pull request not found");
        const diff = getPullRequestDiff(pr.id);
        if (diff === null) return error(409, "The diff is not loaded yet");
        if (!startGrouping(pr, parseUnifiedDiff(diff))) return error(409, "The agent is already grouping the files");
        return Response.json(groupingState(pr.id), { status: 202 });
      },
    },
    "/api/prs/:id/viewed": {
      PUT: async (req) => {
        const pr = getPullRequest(Number(req.params.id));
        if (!pr) return error(404, "Pull request not found");
        const { path, digest, viewed, runId = null } = (await req.json()) as Record<string, unknown>;
        if (typeof path !== "string" || !path || typeof digest !== "string" || !digest || typeof viewed !== "boolean") {
          return error(400, "Expected path, digest, viewed (true|false) and an optional runId");
        }
        if (runId !== null && (typeof runId !== "number" || getRun(runId)?.prId !== pr.id)) {
          return error(400, "runId is not a run of this pull request");
        }
        setViewed(pr.id, { path, digest }, viewed, runId);
        return new Response(null, { status: 204 });
      },
    },
    "/api/prs/:id/comments": {
      GET: (req) => Response.json(listComments(Number(req.params.id))),
      POST: async (req) => {
        const pr = getPullRequest(Number(req.params.id));
        if (!pr) return error(404, "Pull request not found");
        const input = await req.json();
        const comment = parseNewComment(input);
        if (!comment) return error(400, BAD_COMMENT);
        // The lines of an outdated GitHub thread, or of a code review of an older head, are on that commit.
        const { commitSha = null } = input as Record<string, unknown>;
        if (commitSha !== null && (typeof commitSha !== "string" || !FULL_SHA.test(commitSha))) {
          return error(400, "commitSha must be a full SHA");
        }
        const range = commitSha === null ? undefined : { baseSha: null, commitSha };
        return Response.json(insertComment(pr, comment, range), { status: 201 });
      },
    },
    "/api/comments/:id": {
      PATCH: async (req) => {
        const { body } = (await req.json()) as Record<string, unknown>;
        if (typeof body !== "string" || !body.trim()) return error(400, "body must be a non-empty string");
        const comment = editComment(Number(req.params.id), body.trim());
        return comment ? Response.json(comment) : error(404, "No unsent comment with that id");
      },
      DELETE: (req) =>
        deleteComment(Number(req.params.id))
          ? new Response(null, { status: 204 })
          : error(404, "No unsent comment with that id"),
    },
    "/api/prs/:id/runs": {
      GET: (req) => Response.json(listRuns(Number(req.params.id))),
      POST: (req) => {
        const pr = getPullRequest(Number(req.params.id));
        if (!pr) return error(404, "Pull request not found");
        const repo = getRepo(pr.owner, pr.repo);
        if (!repo) return error(409, `Set a local clone for ${pr.owner}/${pr.repo} first`);
        if (isReviewing(pr.id)) return error(409, "A push or discard is in progress");
        const run = sendToAgent(pr, repo);
        if (!run) return error(409, "A run is already in progress, or there are no unsent comments");
        return Response.json(run, { status: 202 });
      },
    },
    "/api/prs/:id/runs/approvals": {
      POST: async (req) => {
        const pr = getPullRequest(Number(req.params.id));
        if (!pr) return error(404, "Pull request not found");
        const repo = getRepo(pr.owner, pr.repo);
        if (!repo) return error(409, `Set a local clone for ${pr.owner}/${pr.repo} first`);
        if (listRuns(pr.id).some((r) => r.status === "running")) return error(409, "A run is already in progress");
        try {
          return Response.json(await roundApprovals(pr, repo));
        } catch (e) {
          return error(502, (e as Error).message);
        }
      },
    },
    "/api/prs/:id/worktree": {
      GET: async (req) => {
        const pr = getPullRequest(Number(req.params.id));
        if (!pr) return error(404, "Pull request not found");
        return Response.json({ uncommitted: await uncommittedPaths(worktreePathFor(pr)) } satisfies Worktree);
      },
    },
    "/api/prs/:id/worktree/discard": {
      POST: async (req) => {
        const pr = getPullRequest(Number(req.params.id));
        if (!pr) return error(404, "Pull request not found");
        try {
          await discardUncommitted(pr);
        } catch (e) {
          return error(e instanceof ReviewError ? e.status : 502, (e as Error).message);
        }
        return Response.json({ uncommitted: await uncommittedPaths(worktreePathFor(pr)) } satisfies Worktree);
      },
    },
    "/api/prs/:id/open": {
      POST: async (req) => {
        const pr = getPullRequest(Number(req.params.id));
        if (!pr) return error(404, "Pull request not found");
        const { path, line } = (await req.json()) as { path?: string; line?: number };
        if (!path) return error(400, "Expected path");
        if (line !== undefined && !(Number.isInteger(line) && line > 0)) return error(400, "Expected line to be a positive integer");
        const worktree = worktreePathFor(pr);
        // The worktree holds the PR's branch with the agent's commits; before the first round only the clone exists.
        const root = existsSync(worktree) ? worktree : getRepo(pr.owner, pr.repo)?.clonePath;
        if (!root) return error(409, `Set a local clone for ${pr.owner}/${pr.repo} first`);
        try {
          await openInEditor(root, path, line ?? null);
        } catch (e) {
          return error(e instanceof EditorError ? e.status : 502, (e as Error).message);
        }
        return new Response(null, { status: 204 });
      },
    },
    "/api/prs/:id/commits/:sha": {
      GET: async (req) => {
        const found = await findCommit(Number(req.params.id), req.params.sha);
        if (!found) return error(404, "No round of this pull request made that commit");
        const { run, commit } = found;
        try {
          const files = parseUnifiedDiff(await diffRange(run.worktreePath, commit.parent, commit.sha));
          return Response.json({ runId: run.id, commit, files } satisfies CommitDetail);
        } catch (e) {
          return error(410, `The commit is no longer in its worktree: ${(e as Error).message}`);
        }
      },
    },
    "/api/prs/:id/commits/:sha/comments": {
      POST: async (req) => {
        const pr = getPullRequest(Number(req.params.id));
        if (!pr) return error(404, "Pull request not found");
        const found = await findCommit(pr.id, req.params.sha);
        if (!found) return error(404, "No round of this pull request made that commit");
        const comment = parseNewComment(await req.json());
        if (!comment) return error(400, BAD_COMMENT);
        const { commit } = found;
        return Response.json(insertComment(pr, comment, { baseSha: commit.parent, commitSha: commit.sha }), {
          status: 201,
        });
      },
    },
    "/api/runs/:id": {
      GET: async (req) => {
        const run = getRunDetail(Number(req.params.id));
        if (!run) return error(404, "Run not found");
        return Response.json({ ...run, commits: await commitsOf(run) } satisfies AgentRunDetail);
      },
    },
    "/api/runs/:id/stop": {
      POST: (req) => {
        const id = Number(req.params.id);
        if (!stopRun(id)) return error(409, "The run is not running");
        return Response.json(getRun(id), { status: 202 });
      },
    },
    "/api/runs/:id/files": {
      GET: async (req) => {
        const run = getRun(Number(req.params.id));
        if (!run?.startSha || !run.endSha) return error(404, "No finished run with commits");
        try {
          return Response.json(parseUnifiedDiff(await diffRange(run.worktreePath, run.startSha, run.endSha)));
        } catch (e) {
          return error(410, `The round's commits are no longer in its worktree: ${(e as Error).message}`);
        }
      },
    },
    "/api/runs/:id/comments": {
      POST: async (req) => {
        const run = getRun(Number(req.params.id));
        if (!run?.startSha || !run.endSha) return error(404, "No finished run with commits");
        const comment = parseNewComment(await req.json());
        if (!comment) return error(400, BAD_COMMENT);
        const pr = getPullRequest(run.prId)!;
        return Response.json(insertComment(pr, comment, { baseSha: run.startSha, commitSha: run.endSha }), {
          status: 201,
        });
      },
    },
    "/api/runs/:id/push": {
      POST: (req) => review(() => approveAndPush(Number(req.params.id))),
    },
    "/api/runs/:id/discard": {
      POST: (req) => review(() => discard(Number(req.params.id))),
    },
    "/api/runs/:id/replies/:commentId/github": {
      POST: async (req) => {
        const { body } = (await req.json()) as { body?: unknown };
        if (typeof body !== "string" || !body.trim()) return error(400, "Expected a body");
        return review(() => replyOnGitHub(Number(req.params.id), Number(req.params.commentId), body.trim()));
      },
    },
    "/api/plans": {
      GET: async (req) => {
        const params = new URL(req.url).searchParams;
        const workspace = params.get("workspace");
        if (!isWorkspace(workspace)) return error(400, "workspace must be work or personal");
        server.timeout(req, SETUP_SECONDS);
        return onPlanWork(() => listPlans(workspace, params.has("refresh")));
      },
    },
    "/api/plan-drafts": {
      GET: async (req) => {
        const workspace = new URL(req.url).searchParams.get("workspace");
        if (!isWorkspace(workspace)) return error(400, "workspace must be work or personal");
        return onPlanWork(() => inWorkspace(listOpenPlanDrafts(), workspace));
      },
      POST: async (req) => {
        const { owner, repo, branch, goal } = (await req.json()) as Record<string, unknown>;
        if (typeof owner !== "string" || typeof repo !== "string" || !isRepoName(owner, repo)) return badRepoName();
        if (typeof branch !== "string" || !branch.trim()) return error(400, "Expected a branch");
        if (typeof goal !== "string" || !goal.trim()) return error(400, "Expected a goal");
        const clone = getRepo(owner, repo);
        if (!clone) return error(409, `Set a local clone for ${owner}/${repo} first`);
        server.timeout(req, SETUP_SECONDS);
        return onPlanWork(() => startPlanDraft(clone, branch.trim(), goal.trim()), 201);
      },
    },
    "/api/plan-drafts/:id": {
      GET: async (req) => {
        const draft = await showPlanDraft(Number(req.params.id)).catch((e: Error) => e);
        if (draft instanceof Error) return error(502, draft.message);
        return draft ? Response.json(draft) : error(404, "Plan draft not found");
      },
    },
    "/api/plan-drafts/:id/terminal": {
      POST: (req) => {
        server.timeout(req, SETUP_SECONDS);
        return onPlanWork(() => continuePlanDraft(Number(req.params.id)));
      },
    },
    "/api/plan-drafts/:id/hand-back": {
      POST: (req) => {
        server.timeout(req, SETUP_SECONDS);
        return onPlanWork(() => handBackPlanDraft(Number(req.params.id)));
      },
    },
    "/api/plan-drafts/:id/create": {
      POST: async (req) => {
        const { sha } = (await req.json()) as { sha?: unknown };
        if (typeof sha !== "string" || !FULL_SHA.test(sha)) return error(400, "Expected the sha of the reviewed commit");
        server.timeout(req, SETUP_SECONDS);
        return onPlanWork(() => createPlan(Number(req.params.id), sha), 201);
      },
    },
    "/api/plan-drafts/:id/discard": {
      POST: (req) => {
        server.timeout(req, SETUP_SECONDS);
        return onPlanWork(() => discardPlanDraft(Number(req.params.id)));
      },
    },
    "/api/slices": {
      POST: async (req) => {
        const { owner, repo, number } = (await req.json()) as Record<string, unknown>;
        if (typeof owner !== "string" || typeof repo !== "string" || !isRepoName(owner, repo)) return badRepoName();
        if (typeof number !== "number" || !Number.isInteger(number) || number < 0) return error(400, "Expected a slice number");
        const clone = getRepo(owner, repo);
        if (!clone) return error(409, `Set a local clone for ${owner}/${repo} first`);
        server.timeout(req, SETUP_SECONDS);
        return onPlanWork(() => startSlice(clone, number), 202);
      },
    },
    "/api/slices/:id": {
      GET: async (req) => {
        server.timeout(req, SETUP_SECONDS);
        const slice = await showSlice(Number(req.params.id), new URL(req.url).searchParams.has("refresh")).catch((e: Error) => e);
        if (slice instanceof Error) return error(409, slice.message);
        return slice ? Response.json(slice) : error(404, "Slice not found");
      },
    },
    "/api/slices/:id/files": {
      GET: async (req) => {
        const slice = getSlice(Number(req.params.id));
        const repo = slice && getRepo(slice.owner, slice.repo);
        if (!repo || !slice.startSha || !slice.endSha) return error(404, "The slice has no commits yet");
        return onPlanWork(async () => parseUnifiedDiff(await diffRange(repo.clonePath, await compareBase(repo, slice, slice.endSha!), slice.endSha!)));
      },
    },
    "/api/slices/:id/reply": {
      POST: async (req) => {
        const { body } = (await req.json()) as { body?: unknown };
        if (typeof body !== "string" || !body.trim()) return error(400, "Expected a body");
        return onPlanWork(() => replyToSlice(Number(req.params.id), body.trim()), 202);
      },
    },
    "/api/slices/:id/mise": {
      POST: async (req) => {
        const { digest } = (await req.json()) as { digest?: unknown };
        if (typeof digest !== "string") return error(400, "Expected the digest of the mise config");
        return onPlanWork(() => approveSliceMise(Number(req.params.id), digest), 202);
      },
    },
    "/api/slices/:id/editor": {
      POST: async (req) => {
        const slice = getSlice(Number(req.params.id));
        if (!slice) return error(404, "Slice not found");
        const { path, line } = (await req.json()) as { path?: unknown; line?: unknown };
        if (typeof path !== "string" || (line !== undefined && !isLine(line))) return error(400, "Expected a path and an optional line");
        try {
          await openInEditor(sliceWorktree(slice), path, line ?? null);
        } catch (e) {
          return error(e instanceof EditorError ? e.status : 502, (e as Error).message);
        }
        return new Response(null, { status: 204 });
      },
    },
    "/api/slices/:id/stop": {
      POST: (req) => (stopSlice(Number(req.params.id)) ? new Response(null, { status: 204 }) : error(409, "The slice is not running")),
    },
    "/api/slices/:id/terminal": {
      GET: async (req, server) => {
        const slice = getSlice(Number(req.params.id));
        if (slice?.status !== "terminal" || !slice.terminalBlock) return error(409, "The slice is not open in a terminal");
        const stop = new AbortController();
        const events = new TransformStream<string, string>(undefined, { highWaterMark: Infinity });
        const writer = events.writable.getWriter();
        writer.closed.catch(() => {}).finally(() => stop.abort());
        try {
          await mirrorTerminal(
            slice.terminalBlock,
            (event) => {
              writer.write(`data: ${JSON.stringify(event)}\n\n`).catch(() => {});
              if (event.kind === "closed") writer.close().catch(() => {});
            },
            stop.signal,
          );
        } catch (e) {
          return error(502, (e as Error).message);
        }
        // Bun ends a response that is quiet for 10 seconds, as a terminal often is.
        server.timeout(req, 0);
        return new Response(events.readable.pipeThrough(new TextEncoderStream()), {
          headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
        });
      },
      POST: (req) => {
        server.timeout(req, SETUP_SECONDS);
        return onPlanWork(() => continueInTerminal(Number(req.params.id)));
      },
    },
    "/api/slices/:id/terminal/input": {
      POST: async (req) => {
        const { data } = (await req.json()) as { data?: unknown };
        if (typeof data !== "string" || !data) return error(400, "Expected data");
        if (data.length > MAX_INPUT) return error(413, `Paste at most ${MAX_INPUT.toLocaleString("en")} characters at a time`);
        return onTerminal(Number(req.params.id), (block) => typeInTerminal(block, data));
      },
    },
    "/api/slices/:id/terminal/size": {
      PUT: async (req) => {
        const { cols, rows } = (await req.json()) as { cols?: unknown; rows?: unknown };
        const isSize = (value: unknown): value is number => isLine(value) && value <= 1000;
        if (!isSize(cols) || !isSize(rows)) return error(400, "Expected cols and rows, from 1 to 1000");
        return onTerminal(Number(req.params.id), (block) => sizeTerminal(block, { cols, rows }));
      },
      DELETE: (req) => onTerminal(Number(req.params.id), (block) => sizeTerminal(block, null)),
    },
    "/api/slices/:id/hand-back": {
      POST: (req) => {
        server.timeout(req, SETUP_SECONDS);
        return onPlanWork(() => handBack(Number(req.params.id)), 202);
      },
    },
    "/api/slices/:id/open": {
      POST: (req) => {
        server.timeout(req, SETUP_SECONDS);
        return onPlanWork(() => openSlicePullRequest(Number(req.params.id)), 201);
      },
    },
    "/api/slices/:id/discard": {
      POST: (req) => {
        server.timeout(req, SETUP_SECONDS);
        return onPlanWork(() => discardSlice(Number(req.params.id)));
      },
    },
    "/api/approvals/:id/approve": {
      POST: (req) => decideRoute(Number(req.params.id), true),
    },
    "/api/approvals/:id/decline": {
      POST: (req) => decideRoute(Number(req.params.id), false),
    },
    "/api/approvals/:id/trust": {
      POST: (req) => trustRoute(Number(req.params.id)),
    },
    "/api/terminal": {
      GET: async () => Response.json({ problem: await rex.problem() }),
    },
    "/api/repos": {
      GET: async (req) => {
        const workspace = new URL(req.url).searchParams.get("workspace");
        if (!isWorkspace(workspace)) return error(400, "workspace must be work or personal");
        return onPlanWork(() => inWorkspace(listRepos(), workspace));
      },
    },
    "/api/repos/:owner/:repo": {
      GET: (req) => {
        if (!isRepoName(req.params.owner, req.params.repo)) return badRepoName();
        const repo = getRepo(req.params.owner, req.params.repo);
        return repo ? Response.json(repo) : error(404, "No local clone set");
      },
      PUT: async (req) => {
        const { owner, repo } = req.params;
        if (!isRepoName(owner, repo)) return badRepoName();
        const { clonePath } = (await req.json()) as { clonePath?: string };
        if (!clonePath) return error(400, "Expected clonePath");
        const path = expandHome(clonePath);
        if (!(await isCloneOf(path, owner, repo))) {
          return error(400, `${path} is not a clone whose origin is github.com/${owner}/${repo}`);
        }
        return Response.json(saveRepo({ owner, repo, clonePath: path }));
      },
    },
    "/api/repos/:owner/:repo/test-command": {
      PUT: async (req) => {
        if (!isRepoName(req.params.owner, req.params.repo)) return badRepoName();
        const { testCommand } = (await req.json()) as { testCommand?: unknown };
        if (testCommand !== null && typeof testCommand !== "string") return error(400, "Expected testCommand, a string or null");
        const repo = setTestCommand(req.params.owner, req.params.repo, testCommand?.trim() || null);
        return repo ? Response.json(repo) : error(404, "No local clone set");
      },
    },
  }, token),
  fetch: (req, server) => refuse(req, server.port!, token) ?? error(404, "Not found"),
});

console.log(`kaizen server on ${server.url}`);
