import { mkdir, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { allowedEnv } from "./agent.ts";
import type { ChecksConfig } from "./agentconfig.ts";
import { NeedsApprovalError, requireApproval } from "./approvals.ts";
import { authorChange } from "./author.ts";
import { clearCheckSteps, dataDir, getApproval, listCheckSteps, recordCheckStep } from "./db.ts";
import { exec } from "./exec.ts";
import { fetchBase, fetchHead, git } from "./git.ts";
import type { Approval, Checks, CheckStep, PullRequest, Repo } from "./types.ts";

export const TIMEOUT_MS = 30 * 60_000;
const OUTPUT_LINES = 200;

type Progress = {
  headSha: string;
  step: string | null;
  error: string | null;
  approval: Approval | null;
  stop: AbortController | null;
};
const progress = new Map<number, Progress>();

/** The checks of `pr` at its head: the steps of `config`, each with its last result there. */
export function checksState(pr: PullRequest, config: ChecksConfig): Checks {
  const last = progress.get(pr.id);
  const current = last?.headSha === pr.headSha ? last : undefined;
  const done = new Map(listCheckSteps(pr.id, pr.headSha).map((step) => [step.name, step]));
  return {
    running: !!last?.stop,
    steps: config.steps.map((name) => {
      const waiting = { name, status: current?.stop && current.step === name ? "running" : "waiting", seconds: null, output: null } as const;
      return done.get(name) ?? waiting;
    }),
    error: current?.error ?? null,
    approval: current?.approval ? getApproval(current.approval.id) : null,
  };
}

/** Returns whether checks were running on the PR and are now stopping. */
export function stopChecks(prId: number): boolean {
  const stop = progress.get(prId)?.stop;
  stop?.abort();
  return !!stop;
}

/**
 * Starts running each step of `config` in order on an export of the PR's head, without waiting: a service of the
 * reviewer's compose file, which gets the export's path as `CHECKOUT`. The first step that fails ends the checks, and
 * every container is removed at the end. Stops before it runs anything when the PR's head commit, by an author other
 * than the reviewer, needs the reviewer's approval.
 * Returns false while checks run on the PR.
 */
export function startChecks(pr: PullRequest, repo: Repo, config: ChecksConfig): boolean {
  if (progress.get(pr.id)?.stop) return false;
  const stop = new AbortController();
  const state: Progress = { headSha: pr.headSha, step: null, error: null, approval: null, stop };
  progress.set(pr.id, state);
  clearCheckSteps(pr.id, pr.headSha);
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  void runPullRequest(pr, repo, config, state, AbortSignal.any([stop.signal, timeout]))
    .catch((e: Error) => {
      state.error = e.message;
      if (stop.signal.aborted) state.error = "You stopped the checks";
      else if (timeout.aborted) state.error = `The checks ran longer than ${TIMEOUT_MS / 60_000} minutes`;
      if (e instanceof NeedsApprovalError) state.approval = e.approval;
    })
    .finally(() => {
      state.stop = null;
    });
  return true;
}

async function runPullRequest(pr: PullRequest, repo: Repo, config: ChecksConfig, state: Progress, signal: AbortSignal): Promise<void> {
  await fetchHead(repo.clonePath, pr, signal);
  const base = await fetchBase(repo.clonePath, pr.baseRef, signal);
  requireApproval(pr.id, await authorChange(repo.clonePath, pr, pr.headSha, base, signal));
  const target = { ...repo, name: String(pr.number), sha: pr.headSha };
  const onStep = (step: CheckStep) => {
    state.step = step.name;
    if (step.status !== "running") recordCheckStep(pr.id, pr.headSha, step);
  };
  await runSteps(target, config, onStep, signal);
}

/** Commit `sha` of the clone at `clonePath`; runs with the same `name` in a repo share volumes, so never overlap them. */
export type ChecksTarget = { owner: string; repo: string; clonePath: string; name: string; sha: string };

/** Returns the folder that holds the export of `target`, which stays after its steps end. */
export function checkoutOf({ owner, repo, name }: ChecksTarget): string {
  return resolve(dataDir, "container-checks", owner, repo, name);
}

/**
 * Runs each step of `config` in order on an export of `target`, up to the first that fails, then removes every
 * container. `onStep` gets each step as it starts and as it ends. Returns the step that failed, null when all passed.
 */
export async function runSteps(
  target: ChecksTarget,
  config: ChecksConfig,
  onStep: (step: CheckStep) => void,
  signal: AbortSignal,
): Promise<CheckStep | null> {
  const { owner, repo, clonePath, name: runName, sha } = target;
  const checkout = checkoutOf(target);
  const env = { ...allowedEnv(config.env), CHECKOUT: checkout };
  const project = `kaizen-${owner}-${repo}-${runName}`.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
  const compose = ["docker", "compose", "--progress", "quiet", "-p", project, "-f", config.compose];
  // A step's volumes outlive the checks: they hold the caches the compose file declares.
  const down = () => exec([...compose, "down", "--remove-orphans", "--timeout", "5"], { cwd: dirname(config.compose), env });

  // A server that stopped during the last checks left their containers.
  await down();
  try {
    await exportHead(clonePath, sha, checkout, signal);
    for (const name of config.steps) {
      onStep({ name, status: "running", seconds: null, output: null });
      const started = performance.now();
      const { code, output } = await runStep([...compose, "run", "--rm", "-T", name], dirname(config.compose), env, signal);
      signal.throwIfAborted();
      const seconds = Math.round((performance.now() - started) / 1000);
      const step: CheckStep = { name, status: code === 0 ? "passed" : "failed", seconds, output };
      onStep(step);
      if (code !== 0) return step;
    }
    return null;
  } finally {
    await down();
  }
}

// The containers write to the export, so it is not a worktree: they could point its `.git` at hooks of their own.
async function exportHead(clonePath: string, sha: string, checkout: string, signal: AbortSignal): Promise<void> {
  const tar = `${checkout}.tar`;
  await rm(checkout, { recursive: true, force: true });
  await mkdir(checkout, { recursive: true });
  try {
    await git(clonePath, ["archive", "--format=tar", "-o", tar, sha], signal);
    await exec(["tar", "-xf", tar, "-C", checkout], { signal });
  } finally {
    await rm(tar, { force: true });
  }
}

async function runStep(
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  signal: AbortSignal,
): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn(["sh", "-c", 'exec "$@" 2>&1', "sh", ...argv], { cwd, env, stdin: "ignore", stdout: "pipe", signal });
  const output = Bun.stripANSI(await new Response(proc.stdout).text());
  return { code: await proc.exited, output: output.trimEnd().split("\n").slice(-OUTPUT_LINES).join("\n") };
}
