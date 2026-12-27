import { existsSync } from "node:fs";
import { copyFile, lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { agentEnv, AUTO_MODE, NO_PROJECT_CONFIG, openSession, runClaude } from "./agent.ts";
import { loadAgentConfig, type AgentConfig, type PlanConfig } from "./agentconfig.ts";
import { checkoutOf, runSteps, TIMEOUT_MS, type ChecksTarget } from "./checks.ts";
import {
  appendSliceEvent,
  dataDir,
  getPullRequest,
  getRepo,
  getSlice,
  insertSlice,
  listSliceEvents,
  listSlices,
  publicSlice,
  STOPPED_SLICE,
  updateSlice,
  upsertPullRequest,
} from "./db.ts";
import { baseRefOf, fetchBase, git, headSha, seedIgnored, uncommittedPaths, withoutGitHooks } from "./git.ts";
import { createDraftPullRequest, describePullRequest, fetchPullRequestMeta } from "./github.ts";
import { committedMiseConfigChange, miseConfigChange, setsOnlyVersions } from "./mise.ts";
import { readPlan } from "./plan.ts";
import { canonicalUrl, parsePullRequestUrl } from "./prurl.ts";
import { rex, type Terminal } from "./terminal.ts";
import type { CheckStep, MiseChange, PackageChange, Plan, PullRequest, Repo, Slice, SliceDetail } from "./types.ts";

const ATTEMPTS = 3;
const FEEDBACK_LINES = 80;

/** The slice cannot do what was asked in the state it is in. */
export class SliceError extends Error {}

const stops = new Map<number, { stop: AbortController; settled: Promise<void> }>();
const closing = new Set<number>();

/** Returns the worktree the repo's current slice is worked on in. */
export function sliceWorktree({ owner, repo, number }: Pick<Slice, "owner" | "repo" | "number">): string {
  return resolve(dataDir, "slices", owner, repo, String(number));
}

function branchOf(plan: PlanConfig, number: number, name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `${plan.branch}-${String(number).padStart(2, "0")}-${slug}`;
}

/**
 * Starts an agent on slice `number` of the repo's plan, on a new branch from the plan's branch, and returns the slice
 * without waiting. Throws `SliceError` when the plan's next slice is another one or cannot start.
 */
export async function startSlice(repo: Repo, number: number, fetchMeta = fetchPullRequestMeta): Promise<Slice> {
  const { config } = await loadAgentConfig(repo.owner, repo.repo);
  if (!config.plan) throw new SliceError(`agents.json names no plan for ${repo.owner}/${repo.repo}`);
  const plan = await readPlan(repo, config.plan, true, fetchMeta);
  if (plan.error) throw new SliceError(plan.error);
  if (plan.next !== number) throw new SliceError(plan.blocker ?? `The next slice is ${plan.next}, not ${number}`);
  const { name } = plan.items.find((i) => i.number === number)!;
  const branch = branchOf(config.plan, number, name);
  if (await git(repo.clonePath, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`])) {
    throw new SliceError(`${branch} is already on GitHub. Delete it, or finish the slice there`);
  }
  await settleClosed(repo);
  const unpushed = Number(await git(repo.clonePath, ["rev-list", "--count", `refs/heads/${branch}`, "--not", "--remotes=origin"]).catch(() => 0));
  if (unpushed > 0) {
    throw new SliceError(
      `The local branch ${branch} has ${unpushed} ${unpushed === 1 ? "commit" : "commits"} that GitHub lacks. Rename or delete it in ${repo.clonePath} first`,
    );
  }
  const slice = insertSlice({
    owner: repo.owner,
    repo: repo.repo,
    number,
    name,
    baseRef: config.plan.branch,
    branch,
    sessionId: crypto.randomUUID(),
  });
  if (!slice) throw new SliceError("Finish or discard the repository's current slice first");
  run(slice, repo, startPrompt(slice, config, plan), false);
  return publicSlice(getSlice(slice.id)!);
}

/**
 * Ends the repo's slices whose pull request was merged or closed, as Kaizen last fetched it, before their last commits
 * were pushed. Those commits stay on the local branch; a slice with changes no commit holds stays open.
 */
export async function settleClosed(repo: Repo): Promise<void> {
  for (const slice of listSlices(repo.owner, repo.repo)) {
    const settled = slice.status === "ready" || slice.status === "asking" || slice.status === "failed";
    if (!settled || slice.prId === null || closing.has(slice.id)) continue;
    const pr = getPullRequest(slice.prId);
    if (!pr || pr.state === "OPEN") continue;
    closing.add(slice.id);
    try {
      if (!(await isClean(sliceWorktree(slice)))) continue;
      const kept = `The pull request was ${pr.state.toLowerCase()} before the slice's last commits were pushed. They are on the local branch ${slice.branch}`;
      await removeWorktree(repo, slice);
      updateSlice(slice.id, { status: "opened", error: slice.endSha === pr.headSha ? null : kept });
    } finally {
      closing.delete(slice.id);
    }
  }
}

/**
 * Sends `body` to the agent of slice `id` in the session it worked in, then checks its work again, and returns the
 * slice without waiting. Replies the agent never got, because its run stopped first, go along. Throws `SliceError` while
 * the agent works, or once the slice is discarded or its pull request is merged or closed.
 */
export function replyToSlice(id: number, body: string): Slice {
  const slice = requireOpen(id);
  refuseTerminal(slice);
  appendSliceEvent(id, "user", body);
  return resumeSlice(slice, unsentReplies(id).join("\n\n"));
}

function agentStarted(id: number): boolean {
  return listSliceEvents(id).some((e) => e.kind === "tool" || e.kind === "text");
}

/** Returns the reviewer's replies since the agent last worked, oldest first. */
function unsentReplies(id: number): string[] {
  const events = listSliceEvents(id);
  const last = events.findLastIndex((e) => e.kind === "tool" || e.kind === "text");
  return events.slice(last + 1).filter((e) => e.kind === "user").map((e) => e.text);
}

function resumeSlice(slice: StoredSlice, body: string): Slice {
  const { id } = slice;
  updateSlice(id, { status: "running", error: null });
  // A slice whose agent did nothing yet starts over with the reply in the prompt.
  const resume = agentStarted(id);
  const repo = getRepo(slice.owner, slice.repo)!;
  if (resume) {
    run(slice, repo, body, true);
  } else {
    const again = async () => {
      const { config } = await loadAgentConfig(slice.owner, slice.repo);
      if (!config.plan) throw new SliceError(`agents.json names no plan for ${slice.owner}/${slice.repo}`);
      const plan = await readPlan(repo, config.plan, false);
      return `${startPrompt(slice, config, plan)}\n\nThe reviewer adds:\n${body}`;
    };
    // Claude Code refuses to start a session under an id it has seen, even one stopped before its first message.
    updateSlice(id, { sessionId: crypto.randomUUID() });
    run(getSlice(id)!, repo, again, false);
  }
  return publicSlice(getSlice(id)!);
}

/**
 * Approves the mise config of slice `id` that `digest` names, and sends its agent what the missing approval held back.
 * Throws `SliceError` when the config is another one by now.
 */
export async function approveSliceMise(id: number, digest: string): Promise<Slice> {
  const slice = requireOpen(id);
  const mise = await miseChange(slice);
  if (mise?.digest !== digest) throw new SliceError("The mise config changed since you opened this page. Reload it, then review it again");
  updateSlice(id, { approvedMise: digest });
  const replies = unsentReplies(id);
  if (replies.length > 0) return resumeSlice(requireOpen(id), replies.join("\n\n"));
  if (slice.error === MISE_CHANGED) return resumeSlice(requireOpen(id), HAND_BACK);
  return publicSlice(getSlice(id)!);
}

/** Returns the mise config in the worktree of `slice`, or else as committed, when the reviewer must approve it first. */
async function miseChange(slice: StoredSlice): Promise<MiseChange | null> {
  const repo = getRepo(slice.owner, slice.repo);
  if (!repo || !slice.startSha || slice.status === "running") return null;
  const cwd = sliceWorktree(slice);
  const head = existsSync(cwd) ? await headSha(cwd) : slice.endSha;
  if (!head) return null;
  const base = await compareBase(repo, slice, head);
  const need = existsSync(cwd) ? await unapprovedMise(slice, cwd, base) : await committedMiseConfigChange(repo.clonePath, head, base);
  if (need?.kind !== "mise-config" || need.digest === slice.approvedMise) return null;
  if (!existsSync(cwd) && (await setsOnlyVersions(repo.clonePath, head, base))) return null;
  return { digest: need.digest, details: { ...need.details, baseRef: slice.baseRef } };
}

/** Returns what the reviewer must approve before mise runs in `cwd`, null when it is approved or sets only versions. */
async function unapprovedMise(slice: StoredSlice, cwd: string, base: string, signal?: AbortSignal) {
  const mise = await miseConfigChange(cwd, base, signal);
  if (!mise || mise.digest === slice.approvedMise) return null;
  // mise also reads files no commit holds, which `setsOnlyVersions` does not see.
  const committed = await committedMiseConfigChange(cwd, "HEAD", base, signal);
  return committed?.digest === mise.digest && (await setsOnlyVersions(cwd, "HEAD", base, signal)) ? null : mise;
}

/**
 * Returns the commit that what `slice` changed up to `sha` counts from: where it started, or the last commit of its base
 * branch that was merged into it since.
 */
export async function compareBase(repo: Repo, slice: Slice, sha: string): Promise<string> {
  const start = slice.startSha!;
  const merged = (await git(repo.clonePath, ["merge-base", sha, baseRefOf(slice.baseRef)]).catch(() => start)).trim();
  return git(repo.clonePath, ["merge-base", "--is-ancestor", start, merged]).then(() => merged, () => start);
}

const MISE_CHANGED = "The slice changed the mise config, which runs commands. Approve the change below to go on";

const HAND_BACK =
  "The reviewer worked with you in a terminal and now hands the slice back to Kaizen, which runs you as at the start: " +
  "without them there to answer. Commit what belongs to the slice, then report on the slice as a whole.";

/**
 * Opens the agent's session of slice `id` in a terminal in its worktree, after stopping the agent if it works, or
 * shows the terminal it is already open in. An agent it stopped goes on when the terminal does not open. Throws `SliceError` when the agent never started, or no terminal can open.
 */
export async function continueInTerminal(id: number, terminal: Terminal = rex): Promise<Slice> {
  const problem = await terminal.problem();
  if (problem) throw new SliceError(problem);
  const running = stops.get(id);
  if (running && !agentStarted(id)) throw new SliceError("The agent has not started on this slice yet. Wait until it has");
  running?.stop.abort();
  await running?.settled;
  const stopped = running !== undefined && getSlice(id)?.error === STOPPED_SLICE;
  try {
    return await openInTerminal(id, terminal);
  } catch (e) {
    if (stopped && getSlice(id)?.status === "failed") resumeSlice(getSlice(id)!, unsentReplies(id).join("\n\n") || INTERRUPTED);
    throw e;
  }
}

const INTERRUPTED = "Kaizen interrupted you. Go on with the slice from where you were.";

async function openInTerminal(id: number, terminal: Terminal): Promise<Slice> {
  const current = getSlice(id);
  if (current?.status === "terminal" && current.terminalBlock && (await terminal.show(current.terminalBlock))) return publicSlice(current);
  return closeSlice(id, async (_, repo) => {
    const slice = getSlice(id)!;
    if (!agentStarted(id)) throw new SliceError("The agent has not started on this slice yet. Reply to it instead");
    const { cwd, env, loaded } = await prepare(slice, repo, true, () => {}, new AbortController().signal);
    const session = await openSession(repo.clonePath, slice, loaded, undefined, { auto: true });
    const argv = [
      "claude",
      ...NO_PROJECT_CONFIG,
      ...session.args,
      "--resume", slice.sessionId,
      ...AUTO_MODE,
      ...allowed(session.allowedTools),
    ];
    const terminalBlock = await terminal.open(`Slice ${slice.number}: ${slice.name}`, cwd, env, argv);
    updateSlice(id, { status: "terminal", error: null, terminalBlock });
    if (slice.status !== "terminal") appendSliceEvent(id, "terminal", "You continued in a terminal");
    return publicSlice(getSlice(id)!);
  });
}

/**
 * Closes the terminal of slice `id` and resumes its agent, which reports on the slice; the checks then run again. A
 * slice that was ready and did not change is ready at once.
 */
export async function handBack(id: number, terminal: Terminal = rex): Promise<Slice> {
  const slice = getSlice(id);
  if (slice?.status !== "terminal") throw new SliceError("The slice is not open in a terminal");
  if (closing.has(id)) throw new SliceError("Kaizen is still opening, discarding or handing back the slice");
  closing.add(id);
  try {
    return await takeBack(slice, terminal);
  } finally {
    closing.delete(id);
  }
}

async function takeBack(slice: StoredSlice, terminal: Terminal): Promise<Slice> {
  const { id } = slice;
  updateSlice(id, { status: "running" });
  try {
    if (slice.terminalBlock) await terminal.close(slice.terminalBlock);
  } catch (e) {
    updateSlice(id, { status: "terminal" });
    throw e;
  }
  const cwd = sliceWorktree(slice);
  const head = await headSha(cwd).catch(() => null);
  const commits = head && slice.endSha ? Number(await git(cwd, ["rev-list", "--count", `${slice.endSha}..${head}`]).catch(() => 0)) : 0;
  const added = commits > 0 ? ` with ${commits} new ${commits === 1 ? "commit" : "commits"}` : "";
  appendSliceEvent(id, "terminal", `You handed the slice back${added}`);
  if (head !== null && head === slice.readySha && (await isClean(cwd))) {
    await settle(slice, getRepo(slice.owner, slice.repo)!, head);
    return publicSlice(getSlice(id)!);
  }
  run(slice, getRepo(slice.owner, slice.repo)!, HAND_BACK, true);
  return publicSlice(getSlice(id)!);
}

/** Marks the slice as ready at `sha`, or as opened when its pull request already has that commit. */
async function settle(slice: StoredSlice, repo: Repo, sha: string): Promise<void> {
  const pushed = slice.prId !== null && getPullRequest(slice.prId)?.headSha === sha;
  updateSlice(slice.id, { status: pushed ? "opened" : "ready", readySha: sha });
  if (pushed) await removeWorktree(repo, slice);
}

async function isClean(cwd: string): Promise<boolean> {
  const loose = await uncommittedPaths(cwd).catch(() => null);
  return loose?.length === 0;
}

/** Stops the agent or the checks of slice `id`; false when neither runs. */
export function stopSlice(id: number): boolean {
  const running = stops.get(id);
  running?.stop.abort();
  return running !== undefined;
}

/**
 * Returns slice `id` with its events, what it changed in the plan's tests and its pull request as Kaizen last fetched
 * it, or with `refresh` as GitHub has it now; null when there is no such slice.
 */
export async function showSlice(id: number, refresh = false, fetchMeta = fetchPullRequestMeta): Promise<SliceDetail | null> {
  const before = getSlice(id);
  if (!before) return null;
  const known = before.prId === null ? null : getPullRequest(before.prId);
  const pr = known && refresh ? upsertPullRequest(known.url, known, await fetchMeta(known)) : known;
  const repo = getRepo(before.owner, before.repo);
  if (repo && pr && pr.state !== "OPEN") await settleClosed(repo);
  const stored = getSlice(id)!;
  const slice = publicSlice(stored);
  return { ...slice, events: listSliceEvents(id), testsChanged: await testsChanged(slice), packages: await packagesChanged(slice), pr, mise: await miseChange(stored) };
}

async function testsChanged(slice: Slice): Promise<string[]> {
  if (!slice.startSha || !slice.endSha || slice.startSha === slice.endSha) return [];
  const { config } = await loadAgentConfig(slice.owner, slice.repo);
  const paths = config.plan?.tests ?? [];
  const repo = getRepo(slice.owner, slice.repo);
  if (paths.length === 0 || !repo) return [];
  const range = [await compareBase(repo, slice, slice.endSha), slice.endSha];
  const args = ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=a", ...range, "--"];
  const listed = await git(repo.clonePath, [...args, ...paths.map((p) => `:(literal)${p}`)]).catch(() => "");
  return listed.split("\0").filter(Boolean);
}

async function packagesChanged(slice: Slice): Promise<PackageChange[]> {
  if (!slice.startSha || !slice.endSha || slice.startSha === slice.endSha) return [];
  const { config } = await loadAgentConfig(slice.owner, slice.repo);
  const repo = getRepo(slice.owner, slice.repo);
  const manifest = config.checks?.lock?.manifest;
  if (!manifest || !repo) return [];
  const packagesAt = async (sha: string) => parsePackages(await git(repo.clonePath, ["show", `${sha}:${manifest}`]).catch(() => "{}"));
  const [from, to] = await Promise.all([packagesAt(await compareBase(repo, slice, slice.endSha)), packagesAt(slice.endSha)]);
  const names = [...new Set([...from.keys(), ...to.keys()])].sort();
  const changes = names.map((name) => ({ name, from: from.get(name) ?? null, to: to.get(name) ?? null }));
  return changes.filter((c) => c.from !== c.to);
}

/** Returns the version range of each direct dependency in a `package.json`; none when it is not valid. */
function parsePackages(text: string): Map<string, string> {
  try {
    const { dependencies, devDependencies, optionalDependencies } = JSON.parse(text);
    const ranges: Record<string, unknown> = { ...devDependencies, ...optionalDependencies, ...dependencies };
    return new Map(Object.entries(ranges).map(([name, range]) => [name, String(range)]));
  } catch {
    return new Map();
  }
}

/**
 * Pushes the branch of slice `id` and opens a draft pull request for it, which it adds to Kaizen; a slice that has one
 * gets its new commits pushed there. The slice's worktree goes. Throws `SliceError` when there is nothing to push or the
 * agent works.
 */
export function openSlicePullRequest(
  id: number,
  create = createDraftPullRequest,
  fetchMeta = fetchPullRequestMeta,
  describe = describePullRequest,
): Promise<PullRequest> {
  return closeSlice(id, async (slice, repo) => {
    refuseTerminal(slice);
    if (slice.status === "opened") throw new SliceError("The slice was already opened");
    const known = slice.prId === null ? null : getPullRequest(slice.prId);
    if (known) return pushToPullRequest(slice, repo, known, fetchMeta, describe);
    if (!slice.endSha || slice.endSha === slice.startSha) throw new SliceError("The slice has no commits");
    await git(repo.clonePath, ["push", "origin", `${slice.endSha}:refs/heads/${slice.branch}`]);
    const url = await create(repo, {
      base: slice.baseRef,
      head: slice.branch,
      title: slice.title ?? `Slice ${slice.number}: ${slice.name}`,
      body: slice.summary ?? "",
    });
    const ref = parsePullRequestUrl(url);
    if (!ref) throw new Error(`gh did not answer with a pull request URL: ${url}`);
    const meta = await fetchMeta(ref).catch((e: Error) => {
      throw new Error(`${url} is open, but Kaizen could not read it from GitHub. Try again to add it: ${e.message}`);
    });
    const pr = upsertPullRequest(canonicalUrl(ref), ref, meta);
    updateSlice(id, { status: "opened", prId: pr.id, error: null, described: slice.summary });
    await removeWorktree(repo, slice);
    return pr;
  });
}

async function pushToPullRequest(
  slice: StoredSlice,
  repo: Repo,
  known: PullRequest,
  fetchMeta: typeof fetchPullRequestMeta,
  describe: typeof describePullRequest,
): Promise<PullRequest> {
  const before = await fetchMeta(known);
  if (before.state !== "OPEN") {
    upsertPullRequest(known.url, known, before);
    throw new SliceError(`The slice's pull request is ${before.state.toLowerCase()}, so its new commits were not pushed`);
  }
  await git(repo.clonePath, ["push", "origin", `${slice.endSha}:refs/heads/${slice.branch}`]).catch((e: Error) => {
    if (!/rejected/.test(e.message)) throw e;
    throw new SliceError(
      `GitHub has commits of ${slice.branch} that the slice lacks. Continue in a terminal, merge origin/${slice.branch}, then hand back`,
    );
  });
  const text = (body: string | null) => (body ?? "").replaceAll("\r\n", "\n").trim();
  // A description the reviewer edited on GitHub stays.
  if (slice.status === "ready" && slice.summary && text(before.body) === text(slice.described)) {
    await describe(known, slice.title ?? before.title, slice.summary);
    updateSlice(slice.id, { described: slice.summary });
  }
  const pr = upsertPullRequest(known.url, known, await fetchMeta(known));
  updateSlice(slice.id, { status: "opened", error: null });
  await removeWorktree(repo, slice);
  return pr;
}

/**
 * Removes the worktree and the local branch of slice `id`, with its commits, so that the plan can start it again. Once
 * its pull request is merged or closed, the branch stays and the slice ends as opened. Throws `SliceError` before that.
 */
export function discardSlice(id: number, terminal: Terminal = rex): Promise<void> {
  return closeSlice(id, async (slice, repo) => {
    const pr = slice.prId === null ? null : getPullRequest(slice.prId);
    if (pr?.state === "OPEN") throw new SliceError("The slice has a pull request. Close that on GitHub instead");
    if (slice.status === "terminal" && slice.terminalBlock) await terminal.close(slice.terminalBlock);
    await removeWorktree(repo, slice);
    if (pr) return updateSlice(id, { status: "opened", error: null });
    await git(repo.clonePath, ["branch", "-D", slice.branch]).catch(() => {});
    updateSlice(id, { status: "discarded" });
  });
}

async function closeSlice<T>(id: number, close: (slice: StoredSlice, repo: Repo) => Promise<T>): Promise<T> {
  const slice = requireOpen(id);
  closing.add(id);
  try {
    return await close(slice, getRepo(slice.owner, slice.repo)!);
  } finally {
    closing.delete(id);
  }
}

function refuseTerminal(slice: Slice): void {
  if (slice.status === "terminal") throw new SliceError("The slice is open in a terminal. Hand it back first");
}

function requireOpen(id: number) {
  const slice = getSlice(id);
  if (!slice) throw new SliceError("Slice not found");
  if (slice.status === "discarded") throw new SliceError("The slice was already discarded");
  if (slice.status === "opened") {
    const state = slice.prId === null ? "gone" : getPullRequest(slice.prId)!.state.toLowerCase();
    if (state !== "open") throw new SliceError(`The slice's pull request is ${state}`);
  }
  if (slice.status === "running" || stops.has(id)) throw new SliceError("The agent is still working on the slice");
  if (closing.has(id)) throw new SliceError("Kaizen is still opening, discarding or handing back the slice");
  return slice;
}

async function removeWorktree(repo: Repo, slice: Slice): Promise<void> {
  const worktree = sliceWorktree(slice);
  if (existsSync(worktree)) await git(repo.clonePath, ["worktree", "remove", "--force", worktree]);
}

type StoredSlice = NonNullable<ReturnType<typeof getSlice>>;

function run(slice: StoredSlice, repo: Repo, prompt: string | (() => Promise<string>), resume: boolean): void {
  updateSlice(slice.id, { readySha: null });
  const stop = new AbortController();
  const settled = (async () => work(slice, repo, typeof prompt === "string" ? prompt : await prompt(), resume, stop.signal))()
    .catch(async (e: Error) => {
      const endSha = await headSha(sliceWorktree(slice)).catch(() => slice.endSha);
      updateSlice(slice.id, { status: "failed", endSha, error: stop.signal.aborted ? STOPPED_SLICE : e.message });
    })
    .finally(() => stops.delete(slice.id));
  stops.set(slice.id, { stop, settled });
}

type Prepared = {
  cwd: string;
  startSha: string;
  env: Record<string, string>;
  loaded: Awaited<ReturnType<typeof loadAgentConfig>>;
};

/** Readies the slice's worktree and the agent's environment, creating the worktree if needed; `onStep` gets each step. */
async function prepare(slice: StoredSlice, repo: Repo, resume: boolean, onStep: (label: string) => void, signal: AbortSignal): Promise<Prepared> {
  const cwd = sliceWorktree(slice);
  const loaded = await loadAgentConfig(slice.owner, slice.repo);
  const { config } = loaded;
  if (!existsSync(cwd)) {
    onStep(`Create ${slice.branch} from ${slice.baseRef}`);
    const base = resume ? slice.branch : await fetchBase(repo.clonePath, slice.baseRef, signal);
    await git(repo.clonePath, ["worktree", "prune"], signal);
    await git(repo.clonePath, ["worktree", "add", ...(resume ? [] : ["--no-track", "-B", slice.branch]), cwd, base], signal);
  }
  const startSha = slice.startSha ?? (await headSha(cwd));
  updateSlice(slice.id, { startSha });
  if (slice.prId !== null) {
    onStep(`Get the commits of ${slice.branch} on GitHub`);
    await fetchBase(repo.clonePath, slice.baseRef, signal);
    // Commits on both sides stay for the reviewer to merge; the push names them.
    await git(cwd, ["merge", "--ff-only", "-q", await fetchBase(repo.clonePath, slice.branch, signal)], signal).catch(() => {});
    signal.throwIfAborted();
  }
  const base = await compareBase(repo, { ...slice, startSha }, await headSha(cwd));
  if (await unapprovedMise(slice, cwd, base, signal)) throw new Error(MISE_CHANGED);
  onStep("Copy ignored dependencies from the clone");
  await seedIgnored(repo.clonePath, cwd, { envFile: config.seedEnvFile }, signal);
  onStep("Install tools with mise");
  const env = withoutGitHooks(await agentEnv(cwd, { env: config.env, sandbox: { ...config.sandbox, enabled: false } }, signal));
  return { cwd, startSha, env, loaded };
}

async function work(slice: StoredSlice, repo: Repo, firstPrompt: string, resume: boolean, signal: AbortSignal): Promise<void> {
  const { id } = slice;
  const setup = (label: string) => {
    appendSliceEvent(id, "setup", label);
    signal.throwIfAborted();
  };
  const { cwd, startSha, env, loaded } = await prepare(slice, repo, resume, setup, signal);
  const { config } = loaded;
  setup("Start the agent");

  let prompt = firstPrompt;
  let resumed = resume;
  for (let attempt = 1; ; attempt++) {
    const report = await runAgent(slice, cwd, repo, env, loaded, prompt, resumed, signal);
    const endSha = await headSha(cwd);
    updateSlice(id, { endSha, title: report.title, summary: report.summary });
    if (!report.done) {
      updateSlice(id, { status: "asking" });
      return;
    }
    const problem = await findProblem(slice, repo, config, startSha, endSha, cwd, signal);
    if (!problem) {
      await settle(slice, repo, getSlice(id)!.endSha!);
      return;
    }
    if (attempt === ATTEMPTS) {
      throw new Error(`${problem.title} after ${ATTEMPTS} attempts. Reply to the agent, or open the draft pull request as it is`);
    }
    prompt = problem.prompt;
    resumed = true;
  }
}

type Problem = { title: string; prompt: string };

/** Returns what the agent must fix before the slice is ready, null when its commits, with the lockfile updated, pass the repo's checks. */
async function findProblem(
  slice: Slice,
  repo: Repo,
  config: AgentConfig,
  startSha: string,
  endSha: string,
  cwd: string,
  signal: AbortSignal,
): Promise<Problem | null> {
  const loose = await uncommittedPaths(cwd);
  if (loose.length > 0) {
    const prompt = `These paths have changes that no commit holds:\n${loose.join("\n")}\nCommit what belongs to the slice and undo the rest.`;
    return { title: "Changes are still not committed", prompt };
  }
  if (startSha === endSha) {
    return { title: "The slice still has no commits", prompt: "You reported the slice as done, but made no commits. Do the work and commit it." };
  }
  if (!config.checks) return null;
  const base = await compareBase(repo, { ...slice, startSha }, endSha);
  await refuseRegistryChange(repo, config.checks.env, base, endSha);
  const limit = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const record = (step: CheckStep) => appendSliceEvent(slice.id, "check", JSON.stringify(step));
  const target = { ...repo, name: "slice", sha: endSha };
  const { lock } = config.checks;
  if (lock && (await changedPaths(repo, base, endSha, [lock.manifest, lock.lockfile])).length > 0) {
    const failed = await runSteps(target, { ...config.checks, steps: [lock.step] }, record, limit);
    if (failed) return checkProblem(failed);
    await commitLockfile(target, lock.lockfile, cwd);
    target.sha = await headSha(cwd);
    updateSlice(slice.id, { endSha: target.sha });
  }
  const failed = await runSteps(target, config.checks, record, limit);
  return failed && checkProblem(failed);
}

function checkProblem(failed: CheckStep): Problem {
  const output = failed.output!.split("\n").slice(-FEEDBACK_LINES).join("\n");
  return {
    title: `The ${failed.name} check still fails`,
    prompt: [
      `Kaizen ran the checks on your commits, and "${failed.name}" failed. The end of its output:`,
      "",
      output,
      "",
      "Find the cause, fix it and commit. Do not weaken, skip or delete a test or a rule to make the check pass: if the",
      "check itself is wrong, stop with `done` false and say why.",
    ].join("\n"),
  };
}

async function changedPaths(repo: Repo, from: string, to: string, paths: string[]): Promise<string[]> {
  const listed = await git(repo.clonePath, ["diff", "--name-only", "-z", "--no-renames", from, to, "--", ...paths.map((p) => `:(literal)${p}`)]);
  return listed.split("\0").filter(Boolean);
}

async function commitLockfile(target: ChecksTarget, lockfile: string, cwd: string): Promise<void> {
  const updated = await fileWithin(checkoutOf(target), lockfile);
  if (!updated) throw new Error(`${lockfile} is not a file after its update`);
  await copyFile(updated, (await fileWithin(cwd, lockfile)) ?? (await newFileWithin(cwd, lockfile)));
  if (await isClean(cwd)) return;
  await git(cwd, ["add", "--", `:(literal)${lockfile}`]);
  await git(cwd, ["commit", "-q", "-m", `chore: update ${basename(lockfile)}`]);
}

/** Returns the path of file `path` of `root`, null when there is none; throws when a symlink of the agent's leads elsewhere. */
async function fileWithin(root: string, path: string): Promise<string | null> {
  const file = join(await realpath(root), path);
  const found = await lstat(file).catch(() => null);
  if (!found) return null;
  if (!found.isFile() || (await realpath(file)) !== file) throw new Error(`${path} is a symlink or not a file`);
  return file;
}

async function newFileWithin(root: string, path: string): Promise<string> {
  const file = join(await realpath(root), path);
  if ((await realpath(dirname(file)).catch(() => null)) !== dirname(file)) throw new Error(`${path} is not in a folder of the repository`);
  return file;
}

const REGISTRY_CONFIG = /(?:^|\/)(?:\.npmrc|\.yarnrc(?:\.yml)?|pnpm-workspace\.yaml|\.pnpmfile\.c?js|bunfig\.toml|auth\.json)$/;

// The checks run on commits nobody reviewed yet, and such a file can send a step's token to another host.
async function refuseRegistryChange(repo: Repo, tokens: string[], startSha: string, endSha: string): Promise<void> {
  if (tokens.length === 0) return;
  const listed = await git(repo.clonePath, ["diff", "--name-only", "-z", "--no-renames", startSha, endSha]);
  const changed = listed.split("\0").filter((path) => REGISTRY_CONFIG.test(path));
  if (changed.length > 0) {
    throw new Error(
      `The checks did not run: the slice changed ${changed.join(", ")}, which can send ${tokens.join(", ")} to another ` +
        "host. Review that file, then open the draft pull request and run its checks",
    );
  }
}

type Report = { done: boolean; title: string; summary: string };

const REPORT_SCHEMA = {
  type: "object",
  properties: {
    done: { type: "boolean", description: "True when the slice is finished and committed; false when you need the reviewer" },
    title: { type: "string", description: "The pull request's title" },
    summary: {
      type: "string",
      description: "Markdown. When done: the pull request's description. When not: your questions, each with your recommendation",
    },
  },
  required: ["done", "title", "summary"],
  additionalProperties: false,
};

async function runAgent(
  slice: StoredSlice,
  cwd: string,
  repo: Repo,
  env: Record<string, string>,
  loaded: Awaited<ReturnType<typeof loadAgentConfig>>,
  prompt: string,
  resume: boolean,
  signal: AbortSignal,
): Promise<Report> {
  const session = await openSession(repo.clonePath, slice, loaded, signal, { auto: true });
  for (const problem of session.problems) appendSliceEvent(slice.id, "setup", problem);
  const outcome = await runClaude({
    cwd,
    env,
    args: [
      ...session.args,
      resume ? "--resume" : "--session-id", slice.sessionId,
      "--json-schema", JSON.stringify(REPORT_SCHEMA),
    ],
    permissionArgs: [...AUTO_MODE, "--permission-prompts", "none", ...allowed(session.allowedTools)],
    prompt: resume ? `${prompt}\n\n(${PERMISSIONS} This replaces what you were told before.)` : prompt,
    onEvent: (event) => appendSliceEvent(slice.id, event.kind, event.text),
    signal,
  }).finally(session.dispose);
  signal.throwIfAborted();
  if (!outcome.ok) throw new Error(outcome.error);
  const report = outcome.report as Partial<Report> | undefined;
  if (typeof report?.done !== "boolean" || typeof report.title !== "string" || typeof report.summary !== "string") {
    throw new Error("The agent ended without a report");
  }
  return { done: report.done, title: report.title.trim(), summary: report.summary.trim() };
}

function allowed(tools: string[]): string[] {
  return tools.length === 0 ? [] : ["--allowedTools", ...tools];
}

const PERMISSIONS =
  "You run in auto mode: you can run the project's commands and read the web. Nobody is there to answer a permission " +
  "prompt, so when a call you need is refused, stop with `done` false and say what you need.";

function startPrompt(slice: Slice, config: AgentConfig, plan: Plan): string {
  const { path, skill } = config.plan!;
  const merged = plan.items.filter((i) => i.state === "done" && i.status !== "done" && i.number !== null);
  return [
    `Do slice ${slice.number}, "${slice.name}", of the plan in ${path}.`,
    ...(skill ? [`Follow the \`${skill}\` skill, except where this message differs.`] : []),
    "",
    `The working directory is a worktree on ${slice.branch}, just created from ${slice.baseRef}: the branch is ready, so`,
    "create no other branch or worktree and merge nothing.",
    ...(merged.length > 0
      ? [`The pull requests of these slices are merged, so set them to done in the plan: ${merged.map((i) => i.number).join(", ")}.`]
      : []),
    "",
    PERMISSIONS,
    "Commit as you go, with a message that says what changed. Do not push or open a pull request: the reviewer does that",
    "in Kaizen.",
    ...(config.checks?.lock
      ? [`When ${config.checks.lock.manifest} changes, Kaizen updates and commits ${config.checks.lock.lockfile} before the checks, if you have not.`]
      : []),
    config.checks
      ? `When you report the slice as done, Kaizen runs these checks on your commits and sends you what fails: ${config.checks.steps.join(", ")}.`
      : "State in the summary which checks you ran.",
    "",
    "Stop with `done` false when a decision is the reviewer's to make, before you build on a guess. They answer here.",
    "When the slice is done, commit the plan's update with it, and write `title` and `summary` as the pull request's title",
    "and description, following the repository's pull request template if it has one. Leave Kaizen's checks and what you",
    "could not run out of the description: it is read after the checks.",
  ].join("\n");
}
