import { exec } from "./exec.ts";
import type { GitHubThread, Side } from "./types.ts";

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

export function fetchPullRequestDiff(ref: PullRequestRef): Promise<string> {
  return gh(["pr", "diff", canonicalUrl(ref)]);
}
