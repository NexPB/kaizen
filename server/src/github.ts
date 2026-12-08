import { exec } from "./exec.ts";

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

export function fetchPullRequestDiff(ref: PullRequestRef): Promise<string> {
  return gh(["pr", "diff", canonicalUrl(ref)]);
}
