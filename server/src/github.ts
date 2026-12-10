import { exec } from "./exec.ts";
import type {
  ChecksState,
  Dashboard,
  DashboardSection,
  GitHubThread,
  ReviewDecision,
  Side,
  Workspace,
} from "./types.ts";

const PR_URL =/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/;

export type PullRequestRef = { owner: string; repo: string; number: number };

export type PullRequestMeta = {
  title: string;
  author: string;
  state: string;
  isDraft: boolean;
  baseRef: string;
  headRef: string;
  headSha: string;
};

export function parsePullRequestUrl(url: string): PullRequestRef | null {
  const match = url.trim().match(PR_URL);
  if (!match) return null;
  return { owner: match[1]!, repo: match[2]!, number: Number(match[3]) };
}

export function canonicalUrl({ owner, repo, number }: PullRequestRef): string {
  return `https://github.com/${owner}/${repo}/pull/${number}`;
}

function gh(args: string[]): Promise<string> {
  return exec(["gh", ...args]);
}

export async function fetchPullRequestMeta(ref: PullRequestRef): Promise<PullRequestMeta> {
  const json = await gh([
    "pr", "view", canonicalUrl(ref),
    "--json", "title,author,state,isDraft,baseRefName,headRefName,headRefOid",
  ]);
  const data = JSON.parse(json);
  return {
    title: data.title,
    author: data.author.login,
    state: data.state,
    isDraft: data.isDraft,
    baseRef: data.baseRefName,
    headRef: data.headRefName,
    headSha: data.headRefOid,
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

const SEARCH_FIELDS = `
  issueCount
  nodes {
    ... on PullRequest {
      number title url isDraft state updatedAt headRefName reviewDecision additions deletions
      author { login }
      repository { name owner { login } }
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      reviewThreads(first: 100) { nodes { isResolved comments(last: 1) { nodes { author { login } } } } }
    }
  }
`;

// One search a call: both in one query take over GitHub's 10 s limit and fail with a 502.
const DASHBOARD_QUERY = `
  query($search: String!) {
    viewer { login }
    search(query: $search, type: ISSUE, first: 100) { ${SEARCH_FIELDS} }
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
  }[];
};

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
      updatedAt: n.updatedAt.replace("T", " ").replace("Z", ""),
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
  const search = async (query: string) => {
    const json = await gh(["api", "graphql", "-f", `query=${DASHBOARD_QUERY}`, "-f", `search=${query}`]);
    return JSON.parse(json).data as { viewer: { login: string }; search: SearchResult };
  };
  const [created, reviewRequested] = await Promise.all([search(searches.created), search(searches.reviewRequested)]);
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
