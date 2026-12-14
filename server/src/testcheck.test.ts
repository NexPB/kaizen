import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { agentConfigPath } from "./agentconfig.ts";
import { decide } from "./approvals.ts";
import { dataDir, savePullRequestDiff, upsertPullRequest } from "./db.ts";
import { parseUnifiedDiff } from "./diff.ts";
import { diffRange, git, headSha } from "./git.ts";
import { runtime } from "./sandbox.ts";
import {
  addedLines,
  coveringTests,
  fileCoverage,
  inferTestCommand,
  isTestPath,
  judge,
  parseCompileErrors,
  parseCoverage,
  parseFailures,
  reversePatch,
  splitHunks,
  startTestCheck,
  stopTestCheck,
  testCheckState,
} from "./testcheck.ts";

Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), "kaizen-xdg-")),
});

/** A stand-in for srt that saves each call's argv and settings under `log`, then runs the command after `--` as is. */
function passThroughSrt(log: string): string {
  const srt = join(mkdtempSync(join(tmpdir(), "kaizen-srt-")), "srt");
  writeFileSync(srt, `#!/bin/sh\nprintf '%s\\0' "$@" > ${log}/$$.argv\ncp "$2" ${log}/$$.json\nshift 3\nexec "$@"\n`);
  chmodSync(srt, 0o755);
  return srt;
}

/** The commands `passThroughSrt` ran under `log` with `cwd` as the first path they may write. */
function srtCommands(log: string, cwd: string): string[][] {
  return readdirSync(log)
    .filter((name) => name.endsWith(".argv"))
    .filter((name) => JSON.parse(readFileSync(join(log, name.replace(".argv", ".json")), "utf8")).filesystem.allowWrite[0] === cwd)
    .map((name) => readFileSync(join(log, name), "utf8").split("\0").slice(3, -1));
}

const real = { ...runtime };
const srtLog = mkdtempSync(join(tmpdir(), "kaizen-log-"));
const sandboxed = { problems: async () => [], srt: [passThroughSrt(srtLog)] };
beforeAll(() => Object.assign(runtime, sandboxed));
afterAll(() => Object.assign(runtime, real));

const FILLER = Array.from({ length: 12 }, (_, i) => `# line ${i}`).join("\n");

function write(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/**
 * A clone whose origin has `main` and a `feat` branch with `feat` written on top, and a PR of `feat` by `author` with
 * its diff.
 */
async function pullRequest(main: Record<string, string>, feat: Record<string, string>, testCommand: string, author = "a") {
  const dir = mkdtempSync(join(tmpdir(), "kaizen-check-"));
  const origin = join(dir, "origin.git");
  const clone = join(dir, "clone");
  await git(dir, ["init", "-q", "--bare", "-b", "main", origin]);
  await git(dir, ["clone", "-q", origin, clone]);
  write(clone, main);
  await git(clone, ["add", "."]);
  await git(clone, ["commit", "-q", "-m", "base"]);
  await git(clone, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  const base = await headSha(clone);
  write(clone, feat);
  await git(clone, ["add", "."]);
  await git(clone, ["commit", "-q", "-m", "feat"]);
  const number = Math.floor(Math.random() * 1e9);
  await git(clone, ["push", "-q", "origin", "HEAD:refs/heads/feat", `HEAD:refs/pull/${number}/head`]);
  const sha = await headSha(clone);

  const pr = upsertPullRequest(`https://github.com/o/check/pull/${number}`, { owner: "o", repo: "check", number }, {
    title: "t",
    author,
    state: "OPEN",
    isDraft: false,
    baseRef: "main",
    headRef: "feat",
    headSha: sha,
    isCrossRepository: false,
    headRepo: "o/check",
    maintainerCanModify: false,
    body: "",
  });
  savePullRequestDiff(pr.id, await diffRange(clone, base, sha));
  return { pr, repo: { owner: "o", repo: "check", clonePath: clone, testCommand } };
}

async function settled(pr: Parameters<typeof testCheckState>[0]) {
  while (testCheckState(pr, null).running) await Bun.sleep(20);
  return testCheckState(pr, null);
}

test("names the tests that fail when each hunk is undone, and the hunks no test needs", async () => {
  const runner = [
    ". ./lib.sh",
    ". ./new.sh",
    "fail=0",
    '[ "$(triple 2)" = 6 ] || { echo "(fail) math > triples [0.1ms]"; fail=1; }',
    '[ "$(quad 2)" = 8 ] || { echo "(fail) math > quads"; fail=1; }',
    "exit $fail",
  ].join("\n");
  const { pr, repo } = await pullRequest(
    {
      "lib.sh": `triple() { echo 0; }\n${FILLER}\n# note\n`,
      "new.sh": "",
      "test/run.sh": "",
    },
    {
      "lib.sh": `triple() { echo $(( $1 * 3 )); }\n${FILLER}\n# a better note\n`,
      "new.sh": "quad() { echo $(( $1 * 4 )); }\n",
      "test/run.sh": runner,
    },
    "sh test/run.sh",
  );
  expect(startTestCheck(pr, repo)).toBe(true);
  expect(startTestCheck(pr, repo)).toBe(false);

  const check = await settled(pr);

  expect(check.error).toBeNull();
  expect(check.done).toBe(3);
  expect(check.hunks).toEqual([
    {
      path: "lib.sh",
      hunk: 0,
      outcome: "caught",
      tests: [{ name: "math › triples", location: null }],
      output: expect.any(String),
      coveredBy: null,
    },
    { path: "lib.sh", hunk: 1, outcome: "missed", tests: [], output: null, coveredBy: null },
    {
      path: "new.sh",
      hunk: 0,
      outcome: "caught",
      tests: [{ name: "math › quads", location: null }],
      output: expect.any(String),
      coveredBy: null,
    },
  ]);
  expect(check.unsandboxed).toBe(false);
  const commands = srtCommands(srtLog, join(dataDir, "checks/o/check", String(pr.number)));
  expect(commands.filter((c) => c[0] === "sh").map((c) => c.join(" "))).toEqual(
    Array.from({ length: 4 }, () => "sh -c sh test/run.sh"),
  );
  expect(commands.filter((c) => c[0] === "mise")).toHaveLength(2);
}, 30_000);

test("a check refuses to start when the sandbox cannot, naming what to install", async () => {
  const { pr, repo } = await pullRequest({ "a.sh": "a\n" }, { "a.sh": "b\n" }, "true");
  runtime.problems = async () => ["socat not installed"];
  try {
    startTestCheck(pr, repo);
    const check = await settled(pr);

    expect(check.error).toStartWith("Kaizen runs agents, mise and tests in a sandbox, which cannot start here: socat not installed. ");
    expect(check.hunks).toEqual([]);
    expect(existsSync(join(dataDir, "checks/o/check", String(pr.number)))).toBe(false);
  } finally {
    runtime.problems = sandboxed.problems;
  }
}, 30_000);

test("with the sandbox off in agents.json, a check runs mise and the tests outside it and says so", async () => {
  const config = agentConfigPath();
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, JSON.stringify({ repos: { "o/check": { sandbox: { enabled: false } } } }));
  const { pr, repo } = await pullRequest({ "a.sh": "a\n" }, { "a.sh": "b\n" }, "true");
  try {
    startTestCheck(pr, repo);
    const check = await settled(pr);

    expect(check.error).toBeNull();
    expect(check.unsandboxed).toBe(true);
    expect(srtCommands(srtLog, join(dataDir, "checks/o/check", String(pr.number)))).toEqual([]);
  } finally {
    rmSync(config);
  }
}, 30_000);

test("a Mix project fetches its deps only when the clone's seeded deps do not match the lock", async () => {
  const bin = mkdtempSync(join(tmpdir(), "kaizen-bin-"));
  const log = join(bin, "mix.log");
  writeFileSync(join(bin, "mix"), `#!/bin/sh\necho "$MIX_ENV $*" >> ${log}\n[ "$1" != deps.loadpaths ] || [ -e deps/ok ]\n`);
  chmodSync(join(bin, "mix"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    for (const [seeded, calls] of [
      [{ "deps/ok": "" }, ["test deps.loadpaths --no-compile"]],
      [{}, ["test deps.loadpaths --no-compile", " deps.get"]],
    ] as const) {
      rmSync(log, { force: true });
      const { pr, repo } = await pullRequest({ ".gitignore": "deps/\n", "mix.exs": "", ...seeded }, { "a.sh": "b\n" }, "true");
      startTestCheck(pr, repo);

      expect((await settled(pr)).error).toBeNull();
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([...calls]);
    }
  } finally {
    process.env.PATH = path;
  }
}, 30_000);

test("a hunk whose undoing stops the tests from running broke the run; tests that fail on the head do not count", async () => {
  const runner = [
    ". ./added.sh",
    'echo "(fail) flaky > always"',
    'echo "1..1"',
    "exit 1",
  ].join("\n");
  const { pr, repo } = await pullRequest(
    { "test/run.sh": "", "keep.sh": "a\n" },
    { "test/run.sh": runner, "added.sh": "true\n", "keep.sh": "b\n" },
    "sh test/run.sh",
  );
  startTestCheck(pr, repo);

  const check = await settled(pr);

  expect(check.error).toBeNull();
  expect(check.hunks.map((h) => [h.path, h.outcome])).toEqual([
    ["added.sh", "broke"],
    ["keep.sh", "missed"],
  ]);
  expect(check.hunks[0]!.output).toContain("added.sh");
}, 30_000);

test("stops when the tests do not run on the head", async () => {
  const { pr, repo } = await pullRequest({ "a.sh": "a\n" }, { "a.sh": "b\n" }, "echo boom >&2; exit 3");
  startTestCheck(pr, repo);

  const check = await settled(pr);

  expect(check.error).toBe("The tests do not run on the PR's head:\n\nboom");
  expect(check.hunks).toEqual([]);
}, 30_000);

test("a stopped check ends at once and keeps the hunks it checked", async () => {
  const { pr, repo } = await pullRequest({ "a.sh": "a\n" }, { "a.sh": "b\n" }, "sleep 30");
  startTestCheck(pr, repo);
  while (!testCheckState(pr, null).running) await Bun.sleep(20);
  await Bun.sleep(1000);
  const started = Date.now();

  expect(stopTestCheck(pr.id)).toBe(true);
  const check = await settled(pr);

  expect(Date.now() - started).toBeLessThan(2000);
  expect(check.error).toBe("You stopped the check");
}, 30_000);

test("a check stops before mise on a mise config that differs from the base, and runs once it is approved", async () => {
  const marker = join(mkdtempSync(join(tmpdir(), "kaizen-marker-")), "mise-ran");
  const { pr, repo } = await pullRequest(
    { "mise.toml": '[env]\nA = "1"\n', "a.sh": "a\n" },
    { "mise.toml": '[env]\n_.source = "./mark.sh"\n', "mark.sh": `touch ${marker}\n`, "a.sh": "b\n" },
    "true",
  );
  startTestCheck(pr, repo);

  const stopped = await settled(pr);

  expect(stopped.error).toStartWith("The mise config differs from main (mise.toml)");
  expect(stopped.approval).toMatchObject({ kind: "mise-config", status: "pending" });
  expect(stopped.hunks).toEqual([]);
  expect(existsSync(marker)).toBe(false);

  decide(stopped.approval!.id, true);
  expect(testCheckState(pr, null).approval?.status).toBe("approved");
  startTestCheck(pr, repo);
  const ran = await settled(pr);

  expect(ran.error).toBeNull();
  expect(ran.approval).toBeNull();
  expect(existsSync(marker)).toBe(true);
}, 30_000);

test("the test command gets neither the server's other variables nor the clone's .env unless the agent config names them", async () => {
  const config = join(process.env.XDG_CONFIG_HOME!, "kaizen", "agents.json");
  const check = async (settings: Record<string, unknown> | null) => {
    const out = mkdtempSync(join(tmpdir(), "kaizen-env-"));
    const { pr, repo } = await pullRequest(
      { ".gitignore": ".env\n", "a.sh": "a\n" },
      { "a.sh": "b\n" },
      `env > ${out}/env; if [ -f .env ]; then cat .env > ${out}/dotenv; fi`,
    );
    writeFileSync(join(repo.clonePath, ".env"), "SECRET=1\n");
    if (settings) {
      mkdirSync(join(config, ".."), { recursive: true });
      writeFileSync(config, JSON.stringify({ repos: { "o/check": settings } }));
    }
    Object.assign(process.env, { KAIZEN_SECRET: "secret", KAIZEN_WANTED: "wanted" });
    try {
      startTestCheck(pr, repo);
      expect((await settled(pr)).error).toBeNull();
    } finally {
      delete process.env.KAIZEN_SECRET;
      delete process.env.KAIZEN_WANTED;
      rmSync(config, { force: true });
    }
    const env = readFileSync(join(out, "env"), "utf8").split("\n");
    return { env, dotenv: existsSync(join(out, "dotenv")) ? readFileSync(join(out, "dotenv"), "utf8") : null };
  };

  const plain = await check(null);
  expect(plain.env).not.toContain("KAIZEN_SECRET=secret");
  expect(plain.env).not.toContain("KAIZEN_WANTED=wanted");
  expect(plain.env).toContain(`HOME=${process.env.HOME}`);
  expect(plain.dotenv).toBeNull();

  const configured = await check({ env: ["KAIZEN_WANTED"], seedEnvFile: true });
  expect(configured.env).not.toContain("KAIZEN_SECRET=secret");
  expect(configured.env).toContain("KAIZEN_WANTED=wanted");
  expect(configured.dotenv).toBe("SECRET=1\n");
});

test("a check on another author's PR stops before anything runs until the reviewer approves its head, then asks for the mise config", async () => {
  const marker = join(mkdtempSync(join(tmpdir(), "kaizen-marker-")), "ran");
  const { pr, repo } = await pullRequest(
    { "mise.toml": '[env]\nA = "1"\n', "a.sh": "a\n" },
    { "mise.toml": '[env]\nA = "2"\n', "a.sh": "b\n" },
    `touch ${marker}`,
    "stranger",
  );
  startTestCheck(pr, repo);

  const byAuthor = await settled(pr);
  expect(byAuthor.error).toStartWith("stranger, not you, wrote this pull request");
  expect(byAuthor.approval).toMatchObject({ kind: "author", digest: pr.headSha, status: "pending" });
  expect(byAuthor.approval?.details.files.map((f) => f.path)).toEqual(["mise.toml"]);
  expect(existsSync(marker)).toBe(false);

  decide(byAuthor.approval!.id, true);
  startTestCheck(pr, repo);
  const byMise = await settled(pr);
  expect(byMise.approval).toMatchObject({ kind: "mise-config", status: "pending" });
  expect(existsSync(marker)).toBe(false);

  decide(byMise.approval!.id, true);
  startTestCheck(pr, repo);
  const ran = await settled(pr);
  expect(ran.error).toBeNull();
  expect(ran.approval).toBeNull();
  expect(existsSync(marker)).toBe(true);
}, 30_000);

test("undoes one hunk alone, keeping a renamed file's new name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kaizen-reverse-"));
  await git(dir, ["init", "-q"]);
  write(dir, { "old.txt": `a\n${FILLER}\nz\n` });
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-q", "-m", "base"]);
  const base = await headSha(dir);
  await git(dir, ["mv", "old.txt", "new.txt"]);
  write(dir, { "new.txt": `A\n${FILLER}\nZ\n`, "added.txt": "x\n" });
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-q", "-m", "change"]);
  const files = parseUnifiedDiff(await diffRange(dir, base, "HEAD"));
  const renamed = files.find((f) => f.path === "new.txt")!;
  const added = files.find((f) => f.path === "added.txt")!;

  expect(splitHunks(renamed.patch)).toHaveLength(2);
  const apply = (patch: string) =>
    Bun.spawn(["git", "apply", "-R", "-"], { cwd: dir, stdin: new Response(patch) }).exited;
  expect(await apply(reversePatch(renamed, 1))).toBe(0);
  expect(await Bun.file(join(dir, "new.txt")).text()).toBe(`A\n${FILLER}\nz\n`);
  expect(await apply(reversePatch(added, 0))).toBe(0);
  expect(await Bun.file(join(dir, "added.txt")).exists()).toBe(false);
});

test("reads failing tests from ExUnit and bun output", () => {
  const exunit = [
    "  1) test doubles a number (MyApp.MathTest)",
    "     test/my_app/math_test.exs:12",
    "     Assertion with == failed",
    "",
    "  2) doctest MyApp.Math.double/1 (1) (MyApp.MathTest)",
    "     test/my_app/math_test.exs:3",
    "  12) property parses anything (MyApp.ParseTest)",
    "     test/my_app/parse_test.exs:40",
  ].join("\n");
  expect(parseFailures(exunit)).toEqual([
    { name: "MyApp.MathTest › doubles a number", location: "test/my_app/math_test.exs:12" },
    { name: "MyApp.MathTest › MyApp.Math.double/1 (1)", location: "test/my_app/math_test.exs:3" },
    { name: "MyApp.ParseTest › parses anything", location: "test/my_app/parse_test.exs:40" },
  ]);
  expect(parseFailures("(pass) a [1ms]\n(fail) suite > b [2.5ms]\n(fail) c")).toEqual([
    { name: "suite › b", location: null },
    { name: "c", location: null },
  ]);
});

const MIX_COMPILE_ERROR = `Running ExUnit with seed: 517368, max_cases: 20
     warning: Lunaris.OpenTelemetry.force_sample_attribute/0 is undefined
     │
 121 │       force? = Map.get(attributes, Lunaris.OpenTelemetry.force_sample_attribute()) == true
     │                                                          ~
     │
     └─ lib/lunaris/open_telemetry/sampler.ex:121:58: Lunaris.OpenTelemetry.Sampler.classify/3

    error: module Lunaris.OpenTelemetry.TraceRequest is not loaded and could not be found
    │
 11 │     use Lunaris.OpenTelemetry.TraceRequest
    │     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
    │
    └─ test/lunaris/open_telemetry/trace_request_test.exs:11: Lunaris.OpenTelemetry.TraceRequestTest.MinimalPlug (module)


== Compilation error in file test/lunaris/open_telemetry/trace_request_test.exs ==
** (CompileError) test/lunaris/open_telemetry/trace_request_test.exs: cannot compile module Lunaris.OpenTelemetry.TraceRequestTest.MinimalPlug (errors have been logged)
    (elixir 1.19.0) expanding macro: Kernel.use/1`;

const BUN_LOAD_ERRORS = `a.test.ts:

# Unhandled error between tests
-------------------------------
SyntaxError: Export named 'b' not found in module '/repo/lib.ts'.
-------------------------------


b.test.ts:

# Unhandled error between tests
-------------------------------
error: Cannot find module './gone.ts' from '/repo/b.test.ts'
-------------------------------


c.test.ts:
error: expect(received).toBe(expected)

(fail) z [2.14ms]

 0 pass
 3 fail
 2 errors`;

test("reads compile errors from Mix and bun output", () => {
  expect(parseCompileErrors(MIX_COMPILE_ERROR)).toEqual([
    [
      "   error: module Lunaris.OpenTelemetry.TraceRequest is not loaded and could not be found",
      "   │",
      "11 │     use Lunaris.OpenTelemetry.TraceRequest",
      "   │     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^",
      "   │",
      "   └─ test/lunaris/open_telemetry/trace_request_test.exs:11: Lunaris.OpenTelemetry.TraceRequestTest.MinimalPlug (module)",
    ].join("\n"),
  ]);
  expect(parseCompileErrors("== Compilation error in file lib/a.ex ==\n** (CompileError) lib/a.ex:3: undefined function f/0")).toEqual([
    "** (CompileError) lib/a.ex:3: undefined function f/0",
  ]);
  expect(parseCompileErrors("    error: undefined function deps_otel/0\n    └─ mix.exs:36:20\n** (CompileError) mix.exs: cannot compile module")).toEqual([
    "error: undefined function deps_otel/0\n└─ mix.exs:36:20",
  ]);
  expect(parseCompileErrors(BUN_LOAD_ERRORS)).toEqual([
    "SyntaxError: Export named 'b' not found in module '/repo/lib.ts'.",
    "error: Cannot find module './gone.ts' from '/repo/b.test.ts'",
  ]);
  expect(parseCompileErrors("error: expect(received).toBe(expected)\n(fail) z")).toEqual([]);
});

test("judges a run with a hunk undone", () => {
  const baseline = { failing: new Set(["old › broken", "z"]), errors: new Set(["error: Cannot find module './gone.ts' from '/repo/b.test.ts'"]) };
  expect(judge({ code: 0, output: "" }, baseline).outcome).toBe("missed");
  expect(judge({ code: 1, output: "(fail) old > broken" }, baseline).outcome).toBe("missed");
  expect(judge({ code: 1, output: "boom" }, baseline)).toEqual({ outcome: "broke", tests: [], output: "boom" });
  expect(judge({ code: 1, output: "(fail) old > broken\n(fail) new" }, baseline).tests).toEqual([{ name: "new", location: null }]);
  expect(judge({ code: 1, output: MIX_COMPILE_ERROR }, baseline)).toEqual({
    outcome: "needed",
    tests: [],
    output: parseCompileErrors(MIX_COMPILE_ERROR)[0]!,
  });
  expect(judge({ code: 1, output: BUN_LOAD_ERRORS }, baseline)).toMatchObject({
    outcome: "needed",
    output: "SyntaxError: Export named 'b' not found in module '/repo/lib.ts'.",
  });
});

test("reads which test files run which lines, and maps a hunk's added lines to them", () => {
  const exports = new Map([
    ["/c/cover/kaizen-0.coverdata", "test/a_test.exs"],
    ["/c/cover/kaizen-1.coverdata", "test/b_test.exs"],
  ]);
  const coverage = parseCoverage(
    [
      "Analysis includes data from imported files",
      "/c/cover/kaizen-0.coverdata\tlib/x.ex\t3,4\t7,8",
      "/c/cover/kaizen-1.coverdata\tlib/x.ex\t4,7\t3,8",
      "/c/cover/kaizen-1.coverdata\tlib/y.ex\t\t2",
      "/elsewhere.coverdata\tlib/z.ex\t1\t",
    ].join("\n"),
    exports,
  );
  expect([...coverage.keys()]).toEqual(["lib/x.ex", "lib/y.ex"]);
  expect([...coverage.get("lib/x.ex")!.lines].sort()).toEqual([3, 4, 7, 8]);

  const file = (path: string, patch: string) =>
    parseUnifiedDiff(`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${patch}`)[0]!;
  const x = file("lib/x.ex", "@@ -1,3 +1,4 @@\n a\n+b\n c\n+d\n@@ -6,2 +7,2 @@\n-e\n+f\n g\n@@ -9,1 +10,1 @@\n-h\n+i\n");
  expect(addedLines(splitHunks(x.patch)[0]!)).toEqual([2, 4]);
  expect(coveringTests(coverage, x, 0)).toEqual(["test/a_test.exs", "test/b_test.exs"]);
  expect(coveringTests(coverage, x, 1)).toEqual(["test/b_test.exs"]);
  expect(coveringTests(coverage, x, 2)).toBeNull();
  expect(coveringTests(coverage, file("lib/y.ex", "@@ -1,1 +1,2 @@\n a\n+b\n"), 0)).toEqual([]);
  expect(coveringTests(coverage, file("config/test.exs", "@@ -1,1 +1,2 @@\n a\n+b\n"), 0)).toBeNull();
  expect(fileCoverage(coverage.get("lib/x.ex")!)).toEqual({
    tests: ["test/a_test.exs", "test/b_test.exs"],
    lines: [[3, [0]], [4, [0, 1]], [7, [1]], [8, []]],
  });
});

test("infers the test command from the repo's files", () => {
  const dir = (files: Record<string, string>) => {
    const d = mkdtempSync(join(tmpdir(), "kaizen-infer-"));
    write(d, files);
    return d;
  };
  expect(inferTestCommand(dir({ "mix.exs": "" }))).toBe("mix test");
  expect(inferTestCommand(dir({ "package.json": '{"scripts":{"test":"vitest"}}', "bun.lock": "" }))).toBe("bun run test");
  expect(inferTestCommand(dir({ "package.json": '{"scripts":{"test":"jest"}}' }))).toBe("npm test");
  expect(inferTestCommand(dir({ "package.json": "{}" }))).toBeNull();
  expect(inferTestCommand(dir({}))).toBeNull();
});

test("tells test files from code", () => {
  for (const path of ["test/a_test.exs", "lib/a_test.exs", "src/a.test.ts", "src/__tests__/a.ts", "spec/a_spec.rb", "x/tests/y.py"]) {
    expect(isTestPath(path)).toBe(true);
  }
  for (const path of ["lib/a.ex", "src/testing.ts", "src/contest.ts", "latest/a.ts"]) expect(isTestPath(path)).toBe(false);
});
