import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentConfigPath } from "./agentconfig.ts";
import { getRepo, getSlice, listSliceEvents, listWaitingSlices, saveRepo } from "./db.ts";
import { git } from "./git.ts";
import { openPullRequestIn } from "./github.ts";
import { runtime } from "./sandbox.ts";
import { approveSliceMise, continueInTerminal, discardSlice, handBack, openSlicePullRequest, replyToSlice, showSlice, sliceWorktree, startSlice, stopSlice } from "./slice.ts";
import { rex } from "./terminal.ts";
import type { CheckStep, Repo } from "./types.ts";

Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), "kaizen-xdg-")),
});

// Stand-ins: `claude` runs turn n as the script `<n>.sh` in the worktree and prints its last line as the report;
// `docker` runs a step as the script `<step>.sh` of the checkout.
const bin = mkdtempSync(join(tmpdir(), "kaizen-bin-"));
const turns = join(bin, "turns");
const program = (name: string, text: string) => {
  writeFileSync(join(bin, name), text);
  chmodSync(join(bin, name), 0o755);
};
program(
  "claude",
  `#!/bin/sh
n=$(($(cat ${turns}/count 2>/dev/null || echo 0) + 1)); echo $n > ${turns}/count
printf '%s\\n' "$@" > ${turns}/$n.args; cat > ${turns}/$n.prompt
echo '{"type":"assistant","message":{"content":[{"type":"text","text":"working"}]}}'
report=$(sh ${turns}/$n.sh | tail -1)
printf '{"type":"result","structured_output":%s}\\n' "$report"
`,
);
program("docker", '#!/bin/sh\nshift 7\n[ "$1" = run ] || exit 0\ncd "$CHECKOUT" && exec sh "./$4.sh"\n');
program("mise", "#!/bin/sh\n[ \"$1\" = env ] && echo '{}'\nexit 0\n");

// `rex` keeps the script it is given as `rex.sh`, and knows one block, closed once `closed` exists.
program(
  "rex",
  `#!/bin/sh
echo "$1 $2 $3" >> ${bin}/rex.log
case "$1 $2" in
  "window new") rm -f ${bin}/closed; for last; do :; done; cp "$last" ${bin}/rex.sh; echo '{"block_ids":["block:1"]}' ;;
  "block inspect") [ -e ${bin}/closed ] && exit 1; echo '{"block":{"window_id":"window:1"}}' ;;
  "block close") [ -e ${bin}/closed ] && exit 1; touch ${bin}/closed ;;
esac
`,
);

const path = process.env.PATH;
const real = { ...runtime };
beforeAll(() => {
  process.env.PATH = `${bin}:${path}`;
  process.env.SLICE_TOKEN = "secret";
  const srt = join(bin, "srt");
  program("srt", '#!/bin/sh\nshift 3\nexec "$@"\n');
  Object.assign(runtime, { problems: async () => [], srt: [srt] });
});
afterAll(() => {
  process.env.PATH = path;
  delete process.env.SLICE_TOKEN;
  Object.assign(runtime, real);
});

const PLAN = "| # | Slice | Status | PR |\n|---|---|---|---|\n| 1 | First Thing | todo | |\n| 2 | Second | todo | |\n";

let count = 0;
async function repoWithPlan(scripts: string[], check = "test -f good", files: Record<string, string> = {}): Promise<Repo & { origin: string }> {
  const name = `slices-${++count}`;
  mkdirSync(turns, { recursive: true });
  writeFileSync(join(turns, "count"), "0");
  for (const [i, script] of scripts.entries()) writeFileSync(join(turns, `${i + 1}.sh`), script);
  const origin = mkdtempSync(join(tmpdir(), "kaizen-origin-"));
  await git(origin, ["init", "-q", "-b", "main"]);
  mkdirSync(join(origin, "tests"));
  writeFileSync(join(origin, "PLAN.md"), PLAN);
  writeFileSync(join(origin, "ok.sh"), `echo checked; ${check}`);
  writeFileSync(join(origin, "tests/old.ts"), "1");
  for (const [path, text] of Object.entries(files)) writeFileSync(join(origin, path), text);
  await git(origin, ["add", "."]);
  await git(origin, ["commit", "-q", "-m", "base"]);
  await git(origin, ["branch", "work"]);
  const clonePath = join(mkdtempSync(join(tmpdir(), "kaizen-clone-")), "c");
  // A local clone links the files in .git, and fails when a tool such as git-ai writes there after the commit.
  await git(origin, ["clone", "-q", "--no-local", origin, clonePath]);
  // Agents do not get the `GIT_*` variables above.
  await git(clonePath, ["config", "user.name", "t"]);
  await git(clonePath, ["config", "user.email", "t@example.com"]);
  mkdirSync(join(process.env.XDG_CONFIG_HOME!, "kaizen"), { recursive: true });
  const checks = { compose: join(bin, "c.yml"), steps: ["ok"], env: ["SLICE_TOKEN"], lock: { step: "lock", manifest: "package.json", lockfile: "app.lock" } };
  const plan = { branch: "work", path: "PLAN.md", skill: "migration", tests: ["tests/"] };
  writeFileSync(agentConfigPath(), JSON.stringify({ repos: { [`o/${name}`]: { checks, plan } } }));
  return { ...saveRepo({ owner: "o", repo: name, clonePath }), origin };
}

async function settled(id: number) {
  while (getSlice(id)!.status === "running") await Bun.sleep(20);
  return (await showSlice(id))!;
}

const report = (done: boolean, summary = "s") => `echo '${JSON.stringify({ done, title: "T", summary })}'`;
const commit = (file: string) => `mkdir -p "$(dirname ${file})"; echo x >> ${file}; git add . >&2; git commit -qm ${file} >&2`;
const prompt = (turn: number) => readFileSync(join(turns, `${turn}.prompt`), "utf8");
const args = (turn: number) => readFileSync(join(turns, `${turn}.args`), "utf8").split("\n");

test("failed checks go back to the agent in the same session until they pass", async () => {
  const repo = await repoWithPlan([`${commit("bad")}; ${report(true)}`, `${commit("good")}; ${report(true, "done now")}`]);
  const started = await startSlice(repo, 1);
  expect(started).toMatchObject({ status: "running", branch: "work-01-first-thing", baseRef: "work" });
  const slice = await settled(started.id);

  expect(slice).toMatchObject({ status: "ready", title: "T", summary: "done now", error: null, testsChanged: [] });
  const steps = slice.events.filter((e) => e.kind === "check").map((e) => (JSON.parse(e.text) as CheckStep).status);
  expect(steps).toEqual(["running", "failed", "running", "passed"]);
  expect(prompt(1)).toContain('Do slice 1, "First Thing"');
  expect(prompt(2)).toContain('"ok" failed');
  const session = args(1)[args(1).indexOf("--session-id") + 1]!;
  expect(args(2)[args(2).indexOf("--resume") + 1]).toBe(session);
  expect(await git(repo.origin, ["branch", "--list", started.branch])).toBe("");
});

test("the slice fails after three attempts and keeps its commits", async () => {
  const turn = `${commit("bad")}; ${report(true)}`;
  const slice = await settled((await startSlice(await repoWithPlan([turn, turn, turn]), 1)).id);
  expect(slice.status).toBe("failed");
  expect(slice.error).toStartWith("The ok check still fails after 3 attempts");
  expect(slice.endSha).not.toBe(slice.startSha);
  expect(existsSync(join(turns, "count")) && readFileSync(join(turns, "count"), "utf8").trim()).toBe("3");
});

test("a question waits for the reviewer, whose reply resumes the session", async () => {
  const repo = await repoWithPlan([report(false, "A or B?"), `${commit("good")}; ${report(true)}`]);
  const { id } = await startSlice(repo, 1);
  expect(await settled(id)).toMatchObject({ status: "asking", summary: "A or B?" });
  expect(listWaitingSlices({ workspace: "work", login: "me" }).map((s) => s.id)).toContain(id);
  expect(listWaitingSlices({ workspace: "personal", login: "me" }).map((s) => s.id)).not.toContain(id);
  expect(startSlice(repo, 1)).rejects.toThrow("Finish slice 1 first");

  replyToSlice(id, "B");
  expect(() => replyToSlice(id, "again")).toThrow("still working");
  expect((await settled(id)).status).toBe("ready");
  expect(prompt(2)).toStartWith("B");
  expect(listSliceEvents(id).filter((e) => e.kind === "user").map((e) => e.text)).toEqual(["B"]);
});

test("loose changes and a report without commits go back to the agent", async () => {
  const repo = await repoWithPlan([report(true), `echo x > good; ${report(true)}`, `${commit("good")}; ${report(true)}`]);
  expect((await settled((await startSlice(repo, 1)).id)).status).toBe("ready");
  expect(prompt(2)).toContain("made no commits");
  expect(prompt(3)).toContain("good");
});

test("the checks do not run on commits that change where a token can be sent", async () => {
  const repo = await repoWithPlan([`${commit("web/.npmrc")}; ${report(true)}`]);
  const slice = await settled((await startSlice(repo, 1)).id);
  expect(slice.status).toBe("failed");
  expect(slice.error).toContain("web/.npmrc, which can send SLICE_TOKEN");
  expect(slice.events.some((e) => e.kind === "check")).toBe(false);
});

const manifest = (packages: Record<string, string>) => JSON.stringify({ dependencies: packages });
const withPackages = {
  "package.json": manifest({ next: "^15", react: "^18" }),
  "app.lock": "old",
  "lock.sh": "grep -q nope package.json && { echo no such package; exit 1; }; cp package.json app.lock",
};
const setPackages = (packages: Record<string, string>) =>
  `echo '${manifest(packages)}' > package.json; git commit -qam packages >&2; ${report(true)}`;

test("a slice that changes packages gets its lockfile updated, committed and checked", async () => {
  const wrong = setPackages({ nope: "^1" });
  const right = setPackages({ react: "^19", vite: "^8" });
  const repo = await repoWithPlan([wrong, right], "cmp package.json app.lock", withPackages);
  const slice = await settled((await startSlice(repo, 1)).id);

  expect(slice).toMatchObject({ status: "ready", error: null });
  expect(slice.packages).toEqual([
    { name: "next", from: "^15", to: null },
    { name: "react", from: "^18", to: "^19" },
    { name: "vite", from: null, to: "^8" },
  ]);
  expect(prompt(1)).toContain("Kaizen updates and commits app.lock");
  expect(prompt(2)).toContain("no such package");
  const cwd = sliceWorktree(slice);
  expect((await git(cwd, ["log", "-1", "--format=%s", "--name-only"])).trim()).toBe("chore: update app.lock\n\napp.lock");
  expect((await git(cwd, ["rev-parse", "HEAD"])).trim()).toBe(slice.endSha!);
  const steps = slice.events.filter((e) => e.kind === "check").map((e) => JSON.parse(e.text) as CheckStep);
  expect(steps.filter((s) => s.status !== "running").map((s) => `${s.name} ${s.status}`)).toEqual(["lock failed", "lock passed", "ok passed"]);
});

test("a lockfile that is a symlink is not written through", async () => {
  const outside = join(mkdtempSync(join(tmpdir(), "kaizen-outside-")), "f");
  writeFileSync(outside, "mine");
  const link = `ln -sf ${outside} app.lock; git add . >&2; ${setPackages({ vite: "^8" })}`;
  const files = { ...withPackages, "lock.sh": "rm app.lock; echo new > app.lock" };
  const slice = await settled((await startSlice(await repoWithPlan([link], "true", files), 1)).id);
  expect(slice).toMatchObject({ status: "failed", error: "app.lock is a symlink or not a file" });
  expect(readFileSync(outside, "utf8")).toBe("mine");
});

test("changes to tests that existed before are named, new tests are not", async () => {
  const repo = await repoWithPlan([`${commit("good")}; ${commit("tests/new.ts")}; ${commit("tests/old.ts")}; ${report(true)}`]);
  expect((await settled((await startSlice(repo, 1)).id)).testsChanged).toEqual(["tests/old.ts"]);
});

test("stopping ends the agent, and discarding frees the slice to start again", async () => {
  const repo = await repoWithPlan(["exec sleep 30"]);
  const { id, branch } = await startSlice(repo, 1);
  while (!listSliceEvents(id).some((e) => e.kind === "text")) await Bun.sleep(20);
  expect(discardSlice(id)).rejects.toThrow("still working");
  expect(stopSlice(id)).toBe(true);
  const slice = await settled(id);
  expect(slice).toMatchObject({ status: "failed", error: "You stopped the slice" });
  expect(listWaitingSlices({ workspace: "work", login: "me" }).map((s) => s.id)).not.toContain(id);

  while (stopSlice(id)) await Bun.sleep(5);
  await discardSlice(id);
  expect(existsSync(sliceWorktree(slice))).toBe(false);
  expect(await git(repo.clonePath, ["branch", "--list", branch])).toBe("");
  writeFileSync(join(turns, "2.sh"), report(false));
  expect((await settled((await startSlice(repo, 1)).id)).status).toBe("asking");
}, 15_000);

test("opening pushes the branch, adds the draft to Kaizen and removes the worktree", async () => {
  const repo = await repoWithPlan([`${commit("good")}; ${report(true, "body")}`]);
  const slice = await settled((await startSlice(repo, 1)).id);
  const created: unknown[] = [];
  const url = `https://github.com/o/${repo.repo}/pull/5`;
  const meta = {
    title: "T", author: "a", state: "OPEN", isDraft: true, baseRef: "work", headRef: slice.branch, headSha: slice.endSha!,
    isCrossRepository: false, headRepo: `o/${repo.repo}`, maintainerCanModify: false, body: "body",
  };
  const pr = await openSlicePullRequest(slice.id, async (_, input) => (created.push(input), url), async () => meta);

  expect(created).toEqual([{ base: "work", head: slice.branch, title: "T", body: "body" }]);
  expect((await git(repo.origin, ["rev-parse", slice.branch])).trim()).toBe(slice.endSha!);
  expect(getSlice(slice.id)).toMatchObject({ status: "opened", prId: pr.id });
  expect(existsSync(sliceWorktree(slice))).toBe(false);
  expect(openSlicePullRequest(slice.id)).rejects.toThrow("already opened");

  const merged = async () => ({ ...meta, state: "MERGED", isDraft: false });
  expect((await showSlice(slice.id, false, merged))!.pr).toMatchObject({ number: 5, state: "OPEN", isDraft: true });
  expect((await showSlice(slice.id, true, merged))!.pr).toMatchObject({ state: "MERGED", isDraft: false });
  expect((await showSlice(slice.id))!.pr).toMatchObject({ state: "MERGED" });
});

test("a reply after the pull request is opened goes on in the same session and is pushed to it", async () => {
  const more = `${commit("more")}; ${report(true, "both")}`;
  const repo = await repoWithPlan([`${commit("good")}; ${report(true, "first")}`, more, report(true, "nothing to do")]);
  const { id, branch } = await settled((await startSlice(repo, 1)).id);
  const url = `https://github.com/o/${repo.repo}/pull/6`;
  const github = { state: "OPEN", body: "first" };
  const fetchMeta = async () => ({
    title: "T", author: "a", isDraft: true, baseRef: "work", headRef: branch, headSha: (await git(repo.origin, ["rev-parse", branch])).trim(),
    isCrossRepository: false, headRepo: `o/${repo.repo}`, maintainerCanModify: false, ...github,
  });
  const describe = async (_: unknown, __: string, body: string) => void (github.body = body);
  await openSlicePullRequest(id, async () => url, fetchMeta);
  await git(repo.origin, ["checkout", "-q", branch]);
  await git(repo.origin, ["commit", "-q", "--allow-empty", "-m", "on GitHub"]);
  await git(repo.origin, ["checkout", "-q", "main"]);

  replyToSlice(id, "add more");
  const ready = await settled(id);
  expect(ready).toMatchObject({ status: "ready", summary: "both" });
  expect(args(2)).toContain("--resume");
  expect(prompt(2)).toStartWith("add more");
  expect(await git(repo.clonePath, ["log", "--format=%s", "-2", branch])).toBe("more\non GitHub\n");
  expect(discardSlice(id)).rejects.toThrow("has a pull request");

  await openSlicePullRequest(id, async () => "no second one", fetchMeta, describe);
  expect(await showSlice(id)).toMatchObject({ status: "opened", pr: { url, headSha: ready.endSha } });
  expect(github.body).toBe("both");

  replyToSlice(id, "anything else?");
  expect((await settled(id)).status).toBe("opened");
  expect(existsSync(sliceWorktree(ready))).toBe(false);

  github.state = "MERGED";
  await showSlice(id, true, fetchMeta);
  expect(() => replyToSlice(id, "x")).toThrow("pull request is merged");
});

test("the next slice starts after a merge on GitHub that left commits unpushed", async () => {
  const work = (file: string) => `${commit(file)}; ${report(true)}`;
  const repo = await repoWithPlan([work("good"), work("more"), work("good")]);
  const { id, branch, endSha } = await settled((await startSlice(repo, 1)).id);
  const github = {
    title: "T", author: "a", state: "OPEN", isDraft: true, baseRef: "work", headRef: branch, headSha: endSha!,
    isCrossRepository: false, headRepo: `o/${repo.repo}`, maintainerCanModify: false, body: "s",
  };
  const fetchMeta = async () => github;
  await openSlicePullRequest(id, async () => `https://github.com/o/${repo.repo}/pull/7`, fetchMeta);
  replyToSlice(id, "more");
  expect((await settled(id)).status).toBe("ready");

  github.state = "MERGED";
  const next = await startSlice(repo, 2, fetchMeta);
  expect((await settled(next.id)).status).toBe("ready");
  expect(getSlice(id)!.status).toBe("opened");
});

test("a slice's agent runs in auto mode without a sandbox, and a plain tool version needs no approval", async () => {
  const tools = `printf '[tools]\\ncaddy = "2.10.2"\\n' > mise.toml; git add . >&2; git commit -qm tools >&2`;
  const repo = await repoWithPlan([`${tools}; ${report(false, "A or B?")}`, `${commit("good")}; ${report(true)}`]);
  const { id } = await startSlice(repo, 1);
  expect((await settled(id)).mise).toBeNull();
  expect(args(1)[args(1).indexOf("--permission-mode") + 1]).toBe("auto");
  expect(args(1)).toContain("Bash(git push:*)");
  expect(args(1)[args(1).indexOf("--permission-prompts") + 1]).toBe("none");
  expect(JSON.parse(args(1)[args(1).indexOf("--settings") + 1]!)).toEqual({ permissions: {} });
  replyToSlice(id, "B");
  expect((await settled(id)).status).toBe("ready");
});

test("a changed mise config waits for approval, and the reply it held back then goes to the agent", async () => {
  const tools = `printf '[env]\\n_.source = "./x.sh"\\n' > mise.toml; git add . >&2; git commit -qm tools >&2`;
  const repo = await repoWithPlan([`${tools}; ${report(false, "A or B?")}`, `${commit("good")}; ${report(true)}`]);
  const { id } = await startSlice(repo, 1);
  const { mise } = await settled(id);
  expect(mise!.details.files.map((f) => f.path)).toEqual(["mise.toml"]);

  replyToSlice(id, "B");
  expect(await settled(id)).toMatchObject({ status: "failed", error: expect.stringContaining("Approve the change") });
  expect(readFileSync(join(turns, "count"), "utf8").trim()).toBe("1");
  expect(approveSliceMise(id, "other")).rejects.toThrow("changed since you opened this page");

  await approveSliceMise(id, mise!.digest);
  expect(await settled(id)).toMatchObject({ status: "ready", mise: null });
  expect(prompt(2)).toStartWith("B");
});

test("a terminal resumes the session without the server's variables, and handing back reports and checks again", async () => {
  const repo = await repoWithPlan([`${commit("bad")}; ${report(false, "?")}`, `${commit("good")}; ${report(true, "both")}`]);
  const { id } = await startSlice(repo, 1);
  const asking = await settled(id);
  writeFileSync(join(bin, "rex.log"), "");

  expect(await continueInTerminal(id)).toMatchObject({ status: "terminal", error: null });
  const script = readFileSync(join(bin, "rex.sh"), "utf8");
  const session = args(1)[args(1).indexOf("--session-id") + 1]!;
  expect(script).toContain(`'--resume' '${session}'`);
  expect(script).toContain("exec env -i ");
  expect(script).not.toContain("SLICE_TOKEN");
  expect(script).not.toContain("'-p'");

  expect(() => replyToSlice(id, "x")).toThrow("Hand it back first");
  expect(openSlicePullRequest(id)).rejects.toThrow("Hand it back first");
  await continueInTerminal(id);
  expect(readFileSync(join(bin, "rex.log"), "utf8")).toContain("focus window:1");

  await git(sliceWorktree(asking), ["commit", "-q", "--allow-empty", "-m", "by hand"]);
  await handBack(id);
  expect(existsSync(join(bin, "closed"))).toBe(true);
  expect(await settled(id)).toMatchObject({ status: "ready", summary: "both" });
  expect(args(2)[args(2).indexOf("--resume") + 1]).toBe(session);
  expect(listSliceEvents(id).filter((e) => e.kind === "terminal")).toHaveLength(2);
  expect(handBack(id)).rejects.toThrow("not open in a terminal");
});

test("handing back a ready slice that did not change leaves it ready without another run", async () => {
  const repo = await repoWithPlan([`${commit("good")}; ${report(true)}`, report(true, "again"), report(false, "?")]);
  const { id } = await startSlice(repo, 1);
  const { summary, ...ready } = await settled(id);
  const checked = listSliceEvents(id).filter((e) => e.kind === "check").length;
  const cwd = sliceWorktree(ready);

  await continueInTerminal(id);
  expect(await handBack(id)).toMatchObject({ status: "ready", summary });
  expect(readFileSync(join(turns, "count"), "utf8").trim()).toBe("1");
  expect(listSliceEvents(id).filter((e) => e.kind === "check")).toHaveLength(checked);

  await continueInTerminal(id);
  await git(cwd, ["commit", "-q", "--allow-empty", "-m", "by hand"]);
  await handBack(id);
  expect(await settled(id)).toMatchObject({ status: "ready", summary: "again" });
  expect(listSliceEvents(id).filter((e) => e.kind === "terminal").at(-1)!.text).toBe("You handed the slice back with 1 new commit");

  replyToSlice(id, "x");
  expect((await settled(id)).status).toBe("asking");
  writeFileSync(join(turns, "4.sh"), report(true, "answered"));
  await continueInTerminal(id);
  await handBack(id);
  expect(await settled(id)).toMatchObject({ status: "ready", summary: "answered" });
});

test("continuing in a terminal stops the agent first, and a closed terminal opens again", async () => {
  const repo = await repoWithPlan(["exec sleep 30"]);
  const { id } = await startSlice(repo, 1);
  while (!listSliceEvents(id).some((e) => e.kind === "text")) await Bun.sleep(20);
  expect((await continueInTerminal(id)).status).toBe("terminal");
  writeFileSync(join(bin, "closed"), "");
  writeFileSync(join(bin, "rex.log"), "");
  await continueInTerminal(id);
  expect(readFileSync(join(bin, "rex.log"), "utf8")).toContain("window new Slice 1: First Thing");
  await discardSlice(id);
  expect(existsSync(join(bin, "closed"))).toBe(true);
}, 15_000);

test("the agent works on when no terminal can open", async () => {
  const repo = await repoWithPlan([`sleep 1; ${commit("good")}; ${report(true)}`]);
  const { id } = await startSlice(repo, 1);
  while (!listSliceEvents(id).some((e) => e.kind === "text")) await Bun.sleep(20);
  await expect(continueInTerminal(id, { ...rex, problem: async () => "no Rex" })).rejects.toThrow("no Rex");
  expect((await settled(id)).status).toBe("ready");
});

/** A slice with a pull request on GitHub, whose state `github` holds, and a commit made after it that was not pushed. */
async function sliceBehindItsPullRequest(...after: string[]) {
  const work = (file: string) => `${commit(file)}; ${report(true)}`;
  const repo = await repoWithPlan([work("good"), work("more"), ...after]);
  const { id, branch, endSha } = await settled((await startSlice(repo, 1)).id);
  const github = {
    title: "T", author: "a", state: "OPEN", isDraft: true, baseRef: "work", headRef: branch, headSha: endSha!,
    isCrossRepository: false, headRepo: `o/${repo.repo}`, maintainerCanModify: false, body: "s",
  };
  const fetchMeta = async () => github;
  await openSlicePullRequest(id, async () => `https://github.com/o/${repo.repo}/pull/8`, fetchMeta);
  replyToSlice(id, "more");
  const ready = await settled(id);
  return { repo, id, branch, ready, github, fetchMeta };
}

test("a slice whose pull request closed ends on refresh and keeps its commits, which a new start does not reset", async () => {
  const { repo, id, branch, ready, github, fetchMeta } = await sliceBehindItsPullRequest();
  github.state = "CLOSED";
  const ended = await showSlice(id, true, fetchMeta);
  expect(ended).toMatchObject({ status: "opened", error: expect.stringContaining(`local branch ${branch}`) });
  expect(existsSync(sliceWorktree(ready))).toBe(false);

  await git(repo.origin, ["branch", "-D", branch]);
  await expect(startSlice(repo, 1, fetchMeta)).rejects.toThrow("has 1 commit that GitHub lacks");
  expect((await git(repo.clonePath, ["rev-parse", branch])).trim()).toBe(ready.endSha!);
});

test("a merged slice with loose changes stays until it is discarded, which keeps its branch", async () => {
  const { repo, id, branch, ready, github, fetchMeta } = await sliceBehindItsPullRequest();
  writeFileSync(join(sliceWorktree(ready), "loose"), "1");
  github.state = "MERGED";
  expect((await showSlice(id, true, fetchMeta))!.status).toBe("ready");
  await discardSlice(id);
  expect(getSlice(id)!.status).toBe("opened");
  expect((await git(repo.clonePath, ["rev-parse", branch])).trim()).toBe(ready.endSha!);
});

test("what the base branch brought into a slice is not the slice's own change", async () => {
  const { repo, id, branch, github, fetchMeta } = await sliceBehindItsPullRequest(`${commit("last")}; ${report(true)}`);
  await openSlicePullRequest(id, async () => "", fetchMeta, async () => {});
  await git(repo.origin, ["checkout", "-q", "work"]);
  writeFileSync(join(repo.origin, ".npmrc"), "x");
  writeFileSync(join(repo.origin, "tests/old.ts"), "2");
  await git(repo.origin, ["add", "."]);
  await git(repo.origin, ["commit", "-q", "-m", "reviewed"]);
  await git(repo.origin, ["checkout", "-q", branch]);
  await git(repo.origin, ["merge", "-q", "--no-edit", "work"]);
  github.headSha = (await git(repo.origin, ["rev-parse", "HEAD"])).trim();
  await git(repo.origin, ["checkout", "-q", "main"]);

  replyToSlice(id, "last");
  expect(await settled(id)).toMatchObject({ status: "ready", error: null, testsChanged: [] });
});

test("a mise config that no commit holds can be approved", async () => {
  const repo = await repoWithPlan([`printf '[env]\\nA = "1"\\n' > mise.toml; ${report(false, "?")}`, `${commit("good")}; ${report(true)}`]);
  const { id } = await startSlice(repo, 1);
  const { mise } = await settled(id);
  expect(mise!.details.files.map((f) => f.path)).toEqual(["mise.toml"]);
  replyToSlice(id, "go on");
  expect((await settled(id)).error).toContain("Approve the change");
  await approveSliceMise(id, mise!.digest);
  expect(await settled(id)).toMatchObject({ status: "ready", mise: null });
});

test("an agent stopped before it did anything starts again in a new session", async () => {
  const repo = await repoWithPlan([`${commit("good")}; ${report(true)}`]);
  program("mise", "#!/bin/sh\nsleep 1; [ \"$1\" = env ] && echo '{}'\nexit 0\n");
  const { id } = await startSlice(repo, 1);
  const { sessionId } = getSlice(id)!;
  await expect(continueInTerminal(id)).rejects.toThrow("has not started");
  expect(getSlice(id)!.status).toBe("running");
  stopSlice(id);
  await settled(id);
  program("mise", "#!/bin/sh\n[ \"$1\" = env ] && echo '{}'\nexit 0\n");
  replyToSlice(id, "again");
  expect((await settled(id)).status).toBe("ready");
  expect(args(1)[args(1).indexOf("--session-id") + 1]).toBe(getSlice(id)!.sessionId);
  expect(getSlice(id)!.sessionId).not.toBe(sessionId);
});

test("an agent goes on when the terminal it was stopped for does not open", async () => {
  const repo = await repoWithPlan(["exec sleep 30", `${commit("good")}; ${report(true)}`]);
  const { id } = await startSlice(repo, 1);
  while (!listSliceEvents(id).some((e) => e.kind === "text")) await Bun.sleep(20);
  await expect(continueInTerminal(id, { ...rex, open: () => Promise.reject(new Error("no session")) })).rejects.toThrow("no session");
  expect((await settled(id)).status).toBe("ready");
  expect(prompt(2)).toStartWith("Kaizen interrupted you");
}, 15_000);

test("a slice being discarded cannot be handed back", async () => {
  const repo = await repoWithPlan([`${commit("good")}; ${report(true)}`]);
  const { id } = await settled((await startSlice(repo, 1)).id);
  await continueInTerminal(id);
  const discarded = discardSlice(id);
  await expect(handBack(id)).rejects.toThrow("still opening, discarding");
  await discarded;
  expect(getSlice(id)!.status).toBe("discarded");
});

test("the pull request gh says is already open is found in its message", () => {
  const url = "https://github.com/o/r/pull/3";
  expect(openPullRequestIn(`a pull request for branch "x" into branch "y" already exists:\n${url}`)).toBe(url);
  expect(openPullRequestIn("HTTP 502")).toBeNull();
});

test("a repo is found whatever the case of its name", async () => {
  const repo = await repoWithPlan([]);
  expect(getRepo("O", repo.repo.toUpperCase())).toMatchObject({ owner: "o", repo: repo.repo });
});
