import { exec } from "./exec.ts";
import { fetchCommits, lineHunks, moveLine, type LineHunk } from "./git.ts";
import { canonicalUrl, type PullRequestRef } from "./prurl.ts";
import type {
  ChecksState,
  Dashboard,
  DashboardSection,
  GitHubThread,
  ReviewDecision,
  Side,
  Workspace,
} from "./types.ts";

export type PullRequestMeta = {
  title: string;
  author: string;
  state: string;
  isDraft: boolean;
  baseRef: string;
  headRef: string;
  headSha: string;
  isCrossRepository: boolean;
  /** `owner/name` of the repo that holds `headRef`; null when GitHub has none, as for a deleted fork. */
  headRepo: string | null;
  maintainerCanModify: boolean;
  /** The PR's description as Markdown; empty when it has none. */
  body: string;
};

function gh(args: string[]): Promise<string> {
  return exec(["gh", ...args]);
}

export async function fetchPullRequestMeta(ref: PullRequestRef): Promise<PullRequestMeta> {
  const json = await gh([
    "pr", "view", canonicalUrl(ref),
    "--json",
    "title,body,author,state,isDraft,baseRefName,headRefName,headRefOid,isCrossRepository,headRepository,maintainerCanModify",
  ]);
  return toPullRequestMeta(JSON.parse(json));
}

type PullRequestJson = {
  title: string;
  author: { login: string };
  state: string;
  isDraft: boolean;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  isCrossRepository: boolean;
  headRepository: { nameWithOwner: string } | null;
  maintainerCanModify: boolean;
  body: string;
};

/** Maps `gh pr view --json` output. */
export function toPullRequestMeta(data: PullRequestJson): PullRequestMeta {
  return {
    title: data.title,
    author: data.author.login,
    state: data.state,
    isDraft: data.isDraft,
    baseRef: data.baseRefName,
    headRef: data.headRefName,
    headSha: data.headRefOid,
    isCrossRepository: data.isCrossRepository,
    headRepo: data.headRepository?.nameWithOwner || null,
    maintainerCanModify: data.maintainerCanModify,
    body: data.body,
  };
}

const THREADS_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        reviewThreads(first: 100) {
          nodes {
            id isResolved isOutdated path line startLine originalLine originalStartLine diffSide startDiffSide
            comments(first: 100) {
              nodes { databaseId author { login } body createdAt url commit { oid } originalCommit { oid } }
            }
          }
        }
      }
    }
  }
`;

type ThreadNode = {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  startLine: number | null;
  originalLine: number | null;
  originalStartLine: number | null;
  diffSide: "LEFT" | "RIGHT";
  startDiffSide: "LEFT" | "RIGHT" | null;
  comments: {
    nodes: {
      databaseId: number;
      author: { login: string } | null;
      body: string;
      createdAt: string;
      url: string;
      commit: { oid: string } | null;
      originalCommit: { oid: string } | null;
    }[];
  };
};

const toSide = (side: "LEFT" | "RIGHT"): Side => (side === "LEFT" ? "old" : "new");

/**
 * Maps GitHub's review threads, anchoring an outdated one to its lines on the commit it was left on.
 * GitHub repeats `line` as `startLine` on some single-line threads.
 */
export function toThreads(nodes: ThreadNode[]): GitHubThread[] {
  return nodes.map((n) => {
    const outdated = n.isOutdated;
    const line = outdated ? n.originalLine : n.line;
    const start = outdated ? n.originalStartLine : n.startLine;
    const first = n.comments.nodes[0];
    const side = toSide(n.diffSide);
    const startSide = n.startDiffSide && start !== null ? toSide(n.startDiffSide) : null;
    const single = startSide === null || (startSide === side && start === line);
    return {
      id: n.id,
      path: n.path,
      side,
      line,
      startSide: single ? null : startSide,
      startLine: single ? null : start,
      commitSha: (outdated ? first?.originalCommit : first?.commit)?.oid ?? null,
      outdated,
      resolved: n.isResolved,
      head: outdated || line === null ? null : { line, startLine: single ? null : start },
      comments: n.comments.nodes.map((c) => ({
        id: c.databaseId,
        author: c.author?.login ?? "ghost",
        body: c.body,
        // The API's other times are SQLite's `datetime('now')`: UTC, a space for the T, no zone.
        createdAt: c.createdAt.replace("T", " ").replace("Z", ""),
        url: c.url,
      })),
    };
  });
}

export async function fetchReviewThreads({ owner, repo, number }: PullRequestRef): Promise<GitHubThread[]> {
  const json = await gh([
    "api", "graphql",
    "-f", `query=${THREADS_QUERY}`,
    "-f", `owner=${owner}`, "-f", `repo=${repo}`, "-F", `number=${number}`,
  ]);
  return toThreads(JSON.parse(json).data.repository.pullRequest.reviewThreads.nodes);
}

/**
 * Returns `threads` with the `head` of each outdated new-side thread filled from its lines on `commitSha`, followed to
 * `headSha` in the clone at `cwd`. Fetches the commits the clone lacks; a thread whose commits it still lacks keeps null.
 */
export async function followOutdated(cwd: string, headSha: string, threads: GitHubThread[]): Promise<GitHubThread[]> {
  const follows = (t: GitHubThread) =>
    t.outdated && t.line !== null && t.commitSha !== null && t.side === "new" && (t.startSide ?? "new") === "new";
  const followed = threads.filter(follows);
  let fetched = false;
  const read = async (commit: string, path: string): Promise<LineHunk[] | null> => {
    try {
      return await lineHunks(cwd, commit, headSha, path);
    } catch {
      if (fetched) return null;
      fetched = true;
      await fetchCommits(cwd, [...new Set([headSha, ...followed.map((t) => t.commitSha!)])]).catch(() => {});
      return lineHunks(cwd, commit, headSha, path).catch(() => null);
    }
  };
  const hunks = new Map<string, LineHunk[] | null>();
  for (const t of followed) {
    const key = `${t.commitSha}\0${t.path}`;
    if (!hunks.has(key)) hunks.set(key, await read(t.commitSha!, t.path));
  }
  return threads.map((t) => {
    const moves = follows(t) && hunks.get(`${t.commitSha}\0${t.path}`);
    if (!moves) return t;
    const line = moveLine(moves, t.line!);
    const start = t.startLine === null ? null : moveLine(moves, t.startLine);
    // A range whose lines changed in between keeps only its last line, which the thread hangs under.
    const intact = start !== null && line - start === t.line! - t.startLine!;
    return { ...t, head: { line, startLine: intact ? start : null } };
  });
}

const REPLY_MUTATION = `
  mutation($thread: ID!, $body: String!) {
    addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $thread, body: $body }) {
      comment { url }
    }
  }
`;

/** Posts `body` as a reply to review thread `threadId`, as the user `gh` is signed in as; returns the reply's URL. */
export async function postThreadReply(threadId: string, body: string): Promise<string> {
  const json = await gh(["api", "graphql", "-f", `query=${REPLY_MUTATION}`, "-f", `thread=${threadId}`, "-f", `body=${body}`]);
  return JSON.parse(json).data.addPullRequestReviewThreadReply.comment.url;
}

/** Lines `startLine` (null for one line) to `line` on the new side of `path` at commit `commitSha`. */
export type LineComment = { commitSha: string; path: string; startLine: number | null; line: number; body: string };

/** GitHub refused a review comment, as it does on lines outside the PR's diff. */
export class OutsideDiffError extends Error {}

/**
 * Posts `comment` on PR `ref`'s diff as a single review comment, as the user `gh` is signed in as; returns its URL.
 * Throws `OutsideDiffError` when GitHub refuses the lines.
 */
export async function postLineComment(ref: PullRequestRef, comment: LineComment): Promise<string> {
  const { commitSha, path, startLine, line, body } = comment;
  const range = startLine === null ? [] : ["-F", `start_line=${startLine}`, "-f", "start_side=RIGHT"];
  const json = await gh([
    "api", `repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/comments`,
    "-f", `body=${body}`, "-f", `commit_id=${commitSha}`, "-f", `path=${path}`,
    "-F", `line=${line}`, "-f", "side=RIGHT", ...range,
  ]).catch((e: Error) => {
    // gh prints only "Validation Failed (HTTP 422)"; GitHub's reason is in the body it writes to stdout.
    throw e.message.includes("HTTP 422") ? new OutsideDiffError(e.message) : e;
  });
  return JSON.parse(json).html_url;
}

/** Posts `body` on PR `ref`'s conversation, as the user `gh` is signed in as; returns the comment's URL. */
export async function postPullRequestComment(ref: PullRequestRef, body: string): Promise<string> {
  const json = await gh(["api", `repos/${ref.owner}/${ref.repo}/issues/${ref.number}/comments`, "-f", `body=${body}`]);
  return JSON.parse(json).html_url;
}

/** Opens a draft pull request from `head` into `base`, both branches of `repo`, and returns its URL, or that of the one already open. */
export async function createDraftPullRequest(
  { owner, repo }: Pick<PullRequestRef, "owner" | "repo">,
  { base, head, title, body }: { base: string; head: string; title: string; body: string },
): Promise<string> {
  const args = ["pr", "create", "--draft", "--repo", `${owner}/${repo}`, "--base", base, "--head", head, "--title", title, "--body-file", "-"];
  const out = await exec(["gh", ...args], { stdin: body }).catch((e: Error) => {
    const open = openPullRequestIn(e.message);
    if (!open) throw e;
    return open;
  });
  return out.trim().split("\n").at(-1)!;
}

/** Returns the URL in `gh pr create`'s refusal of a branch that has an open pull request, null for another error. */
export function openPullRequestIn(message: string): string | null {
  return message.match(/already exists:\s*(https:\/\/\S+)/)?.[1] ?? null;
}

/** Sets the title and the description of pull request `ref`. */
export async function describePullRequest({ owner, repo, number }: PullRequestRef, title: string, body: string): Promise<void> {
  const input = JSON.stringify({ title, body });
  await exec(["gh", "api", "--method", "PATCH", `repos/${owner}/${repo}/pulls/${number}`, "--input", "-"], { stdin: input });
}

/** A link to lines `startLine` (null for one line) to `line` of `path` at `commitSha`, which GitHub shows as a snippet. */
export function permalink(ref: PullRequestRef, comment: Omit<LineComment, "body">): string {
  const { commitSha, path, startLine, line } = comment;
  const lines = startLine === null ? `L${line}` : `L${startLine}-L${line}`;
  return `https://github.com/${ref.owner}/${ref.repo}/blob/${commitSha}/${path}#${lines}`;
}

let login: Promise<string> | null = null;

/** The login of the user `gh` is signed in as, asked once per server. */
export function fetchLogin(): Promise<string> {
  login ??= gh(["api", "user", "--jq", ".login"]).then((out) => out.trim());
  login.catch(() => (login = null));
  return login;
}

function dashboardSearches(workspace: Workspace) {
  const owner = workspace === "personal" ? "user:@me" : "-user:@me";
  return {
    created: `is:pr is:open archived:false author:@me ${owner} sort:updated-desc`,
    reviewRequested: `is:pr is:open archived:false review-requested:@me ${owner} sort:updated-desc`,
  };
}

/** The search's fields, with `more` fields of each PR. */
const searchFields = (more = "") => `
  issueCount
  nodes {
    ... on PullRequest {
      number title url isDraft state updatedAt headRefName reviewDecision additions deletions
      author { login }
      repository { name owner { login } }
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      reviewThreads(first: 100) { nodes { isResolved comments(last: 1) { nodes { author { login } } } } }
      ${more}
    }
  }
`;

// When the viewer was asked to review, directly or through a team.
const REQUEST_FIELDS = `
  timelineItems(itemTypes: [REVIEW_REQUESTED_EVENT], last: 20) {
    nodes { ... on ReviewRequestedEvent { createdAt requestedReviewer { __typename ... on User { login } } } }
  }
`;

// One search a call: both in one query take over GitHub's 10 s limit and fail with a 502.
const dashboardQuery = (fields: string) => `
  query($search: String!) {
    viewer { login }
    search(query: $search, type: ISSUE, first: 100) { ${fields} }
  }
`;

type SearchResult = {
  issueCount: number;
  nodes: {
    number: number;
    title: string;
    url: string;
    isDraft: boolean;
    state: string;
    updatedAt: string;
    headRefName: string;
    reviewDecision: ReviewDecision | null;
    additions: number;
    deletions: number;
    author: { login: string } | null;
    repository: { name: string; owner: { login: string } };
    commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] };
    reviewThreads: {
      nodes: { isResolved: boolean; comments: { nodes: { author: { login: string } | null }[] } }[];
    };
    timelineItems?: { nodes: { createdAt: string; requestedReviewer: { __typename: string; login?: string } | null }[] };
  }[];
};

/** When `login` was last asked to review, by name or else through a team; null without such a request. */
function requestedAt(events: NonNullable<SearchResult["nodes"][number]["timelineItems"]>["nodes"], login: string) {
  const byName = events.findLast((e) => e.requestedReviewer?.login?.toLowerCase() === login.toLowerCase());
  const byTeam = events.findLast((e) => e.requestedReviewer?.__typename === "Team");
  const at = (byName ?? byTeam)?.createdAt;
  return at ? gitHubTime(at) : null;
}

const gitHubTime = (iso: string) => iso.replace("T", " ").replace("Z", "");

// GitHub's StatusState also has ERROR and EXPECTED; Kaizen shows them as failing and pending.
function toChecks(state: string | undefined): ChecksState | null {
  if (state === undefined) return null;
  if (state === "SUCCESS") return "SUCCESS";
  return state === "FAILURE" || state === "ERROR" ? "FAILURE" : "PENDING";
}

/** Maps one search; `kaizenIds` gives the Kaizen id of each PR URL opened here, `login` is the signed-in user's. */
export function toSection(
  query: string,
  result: SearchResult,
  kaizenIds: Map<string, number>,
  login: string,
): DashboardSection {
  return {
    total: result.issueCount,
    searchUrl: `https://github.com/search?type=pullrequests&q=${encodeURIComponent(query)}`,
    prs: result.nodes.map((n) => ({
      url: n.url,
      owner: n.repository.owner.login,
      repo: n.repository.name,
      number: n.number,
      title: n.title,
      author: n.author?.login ?? "ghost",
      state: n.state,
      isDraft: n.isDraft,
      headRef: n.headRefName,
      updatedAt: gitHubTime(n.updatedAt),
      requestedAt: n.timelineItems ? requestedAt(n.timelineItems.nodes, login) : null,
      kaizenId: kaizenIds.get(n.url) ?? null,
      reviewDecision: n.reviewDecision,
      checks: toChecks(n.commits.nodes[0]?.commit.statusCheckRollup?.state),
      threadsAwaitingYou: n.reviewThreads.nodes.filter(
        (t) => !t.isResolved && t.comments.nodes[0]?.author?.login.toLowerCase() !== login.toLowerCase(),
      ).length,
      additions: n.additions,
      deletions: n.deletions,
    })),
  };
}

/** Searches GitHub for the signed-in user's open PRs in `workspace`; `kaizenIdsOf` maps PR URLs to their Kaizen ids. */
export async function fetchDashboard(
  workspace: Workspace,
  kaizenIdsOf: (urls: string[]) => Map<string, number>,
): Promise<Dashboard> {
  const searches = dashboardSearches(workspace);
  const search = async (query: string, fields: string) => {
    const json = await gh(["api", "graphql", "-f", `query=${dashboardQuery(fields)}`, "-f", `search=${query}`]);
    return JSON.parse(json).data as { viewer: { login: string }; search: SearchResult };
  };
  const [created, reviewRequested] = await Promise.all([
    search(searches.created, searchFields()),
    search(searches.reviewRequested, searchFields(REQUEST_FIELDS)),
  ]);
  const ids = kaizenIdsOf([...created.search.nodes, ...reviewRequested.search.nodes].map((n) => n.url));
  const login = created.viewer.login;
  return {
    created: toSection(searches.created, created.search, ids, login),
    reviewRequested: toSection(searches.reviewRequested, reviewRequested.search, ids, login),
  };
}

export function fetchPullRequestDiff(ref: PullRequestRef): Promise<string> {
  return gh(["pr", "diff", canonicalUrl(ref)]);
}
