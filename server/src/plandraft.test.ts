import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { agentConfigPath, loadAgentConfig } from "./agentconfig.ts";
import { insertSlice, listOpenPlanDrafts, saveRepo, updateSlice } from "./db.ts";
import { git } from "./git.ts";
import { readPlan } from "./plan.ts";
import { continuePlanDraft, createPlan, discardPlanDraft, draftWorktree, handBackPlanDraft, showPlanDraft, startPlanDraft } from "./plandraft.ts";
import { runtime } from "./sandbox.ts";
import type { Terminal } from "./terminal.ts";
import type { PlanDraft, Repo } from "./types.ts";

Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
});

const bin = mkdtempSync(join(tmpdir(), "kaizen-bin-"));
const program = (name: string, text: string) => {
  writeFileSync(join(bin, name), text);
  chmodSync(join(bin, name), 0o755);
};
program("mise", "#!/bin/sh\n[ \"$1\" = env ] && echo '{}'\nexit 0\n");
program("srt", '#!/bin/sh\nshift 3\nexec "$@"\n');

const { PATH, XDG_CONFIG_HOME } = process.env;
const real = { ...runtime };
beforeAll(() => {
  process.env.PATH = `${bin}:${PATH}`;
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "kaizen-xdg-"));
  Object.assign(runtime, { problems: async () => [], srt: [join(bin, "srt")] });
});
afterAll(() => {
  process.env.PATH = PATH;
  if (XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = XDG_CONFIG_HOME;
  Object.assign(runtime, real);
});

const fakeTerminal = () => {
  const opened: string[][] = [];
  let live: string | null = null;
  const terminal: Terminal = {
    problem: async () => null,
    open: async (_title, _cwd, _env, argv) => {
      opened.push(argv);
      live = `block:${opened.length}`;
      return live;
    },
    show: async (id) => id === live,
    close: async () => {
      live = null;
    },
  };
  return { terminal, opened, isOpen: () => live !== null };
};

let count = 0;
async function repoWithConfig(config: Record<string, unknown> = {}): Promise<Repo & { origin: string }> {
  const name = `drafts-${++count}`;
  const origin = mkdtempSync(join(tmpdir(), "kaizen-origin-"));
  await git(origin, ["init", "-q", "-b", "main"]);
  writeFileSync(join(origin, "DONE.md"), "| # | Slice | Status |\n|---|---|---|\n| 1 | Old | done |\n");
  writeFileSync(join(origin, "OPEN.md"), "| # | Slice | Status |\n|---|---|---|\n| 1 | Old | todo |\n");
  await git(origin, ["add", "."]);
  await git(origin, ["commit", "-q", "-m", "base"]);
  const clonePath = join(mkdtempSync(join(tmpdir(), "kaizen-clone-")), "c");
  // A local clone links the files in .git, and fails when a tool such as git-ai writes there after the commit.
  await git(origin, ["clone", "-q", "--no-local", origin, clonePath]);
  mkdirSync(dirname(agentConfigPath()), { recursive: true });
  writeFileSync(agentConfigPath(), JSON.stringify({ env: ["KEPT"], repos: { [`O/${name}`]: config } }));
  return { ...saveRepo({ owner: "o", repo: name, clonePath }), origin };
}

const PLAN = `# Plan

Tests that guard the work: \`e2e/\`, \`tests/smoke/\`

| # | Slice | Status | PR |
|---|---|---|---|
| 1 | First | todo | |
| 2 | Second | todo | |
`;

async function commitPlan(draft: PlanDraft, text = PLAN) {
  const cwd = draftWorktree(draft);
  writeFileSync(join(cwd, "docs/plans/checkout/PLAN.md"), text);
  writeFileSync(join(cwd, "docs/plans/checkout/NOTES.md"), "# Notes\n");
  writeFileSync(join(cwd, ".claude/skills/checkout/SKILL.md"), "---\nname: checkout\n---\n");
  await git(cwd, ["add", "."]);
  await git(cwd, ["commit", "-q", "-m", "plan"]);
}

test("a draft goes from a goal to a plan that Kaizen reads, on GitHub only once it is created", async () => {
  const checks = { compose: "/c.yml", steps: ["a"] };
  const repo = await repoWithConfig({ checks });
  const { terminal, opened, isOpen } = fakeTerminal();
  const draft = await startPlanDraft(repo, "me/checkout", "Replace the checkout", terminal);

  expect(draft).toMatchObject({ status: "terminal", baseRef: "main", branch: "me/checkout" });
  expect(opened[0]![1]).toContain("Replace the checkout");
  expect(existsSync(join(draftWorktree(draft), ".claude/skills/checkout/SKILL.md"))).toBe(true);
  expect((await showPlanDraft(draft.id))!.problems.join()).toContain("Not committed yet: docs/plans/checkout/PLAN.md");

  await commitPlan(draft);
  await expect(createPlan(draft.id, "0".repeat(40))).rejects.toThrow("Hand it back first");
  await handBackPlanDraft(draft.id, terminal);
  expect(isOpen()).toBe(false);

  const entry = { branch: "me/checkout", path: "docs/plans/checkout/PLAN.md", skill: "checkout", tests: ["e2e/", "tests/smoke/"] };
  const detail = (await showPlanDraft(draft.id))!;
  expect(detail).toMatchObject({ status: "review", problems: [], entry });
  expect(detail.files.map((f) => f.path)).toEqual([
    "docs/plans/checkout/PLAN.md",
    "docs/plans/checkout/NOTES.md",
    ".claude/skills/checkout/SKILL.md",
  ]);
  expect(detail.files[0]!.text).toBe(PLAN);
  expect(await git(repo.origin, ["branch", "--list", "me/checkout"])).toBe("");

  expect(await createPlan(draft.id, detail.sha!)).toMatchObject({ status: "created" });
  expect((await git(repo.origin, ["rev-parse", "me/checkout"])).trim()).toBe(detail.sha!);
  expect(JSON.parse(readFileSync(agentConfigPath(), "utf8"))).toEqual({
    env: ["KEPT"],
    repos: { [`O/${repo.repo}`]: { checks, plan: entry } },
  });
  const { config } = await loadAgentConfig("o", repo.repo);
  expect(await readPlan(repo, config.plan!, false)).toMatchObject({ next: 1, blocker: null, error: null });
  expect(existsSync(draftWorktree(draft))).toBe(false);
  expect(listOpenPlanDrafts().map((d) => d.id)).not.toContain(draft.id);
});

test("a plan with a problem, or one that changed after the review, is not created", async () => {
  const repo = await repoWithConfig();
  const { terminal } = fakeTerminal();
  const draft = await startPlanDraft(repo, "me/checkout", "x", terminal);
  await git(draftWorktree(draft), ["add", "."]);
  await git(draftWorktree(draft), ["commit", "-q", "-m", "templates"]);
  await handBackPlanDraft(draft.id, terminal);
  const template = (await showPlanDraft(draft.id))!;
  expect(template.problems).toEqual(['A file still has a "<!-- Fill in" comment of the template', "The plan has no table with slices"]);
  await expect(createPlan(draft.id, template.sha!)).rejects.toThrow("no table with slices");

  await commitPlan(draft, PLAN.replace("| 2 |", "| 1 |").replace("`e2e/`", "`/e2e`"));
  writeFileSync(join(draftWorktree(draft), "app.ts"), "1");
  await git(draftWorktree(draft), ["add", "."]);
  await git(draftWorktree(draft), ["commit", "-q", "-m", "code"]);
  writeFileSync(join(draftWorktree(draft), "loose.ts"), "1");
  expect((await showPlanDraft(draft.id))!.problems).toEqual([
    "Changes that no commit holds: loose.ts",
    "The branch changes more than the plan: app.ts",
    "Two slices have the same number",
    expect.stringContaining('"plan.tests" must be an array of paths'),
  ]);

  rmSync(join(draftWorktree(draft), "loose.ts"));
  await git(draftWorktree(draft), ["rm", "-q", "app.ts"]);
  await git(draftWorktree(draft), ["commit", "-q", "-m", "undo"]);
  await commitPlan(draft);
  const seen = (await showPlanDraft(draft.id))!;
  expect(seen.problems).toEqual([]);
  await git(draftWorktree(draft), ["commit", "-q", "--allow-empty", "-m", "later"]);
  await expect(createPlan(draft.id, seen.sha!)).rejects.toThrow("changed since you opened this page");
  expect(await git(repo.origin, ["branch", "--list", "me/checkout"])).toBe("");
});

test("a closed terminal opens again in the same session, and a discarded draft leaves nothing", async () => {
  const repo = await repoWithConfig();
  const { terminal, opened } = fakeTerminal();
  const draft = await startPlanDraft(repo, "me/checkout", "x", terminal);
  await expect(startPlanDraft(repo, "me/other", "x", terminal)).rejects.toThrow("current plan draft first");
  await continuePlanDraft(draft.id, terminal);
  expect(opened).toHaveLength(1);

  await handBackPlanDraft(draft.id, terminal);
  await continuePlanDraft(draft.id, terminal);
  const session = opened[0]![opened[0]!.indexOf("--session-id") + 1]!;
  expect(opened[1]!.slice(0, 3)).toEqual(["claude", "--resume", session]);

  await discardPlanDraft(draft.id, terminal);
  expect(existsSync(draftWorktree(draft))).toBe(false);
  expect(await git(repo.clonePath, ["branch", "--list", "me/checkout"])).toBe("");
  expect((await startPlanDraft(repo, "me/checkout", "again", terminal)).status).toBe("terminal");
});

test("a new plan waits until the repository's current one is done", async () => {
  const { terminal } = fakeTerminal();
  const open = await repoWithConfig({ plan: { branch: "main", path: "OPEN.md" } });
  await expect(startPlanDraft(open, "me/checkout", "x", terminal)).rejects.toThrow("Finish the plan on main first");
  const gone = await repoWithConfig({ plan: { branch: "main", path: "GONE.md" } });
  await expect(startPlanDraft(gone, "me/checkout", "x", terminal)).rejects.toThrow("Remove that plan from agents.json first");
  const done = await repoWithConfig({ plan: { branch: "main", path: "DONE.md" } });
  expect((await startPlanDraft(done, "me/checkout", "x", terminal)).status).toBe("terminal");
});

test("a branch git or agents.json refuses, or one that exists, starts no draft", async () => {
  const repo = await repoWithConfig();
  const { terminal, opened } = fakeTerminal();
  for (const branch of ["-x", "a..b", "a b", "x.lock", "me/"]) {
    await expect(startPlanDraft(repo, branch, "x", terminal)).rejects.toThrow("is not a branch name");
  }
  await git(repo.origin, ["branch", "me/taken"]);
  await expect(startPlanDraft(repo, "me/taken", "x", terminal)).rejects.toThrow("already exists");
  expect(opened).toEqual([]);
});

test("a terminal that does not open leaves no draft behind", async () => {
  const repo = await repoWithConfig();
  const broken: Terminal = { ...fakeTerminal().terminal, open: () => Promise.reject(new Error("no Rex")) };
  await expect(startPlanDraft(repo, "me/checkout", "x", broken)).rejects.toThrow("no Rex");
  expect(await git(repo.clonePath, ["branch", "--list", "me/checkout"])).toBe("");
  expect((await startPlanDraft(repo, "me/checkout", "x", fakeTerminal().terminal)).status).toBe("terminal");
});

test("no draft starts when no terminal can open", async () => {
  const repo = await repoWithConfig();
  const { terminal, opened } = fakeTerminal();
  await expect(startPlanDraft(repo, "me/checkout", "x", { ...terminal, problem: async () => "no Rex" })).rejects.toThrow("no Rex");
  expect(opened).toEqual([]);
  expect(listOpenPlanDrafts().filter((d) => d.repo === repo.repo)).toEqual([]);
});

test("the slices of an earlier plan do not count for the next one", async () => {
  const repo = await repoWithConfig();
  const old = insertSlice({ owner: "o", repo: repo.repo, number: 1, name: "Old", baseRef: "me/old", branch: "me/old-01", sessionId: "s" })!;
  updateSlice(old.id, { status: "ready" });
  const plan = await readPlan(repo, { branch: "main", path: "OPEN.md", skill: null, tests: [] }, false);
  expect(plan.items[0]).toMatchObject({ state: "todo", sliceId: null });
});
