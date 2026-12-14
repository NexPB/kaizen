import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { agentEnv } from "./agent.ts";
import { loadAgentConfig } from "./agentconfig.ts";
import { NeedsApprovalError, requireApproval } from "./approvals.ts";
import { authorChange } from "./author.ts";
import {
  clearHunkChecks,
  dataDir,
  getApproval,
  getPullRequestDiff,
  listCoverage,
  listHunkChecks,
  listSkipped,
  recordCoverage,
  recordHunkCheck,
} from "./db.ts";
import { parseUnifiedDiff } from "./diff.ts";
import { exec } from "./exec.ts";
import { checkoutDetached, fetchBase, headSha, resetWorktree, seedIgnored } from "./git.ts";
import { miseConfigChange } from "./mise.ts";
import { confine, sandboxNote, type Confinement } from "./sandbox.ts";
import type { Approval, FailedTest, FileCoverage, FileDiff, HunkCheck, PullRequest, Repo, TestCheck } from "./types.ts";

const TIMEOUT_MS = 15 * 60_000;
const OUTPUT_LINES = 60;

type Progress = {
  measured: number;
  files: number;
  done: number;
  total: number;
  error: string | null;
  approval: Approval | null;
  unsandboxed: boolean;
  stop: AbortController | null;
};
const progress = new Map<number, Progress>();

function checkPathFor(pr: PullRequest): string {
  return resolve(dataDir, "checks", pr.owner, pr.repo, String(pr.number));
}

/** Returns the command that runs the tests of the repo checked out at `dir`, or null when its files name none. */
export function inferTestCommand(dir: string): string | null {
  if (existsSync(join(dir, "mix.exs"))) return "mix test";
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
    measured: p?.measured ?? 0,
    files: p?.files ?? 0,
    done: p?.done ?? 0,
    total: p?.total ?? 0,
    error: p?.error ?? null,
    hunks: listHunkChecks(pr.id, pr.headSha),
    coverage: listCoverage(pr.id, pr.headSha),
    approval: p?.approval ? getApproval(p.approval.id) : null,
    unsandboxed: p?.unsandboxed ?? false,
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
 * the head, runs the repo's tests, and records which fail. When the command ends in `mix test`, each test file first
 * runs alone with coverage, and a hunk's run takes only the test files that run its added lines; a hunk that no test
 * file runs is recorded as `missed` without a run. Skips test files, docs, binary files and files the triage agent
 * checked off. Stops before it runs anything when the PR's head commit, by an author other than the reviewer, or the
 * checkout's mise config needs the reviewer's approval.
 * Returns false while a check runs on the PR or when the repo has no test command.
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
  const state: Progress = {
    measured: 0,
    files: 0,
    done: 0,
    total: hunks.length,
    error: null,
    approval: null,
    unsandboxed: false,
    stop,
  };
  progress.set(pr.id, state);
  clearHunkChecks(pr.id, pr.headSha);
  void checkHunks(pr, repo, command, hunks, state, stop.signal)
    .catch((e: Error) => {
      state.error = stop.signal.aborted ? "You stopped the check" : e.message;
      if (e instanceof NeedsApprovalError) state.approval = e.approval;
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
  const { config } = await loadAgentConfig(pr.owner, pr.repo);
  state.unsandboxed = (await sandboxNote(config.sandbox)) !== null;
  const cwd = checkPathFor(pr);
  await checkoutDetached(repo.clonePath, cwd, pr, signal);
  const base = await fetchBase(repo.clonePath, pr.baseRef, signal);
  requireApproval(pr.id, await authorChange(cwd, pr, await headSha(cwd), base, signal));
  requireApproval(pr.id, await miseConfigChange(cwd, base, signal));
  // The checkout outlives its runs, so its seeded deps fall behind the clone's; a stale git dep makes Mix rewrite the
  // dep's `.git/config`, which the sandbox forbids, or fetch it with SSH keys the sandbox cannot read.
  await seedIgnored(repo.clonePath, cwd, { envFile: config.seedEnvFile, refresh: ["deps", "node_modules"] }, signal);
  const env = await agentEnv(cwd, config, signal);
  const confined = await confine(config.sandbox, cwd);
  try {
    await checkIn({ cwd, env, confined }, command, hunks, state, pr, signal);
  } finally {
    await confined.dispose();
  }
}

/** Where a check's commands run: in checkout `cwd`, with `env`, through `confined`. */
type Place = { cwd: string; env: Record<string, string>; confined: Confinement };

async function checkIn(
  place: Place,
  command: string,
  hunks: { file: FileDiff; index: number }[],
  state: Progress,
  pr: PullRequest,
  signal: AbortSignal,
): Promise<void> {
  const { cwd } = place;
  // A PR that adds or bumps a dependency needs it fetched, since the clone's seeded `deps` lack it. `deps.get` runs
  // only then: it asks every Hex repo in the lock, and the sandbox knows none of the user's private ones.
  if (existsSync(join(cwd, "mix.exs")) && (await runTests(place, "MIX_ENV=test mix deps.loadpaths --no-compile", signal)).code !== 0) {
    const deps = await runTests(place, "mix deps.get", signal);
    if (deps.code !== 0) throw new Error(`mix deps.get failed on the PR's head:\n${tail(deps.output)}`);
  }

  const measured = MIX_TEST.test(command.trim())
    ? await measureCoverage(place, command, [...new Set(hunks.map((h) => h.file.path))], state, signal)
    : null;
  for (const [path, file] of measured?.coverage ?? []) recordCoverage(pr.id, pr.headSha, path, fileCoverage(file));
  const head = measured?.runs ?? [await runTests(place, command, signal)];
  const failing = head.flatMap((run) => {
    const tests = parseFailures(run.output);
    if (run.code !== 0 && tests.length === 0) throw new Error(`The tests do not run on the PR's head:\n${tail(run.output)}`);
    return tests;
  });
  const baseline: Baseline = {
    failing: new Set(failing.map((t) => t.name)),
    errors: new Set(head.flatMap((run) => parseCompileErrors(run.output))),
  };

  for (const { file, index } of hunks) {
    const coveredBy = measured && coveringTests(measured.coverage, file, index);
    if (coveredBy?.length === 0) {
      recordHunkCheck(pr.id, pr.headSha, { path: file.path, hunk: index, outcome: "missed", tests: [], output: null, coveredBy });
      state.done++;
      continue;
    }
    await exec(["git", "apply", "-R", "--whitespace=nowarn", "-"], { cwd, signal, stdin: reversePatch(file, index) });
    try {
      const run = await runTests(place, coveredBy ? [command, ...coveredBy.map(quote)].join(" ") : command, signal);
      recordHunkCheck(pr.id, pr.headSha, { path: file.path, hunk: index, ...judge(run, baseline), coveredBy });
    } finally {
      await resetWorktree(cwd, "HEAD");
    }
    state.done++;
  }
}

// The command's last step must be `mix test`, so that test files and flags can follow it.
const MIX_TEST = /(?:^|&&|;)\s*mix test(?:\s+[^&|;]*)?$/;
const COVERAGE_SCRIPT = join(import.meta.dir, "coverage.exs");

/**
 * For each changed source file, its executable lines and, for each line a test runs, the test files that run it.
 * A file missing from it was not compiled into the test build, or its module was replaced at test time.
 */
export type Coverage = Map<string, SourceCoverage>;
type SourceCoverage = { lines: Set<number>; ranBy: Map<number, Set<string>> };

/** Runs each test file of the checkout alone with coverage and returns the changed `sources`' coverage and the runs. */
async function measureCoverage(
  place: Place,
  command: string,
  sources: string[],
  state: Progress,
  signal: AbortSignal,
): Promise<{ coverage: Coverage; runs: { code: number; output: string }[] }> {
  const { cwd, env, confined } = place;
  const files = (await exec(["git", "ls-files", "-z", "--", "*_test.exs"], { cwd, signal })).split("\0").filter(Boolean);
  state.files = files.length;
  const exports = new Map<string, string>();
  const runs = [];
  for (const [i, file] of files.entries()) {
    // Mix writes the export to the project's `test_coverage[:output]`; only the default `cover` is read back.
    const path = join(cwd, "cover", `kaizen-${i}.coverdata`);
    rmSync(path, { force: true });
    runs.push(await runTests(place, `${command} --cover --export-coverage kaizen-${i} ${quote(file)}`, signal));
    if (existsSync(path)) exports.set(path, file);
    state.measured++;
  }
  if (exports.size === 0) return { coverage: new Map(), runs };
  const out = await exec(confined.wrap(["sh", "-c", 'exec elixir "$@"', "elixir", COVERAGE_SCRIPT, cwd, ...exports.keys()]), {
    cwd,
    env: confined.env(env),
    signal,
    stdin: sources.join("\n"),
  });
  return { coverage: parseCoverage(out, exports), runs };
}

/** Reads `coverage.exs`'s output; `exports` maps each export it read to its test file. Other lines are ignored. */
export function parseCoverage(output: string, exports: Map<string, string>): Coverage {
  const coverage: Coverage = new Map();
  const numbers = (list: string) => (list ? list.split(",").map(Number) : []);
  for (const line of output.split("\n")) {
    const [path, source, ran, notRan, ...rest] = line.split("\t");
    const test = exports.get(path!);
    if (!test || notRan === undefined || rest.length) continue;
    const entry = coverage.get(source!) ?? { lines: new Set(), ranBy: new Map() };
    coverage.set(source!, entry);
    for (const l of numbers(notRan)) entry.lines.add(l);
    for (const l of numbers(ran!)) {
      entry.lines.add(l);
      entry.ranBy.set(l, (entry.ranBy.get(l) ?? new Set()).add(test));
    }
  }
  return coverage;
}

/**
 * Returns the test files that run hunk `index`'s added lines, sorted; null when coverage knows none of those lines
 * as executable, as for a hunk that only deletes, or one in a config file or a module of callbacks.
 */
export function coveringTests(coverage: Coverage, file: FileDiff, index: number): string[] | null {
  const source = coverage.get(file.path);
  const lines = addedLines(splitHunks(file.patch)[index]!).filter((l) => source?.lines.has(l));
  if (!source || lines.length === 0) return null;
  return [...new Set(lines.flatMap((l) => [...(source.ranBy.get(l) ?? [])]))].sort();
}

/** Returns a file's coverage as stored and served, lines in order. */
export function fileCoverage(file: SourceCoverage): FileCoverage {
  const tests = [...new Set([...file.ranBy.values()].flatMap((t) => [...t]))].sort();
  const index = new Map(tests.map((t, i) => [t, i]));
  const lines = [...file.lines]
    .sort((a, b) => a - b)
    .map((l): [number, number[]] => [l, [...(file.ranBy.get(l) ?? [])].map((t) => index.get(t)!).sort((a, b) => a - b)]);
  return { tests, lines };
}

/** Returns the new-side line numbers of a hunk's added lines. */
export function addedLines(hunk: string): number[] {
  let line = Number(hunk.match(/^@@ -\d+(?:,\d+)? \+(\d+)/)?.[1] ?? 0);
  const added: number[] = [];
  for (const text of hunk.split("\n").slice(1)) {
    if (text.startsWith("+")) added.push(line++);
    else if (text.startsWith(" ")) line++;
  }
  return added;
}

function quote(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

/** The failing test names and compile errors of the tests run on the PR's head, which a hunk's run leaves out. */
export type Baseline = { failing: Set<string>; errors: Set<string> };

/** Classifies a test run with one hunk undone. */
export function judge(
  run: { code: number; output: string },
  baseline: Baseline,
): Omit<HunkCheck, "path" | "hunk" | "coveredBy"> {
  if (run.code === 0) return { outcome: "missed", tests: [], output: null };
  const failed = parseFailures(run.output);
  const tests = failed.filter((t) => !baseline.failing.has(t.name));
  if (tests.length) return { outcome: "caught", tests, output: tail(run.output) };
  const errors = parseCompileErrors(run.output).filter((e) => !baseline.errors.has(e));
  if (errors.length) return { outcome: "needed", tests: [], output: errors.join("\n\n").split("\n").slice(0, OUTPUT_LINES).join("\n") };
  return failed.length ? { outcome: "missed", tests: [], output: null } : { outcome: "broke", tests: [], output: tail(run.output) };
}

async function runTests(
  { cwd, env, confined }: Place,
  command: string,
  signal: AbortSignal,
): Promise<{ code: number; output: string }> {
  // In its own process group, so a stop or a timeout also kills the runner `sh` started, which holds the pipes.
  const proc = Bun.spawn(confined.wrap(["sh", "-c", command]), {
    cwd,
    env: confined.env(env),
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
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

const BUN_SEPARATOR = /^-+$/;
const BUN_LOAD_ERROR = /^(?:error: Cannot find module |SyntaxError: )/;

/**
 * Returns the compile errors that Mix's or `bun test`'s output names, each as its message and the lines under it.
 * Bun counts only a test file that does not load because a module or export is missing.
 */
export function parseCompileErrors(output: string): string[] {
  const lines = output.split("\n");
  // Mix prints no `== Compilation error` header when mix.exs itself does not compile.
  if (lines.some((l) => l.startsWith("== Compilation error in file ") || l.startsWith("** (CompileError) "))) {
    // Elixir 1.15+ logs each error as an `error:` diagnostic; older versions print only the `** (CompileError)` line.
    const errors = blocks(lines, (l) => /^\s*error: /.test(l), (l) => l.trim() === "" || /^(\*\*|==) /.test(l));
    return errors.length ? errors : lines.filter((l) => /^\*\* \(\w+Error\)/.test(l));
  }
  return blocks(lines, (l, i) => BUN_LOAD_ERROR.test(l) && BUN_SEPARATOR.test(lines[i - 1] ?? ""), (l) => BUN_SEPARATOR.test(l));
}

/** Returns each run of lines from one that `starts` to the line before one that `ends`, dedented. */
function blocks(lines: string[], starts: (line: string, i: number) => boolean, ends: (line: string) => boolean): string[] {
  const found: string[] = [];
  lines.forEach((line, i) => {
    if (!starts(line, i)) return;
    const end = lines.findIndex((l, j) => j > i && ends(l));
    const block = lines.slice(i, end === -1 ? undefined : end);
    const indent = Math.min(...block.filter((l) => l.trim()).map((l) => l.match(/^ */)![0].length));
    found.push(block.map((l) => l.slice(indent)).join("\n"));
  });
  return [...new Set(found)];
}

function tail(output: string): string {
  return output.trimEnd().split("\n").slice(-OUTPUT_LINES).join("\n");
}
