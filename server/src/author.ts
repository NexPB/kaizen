import type { ApprovalNeed } from "./approvals.ts";
import { isTrustedAuthor, lastApprovedDigest } from "./db.ts";
import { git } from "./git.ts";
import { fetchLogin } from "./github.ts";
import { isMiseConfig } from "./mise.ts";
import type { ApprovalDetails, PullRequest } from "./types.ts";

const RUN_INPUTS = [
  String.raw`\.claude/.*`,
  String.raw`\.mcp\.json`,
  String.raw`CLAUDE(?:\.local)?\.md`,
  String.raw`\.(?:husky|githooks|lefthook)/.*`,
  String.raw`\.?lefthook[^/]*`,
  String.raw`\.pre-commit-config\.ya?ml`,
  String.raw`package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml`,
  String.raw`bun\.lockb?|bunfig\.toml|\.npmrc|\.yarnrc(?:\.yml)?|\.pnpmfile\.c?js`,
  String.raw`(?:jest|vitest|vite|playwright|karma|babel|webpack|rollup)\.(?:config|workspace)(?:\.[^/]+)?\.[cm]?[jt]s`,
  String.raw`(?:setupTests|(?:jest|vitest)\.setup)\.[cm]?[jt]sx?|\.babelrc[^/]*|\.mocharc[^/]*`,
  String.raw`mix\.exs|mix\.lock|config/[^/]+\.exs|test_helper\.exs`,
  String.raw`GNUmakefile|[Mm]akefile|[^/]+\.mk|[Jj]ustfile|\.justfile|Taskfile\.ya?ml`,
  String.raw`Cargo\.toml|Cargo\.lock|build\.rs|rust-toolchain(?:\.toml)?|\.cargo/config(?:\.toml)?`,
  String.raw`pyproject\.toml|setup\.py|setup\.cfg|conftest\.py|pytest\.ini|tox\.ini|noxfile\.py`,
  String.raw`requirements[^/]*\.txt|uv\.lock|poetry\.lock|Pipfile(?:\.lock)?`,
  String.raw`Gemfile|Gemfile\.lock|Rakefile|[^/]+\.gemspec|\.rspec|spec_helper\.rb|rails_helper\.rb|test_helper\.rb`,
  String.raw`go\.mod|go\.sum|go\.work`,
  String.raw`[^/]+\.gradle(?:\.kts)?|gradle\.properties|gradlew|gradle/wrapper/.*|pom\.xml|mvnw|\.mvn/.*`,
];
const RUN_INPUT = new RegExp(`(?:^|/)(?:${RUN_INPUTS.join("|")})$`);
const MAX_PATCH_LINES = 1000;

/**
 * Returns whether `path`, relative to a repo's root, tells Kaizen or a tool it runs (Claude Code, git, mise, a build
 * or test tool) what code to run.
 */
export function isRunInput(path: string): boolean {
  return isMiseConfig(path) || RUN_INPUT.test(path);
}

/**
 * Returns null when the reviewer's `gh` login wrote `pr` or the reviewer trusts its author in its repo; else what they
 * must approve before Kaizen runs head commit `head`, checked out in `cwd`, whose digest is `head`; when `gh` cannot
 * read the login, no PR is the reviewer's. `baseRef` is a fetched ref of the PR's base branch.
 */
export async function authorChange(
  cwd: string,
  pr: Pick<PullRequest, "id" | "owner" | "repo" | "author" | "baseRef">,
  head: string,
  baseRef: string,
  signal?: AbortSignal,
): Promise<Extract<ApprovalNeed, { kind: "author" }> | null> {
  if (isTrustedAuthor(pr.owner, pr.repo, pr.author)) return null;
  const login = await fetchLogin().catch(() => null);
  if (login !== null && login.toLowerCase() === pr.author.toLowerCase()) return null;

  const since = await sinceOf(cwd, pr.id, head, baseRef, signal);
  const from = since?.sha ?? (await git(cwd, ["hash-object", "-t", "tree", "/dev/null"], signal)).trim();
  const range = since ? [`${since.sha}..${head}`] : [head];
  const log = await git(cwd, ["log", "--no-show-signature", "--format=%an", ...range, "--"], signal);
  const names = log.split("\n").filter(Boolean);
  const listed = (await git(cwd, ["diff", "--name-status", "-z", "--no-renames", from, head, "--"], signal)).split("\0");
  const files: ApprovalDetails["author"]["files"] = [];
  for (let i = 0; i + 1 < listed.length; i += 2) {
    const [code, path] = [listed[i]!, listed[i + 1]!];
    if (!isRunInput(path)) continue;
    const status = code === "A" ? "added" : code === "D" ? "deleted" : "modified";
    files.push({ path, status, ...(await patchOf(cwd, from, head, path, signal)) });
  }

  const short = head.slice(0, 7);
  return {
    kind: "author",
    digest: head,
    details: {
      author: pr.author,
      login,
      head,
      baseRef: pr.baseRef,
      since,
      commits: names.length,
      committers: [...new Set(names)],
      files,
    },
    reason:
      login === null
        ? `Kaizen could not read your gh login to tell whether you wrote this pull request, and it runs the pull ` +
          `request's code as you. Approve head ${short} before Kaizen runs it`
        : `${pr.author}, not you, wrote this pull request, and Kaizen runs its code as you. ` +
          `Approve head ${short} before Kaizen runs it`,
  };
}

/** The head the reviewer last approved on PR `prId` when the repo still has it, else the merge base with `baseRef`. */
async function sinceOf(
  cwd: string,
  prId: number,
  head: string,
  baseRef: string,
  signal?: AbortSignal,
): Promise<ApprovalDetails["author"]["since"]> {
  const approved = lastApprovedDigest(prId, "author");
  if (approved && (await git(cwd, ["cat-file", "-e", `${approved}^{commit}`], signal).then(() => true, () => false))) {
    return { sha: approved, approved: true };
  }
  const base = await git(cwd, ["merge-base", baseRef, head], signal).catch(() => null);
  return base ? { sha: base.trim(), approved: false } : null;
}

/** The hunks of `path`'s diff from `from` to `to`, at most `MAX_PATCH_LINES` lines, and how many lines that left out. */
async function patchOf(
  cwd: string,
  from: string,
  to: string,
  path: string,
  signal?: AbortSignal,
): Promise<{ patch: string; omitted: number }> {
  const out = await git(
    cwd,
    ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", from, to, "--", `:(literal)${path}`],
    signal,
  );
  const start = out.search(/^@@/m);
  if (start === -1) return { patch: "", omitted: 0 };
  const lines = out.slice(start).replace(/\n$/, "").split("\n");
  const kept = lines.slice(0, MAX_PATCH_LINES);
  return { patch: `${kept.join("\n")}\n`, omitted: lines.length - kept.length };
}
