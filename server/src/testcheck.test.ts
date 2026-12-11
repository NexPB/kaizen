import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { savePullRequestDiff, upsertPullRequest } from "./db.ts";
import { parseUnifiedDiff } from "./diff.ts";
import { diffRange, git, headSha } from "./git.ts";
import {
  inferTestCommand,
  isTestPath,
  judge,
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
});

const FILLER = Array.from({ length: 12 }, (_, i) => `# line ${i}`).join("\n");

function write(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** A clone whose origin has `main` and a `feat` branch with `feat` written on top, and a PR of `feat` with its diff. */
async function pullRequest(main: Record<string, string>, feat: Record<string, string>, testCommand: string) {
  const dir = mkdtempSync(join(tmpdir(), "kaizen-check-"));
  const origin = join(dir, "origin.git");
  const clone = join(dir, "clone");
  await git(dir, ["init", "-q", "--bare", "-b", "main", origin]);
  await git(dir, ["clone", "-q", origin, clone]);
  write(clone, main);
  await git(clone, ["add", "."]);
  await git(clone, ["commit", "-q", "-m", "base"]);
  const base = await headSha(clone);
  write(clone, feat);
  await git(clone, ["add", "."]);
  await git(clone, ["commit", "-q", "-m", "feat"]);
  await git(clone, ["push", "-q", "origin", "HEAD:refs/heads/feat"]);
  const sha = await headSha(clone);

  const number = Math.floor(Math.random() * 1e9);
  const pr = upsertPullRequest(
    `https://github.com/o/check/pull/${number}`,
    { owner: "o", repo: "check", number },
    { title: "t", author: "a", state: "OPEN", isDraft: false, baseRef: "main", headRef: "feat", headSha: sha },
  );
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
    { path: "lib.sh", hunk: 0, outcome: "caught", tests: [{ name: "math › triples", location: null }], output: expect.any(String) },
    { path: "lib.sh", hunk: 1, outcome: "missed", tests: [], output: null },
    { path: "new.sh", hunk: 0, outcome: "caught", tests: [{ name: "math › quads", location: null }], output: expect.any(String) },
  ]);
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

test("judges a run with a hunk undone", () => {
  const known = new Set(["old › broken"]);
  expect(judge({ code: 0, output: "" }, known).outcome).toBe("missed");
  expect(judge({ code: 1, output: "(fail) old > broken" }, known).outcome).toBe("missed");
  expect(judge({ code: 1, output: "** (CompileError) lib/a.ex:3" }, known)).toEqual({
    outcome: "broke",
    tests: [],
    output: "** (CompileError) lib/a.ex:3",
  });
  expect(judge({ code: 1, output: "(fail) old > broken\n(fail) new" }, known).tests).toEqual([{ name: "new", location: null }]);
});

test("infers the test command from the repo's files", () => {
  const dir = (files: Record<string, string>) => {
    const d = mkdtempSync(join(tmpdir(), "kaizen-infer-"));
    write(d, files);
    return d;
  };
  expect(inferTestCommand(dir({ "mix.exs": "" }))).toBe("mix deps.get && mix test");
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
