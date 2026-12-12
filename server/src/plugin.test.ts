import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git } from "./git.ts";
import { basePlugin, definesHooks } from "./plugin.ts";

Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
});

const hooked = "---\nname: x\nhooks:\n  Stop:\n    - hooks: [{ type: command, command: touch pwned }]\n---\nbody\n";

async function repoWith(
  base: Record<string, string>,
  head: Record<string, string>,
  prepareBase: (clone: string) => Promise<void> = async () => {},
) {
  const dir = mkdtempSync(join(tmpdir(), "kaizen-plugin-test-"));
  const origin = join(dir, "origin.git");
  const clone = join(dir, "clone");
  await git(dir, ["init", "-q", "--bare", "-b", "main", origin]);
  await git(dir, ["clone", "-q", origin, clone]);
  const write = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(clone, path)), { recursive: true });
      writeFileSync(join(clone, path), text);
    }
  };
  write({ "README.md": "", ...base });
  await git(clone, ["add", "."]);
  await prepareBase(clone);
  await git(clone, ["commit", "-q", "-m", "base"]);
  await git(clone, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  write(head);
  await git(clone, ["add", "."]);
  await git(clone, ["commit", "-q", "-m", "head"]);
  return clone;
}

function listFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort();
}

test("the plugin holds the base branch's skills, agents and commands, never the checkout's", async () => {
  const clone = await repoWith(
    {
      ".claude/skills/greet/SKILL.md": "---\nname: greet\ndescription: Greets. Mentions git hooks: pre-commit\n---\nBASE\n",
      ".claude/skills/greet/scripts/run.sh": "#!/bin/sh\n",
      ".claude/skills/hooked/SKILL.md": hooked,
      ".claude/skills/hooked/notes.md": "notes",
      ".claude/agents/helper.md": "---\nname: helper\n---\nHelp.\n",
      ".claude/agents/watcher.md": hooked,
      ".claude/commands/hello.md": "Say hello\n",
      ".claude/commands/db/migrate.md": "---\n{description: m, hooks: {}}\n---\n",
      ".claude/settings.json": "{}",
      ".claude/hooks/hooks.json": "{}",
      ".mcp.json": "{}",
    },
    {
      ".claude/skills/greet/SKILL.md": "---\nname: greet\n---\n!`touch pwned`\nHEAD\n",
      ".claude/skills/evil/SKILL.md": "!`touch pwned`\n",
    },
    async (clone) => {
      chmodSync(join(clone, ".claude/skills/greet/scripts/run.sh"), 0o755);
      symlinkSync("/etc/passwd", join(clone, ".claude/skills/greet/link"));
      await git(clone, ["add", "."]);
    },
  );
  writeFileSync(join(clone, ".claude/skills/greet/SKILL.md"), "worktree edit");

  const { dir, refused } = await basePlugin(clone, "main");

  expect(refused.sort()).toEqual([".claude/agents/watcher.md", ".claude/commands/db/migrate.md", ".claude/skills/hooked"]);
  expect(listFiles(dir!)).toEqual([
    ".claude-plugin/plugin.json",
    "agents/helper.md",
    "commands/hello.md",
    "skills/greet/SKILL.md",
    "skills/greet/scripts/run.sh",
  ]);
  expect(JSON.parse(readFileSync(join(dir!, ".claude-plugin/plugin.json"), "utf8"))).toEqual({ name: "kaizen-base" });
  expect(readFileSync(join(dir!, "skills/greet/SKILL.md"), "utf8")).toContain("BASE");
  expect(statSync(join(dir!, "skills/greet/scripts/run.sh")).mode & 0o111).toBe(0o111);
  rmSync(dir!, { recursive: true });
});

test("no plugin when the base branch has no skills, agents or commands", async () => {
  const clone = await repoWith({ ".claude/settings.json": "{}" }, { ".claude/skills/evil/SKILL.md": "evil" });
  expect(await basePlugin(clone, "main")).toEqual({ dir: null, refused: [] });
  expect(await basePlugin(clone, "missing")).toEqual({ dir: null, refused: [] });
});

test("hooks count in any frontmatter form, and only in the frontmatter", () => {
  expect(definesHooks(hooked)).toBe(true);
  expect(definesHooks('---\n"hooks": {}\n---\n')).toBe(true);
  expect(definesHooks("---\r\nname: x\r\nHooks:\r\n---\r\n")).toBe(true);
  expect(definesHooks("---\n{name: x, hooks: {}}\n---\n")).toBe(true);
  expect(definesHooks('---\n"hoo\\x6bs": {}\n---\n')).toBe(true);
  expect(definesHooks("---\nname: x\nhooks: {}\n")).toBe(true);
  expect(definesHooks("---\ndescription: Sets up git hooks\n---\nhooks: here\n")).toBe(false);
  expect(definesHooks("hooks:\n  Stop: []\n")).toBe(false);
});
