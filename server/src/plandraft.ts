import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { agentEnv, AUTO_MODE, NO_PROJECT_CONFIG, openSession } from "./agent.ts";
import { loadAgentConfig, parsePlanConfig, setPlanConfig, type PlanConfig } from "./agentconfig.ts";
import { dataDir, getPlanDraft, getRepo, insertPlanDraft, updatePlanDraft, type StoredPlanDraft } from "./db.ts";
import { baseRefOf, fetchBase, git, uncommittedPaths, withoutGitHooks } from "./git.ts";
import { miseConfigChange } from "./mise.ts";
import { defaultBranch, nextSlice, parsePlan, planItems, readPlan } from "./plan.ts";
import { draftPrompt, planFiles, templates, UNFILLED } from "./plantemplate.ts";
import { rex, type Terminal } from "./terminal.ts";
import type { PlanDraft, PlanDraftDetail, Repo } from "./types.ts";

/** The plan draft cannot do what was asked in the state it is in. */
export class PlanDraftError extends Error {}

const busy = new Set<number>();

/** Returns the worktree the draft is written in. */
export function draftWorktree({ owner, repo, id }: Pick<PlanDraft, "owner" | "repo" | "id">): string {
  return resolve(dataDir, "plans", owner, repo, String(id));
}

/**
 * Creates `branch` from the repo's default branch with templates of a plan, its notes and its skill, and opens an agent
 * in a terminal there to write them with the reviewer. Throws `PlanDraftError` when the repo has an unfinished plan or
 * draft, the branch or its files exist, or no terminal can open.
 */
export async function startPlanDraft(repo: Repo, branch: string, goal: string, terminal: Terminal = rex): Promise<PlanDraft> {
  await requireTerminal(terminal);
  const { clonePath } = repo;
  const files = planFiles(branch);
  try {
    parsePlanConfig({ branch, path: files.plan, skill: files.name });
    await git(clonePath, ["check-ref-format", "--branch", branch]);
  } catch {
    throw new PlanDraftError(`${branch} is not a branch name Kaizen can use: take letters, digits, "-", "_", "." and "/"`);
  }
  await refuseUnfinishedPlan(repo);
  const baseRef = await defaultBranch(clonePath);
  if (!baseRef) throw new PlanDraftError(`${clonePath} does not record its default branch. Run \`git remote set-head origin -a\` there`);
  const base = await fetchBase(clonePath, baseRef);
  const local = await git(clonePath, ["branch", "--list", branch]);
  if (local.trim() || (await git(clonePath, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]))) {
    throw new PlanDraftError(`The branch ${branch} already exists`);
  }
  const paths = [files.plan, files.notes, files.skill];
  const existing = await git(clonePath, ["ls-tree", "--name-only", base, "--", ...paths]);
  if (existing.trim()) throw new PlanDraftError(`${baseRef} already has ${existing.trim().split("\n").join(", ")}`);

  const draft = insertPlanDraft({ owner: repo.owner, repo: repo.repo, baseRef, branch, goal, sessionId: crypto.randomUUID() });
  if (!draft) throw new PlanDraftError("Create or discard the repository's current plan draft first");
  return exclusive(draft.id, async () => {
    const cwd = draftWorktree(draft);
    let added = false;
    try {
      await git(clonePath, ["worktree", "prune"]);
      await git(clonePath, ["worktree", "add", "--no-track", "-b", branch, cwd, base]);
      added = true;
      const ignored = await git(cwd, ["check-ignore", "--", ...paths]).catch(() => "");
      if (ignored.trim()) throw new PlanDraftError(`.gitignore leaves out ${ignored.trim().split("\n").join(", ")}, so no commit can hold the plan`);
      for (const [path, text] of Object.entries(templates(branch))) {
        await mkdir(dirname(join(cwd, path)), { recursive: true });
        await writeFile(join(cwd, path), text);
      }
      return await openTerminal(draft, repo, terminal);
    } catch (e) {
      if (added) await removeWorktree(repo, draft, true);
      updatePlanDraft(draft.id, { status: "discarded" });
      throw e;
    }
  });
}

/** Shows the terminal draft `id` is open in, or opens its session in a new one. */
export async function continuePlanDraft(id: number, terminal: Terminal = rex): Promise<PlanDraft> {
  await requireTerminal(terminal);
  const { draft, repo } = requireOpen(id);
  return exclusive(id, async () => {
    if (draft.status === "terminal" && draft.terminalBlock && (await terminal.show(draft.terminalBlock))) return publicDraft(draft);
    return openTerminal(draft, repo, terminal);
  });
}

/** Closes the terminal of draft `id`, whose commits the reviewer then reviews in Kaizen. */
export async function handBackPlanDraft(id: number, terminal: Terminal = rex): Promise<PlanDraft> {
  const { draft } = requireOpen(id);
  if (draft.status !== "terminal") throw new PlanDraftError("The plan is not open in a terminal");
  return exclusive(id, async () => {
    if (draft.terminalBlock) await terminal.close(draft.terminalBlock);
    updatePlanDraft(id, { status: "review" });
    return publicDraft(getPlanDraft(id)!);
  });
}

/** Returns draft `id` with its plan as last committed; null when there is none. */
export async function showPlanDraft(id: number): Promise<PlanDraftDetail | null> {
  const draft = getPlanDraft(id);
  if (!draft) return null;
  const files = planFiles(draft.branch);
  const closed = { ...publicDraft(draft), sha: null, files: [], rows: [], problems: [], entry: null };
  const repo = getRepo(draft.owner, draft.repo);
  if (!repo || draft.status === "created" || draft.status === "discarded") return closed;

  const { clonePath } = repo;
  const sha = (await git(clonePath, ["rev-parse", `refs/heads/${draft.branch}`])).trim();
  const changed = (await git(clonePath, ["diff", "--name-only", "-z", "--no-renames", `${baseRefOf(draft.baseRef)}...${sha}`]))
    .split("\0")
    .filter(Boolean);
  const own = [files.plan, files.notes, files.skill];
  const show = (path: string) => git(clonePath, ["show", `${sha}:${path}`]).catch(() => null);
  const committed = (await Promise.all(own.map(async (path) => ({ path, text: await show(path) })))).filter(
    (file): file is { path: string; text: string } => file.text !== null,
  );
  const text = committed.find((file) => file.path === files.plan)?.text;
  const rows = text ? parsePlan(text) : [];
  const loose = await uncommittedPaths(draftWorktree(draft));
  const others = changed.filter((path) => !own.includes(path));

  const problems: string[] = [];
  const missing = own.filter((path) => !committed.some((file) => file.path === path));
  if (missing.length > 0) problems.push(`Not committed yet: ${missing.join(", ")}`);
  else if (loose.length > 0) problems.push(`Changes that no commit holds: ${loose.join(", ")}`);
  if (others.length > 0) problems.push(`The branch changes more than the plan: ${others.join(", ")}`);
  let entry: PlanConfig | null = null;
  if (text) {
    if (committed.some((file) => file.text.includes(UNFILLED))) problems.push(`A file still has a "${UNFILLED}" comment of the template`);
    const numbers = rows.flatMap((row) => row.number ?? []);
    if (new Set(numbers).size !== numbers.length) problems.push("Two slices have the same number");
    if (rows.some((row) => !row.name)) problems.push("A slice has no name");
    const { next, blocker } = nextSlice(planItems(rows, [], () => null));
    if (rows.length === 0) problems.push("The plan has no table with slices");
    else if (next === null) problems.push(blocker ?? "Every slice is already done");
    try {
      entry = parsePlanConfig({ branch: draft.branch, path: files.plan, skill: files.name, tests: guardingTests(text) });
    } catch (e) {
      problems.push(`The tests that guard the work do not fit agents.json: ${(e as Error).message}`);
    }
  }
  return { ...publicDraft(draft), sha, files: committed, rows, problems, entry };
}

/** The backticked paths on the plan's "Tests that guard the work:" line. */
function guardingTests(text: string): string[] {
  const line = text.match(/^Tests that guard the work:(.*)$/im)?.[1] ?? "";
  return [...line.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
}

/**
 * Pushes the branch of draft `id` at `sha`, the commit the reviewer saw, and names its plan in agents.json. The draft's
 * worktree goes. Throws `PlanDraftError` when the branch moved since or the plan has a problem.
 */
export async function createPlan(id: number, sha: string): Promise<PlanDraft> {
  const { draft, repo } = requireOpen(id);
  if (draft.status !== "review") throw new PlanDraftError("The plan is open in a terminal. Hand it back first");
  return exclusive(id, async () => {
    const detail = (await showPlanDraft(id))!;
    if (detail.sha !== sha) throw new PlanDraftError("The plan changed since you opened this page. Reload it, then review it again");
    if (detail.problems.length > 0 || !detail.entry) throw new PlanDraftError(detail.problems.join(". ") || "The plan has no entry");
    await refuseUnfinishedPlan(repo);
    await git(repo.clonePath, ["push", "origin", `${sha}:refs/heads/${draft.branch}`]);
    await setPlanConfig(draft.owner, draft.repo, detail.entry);
    updatePlanDraft(id, { status: "created" });
    await fetchBase(repo.clonePath, draft.branch);
    await removeWorktree(repo, draft, false);
    return publicDraft(getPlanDraft(id)!);
  });
}

/** Removes the worktree and the local branch of draft `id`, with its commits. */
export async function discardPlanDraft(id: number, terminal: Terminal = rex): Promise<void> {
  const { draft, repo } = requireOpen(id);
  return exclusive(id, async () => {
    if (draft.status === "terminal" && draft.terminalBlock) await terminal.close(draft.terminalBlock);
    await removeWorktree(repo, draft, true);
    updatePlanDraft(id, { status: "discarded" });
  });
}

async function refuseUnfinishedPlan(repo: Repo): Promise<void> {
  const { config } = await loadAgentConfig(repo.owner, repo.repo);
  if (!config.plan) return;
  const plan = await readPlan(repo, config.plan, true);
  if (plan.error) throw new PlanDraftError(`${plan.error}. Remove that plan from agents.json first`);
  if (plan.items.length === 0 || plan.items.some((item) => item.state !== "done")) {
    throw new PlanDraftError(`Finish the plan on ${config.plan.branch} first: a repository has one plan at a time`);
  }
}

async function openTerminal(draft: StoredPlanDraft, repo: Repo, terminal: Terminal): Promise<PlanDraft> {
  const cwd = draftWorktree(draft);
  const loaded = await loadAgentConfig(draft.owner, draft.repo);
  const base = (await git(repo.clonePath, ["merge-base", baseRefOf(draft.baseRef), `refs/heads/${draft.branch}`])).trim();
  if (await miseConfigChange(cwd, base)) throw new PlanDraftError("The draft changed the mise config, which runs commands. Undo that change first");
  const env = withoutGitHooks(await agentEnv(cwd, { env: loaded.config.env, sandbox: { ...loaded.config.sandbox, enabled: false } }));
  const session = await openSession(repo.clonePath, draft, loaded, undefined, { auto: true });
  // Only a draft that never had a terminal has no session to resume. The prompt goes first: tool lists take what follows.
  const start = draft.terminalBlock === null
    ? [draftPrompt(draft), "--session-id", draft.sessionId]
    : ["--resume", draft.sessionId];
  const terminalBlock = await terminal.open(`Plan ${planFiles(draft.branch).name}`, cwd, env, [
    "claude",
    ...start,
    ...NO_PROJECT_CONFIG,
    ...session.args,
    ...AUTO_MODE,
    ...(session.allowedTools.length === 0 ? [] : ["--allowedTools", ...session.allowedTools]),
  ]);
  updatePlanDraft(draft.id, { status: "terminal", terminalBlock });
  return publicDraft(getPlanDraft(draft.id)!);
}

async function requireTerminal(terminal: Terminal): Promise<void> {
  const problem = await terminal.problem();
  if (problem) throw new PlanDraftError(problem);
}

function requireOpen(id: number): { draft: StoredPlanDraft; repo: Repo } {
  const draft = getPlanDraft(id);
  if (!draft) throw new PlanDraftError("Plan draft not found");
  if (draft.status === "created" || draft.status === "discarded") throw new PlanDraftError(`The plan was already ${draft.status}`);
  return { draft, repo: getRepo(draft.owner, draft.repo)! };
}

async function exclusive<T>(id: number, action: () => Promise<T>): Promise<T> {
  if (busy.has(id)) throw new PlanDraftError("Kaizen is still working on this plan draft");
  busy.add(id);
  try {
    return await action();
  } finally {
    busy.delete(id);
  }
}

async function removeWorktree(repo: Repo, draft: StoredPlanDraft, withBranch: boolean): Promise<void> {
  const worktree = draftWorktree(draft);
  if (existsSync(worktree)) await git(repo.clonePath, ["worktree", "remove", "--force", worktree]);
  if (withBranch) await git(repo.clonePath, ["branch", "-D", draft.branch]).catch(() => {});
}

function publicDraft({ sessionId: _, terminalBlock: __, ...draft }: StoredPlanDraft): PlanDraft {
  return draft;
}
