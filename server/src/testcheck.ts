import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { agentEnv } from "./agent.ts";
import {
  clearHunkChecks,
  dataDir,
  getPullRequestDiff,
  listHunkChecks,
  listSkipped,
  recordHunkCheck,
} from "./db.ts";
import { parseUnifiedDiff } from "./diff.ts";
import { exec } from "./exec.ts";
import { checkoutDetached, resetWorktree, seedIgnored } from "./git.ts";
import type { FailedTest, FileDiff, HunkCheck, PullRequest, Repo, TestCheck } from "./types.ts";

const TIMEOUT_MS = 15 * 60_000;
const OUTPUT_LINES = 60;

type Progress = { done: number; total: number; error: string | null; stop: AbortController | null };
const progress = new Map<number, Progress>();

function checkPathFor(pr: PullRequest): string {
  return resolve(dataDir, "checks", pr.owner, pr.repo, String(pr.number));
}

/** Returns the command that runs the tests of the repo checked out at `dir`, or null when its files name none. */
export function inferTestCommand(dir: string): string | null {
  // A PR that adds a dependency needs it fetched; the clone's seeded `deps` lack it.
  if (existsSync(join(dir, "mix.exs"))) return "mix deps.get && mix test";
  const pkg = join(dir, "package.json");
  if (existsSync(pkg)) {
    const scripts = (JSON.parse(readFileSync(pkg, "utf8")) as { scripts?: Record<string, string> }).scripts;
    if (scripts?.test) return existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb")) ? "bun run test" : "npm test";
  }
  return null;
}

export function testCommandOf(repo: Repo): string | null {
  return repo.testCommand ?? inferTestCommand(repo.clonePath);
}

export function testCheckState(pr: PullRequest, repo: Repo | null): TestCheck {
  const p = progress.get(pr.id);
  return {
    command: repo && testCommandOf(repo),
    running: !!p?.stop,
    done: p?.done ?? 0,
    total: p?.total ?? 0,
    error: p?.error ?? null,
    hunks: listHunkChecks(pr.id, pr.headSha),
  };
}

/** Returns whether a check of the PR's hunks was running and is now stopping. */
export function stopTestCheck(prId: number): boolean {
  const stop = progress.get(prId)?.stop;
  stop?.abort();
  return !!stop;
}

/**
 * Starts checking each hunk of the PR's stored diff at its head, without waiting: undoes the hunk in a checkout of
 * the head, runs the repo's tests, and records which fail. Skips test files, docs, binary files and files the triage
 * agent checked off. Returns false while a check runs on the PR or when the repo has no test command.
 */
export function startTestCheck(pr: PullRequest, repo: Repo): boolean {
  const command = testCommandOf(repo);
  const diff = getPullRequestDiff(pr.id);
  if (progress.get(pr.id)?.stop || !command || diff === null) return false;
  const skipped = new Set(listSkipped(pr.id).map((s) => s.digest));
  const hunks = parseUnifiedDiff(diff)
    .filter((f) => !f.binary && !isTestPath(f.path) && !DOCS.test(f.path) && !skipped.has(f.digest))
    .flatMap((f) => splitHunks(f.patch).map((_, i) => ({ file: f, index: i })));
  const stop = new AbortController();
  const state: Progress = { done: 0, total: hunks.length, error: null, stop };
  progress.set(pr.id, state);
  clearHunkChecks(pr.id, pr.headSha);
  void checkHunks(pr, repo, command, hunks, state, stop.signal)
    .catch((e: Error) => {
      state.error = stop.signal.aborted ? "You stopped the check" : e.message;
    })
    .finally(() => {
      state.stop = null;
    });
  return true;
}

async function checkHunks(
  pr: PullRequest,
  repo: Repo,
  command: string,
  hunks: { file: FileDiff; index: number }[],
  state: Progress,
  signal: AbortSignal,
): Promise<void> {
  const cwd = checkPathFor(pr);
  await checkoutDetached(repo.clonePath, cwd, pr.headRef, pr.headSha, signal);
  await seedIgnored(repo.clonePath, cwd, signal);
  const env = await agentEnv(cwd, signal);

  const baseline = await runTests(cwd, command, env, signal);
  const failing = parseFailures(baseline.output);
  if (baseline.code !== 0 && failing.length === 0) {
    throw new Error(`The tests do not run on the PR's head:\n${tail(baseline.output)}`);
  }
  const alreadyFailing = new Set(failing.map((t) => t.name));

  for (const { file, index } of hunks) {
    await exec(["git", "apply", "-R", "--whitespace=nowarn", "-"], { cwd, signal, stdin: reversePatch(file, index) });
    try {
      const run = await runTests(cwd, command, env, signal);
      recordHunkCheck(pr.id, pr.headSha, { path: file.path, hunk: index, ...judge(run, alreadyFailing) });
    } finally {
      await resetWorktree(cwd, "HEAD");
    }
    state.done++;
  }
}

/** Classifies a test run with one hunk undone; tests in `alreadyFailing` fail without it and are left out. */
export function judge(
  run: { code: number; output: string },
  alreadyFailing: Set<string>,
): Omit<HunkCheck, "path" | "hunk"> {
  if (run.code === 0) return { outcome: "missed", tests: [], output: null };
  const failed = parseFailures(run.output);
  if (failed.length === 0) return { outcome: "broke", tests: [], output: tail(run.output) };
  const tests = failed.filter((t) => !alreadyFailing.has(t.name));
  return tests.length ? { outcome: "caught", tests, output: tail(run.output) } : { outcome: "missed", tests: [], output: null };
}

async function runTests(
  cwd: string,
  command: string,
  env: Record<string, string>,
  signal: AbortSignal,
): Promise<{ code: number; output: string }> {
  // In its own process group, so a stop or a timeout also kills the runner `sh` started, which holds the pipes.
  const proc = Bun.spawn(["sh", "-c", command], { cwd, env, stdout: "pipe", stderr: "pipe", detached: true });
  const kill = () => {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {}
  };
  const end = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  end.addEventListener("abort", kill, { once: true });
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    signal.throwIfAborted();
    const output = `${stdout}\n${stderr}`.replace(/\x1b\[[0-9;]*m/g, "");
    return end.aborted ? { code, output: `${output}\nKaizen stopped the tests after ${TIMEOUT_MS / 60_000} minutes.` } : { code, output };
  } finally {
    end.removeEventListener("abort", kill);
  }
}

const DOCS = /\.(md|mdx|txt|rst)$/i;
const TEST_PATH = /(^|\/)(tests?|spec|__tests__)\/|[._-](test|spec)\.[^/]+$/;

export function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}

/** Splits a file's patch into its hunks, each from its `@@` line to the line before the next. */
export function splitHunks(patch: string): string[] {
  const hunks: string[][] = [];
  for (const line of patch.replace(/\n$/, "").split("\n")) {
    if (line.startsWith("@@")) hunks.push([line]);
    else hunks.at(-1)?.push(line);
  }
  return hunks.map((h) => `${h.join("\n")}\n`);
}

/**
 * Returns a patch of hunk `index` alone that `git apply -R` undoes at the PR's head.
 * A renamed file keeps its new name, so only the hunk's lines change.
 */
export function reversePatch(file: FileDiff, index: number): string {
  const hunk = splitHunks(file.patch)[index]!;
  const mode = (kind: string) => file.patch.match(new RegExp(`^${kind} file mode (\\d+)$`, "m"))?.[1];
  const path = file.status === "deleted" ? file.oldPath : file.path;
  const header = [`diff --git a/${path} b/${path}`];
  if (file.status === "added") header.push(`new file mode ${mode("new")}`, "--- /dev/null", `+++ b/${path}`);
  else if (file.status === "deleted") header.push(`deleted file mode ${mode("deleted")}`, `--- a/${path}`, "+++ /dev/null");
  else header.push(`--- a/${path}`, `+++ b/${path}`);
  return `${header.join("\n")}\n${hunk}`;
}

const EXUNIT = /^\s*\d+\) (?:test|doctest|property) (.+) \((\S+)\)$/;
const EXUNIT_AT = /^\s+(\S+\.exs?:\d+)$/;
const BUN = /^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/;

/** Returns the failing tests that ExUnit's or `bun test`'s output names, each once. */
export function parseFailures(output: string): FailedTest[] {
  const lines = output.split("\n");
  const tests = new Map<string, FailedTest>();
  lines.forEach((line, i) => {
    const exunit = line.match(EXUNIT);
    if (exunit) {
      const name = `${exunit[2]} › ${exunit[1]}`;
      const at = lines.slice(i + 1, i + 3).find((l) => EXUNIT_AT.test(l));
      tests.set(name, { name, location: at?.trim() ?? null });
      return;
    }
    const bun = line.match(BUN);
    if (bun) tests.set(bun[1]!, { name: bun[1]!.replaceAll(" > ", " › "), location: null });
  });
  return [...tests.values()];
}

function tail(output: string): string {
  return output.trimEnd().split("\n").slice(-OUTPUT_LINES).join("\n");
}
