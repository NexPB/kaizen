// GitHub forbids a leading, trailing or double hyphen only in new owner names, so legacy owners can have them.
// Enterprise Managed Users have `_` in their login, e.g. `octocat_acme`.
const OWNER = "[A-Za-z0-9_-]{1,39}";
const REPO = "(?!\\.\\.?(?:/|$))[A-Za-z0-9._-]{1,100}";
const PR_URL = new RegExp(`^https://github\\.com/(${OWNER})/(${REPO})/pull/(\\d+)(?:[/?#].*)?$`);
const REPO_NAME = new RegExp(`^${OWNER}/${REPO}$`);

export type PullRequestRef = { owner: string; repo: string; number: number };

/** Whether `owner` and `repo` are names GitHub allows, safe to put in an API path or a file path. */
export function isRepoName(owner: string, repo: string): boolean {
  return REPO_NAME.test(`${owner}/${repo}`);
}

/** The PR a github.com pull request URL points to, which may go on with a tab, a query or a fragment; null for any other text. */
export function parsePullRequestUrl(url: string): PullRequestRef | null {
  const match = url.trim().match(PR_URL);
  if (!match) return null;
  return { owner: match[1]!, repo: match[2]!, number: Number(match[3]) };
}

export function canonicalUrl({ owner, repo, number }: PullRequestRef): string {
  return `https://github.com/${owner}/${repo}/pull/${number}`;
}
