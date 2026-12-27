import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChecksConfig } from "./agentconfig.ts";
import { decide } from "./approvals.ts";
import { checksState, startChecks, stopChecks } from "./checks.ts";
import { dataDir, upsertPullRequest } from "./db.ts";
import { git, headSha } from "./git.ts";
import type { PullRequest } from "./types.ts";

Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
});

// A stand-in for docker: logs its arguments, and runs a step as the script `<step>.sh` of the checkout.
const bin = mkdtempSync(join(tmpdir(), "kaizen-docker-"));
const log = join(bin, "log");
writeFileSync(
  join(bin, "docker"),
  `#!/bin/sh
shift 7
echo "$*" >> ${log}
[ "$1" = run ] || exit 0
cd "$CHECKOUT" && exec sh "./$4.sh"
`,
);
chmodSync(join(bin, "docker"), 0o755);
const path = process.env.PATH;
beforeAll(() => {
  process.env.PATH = `${bin}:${path}`;
  process.env.CHECK_TOKEN = "secret";
});
afterAll(() => {
  process.env.PATH = path;
  delete process.env.CHECK_TOKEN;
});

const config = (steps: string[], env: string[] = []): ChecksConfig => ({ compose: join(bin, "checks.yml"), steps, env, lock: null });

let number = 0;
async function pullRequest(files: Record<string, string>, author = "a") {
  rmSync(log, { force: true });
  const origin = mkdtempSync(join(tmpdir(), "kaizen-origin-"));
  await git(origin, ["init", "-q", "-b", "main"]);
  await git(origin, ["commit", "-q", "--allow-empty", "-m", "base"]);
  const clone = join(mkdtempSync(join(tmpdir(), "kaizen-clone-")), "c");
  await git(origin, ["clone", "-q", origin, clone]);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(origin, name), text);
  await git(origin, ["add", "."]);
  await git(origin, ["commit", "-q", "-m", "head"]);
  const sha = await headSha(origin);
  number++;
  await git(origin, ["update-ref", `refs/pull/${number}/head`, sha]);
  await git(origin, ["reset", "-q", "--hard", "HEAD~1"]);
  const pr = upsertPullRequest(`https://github.com/o/checks/pull/${number}`, { owner: "o", repo: "checks", number }, {
    title: "t",
    author,
    state: "OPEN",
    isDraft: false,
    baseRef: "main",
    headRef: "b",
    headSha: sha,
    isCrossRepository: false,
    headRepo: "o/checks",
    maintainerCanModify: false,
    body: "",
  });
  return { pr, repo: { owner: "o", repo: "checks", clonePath: clone, testCommand: null } };
}

async function settled(pr: PullRequest, checks: ChecksConfig) {
  while (checksState(pr, checks).running) await Bun.sleep(20);
  return checksState(pr, checks);
}

const calls = () => readFileSync(log, "utf8").trim().split("\n");
const DOWN = "down --remove-orphans --timeout 5";

test("steps run in order on an export of the head, up to the first that fails, and the containers go", async () => {
  const checks = config(["install", "lint", "e2e"], ["CHECK_TOKEN"]);
  const { pr, repo } = await pullRequest({
    "install.sh": '[ -e .git ] && exit 1; echo "token $CHECK_TOKEN"; touch installed',
    "lint.sh": "ls installed; printf '\\033[31mbad\\033[0m\\n' >&2; exit 3",
    "e2e.sh": "true",
  });
  expect(checksState(pr, checks).steps.map((s) => s.status)).toEqual(["waiting", "waiting", "waiting"]);

  expect(startChecks(pr, repo, checks)).toBe(true);
  expect(startChecks(pr, repo, checks)).toBe(false);
  const state = await settled(pr, checks);

  expect(state.error).toBeNull();
  expect(state.steps).toEqual([
    { name: "install", status: "passed", seconds: expect.any(Number), output: "token secret" },
    { name: "lint", status: "failed", seconds: expect.any(Number), output: "installed\nbad" },
    { name: "e2e", status: "waiting", seconds: null, output: null },
  ]);
  expect(calls()).toEqual([DOWN, "run --rm -T install", "run --rm -T lint", DOWN]);
});

test("a step gets no variable that the config does not name", async () => {
  const checks = config(["env"]);
  const { pr, repo } = await pullRequest({ "env.sh": 'echo "token $CHECK_TOKEN"' });
  startChecks(pr, repo, checks);
  expect((await settled(pr, checks)).steps[0]!.output).toBe("token");
});

test("stopping ends the running step and still removes the containers", async () => {
  const checks = config(["slow"]);
  const { pr, repo } = await pullRequest({ "slow.sh": "exec sleep 30" });
  startChecks(pr, repo, checks);
  while (checksState(pr, checks).steps[0]!.status !== "running") await Bun.sleep(20);

  expect(stopChecks(pr.id)).toBe(true);
  const state = await settled(pr, checks);

  expect(state.error).toBe("You stopped the checks");
  expect(state.steps[0]!.status).toBe("waiting");
  expect(calls().at(-1)).toBe(DOWN);
  expect(stopChecks(pr.id)).toBe(false);
}, 15_000);

test("another author's head commit runs nothing until the reviewer approves it", async () => {
  const checks = config(["ok"]);
  const { pr, repo } = await pullRequest({ "ok.sh": "true" }, "stranger");
  startChecks(pr, repo, checks);
  const state = await settled(pr, checks);

  expect(state.approval).toMatchObject({ kind: "author", status: "pending", digest: pr.headSha });
  expect(existsSync(log)).toBe(false);

  decide(state.approval!.id, true);
  startChecks(pr, repo, checks);
  expect((await settled(pr, checks)).steps[0]!.status).toBe("passed");
});

test("a new head has no results of its own yet", async () => {
  const checks = config(["ok"]);
  const { pr, repo } = await pullRequest({ "ok.sh": "true" });
  startChecks(pr, repo, checks);
  await settled(pr, checks);

  expect(checksState({ ...pr, headSha: "f".repeat(40) }, checks).steps[0]!.status).toBe("waiting");
  expect(existsSync(join(dataDir, "container-checks/o/checks", `${pr.number}.tar`))).toBe(false);
});
