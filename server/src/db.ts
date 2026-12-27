import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { PullRequestMeta } from "./github.ts";
import type { PullRequestRef } from "./prurl.ts";
import { searchCondition } from "./search.ts";
import type {
  AgentRun,
  AgentReport,
  AgentRunDetail,
  Approval,
  ApprovalDetails,
  ApprovalKind,
  ApprovalStatus,
  CheckStep,
  CommentReply,
  Discussion,
  DiscussionEvent,
  FailedTest,
  FileGroup,
  GitHubLineComment,
  FileCoverage,
  Grouping,
  HunkCheck,
  HunkOutcome,
  NewReviewComment,
  PullRequest,
  PullRequestPage,
  ReplyAction,
  Repo,
  ReviewComment,
  RunEvent,
  RunOutcome,
  RunStatus,
  Side,
  PlanDraft,
  PlanDraftStatus,
  Slice,
  SliceEvent,
  SliceStatus,
  SkippedFile,
  ViewedChange,
  ViewedFile,
  UnseenDiscussion,
  UnsentComments,
  WaitingRound,
  Workspace,
} from "./types.ts";

export const dataDir = resolve(process.env.KAIZEN_DATA ?? resolve(import.meta.dir, "../../data"));
mkdirSync(dataDir, { recursive: true });

export const db = new Database(resolve(dataDir, "kaizen.sqlite"), { strict: true });
db.run("PRAGMA journal_mode = WAL");
db.run("PRAGMA foreign_keys = ON");

db.run(`
  CREATE TABLE IF NOT EXISTS pull_requests (
    id INTEGER PRIMARY KEY,
    url TEXT NOT NULL UNIQUE,
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    number INTEGER NOT NULL,
    title TEXT NOT NULL,
    author TEXT NOT NULL,
    state TEXT NOT NULL,
    is_draft INTEGER NOT NULL,
    base_ref TEXT NOT NULL,
    head_ref TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

db.run(`
  CREATE TABLE IF NOT EXISTS repos (
    owner TEXT NOT NULL,
    repo TEXT NOT NULL,
    clone_path TEXT NOT NULL,
    PRIMARY KEY (owner, repo)
  )
`);

db.run(`
  CREATE TABLE IF NOT EXISTS agent_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pr_id INTEGER NOT NULL REFERENCES pull_requests (id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
    worktree_path TEXT NOT NULL,
    start_sha TEXT,
    end_sha TEXT,
    result TEXT,
    error TEXT,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT
  )
`);

db.run(`
  CREATE TABLE IF NOT EXISTS agent_run_events (
    run_id INTEGER NOT NULL REFERENCES agent_runs (id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    PRIMARY KEY (run_id, seq)
  )
`);

db.run(`
  CREATE TABLE IF NOT EXISTS review_comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pr_id INTEGER NOT NULL REFERENCES pull_requests (id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    side TEXT NOT NULL CHECK (side IN ('old', 'new')),
    line INTEGER NOT NULL,
    commit_sha TEXT NOT NULL,
    body TEXT NOT NULL,
    run_id INTEGER REFERENCES agent_runs (id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

function addColumn(table: string, column: string, definition: string): void {
  const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
  if (!columns.some((c) => c.name === column)) db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

addColumn("review_comments", "base_sha", "TEXT");
// The PR's `git diff` as GitHub last served it for `head_sha` on `base_ref`; null until fetched.
addColumn("pull_requests", "diff", "TEXT");
addColumn("review_comments", "start_side", "TEXT CHECK (start_side IN ('old', 'new'))");
addColumn("review_comments", "start_line", "INTEGER");
addColumn("agent_run_events", "at", "TEXT");
addColumn("agent_runs", "outcome", "TEXT CHECK (outcome IN ('pushed', 'discarded'))");
addColumn("pull_requests", "archived_at", "TEXT");
// Null on rows last fetched before these columns existed.
addColumn("pull_requests", "is_cross_repository", "INTEGER");
addColumn("pull_requests", "head_repo", "TEXT");
addColumn("pull_requests", "maintainer_can_modify", "INTEGER");
// The PR's description as GitHub last served it; null on rows last fetched before this column existed.
addColumn("pull_requests", "body", "TEXT");
db.run("CREATE INDEX IF NOT EXISTS pull_requests_by_archive ON pull_requests (archived_at IS NULL, updated_at)");

// Every run a comment was sent to; review_comments.run_id holds only the current one and is cleared on release.
db.run(`
  CREATE TABLE IF NOT EXISTS comment_runs (
    comment_id INTEGER NOT NULL REFERENCES review_comments (id) ON DELETE CASCADE,
    run_id INTEGER NOT NULL REFERENCES agent_runs (id) ON DELETE CASCADE,
    PRIMARY KEY (comment_id, run_id)
  )
`);
// Attempts released before this table existed are lost.
db.run("INSERT OR IGNORE INTO comment_runs (comment_id, run_id) SELECT id, run_id FROM review_comments WHERE run_id IS NOT NULL");
addColumn("review_comments", "github_thread_id", "TEXT");
addColumn("comment_runs", "action", "TEXT CHECK (action IN ('changed', 'no_change', 'declined'))");
addColumn("comment_runs", "reason", "TEXT");
addColumn("comment_runs", "commits", "TEXT");
addColumn("comment_runs", "github_reply_url", "TEXT");

// One row per change the reviewer marked viewed, so a file's later change is unviewed until marked again.
db.run(`
  CREATE TABLE IF NOT EXISTS viewed_files (
    pr_id INTEGER NOT NULL REFERENCES pull_requests (id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    digest TEXT NOT NULL,
    PRIMARY KEY (pr_id, path, digest)
  )
`);

addColumn("viewed_files", "run_id", "INTEGER REFERENCES agent_runs (id) ON DELETE CASCADE");

// The triage agent's verdict on each change it was shown; reason is null on a change that needs review.
db.run(`
  CREATE TABLE IF NOT EXISTS file_triage (
    pr_id INTEGER NOT NULL REFERENCES pull_requests (id) ON DELETE CASCADE,
    digest TEXT NOT NULL,
    path TEXT NOT NULL,
    reason TEXT,
    PRIMARY KEY (pr_id, digest)
  )
`);

// The grouping agent's last grouping of the PR's diff; `groups` and `digests` are JSON.
db.run(`
  CREATE TABLE IF NOT EXISTS file_groupings (
    pr_id INTEGER PRIMARY KEY REFERENCES pull_requests (id) ON DELETE CASCADE,
    summary TEXT NOT NULL,
    groups TEXT NOT NULL,
    digests TEXT NOT NULL,
    created_at TEXT NOT NULL
  )
`);

// A Claude session the reviewer discusses the PR in; `session_id` is the CLI's, for `--resume`.
db.run(`
  CREATE TABLE IF NOT EXISTS discussions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pr_id INTEGER NOT NULL REFERENCES pull_requests (id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    head_sha TEXT NOT NULL,
    started_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

db.run(`
  CREATE TABLE IF NOT EXISTS discussion_events (
    discussion_id INTEGER NOT NULL REFERENCES discussions (id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('user', 'text', 'tool', 'refused', 'error')),
    text TEXT NOT NULL,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (discussion_id, seq)
  )
`);

// Comments the reviewer posted on the PR's diff on GitHub, on the new side at `commit_sha`.
db.run(`
  CREATE TABLE IF NOT EXISTS github_comments (
    pr_id INTEGER NOT NULL REFERENCES pull_requests (id) ON DELETE CASCADE,
    commit_sha TEXT NOT NULL,
    path TEXT NOT NULL,
    line INTEGER NOT NULL,
    url TEXT NOT NULL,
    PRIMARY KEY (pr_id, commit_sha, path, line)
  )
`);

// The test command the reviewer set for the repo; null = inferred from its files.
addColumn("repos", "test_command", "TEXT");

// A CHECK constraint changes only by rebuilding the table.
const hunkChecksSql = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name = 'hunk_checks'").get()?.sql;
const rebuildHunkChecks = hunkChecksSql !== undefined && !hunkChecksSql.includes("'needed'");
if (rebuildHunkChecks) db.run("ALTER TABLE hunk_checks RENAME TO hunk_checks_old");

// What undoing one hunk of the PR's diff at `head_sha` did to the repo's tests; `hunk` counts the file's hunks from 0.
db.run(`
  CREATE TABLE IF NOT EXISTS hunk_checks (
    pr_id INTEGER NOT NULL REFERENCES pull_requests (id) ON DELETE CASCADE,
    head_sha TEXT NOT NULL,
    path TEXT NOT NULL,
    hunk INTEGER NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('caught', 'missed', 'needed', 'broke')),
    tests TEXT NOT NULL,
    output TEXT,
    PRIMARY KEY (pr_id, head_sha, path, hunk)
  )
`);

if (rebuildHunkChecks) {
  db.run("INSERT INTO hunk_checks SELECT * FROM hunk_checks_old ORDER BY rowid");
  db.run("DROP TABLE hunk_checks_old");
}
// JSON array of the test files that run the hunk's added lines; null when no coverage was measured for them.
addColumn("hunk_checks", "covered_by", "TEXT");

// A changed file's line coverage measured by the test check at `head_sha`; `coverage` is a FileCoverage as JSON.
db.run(`
  CREATE TABLE IF NOT EXISTS line_coverage (
    pr_id INTEGER NOT NULL REFERENCES pull_requests (id) ON DELETE CASCADE,
    head_sha TEXT NOT NULL,
    path TEXT NOT NULL,
    coverage TEXT NOT NULL,
    PRIMARY KEY (pr_id, head_sha, path)
  )
`);

// The result of each step of the PR's checks at `head_sha`, in the order they ran.
db.run(`
  CREATE TABLE IF NOT EXISTS check_steps (
    pr_id INTEGER NOT NULL REFERENCES pull_requests (id) ON DELETE CASCADE,
    head_sha TEXT NOT NULL,
    name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('passed', 'failed')),
    seconds INTEGER NOT NULL,
    output TEXT NOT NULL,
    PRIMARY KEY (pr_id, head_sha, name)
  )
`);

// The reviewer's decisions on PR content that an action runs; `details` is JSON. `kind` has no CHECK, so a new kind
// needs no table rebuild.
db.run(`
  CREATE TABLE IF NOT EXISTS approvals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pr_id INTEGER NOT NULL REFERENCES pull_requests (id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    digest TEXT NOT NULL,
    details TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined')),
    requested_at TEXT NOT NULL DEFAULT (datetime('now')),
    decided_at TEXT,
    UNIQUE (pr_id, kind, digest)
  )
`);
// GitHub logins whose PRs in the repo Kaizen runs without asking to approve their head commit. GitHub ignores the case
// of all three names.
db.run(`
  CREATE TABLE IF NOT EXISTS trusted_authors (
    owner TEXT NOT NULL COLLATE NOCASE,
    repo TEXT NOT NULL COLLATE NOCASE,
    login TEXT NOT NULL COLLATE NOCASE,
    trusted_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (owner, repo, login)
  )
`);
addColumn("agent_runs", "approval_id", "INTEGER REFERENCES approvals (id) ON DELETE SET NULL");
addColumn("discussions", "approval_id", "INTEGER REFERENCES approvals (id) ON DELETE SET NULL");
// When the reviewer last saw the discussion's newest reply; null before they first did.
addColumn("discussions", "seen_at", "TEXT");

// A plan's slice; its agent's work lives in `worktree_path` and in Claude session `session_id`.
db.run(`
  CREATE TABLE IF NOT EXISTS slices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner TEXT NOT NULL COLLATE NOCASE,
    repo TEXT NOT NULL COLLATE NOCASE,
    number INTEGER NOT NULL,
    name TEXT NOT NULL,
    base_ref TEXT NOT NULL,
    branch TEXT NOT NULL,
    session_id TEXT NOT NULL,
    status TEXT NOT NULL,
    start_sha TEXT,
    end_sha TEXT,
    title TEXT,
    summary TEXT,
    error TEXT,
    pr_id INTEGER REFERENCES pull_requests (id) ON DELETE SET NULL,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

addColumn("slices", "terminal_block", "TEXT");
// The commit the slice became ready on; null once its agent works again.
addColumn("slices", "ready_sha", "TEXT");
addColumn("slices", "approved_mise", "TEXT");
addColumn("slices", "described", "TEXT");
db.run("UPDATE slices SET described = summary WHERE pr_id IS NOT NULL AND described IS NULL");

db.run(`
  CREATE TABLE IF NOT EXISTS slice_events (
    slice_id INTEGER NOT NULL REFERENCES slices (id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (slice_id, seq)
  )
`);
db.run(`
  UPDATE slices SET status = 'failed', error = 'Server stopped while the agent worked', updated_at = datetime('now')
  WHERE status = 'running'
`);

// A plan being written in Claude session `session_id`, before agents.json names it.
db.run(`
  CREATE TABLE IF NOT EXISTS plan_drafts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner TEXT NOT NULL COLLATE NOCASE,
    repo TEXT NOT NULL COLLATE NOCASE,
    base_ref TEXT NOT NULL,
    branch TEXT NOT NULL,
    goal TEXT NOT NULL,
    session_id TEXT NOT NULL,
    status TEXT NOT NULL,
    terminal_block TEXT,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);

// A run still marked running at startup lost its process when the server stopped.
db.run(`
  UPDATE agent_runs
  SET status = 'failed', error = 'Server stopped during the run', finished_at = datetime('now')
  WHERE status = 'running'
`);

type Params = Record<string, string | number | null>;

type PullRequestRow = {
  id: number;
  url: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  author: string;
  state: string;
  is_draft: number;
  base_ref: string;
  head_ref: string;
  head_sha: string;
  is_cross_repository: number | null;
  head_repo: string | null;
  maintainer_can_modify: number | null;
  updated_at: string;
  archived_at: string | null;
};

const PR_COLUMNS =
  "id, url, owner, repo, number, title, author, state, is_draft, base_ref, head_ref, head_sha, " +
  "is_cross_repository, head_repo, maintainer_can_modify, updated_at, archived_at";

const toBoolean = (value: number | null): boolean | null => (value === null ? null : value === 1);

function toPullRequest(row: PullRequestRow): PullRequest {
  return {
    id: row.id,
    url: row.url,
    owner: row.owner,
    repo: row.repo,
    number: row.number,
    title: row.title,
    author: row.author,
    state: row.state,
    isDraft: row.is_draft === 1,
    baseRef: row.base_ref,
    headRef: row.head_ref,
    headSha: row.head_sha,
    isCrossRepository: toBoolean(row.is_cross_repository),
    headRepo: row.head_repo,
    maintainerCanModify: toBoolean(row.maintainer_can_modify),
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  };
}

export function upsertPullRequest(url: string, ref: PullRequestRef, meta: PullRequestMeta): PullRequest {
  const row = db
    .query<PullRequestRow, Params>(`
      INSERT INTO pull_requests (
        url, owner, repo, number, title, author, state, is_draft, base_ref, head_ref, head_sha,
        is_cross_repository, head_repo, maintainer_can_modify, body
      )
      VALUES (
        $url, $owner, $repo, $number, $title, $author, $state, $isDraft, $baseRef, $headRef, $headSha,
        $isCrossRepository, $headRepo, $maintainerCanModify, $body
      )
      ON CONFLICT (url) DO UPDATE SET
        title = excluded.title,
        author = excluded.author,
        state = excluded.state,
        is_draft = excluded.is_draft,
        base_ref = excluded.base_ref,
        head_ref = excluded.head_ref,
        head_sha = excluded.head_sha,
        is_cross_repository = excluded.is_cross_repository,
        head_repo = excluded.head_repo,
        maintainer_can_modify = excluded.maintainer_can_modify,
        body = excluded.body,
        diff = CASE WHEN head_sha = excluded.head_sha AND base_ref = excluded.base_ref THEN diff END,
        updated_at = datetime('now')
      RETURNING ${PR_COLUMNS}
    `)
    .get({
      url,
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
      title: meta.title,
      author: meta.author,
      state: meta.state,
      isDraft: meta.isDraft ? 1 : 0,
      baseRef: meta.baseRef,
      headRef: meta.headRef,
      headSha: meta.headSha,
      isCrossRepository: meta.isCrossRepository ? 1 : 0,
      headRepo: meta.headRepo,
      maintainerCanModify: meta.maintainerCanModify ? 1 : 0,
      body: meta.body,
    });
  return toPullRequest(row!);
}

/** The diff stored for the PR's current head and base, or null when none is. */
export function getPullRequestDiff(id: number): string | null {
  return db.query<{ diff: string | null }, [number]>("SELECT diff FROM pull_requests WHERE id = ?").get(id)?.diff ?? null;
}

/** The PR's description from its last fetch; empty when it has none or was not fetched since Kaizen kept it. */
export function getPullRequestBody(id: number): string {
  return db.query<{ body: string | null }, [number]>("SELECT body FROM pull_requests WHERE id = ?").get(id)?.body ?? "";
}

export function savePullRequestDiff(id: number, diff: string): void {
  db.run("UPDATE pull_requests SET diff = ? WHERE id = ?", [diff, id]);
}

export const PULL_REQUEST_PAGE_SIZE = 25;

/**
 * One page of the active or the archived pull requests that match `search` (see `searchCondition`), last opened first;
 * `page` counts from 1. With `scope`, only the PRs in its workspace, where `login` owns the personal repos.
 */
export function listPullRequests(
  archived: boolean,
  page: number,
  search = "",
  scope?: { workspace: Workspace; login: string },
): PullRequestPage {
  const searched = searchCondition(search);
  const matches = scope
    ? `${searched.sql} AND owner ${scope.workspace === "personal" ? "=" : "<>"} ? COLLATE NOCASE`
    : searched.sql;
  const params = scope ? [...searched.params, scope.login] : searched.params;
  const rows = db
    .query<PullRequestRow, (string | number)[]>(`
      SELECT ${PR_COLUMNS} FROM pull_requests
      WHERE (archived_at IS NULL) = ? AND ${matches}
      ORDER BY updated_at DESC, id DESC
      LIMIT ? OFFSET ?
    `)
    .all(archived ? 0 : 1, ...params, PULL_REQUEST_PAGE_SIZE, (page - 1) * PULL_REQUEST_PAGE_SIZE);
  const counts = db
    // Counts through pull_requests_by_archive: a scan reaches archived_at only through each row's diff.
    .query<{ active: number; archived: number }, (string | number)[]>(`
      SELECT
        (SELECT count(*) FROM pull_requests WHERE (archived_at IS NULL) = 1 AND ${matches}) AS active,
        (SELECT count(*) FROM pull_requests WHERE (archived_at IS NULL) = 0 AND ${matches}) AS archived
    `)
    .get(...params, ...params)!;
  return { prs: rows.map(toPullRequest), page, pageSize: PULL_REQUEST_PAGE_SIZE, ...counts };
}

/** Archives or unarchives the PR; null when no PR has `id`. */
export function setPullRequestArchived(id: number, archived: boolean): PullRequest | null {
  const row = db
    .query<PullRequestRow, [number, number]>(`
      UPDATE pull_requests
      SET archived_at = CASE WHEN ? THEN coalesce(archived_at, datetime('now')) END
      WHERE id = ?
      RETURNING ${PR_COLUMNS}
    `)
    .get(archived ? 1 : 0, id);
  return row ? toPullRequest(row) : null;
}

/** The Kaizen id of each of `urls` that was opened here. */
export function pullRequestIdsByUrl(urls: string[]): Map<string, number> {
  if (urls.length === 0) return new Map();
  const rows = db
    .query<{ id: number; url: string }, string[]>(
      `SELECT id, url FROM pull_requests WHERE url IN (${urls.map(() => "?").join(", ")})`,
    )
    .all(...urls);
  return new Map(rows.map((r) => [r.url, r.id]));
}

export function getPullRequest(id: number): PullRequest | null {
  const row = db.query<PullRequestRow, [number]>(`SELECT ${PR_COLUMNS} FROM pull_requests WHERE id = ?`).get(id);
  return row ? toPullRequest(row) : null;
}

/** Returns the repo, whatever the case of `owner` and `repo`, in its stored spelling; null when no clone is set. */
export function getRepo(owner: string, repo: string): Repo | null {
  return db
    .query<Repo, [string, string, string, string]>(
      `SELECT owner, repo, clone_path AS clonePath, test_command AS testCommand FROM repos
       WHERE owner = ? COLLATE NOCASE AND repo = ? COLLATE NOCASE ORDER BY owner = ? AND repo = ? DESC`,
    )
    .get(owner, repo, owner, repo);
}

/** Lists the repos that have a clone, by name. */
export function listRepos(): Repo[] {
  return db
    .query<Repo, []>("SELECT owner, repo, clone_path AS clonePath, test_command AS testCommand FROM repos ORDER BY owner, repo")
    .all();
}

/** Sets the repo's clone path and keeps its test command. */
export function saveRepo({ owner, repo, clonePath }: Omit<Repo, "testCommand">): Repo {
  db.run(
    `INSERT INTO repos (owner, repo, clone_path) VALUES (?, ?, ?)
     ON CONFLICT (owner, repo) DO UPDATE SET clone_path = excluded.clone_path`,
    [owner, repo, clonePath],
  );
  return getRepo(owner, repo)!;
}

/** Sets the command that runs the repo's tests; null infers it from the repo's files. Returns null when no clone is set. */
export function setTestCommand(owner: string, repo: string, testCommand: string | null): Repo | null {
  db.run("UPDATE repos SET test_command = ? WHERE owner = ? COLLATE NOCASE AND repo = ? COLLATE NOCASE", [testCommand, owner, repo]);
  return getRepo(owner, repo);
}

type HunkCheckRow = {
  path: string;
  hunk: number;
  outcome: HunkOutcome;
  tests: string;
  output: string | null;
  covered_by: string | null;
};

/** The hunk checks of the PR's diff at `headSha`, in the order they were recorded. */
export function listHunkChecks(prId: number, headSha: string): HunkCheck[] {
  return db
    .query<HunkCheckRow, [number, string]>(
      "SELECT path, hunk, outcome, tests, output, covered_by FROM hunk_checks WHERE pr_id = ? AND head_sha = ? ORDER BY rowid",
    )
    .all(prId, headSha)
    .map(({ covered_by, ...r }) => ({
      ...r,
      tests: JSON.parse(r.tests) as FailedTest[],
      coveredBy: covered_by === null ? null : (JSON.parse(covered_by) as string[]),
    }));
}

/** The check steps that ended at `headSha`, in the order they ran. */
export function listCheckSteps(prId: number, headSha: string): CheckStep[] {
  return db
    .query<CheckStep, [number, string]>(
      "SELECT name, status, seconds, output FROM check_steps WHERE pr_id = ? AND head_sha = ? ORDER BY rowid",
    )
    .all(prId, headSha);
}

export function clearCheckSteps(prId: number, headSha: string): void {
  db.run("DELETE FROM check_steps WHERE pr_id = ? AND head_sha = ?", [prId, headSha]);
}

/** Records a step that `passed` or `failed`. */
export function recordCheckStep(prId: number, headSha: string, step: CheckStep): void {
  db.run("INSERT INTO check_steps (pr_id, head_sha, name, status, seconds, output) VALUES (?, ?, ?, ?, ?, ?)", [
    prId,
    headSha,
    step.name,
    step.status,
    step.seconds,
    step.output,
  ]);
}

/** Deletes the hunk checks and line coverage of the PR's diff at `headSha`. */
export function clearHunkChecks(prId: number, headSha: string): void {
  db.run("DELETE FROM hunk_checks WHERE pr_id = ? AND head_sha = ?", [prId, headSha]);
  db.run("DELETE FROM line_coverage WHERE pr_id = ? AND head_sha = ?", [prId, headSha]);
}

export function recordCoverage(prId: number, headSha: string, path: string, coverage: FileCoverage): void {
  db.run("INSERT OR REPLACE INTO line_coverage (pr_id, head_sha, path, coverage) VALUES (?, ?, ?, ?)", [
    prId,
    headSha,
    path,
    JSON.stringify(coverage),
  ]);
}

/** The line coverage of the PR's changed files at `headSha`, keyed by path. */
export function listCoverage(prId: number, headSha: string): Record<string, FileCoverage> {
  const rows = db
    .query<{ path: string; coverage: string }, [number, string]>(
      "SELECT path, coverage FROM line_coverage WHERE pr_id = ? AND head_sha = ?",
    )
    .all(prId, headSha);
  return Object.fromEntries(rows.map((r) => [r.path, JSON.parse(r.coverage) as FileCoverage]));
}

export function recordHunkCheck(prId: number, headSha: string, check: HunkCheck): void {
  db.run(
    `INSERT OR REPLACE INTO hunk_checks (pr_id, head_sha, path, hunk, outcome, tests, output, covered_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      prId,
      headSha,
      check.path,
      check.hunk,
      check.outcome,
      JSON.stringify(check.tests),
      check.output,
      check.coveredBy && JSON.stringify(check.coveredBy),
    ],
  );
}

// review_comments.line is NOT NULL, and SQLite changes that only by rebuilding the table.
const WHOLE_FILE = 0;

type CommentRow = {
  id: number;
  pr_id: number;
  path: string;
  side: Side;
  line: number;
  start_side: Side | null;
  start_line: number | null;
  base_sha: string | null;
  commit_sha: string;
  body: string;
  run_id: number | null;
  github_thread_id: string | null;
  created_at: string;
} & Partial<Omit<ReplyRow, "comment_id">>;

function toComment(row: CommentRow): ReviewComment {
  return {
    id: row.id,
    prId: row.pr_id,
    path: row.path,
    side: row.side,
    line: row.line === WHOLE_FILE ? null : row.line,
    startSide: row.start_side,
    startLine: row.start_line,
    baseSha: row.base_sha,
    commitSha: row.commit_sha,
    body: row.body,
    runId: row.run_id,
    githubThreadId: row.github_thread_id,
    createdAt: row.created_at,
    reply: row.action
      ? toReply({ comment_id: row.id, action: row.action, reason: row.reason!, commits: row.commits!, github_reply_url: row.github_reply_url ?? null })
      : null,
  };
}

const COMMENTS_WITH_REPLY = `
  SELECT review_comments.*, comment_runs.action, comment_runs.reason, comment_runs.commits, comment_runs.github_reply_url
  FROM review_comments
  LEFT JOIN comment_runs ON comment_runs.comment_id = review_comments.id AND comment_runs.run_id = review_comments.run_id
`;

export function listComments(prId: number): ReviewComment[] {
  return db
    .query<CommentRow, [number]>(`${COMMENTS_WITH_REPLY} WHERE review_comments.pr_id = ? ORDER BY review_comments.id`)
    .all(prId)
    .map(toComment);
}

/** Saves a comment on the PR's diff at its head, or on the diff `range` when given. */
export function insertComment(
  pr: PullRequest,
  comment: NewReviewComment,
  range?: { baseSha: string | null; commitSha: string },
): ReviewComment {
  const row = db
    .query<CommentRow, Params>(`
      INSERT INTO review_comments (pr_id, path, side, line, start_side, start_line, base_sha, commit_sha, body, github_thread_id)
      VALUES ($prId, $path, $side, $line, $startSide, $startLine, $baseSha, $commitSha, $body, $githubThreadId)
      RETURNING *
    `)
    .get({
      prId: pr.id,
      baseSha: range?.baseSha ?? null,
      commitSha: range?.commitSha ?? pr.headSha,
      path: comment.path,
      side: comment.side,
      line: comment.line ?? WHOLE_FILE,
      startSide: comment.startSide,
      startLine: comment.startLine,
      body: comment.body,
      githubThreadId: comment.githubThreadId ?? null,
    });
  return toComment(row!);
}

/** Deletes a comment that no agent run has picked up yet. */
export function deleteComment(id: number): boolean {
  return db.run("DELETE FROM review_comments WHERE id = ? AND run_id IS NULL", [id]).changes > 0;
}

/** Replaces the body of unsent comment `id` and returns the comment; null when no unsent comment has that id. */
export function editComment(id: number, body: string): ReviewComment | null {
  const changed = db.run("UPDATE review_comments SET body = ? WHERE id = ? AND run_id IS NULL", [body, id]).changes > 0;
  return changed ? getComment(id) : null;
}

export function listViewed(prId: number): ViewedChange[] {
  return db
    .query<ViewedChange, [number]>(
      "SELECT path, digest, run_id AS runId FROM viewed_files WHERE pr_id = ? ORDER BY path, digest",
    )
    .all(prId);
}

/** Marks or unmarks one change viewed; `runId` names the round it was viewed in, null for the PR's diff. */
export function setViewed(prId: number, { path, digest }: ViewedFile, viewed: boolean, runId: number | null = null): void {
  if (viewed) {
    db.run("INSERT OR IGNORE INTO viewed_files (pr_id, path, digest, run_id) VALUES (?, ?, ?, ?)", [
      prId,
      path,
      digest,
      runId,
    ]);
  } else {
    db.run("DELETE FROM viewed_files WHERE pr_id = ? AND path = ? AND digest = ?", [prId, path, digest]);
  }
}

export function listSkipped(prId: number): SkippedFile[] {
  return db
    .query<SkippedFile, [number]>(
      "SELECT path, digest, reason FROM file_triage WHERE pr_id = ? AND reason IS NOT NULL ORDER BY path",
    )
    .all(prId);
}

/** Returns the digests of `digests` the triage agent has given a verdict on. */
export function triagedDigests(prId: number, digests: string[]): Set<string> {
  const rows = db
    .query<{ digest: string }, [number, string]>(
      "SELECT digest FROM file_triage WHERE pr_id = ? AND digest IN (SELECT value FROM json_each(?))",
    )
    .all(prId, JSON.stringify(digests));
  return new Set(rows.map((r) => r.digest));
}

/** Saves a verdict per change shown to the triage agent and marks viewed each change it skipped. */
export const recordTriage = db.transaction(
  (prId: number, verdicts: (ViewedFile & { reason: string | null })[]): void => {
    for (const v of verdicts) {
      db.run("INSERT OR REPLACE INTO file_triage (pr_id, digest, path, reason) VALUES (?, ?, ?, ?)", [
        prId,
        v.digest,
        v.path,
        v.reason,
      ]);
      if (v.reason !== null) setViewed(prId, v, true);
    }
  },
);

/** Replaces the PR's grouping with `grouping`. */
export function saveGrouping(prId: number, grouping: Grouping): void {
  db.run(
    "INSERT OR REPLACE INTO file_groupings (pr_id, summary, groups, digests, created_at) VALUES (?, ?, ?, ?, ?)",
    [prId, grouping.summary, JSON.stringify(grouping.groups), JSON.stringify(grouping.digests), grouping.createdAt],
  );
}

export function getGrouping(prId: number): Grouping | null {
  const row = db
    .query<{ summary: string; groups: string; digests: string; created_at: string }, [number]>(
      "SELECT summary, groups, digests, created_at FROM file_groupings WHERE pr_id = ?",
    )
    .get(prId);
  return row && {
    summary: row.summary,
    groups: JSON.parse(row.groups) as FileGroup[],
    digests: JSON.parse(row.digests) as Record<string, string>,
    createdAt: row.created_at,
  };
}

type RunRow = {
  id: number;
  pr_id: number;
  status: RunStatus;
  outcome: RunOutcome | null;
  worktree_path: string;
  start_sha: string | null;
  end_sha: string | null;
  result: string | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
  approval_id: number | null;
};

function toRun(row: RunRow): AgentRun {
  return {
    id: row.id,
    prId: row.pr_id,
    status: row.status,
    outcome: row.outcome,
    worktreePath: row.worktree_path,
    startSha: row.start_sha,
    endSha: row.end_sha,
    result: row.result,
    error: row.error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export function listRuns(prId: number): AgentRun[] {
  return db
    .query<RunRow, [number]>("SELECT * FROM agent_runs WHERE pr_id = ? ORDER BY id DESC")
    .all(prId)
    .map(toRun);
}

/** The error of a run the reviewer stopped. */
export const STOPPED = "You stopped the round";
export const STOPPED_SLICE = "You stopped the slice";

/** The rounds that wait for the reviewer (see `WaitingRound`), the longest waiting first. With `scope`, only its workspace's. */
type Scope = { workspace: Workspace; login: string };

/** The SQL that keeps the PRs `p` of `scope`'s workspace, with its parameters; nothing without a scope. */
function inScope(scope?: Scope): { sql: string; params: Params } {
  if (!scope) return { sql: "", params: {} };
  return { sql: `AND p.owner ${scope.workspace === "personal" ? "=" : "<>"} $login COLLATE NOCASE`, params: { login: scope.login } };
}

/** For each open, active PR of `scope` that holds comments not sent yet: how many, and when the last was added. */
export function listUnsentComments(scope?: Scope): UnsentComments[] {
  const owner = inScope(scope);
  const prColumns = PR_COLUMNS.split(", ").map((c) => `p.${c}`).join(", ");
  return db
    .query<PullRequestRow & { count: number; last_at: string }, Params>(`
      SELECT ${prColumns}, count(*) AS count, max(c.created_at) AS last_at
      FROM review_comments c JOIN pull_requests p ON p.id = c.pr_id
      WHERE c.run_id IS NULL AND p.state = 'OPEN' AND p.archived_at IS NULL ${owner.sql}
      GROUP BY p.id
      ORDER BY last_at
    `)
    .all(owner.params)
    .map((row) => ({ pr: toPullRequest(row), count: row.count, lastAt: row.last_at }));
}

/**
 * For each open, active PR of `scope`: its latest discussion when it holds a reply newer than the reviewer last saw.
 * A reply still being written counts too; the caller knows which are.
 */
export function listUnseenDiscussions(scope?: Scope): UnseenDiscussion[] {
  const owner = inScope(scope);
  const prColumns = PR_COLUMNS.split(", ").map((c) => `p.${c}`).join(", ");
  return db
    .query<PullRequestRow & { discussion_id: number; replied_at: string }, Params>(`
      SELECT ${prColumns}, d.id AS discussion_id, e.at AS replied_at
      FROM discussions d
      JOIN pull_requests p ON p.id = d.pr_id
      JOIN discussion_events e ON e.discussion_id = d.id
        AND e.seq = (SELECT max(seq) FROM discussion_events WHERE discussion_id = d.id)
      WHERE d.id IN (SELECT max(id) FROM discussions GROUP BY pr_id)
        AND e.kind <> 'user' AND e.at > coalesce(d.seen_at, '')
        AND p.state = 'OPEN' AND p.archived_at IS NULL ${owner.sql}
      ORDER BY e.at
    `)
    .all(owner.params)
    .map((row) => ({ pr: toPullRequest(row), discussionId: row.discussion_id, repliedAt: row.replied_at }));
}

/** Records that the reviewer saw every reply of discussion `id` so far. */
export function markDiscussionSeen(id: number): void {
  db.run("UPDATE discussions SET seen_at = datetime('now') WHERE id = ?", [id]);
}

export function listWaitingRounds(scope?: Scope): WaitingRound[] {
  const owner = inScope(scope);
  const prColumns = PR_COLUMNS.split(", ").map((c) => `p.${c}`).join(", ");
  const rows = db
    .query<
      PullRequestRow & Pick<RunRow, "status" | "error"> & { run_id: number; has_commits: number; finished_at: string },
      Params
    >(`
      SELECT ${prColumns}, r.id AS run_id, r.status, r.error, r.finished_at,
        r.end_sha IS NOT NULL AND r.end_sha <> r.start_sha AS has_commits
      FROM agent_runs r JOIN pull_requests p ON p.id = r.pr_id
      WHERE r.id IN (SELECT max(id) FROM agent_runs GROUP BY pr_id)
        AND r.status <> 'running' AND r.outcome IS NULL
        AND (r.end_sha <> r.start_sha OR (r.status = 'failed' AND coalesce(r.error, '') <> $stopped))
        AND p.state = 'OPEN' AND p.archived_at IS NULL ${owner.sql}
      ORDER BY r.finished_at, r.id
    `)
    .all({ stopped: STOPPED, ...owner.params });
  return rows.map((row) => ({
    pr: toPullRequest(row),
    runId: row.run_id,
    status: row.status as WaitingRound["status"],
    hasCommits: row.has_commits === 1,
    error: row.error,
    finishedAt: row.finished_at,
  }));
}

export function getRun(id: number): AgentRun | null {
  const row = db.query<RunRow, [number]>("SELECT * FROM agent_runs WHERE id = ?").get(id);
  return row ? toRun(row) : null;
}

export function getRunDetail(id: number): Omit<AgentRunDetail, "commits"> | null {
  const row = db.query<RunRow, [number]>("SELECT * FROM agent_runs WHERE id = ?").get(id);
  if (!row) return null;
  const events = db
    .query<RunEvent, [number]>("SELECT seq, kind, text, at FROM agent_run_events WHERE run_id = ? ORDER BY seq")
    .all(id);
  const approval = row.approval_id === null ? null : getApproval(row.approval_id);
  return { ...toRun(row), events, replies: listReplies(id), approval };
}

/** Links run `id` to the approval request that stopped it. */
export function setRunApproval(id: number, approvalId: number): void {
  db.run("UPDATE agent_runs SET approval_id = ? WHERE id = ?", [approvalId, id]);
}

type ApprovalRow = {
  id: number;
  pr_id: number;
  kind: ApprovalKind;
  digest: string;
  details: string;
  status: ApprovalStatus;
  requested_at: string;
  decided_at: string | null;
};

function toApproval(row: ApprovalRow): Approval {
  return {
    id: row.id,
    prId: row.pr_id,
    kind: row.kind,
    digest: row.digest,
    details: JSON.parse(row.details),
    status: row.status,
    requestedAt: row.requested_at,
    decidedAt: row.decided_at,
  } as Approval;
}

export function getApproval(id: number): Approval | null {
  const row = db.query<ApprovalRow, [number]>("SELECT * FROM approvals WHERE id = ?").get(id);
  return row ? toApproval(row) : null;
}

/**
 * Returns the PR's approval of `kind` for `digest`. Unless it is approved, records it as pending with `details`,
 * which asks again after a decline.
 */
export function requestApproval<K extends ApprovalKind>(
  prId: number,
  kind: K,
  digest: string,
  details: ApprovalDetails[K],
): Approval {
  const row = db
    .query<ApprovalRow, Params>(`
      INSERT INTO approvals (pr_id, kind, digest, details, status) VALUES ($prId, $kind, $digest, $details, 'pending')
      ON CONFLICT (pr_id, kind, digest) DO UPDATE SET
        details = CASE WHEN status = 'approved' THEN details ELSE excluded.details END,
        requested_at = CASE WHEN status = 'approved' THEN requested_at ELSE datetime('now') END,
        decided_at = CASE WHEN status = 'approved' THEN decided_at END,
        status = CASE WHEN status = 'approved' THEN status ELSE 'pending' END
      RETURNING *
    `)
    .get({ prId, kind, digest, details: JSON.stringify(details) });
  return toApproval(row!);
}

/** The digest of the PR's approval of `kind` that the reviewer gave last; null before the first. */
export function lastApprovedDigest(prId: number, kind: ApprovalKind): string | null {
  const row = db
    .query<{ digest: string }, [number, string]>(
      "SELECT digest FROM approvals WHERE pr_id = ? AND kind = ? AND status = 'approved' ORDER BY decided_at DESC, id DESC LIMIT 1",
    )
    .get(prId, kind);
  return row?.digest ?? null;
}

/** Trusts GitHub login `login` as the author of PRs in `owner/repo`; case is ignored. */
export function trustAuthor(owner: string, repo: string, login: string): void {
  db.run("INSERT INTO trusted_authors (owner, repo, login) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", [owner, repo, login]);
}

/** Returns whether the reviewer trusts GitHub login `login` as the author of PRs in `owner/repo`; case is ignored. */
export function isTrustedAuthor(owner: string, repo: string, login: string): boolean {
  return (
    db
      .query<{ n: number }, [string, string, string]>(
        "SELECT 1 AS n FROM trusted_authors WHERE owner = ? AND repo = ? AND login = ?",
      )
      .get(owner, repo, login) !== null
  );
}

/** Approves or declines a pending request; null when no request with `id` is pending. */
export function decideApproval(id: number, status: Exclude<ApprovalStatus, "pending">): Approval | null {
  const row = db
    .query<ApprovalRow, [string, number]>(
      "UPDATE approvals SET status = ?, decided_at = datetime('now') WHERE id = ? AND status = 'pending' RETURNING *",
    )
    .get(status, id);
  return row ? toApproval(row) : null;
}

type ReplyRow = { comment_id: number; action: ReplyAction; reason: string; commits: string; github_reply_url: string | null };

const toReply = (r: ReplyRow): CommentReply => ({
  commentId: r.comment_id,
  action: r.action,
  reason: r.reason,
  commits: JSON.parse(r.commits),
  githubReplyUrl: r.github_reply_url,
});

const REPLY_COLUMNS = "comment_id, action, reason, commits, github_reply_url";

export function listReplies(runId: number): CommentReply[] {
  return db
    .query<ReplyRow, [number]>(
      `SELECT ${REPLY_COLUMNS} FROM comment_runs WHERE run_id = ? AND action IS NOT NULL ORDER BY comment_id`,
    )
    .all(runId)
    .map(toReply);
}

export function getReply(runId: number, commentId: number): CommentReply | null {
  const row = db
    .query<ReplyRow, [number, number]>(
      `SELECT ${REPLY_COLUMNS} FROM comment_runs WHERE run_id = ? AND comment_id = ? AND action IS NOT NULL`,
    )
    .get(runId, commentId);
  return row ? toReply(row) : null;
}

export function recordGitHubReply(runId: number, commentId: number, url: string): void {
  db.run("UPDATE comment_runs SET github_reply_url = ? WHERE run_id = ? AND comment_id = ?", [url, runId, commentId]);
}

export function getComment(id: number): ReviewComment | null {
  const row = db.query<CommentRow, [number]>(`${COMMENTS_WITH_REPLY} WHERE review_comments.id = ?`).get(id);
  return row ? toComment(row) : null;
}

export function recordReplies(runId: number, replies: AgentReport[]): void {
  const update = db.query<unknown, Params>(
    "UPDATE comment_runs SET action = $action, reason = $reason, commits = $commits WHERE comment_id = $commentId AND run_id = $runId",
  );
  db.transaction(() => {
    for (const r of replies) {
      update.run({ runId, commentId: r.commentId, action: r.action, reason: r.reason, commits: JSON.stringify(r.commits) });
    }
  })();
}

/**
 * Creates a running run and assigns it every comment on the PR that no run has picked up.
 * Returns null when the PR already has a running run or has no unsent comments.
 */
export const startRun = db.transaction(
  (prId: number, worktreePath: string): { run: AgentRun; comments: ReviewComment[] } | null => {
    const running = db.query("SELECT 1 FROM agent_runs WHERE pr_id = ? AND status = 'running'").get(prId);
    if (running) return null;
    const pending = db
      .query<{ n: number }, [number]>("SELECT count(*) AS n FROM review_comments WHERE pr_id = ? AND run_id IS NULL")
      .get(prId)!;
    if (pending.n === 0) return null;

    const row = db
      .query<RunRow, [number, string]>(
        "INSERT INTO agent_runs (pr_id, status, worktree_path) VALUES (?, 'running', ?) RETURNING *",
      )
      .get(prId, worktreePath)!;
    const comments = db
      .query<CommentRow, [number, number]>(
        "UPDATE review_comments SET run_id = ? WHERE pr_id = ? AND run_id IS NULL RETURNING *",
      )
      .all(row.id, prId)
      .map(toComment);
    db.run("INSERT INTO comment_runs (comment_id, run_id) SELECT id, run_id FROM review_comments WHERE run_id = ?", [
      row.id,
    ]);
    return { run: toRun(row), comments };
  },
);

/** Returns the ids of every run that comment `commentId` was sent to, oldest first, released runs included. */
export function listCommentRuns(commentId: number): number[] {
  return db
    .query<{ run_id: number }, [number]>("SELECT run_id FROM comment_runs WHERE comment_id = ? ORDER BY run_id")
    .all(commentId)
    .map((r) => r.run_id);
}

/** Returns a run's comments to the unsent pool so the next run picks them up again. */
export function releaseComments(runId: number): void {
  db.run("UPDATE review_comments SET run_id = NULL WHERE run_id = ?", [runId]);
}

export function setRunStartSha(id: number, sha: string): void {
  db.run("UPDATE agent_runs SET start_sha = ? WHERE id = ?", [sha, id]);
}

export function appendRunEvent(runId: number, kind: RunEvent["kind"], text: string): void {
  db.run(
    `INSERT INTO agent_run_events (run_id, seq, kind, text, at)
     VALUES (?, (SELECT coalesce(max(seq), 0) + 1 FROM agent_run_events WHERE run_id = ?), ?, ?, datetime('now'))`,
    [runId, runId, kind, text],
  );
}

export function finishRun(
  id: number,
  outcome: { status: Exclude<RunStatus, "running">; endSha: string | null; result: string | null; error: string | null },
): void {
  db.run(
    `UPDATE agent_runs SET status = ?, end_sha = ?, result = ?, error = ?, finished_at = datetime('now') WHERE id = ?`,
    [outcome.status, outcome.endSha, outcome.result, outcome.error, id],
  );
}

/** Marks run `id` pushed, with every earlier run of its PR whose commits were still unreviewed. */
export function markPushed(id: number): void {
  db.query<unknown, Params>(
    `UPDATE agent_runs SET outcome = 'pushed'
     WHERE pr_id = (SELECT pr_id FROM agent_runs WHERE id = $id) AND id <= $id
       AND outcome IS NULL AND start_sha IS NOT NULL AND end_sha IS NOT NULL AND start_sha != end_sha`,
  ).run({ id });
}

/** Marks run `id` discarded and returns its comments to the unsent pool. */
export const markDiscarded = db.transaction((id: number): void => {
  releaseComments(id);
  db.run("UPDATE agent_runs SET outcome = 'discarded' WHERE id = ?", [id]);
});

type DiscussionRow = {
  id: number;
  pr_id: number;
  session_id: string;
  head_sha: string;
  started_at: string;
  approval_id: number | null;
};

/** A discussion with its session id and events; `running` is false, as only the runner knows otherwise. */
export type StoredDiscussion = Discussion & { sessionId: string };

function toDiscussion(row: DiscussionRow): StoredDiscussion {
  const events = db
    .query<DiscussionEvent, [number]>(
      "SELECT seq, kind, text, at FROM discussion_events WHERE discussion_id = ? ORDER BY seq",
    )
    .all(row.id);
  return {
    id: row.id,
    prId: row.pr_id,
    sessionId: row.session_id,
    headSha: row.head_sha,
    startedAt: row.started_at,
    running: false,
    events,
    approval: row.approval_id === null ? null : getApproval(row.approval_id),
    githubComments: db
      .query<GitHubLineComment, [number, string]>(
        "SELECT path, line, url FROM github_comments WHERE pr_id = ? AND commit_sha = ? ORDER BY rowid",
      )
      .all(row.pr_id, row.head_sha),
  };
}

export function insertGitHubComment(prId: number, commitSha: string, path: string, line: number, url: string): void {
  db.run("INSERT INTO github_comments (pr_id, commit_sha, path, line, url) VALUES (?, ?, ?, ?, ?)", [
    prId, commitSha, path, line, url,
  ]);
}

export function insertDiscussion(prId: number, sessionId: string, headSha: string): StoredDiscussion {
  const row = db
    .query<DiscussionRow, [number, string, string]>(
      "INSERT INTO discussions (pr_id, session_id, head_sha) VALUES (?, ?, ?) RETURNING *",
    )
    .get(prId, sessionId, headSha)!;
  return toDiscussion(row);
}

export function getDiscussion(id: number): StoredDiscussion | null {
  const row = db.query<DiscussionRow, [number]>("SELECT * FROM discussions WHERE id = ?").get(id);
  return row ? toDiscussion(row) : null;
}

/** The PR's last discussion, or null before its first. */
export function latestDiscussion(prId: number): StoredDiscussion | null {
  const row = db
    .query<DiscussionRow, [number]>("SELECT * FROM discussions WHERE pr_id = ? ORDER BY id DESC LIMIT 1")
    .get(prId);
  return row ? toDiscussion(row) : null;
}

/** Links discussion `id` to the approval request that stopped its last reply. */
export function setDiscussionApproval(id: number, approvalId: number): void {
  db.run("UPDATE discussions SET approval_id = ? WHERE id = ?", [approvalId, id]);
}

export function appendDiscussionEvent(discussionId: number, kind: DiscussionEvent["kind"], text: string): void {
  db.run(
    `INSERT INTO discussion_events (discussion_id, seq, kind, text)
     VALUES (?, (SELECT coalesce(max(seq), 0) + 1 FROM discussion_events WHERE discussion_id = ?), ?, ?)`,
    [discussionId, discussionId, kind, text],
  );
}

/**
 * `terminalBlock` is the Rex block the slice was last opened in; `readySha` is null unless its agent last left it ready;
 * `approvedMise` is the digest of the mise config the reviewer approved; `described` is the summary Kaizen last gave the
 * slice's pull request as its description.
 */
type StoredSlice = Slice & {
  sessionId: string;
  terminalBlock: string | null;
  readySha: string | null;
  approvedMise: string | null;
  described: string | null;
};

/** Returns `slice` without what only the server uses. */
export function publicSlice({ sessionId: _, terminalBlock: __, readySha: ___, approvedMise: ____, described: _____, ...slice }: StoredSlice): Slice {
  return slice;
}

const SLICE_COLUMNS = `id, owner, repo, number, name, base_ref AS baseRef, branch, session_id AS sessionId, status,
  start_sha AS startSha, end_sha AS endSha, title, summary, error, pr_id AS prId, started_at AS startedAt,
  updated_at AS updatedAt, terminal_block AS terminalBlock, ready_sha AS readySha,
  approved_mise AS approvedMise, described`;

/** Records a new running slice, or returns null while the repo has one that is not opened or discarded. */
export const insertSlice = db.transaction(
  (slice: Pick<StoredSlice, "owner" | "repo" | "number" | "name" | "baseRef" | "branch" | "sessionId">): StoredSlice | null => {
    if (listSlices(slice.owner, slice.repo).some((s) => s.status !== "opened")) return null;
    const { id } = db
      .query<{ id: number }, string[]>(
        `INSERT INTO slices (owner, repo, number, name, base_ref, branch, session_id, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running') RETURNING id`,
      )
      .get(slice.owner, slice.repo, String(slice.number), slice.name, slice.baseRef, slice.branch, slice.sessionId)!;
    return getSlice(id);
  },
);

export function getSlice(id: number): StoredSlice | null {
  return db.query<StoredSlice, [number]>(`SELECT ${SLICE_COLUMNS} FROM slices WHERE id = ?`).get(id);
}

/** Returns the slice opened as pull request `prId`, null when there is none. */
export function getSliceOfPullRequest(prId: number): Pick<Slice, "id" | "number"> | null {
  return db.query<Pick<Slice, "id" | "number">, [number]>("SELECT id, number FROM slices WHERE pr_id = ? ORDER BY id DESC").get(prId);
}

/** Lists the repo's slices that were not discarded, oldest first. */
export function listSlices(owner: string, repo: string): StoredSlice[] {
  return db
    .query<StoredSlice, [string, string]>(
      `SELECT ${SLICE_COLUMNS} FROM slices WHERE owner = ? AND repo = ? AND status <> 'discarded' ORDER BY id`,
    )
    .all(owner, repo);
}

/** Lists the slices of `scope` that wait for the reviewer: a question, work to review, or a failure they did not cause. */
export function listWaitingSlices({ workspace, login }: Scope): Slice[] {
  const slices = db
    .query<StoredSlice, [string]>(
      `SELECT ${SLICE_COLUMNS} FROM slices
       WHERE status IN ('asking', 'ready', 'failed', 'terminal') AND coalesce(error, '') <> ? ORDER BY updated_at, id`,
    )
    .all(STOPPED_SLICE);
  const personal = (s: Slice) => s.owner.toLowerCase() === login.toLowerCase();
  return slices.filter((s) => personal(s) === (workspace === "personal")).map(publicSlice);
}

/** Sets the given fields of slice `id`; the others keep their value. */
export function updateSlice(
  id: number,
  change: Partial<Pick<Slice, "startSha" | "endSha" | "title" | "summary" | "error" | "prId">> &
    Partial<Pick<StoredSlice, "sessionId" | "readySha" | "approvedMise" | "described">> & { status?: SliceStatus; terminalBlock?: string },
): void {
  const next = { ...getSlice(id)!, ...change };
  db.run(
    `UPDATE slices SET session_id = ?, status = ?, start_sha = ?, end_sha = ?, title = ?, summary = ?, error = ?, pr_id = ?,
       terminal_block = ?, ready_sha = ?, approved_mise = ?, described = ?, updated_at = datetime('now') WHERE id = ?`,
    [next.sessionId, next.status, next.startSha, next.endSha, next.title, next.summary, next.error, next.prId, next.terminalBlock, next.readySha,
      next.approvedMise, next.described, id],
  );
}

export function appendSliceEvent(id: number, kind: SliceEvent["kind"], text: string): void {
  db.run(
    `INSERT INTO slice_events (slice_id, seq, kind, text)
     VALUES (?, (SELECT coalesce(max(seq), 0) + 1 FROM slice_events WHERE slice_id = ?), ?, ?)`,
    [id, id, kind, text],
  );
}

export function listSliceEvents(id: number): SliceEvent[] {
  return db
    .query<SliceEvent, [number]>("SELECT seq, kind, text, at FROM slice_events WHERE slice_id = ? ORDER BY seq")
    .all(id);
}

/** `terminalBlock` is the Rex block the draft was last opened in, null before the first. */
export type StoredPlanDraft = PlanDraft & { sessionId: string; terminalBlock: string | null };

const PLAN_DRAFT_COLUMNS = `id, owner, repo, base_ref AS baseRef, branch, goal, session_id AS sessionId, status,
  terminal_block AS terminalBlock, started_at AS startedAt, updated_at AS updatedAt`;

/** Records a new plan draft, or returns null while the repo has one that is not created or discarded. */
export const insertPlanDraft = db.transaction(
  (draft: Pick<StoredPlanDraft, "owner" | "repo" | "baseRef" | "branch" | "goal" | "sessionId">): StoredPlanDraft | null => {
    const same = (d: PlanDraft) => `${d.owner}/${d.repo}`.toLowerCase() === `${draft.owner}/${draft.repo}`.toLowerCase();
    if (listOpenPlanDrafts().some(same)) return null;
    const { id } = db
      .query<{ id: number }, string[]>(
        `INSERT INTO plan_drafts (owner, repo, base_ref, branch, goal, session_id, status)
         VALUES (?, ?, ?, ?, ?, ?, 'terminal') RETURNING id`,
      )
      .get(draft.owner, draft.repo, draft.baseRef, draft.branch, draft.goal, draft.sessionId)!;
    return getPlanDraft(id);
  },
);

export function getPlanDraft(id: number): StoredPlanDraft | null {
  return db.query<StoredPlanDraft, [number]>(`SELECT ${PLAN_DRAFT_COLUMNS} FROM plan_drafts WHERE id = ?`).get(id);
}

/** Lists the plan drafts of every repo that are not created or discarded, oldest first. */
export function listOpenPlanDrafts(): PlanDraft[] {
  return db
    .query<StoredPlanDraft, []>(`SELECT ${PLAN_DRAFT_COLUMNS} FROM plan_drafts WHERE status IN ('terminal', 'review') ORDER BY id`)
    .all()
    .map(({ sessionId: _, terminalBlock: __, ...draft }) => draft);
}

export function updatePlanDraft(id: number, change: { status: PlanDraftStatus; terminalBlock?: string }): void {
  const next = { ...getPlanDraft(id)!, ...change };
  db.run("UPDATE plan_drafts SET status = ?, terminal_block = ?, updated_at = datetime('now') WHERE id = ?", [
    next.status,
    next.terminalBlock,
    id,
  ]);
}
