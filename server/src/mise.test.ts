import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "./git.ts";
import { isMiseConfig, miseConfigChange, setsOnlyVersions } from "./mise.ts";

Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
});

function write(dir: string, files: Record<string, string>) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** A repo whose `base` branch holds `base`, checked out on a commit that replaces those files with `head`. */
async function checkout(base: Record<string, string>, head: Record<string, string>): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "kaizen-mise-"));
  await git(dir, ["init", "-q", "-b", "base"]);
  write(dir, base);
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "--allow-empty", "-m", "base"]);
  await git(dir, ["checkout", "-q", "-b", "head"]);
  await git(dir, ["rm", "-rq", "--ignore-unmatch", "."]);
  write(dir, head);
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "-q", "--allow-empty", "-m", "head"]);
  return dir;
}

test("knows the files mise reads as config", () => {
  const config = [
    "mise.toml",
    ".mise.toml",
    "mise.local.toml",
    ".mise.local.toml",
    "mise.dev.toml",
    "mise.dev.local.toml",
    ".tool-versions",
    ".miserc.toml",
    ".miserc.local.toml",
    ".config/miserc.toml",
    ".config/mise.toml",
    ".config/mise/config.toml",
    ".config/mise/conf.d/node.toml",
    "mise/config.toml",
    "mise/conf.d/a/mise.toml",
    ".mise/config.toml",
    ".mise/conf.d/b.toml",
  ];
  const other = ["lib/mise.toml", "mise.json", "mise/README.md", ".mise/conf.d/a/b/mise.toml", "mise-tasks/build", ".mise/tasks/build", ".config/mise/tasks/x", ".config/nvim/init.lua"];
  expect(config.filter(isMiseConfig)).toEqual(config);
  expect(other.filter(isMiseConfig)).toEqual([]);
});

test("the same config as the base, or none on either side, needs no approval", async () => {
  const config = { "mise.toml": '[tools]\nbun = "1.4"\n', ".tool-versions": "erlang 27\n", ".config/mise/conf.d/a.toml": "" };
  expect(await miseConfigChange(await checkout(config, { ...config, "a.txt": "changed" }), "base")).toBeNull();
  expect(await miseConfigChange(await checkout({ "a.txt": "a" }, { "a.txt": "b" }), "base")).toBeNull();
  expect(await miseConfigChange(await checkout({ ".mise/tasks/build": "a" }, { ".mise/tasks/build": "b" }), "base")).toBeNull();
});

test("a changed, added, removed or uncommitted config file needs approval, with its diff against the base", async () => {
  const dir = await checkout(
    { "mise.toml": '[tools]\nbun = "1.4"\n', ".tool-versions": "erlang 27\n" },
    { "mise.toml": '[tools]\nbun = "1.4"\n[env]\n_.source = "./x.sh"\n', ".config/mise/conf.d/a.toml": "[hooks]\n" },
  );
  write(dir, { "mise.local.toml": "[env]\nA = 1\n" });

  const need = await miseConfigChange(dir, "base");

  expect(need?.kind).toBe("mise-config");
  expect(need?.details.baseRef).toBe("base");
  expect(need?.details.files.map((f) => [f.path, f.status])).toEqual([
    [".config/mise/conf.d/a.toml", "added"],
    [".tool-versions", "deleted"],
    ["mise.local.toml", "added"],
    ["mise.toml", "modified"],
  ]);
  expect(need?.details.files[3]?.patch).toBe('@@ -1,2 +1,4 @@\n [tools]\n bun = "1.4"\n+[env]\n+_.source = "./x.sh"\n');
  expect(need?.details.files[1]?.patch).toBe("@@ -1 +0,0 @@\n-erlang 27\n");
  expect(need?.reason).toBe(
    "The mise config differs from base (.config/mise/conf.d/a.toml, .tool-versions, mise.local.toml and 1 more), " +
      "and mise runs commands it names. Approve the change before Kaizen runs mise on it",
  );
});

test("a base branch that was never fetched has no config", async () => {
  const dir = await checkout({}, { "mise.toml": "" });
  expect((await miseConfigChange(dir, "refs/remotes/origin/gone"))?.details.files.map((f) => f.status)).toEqual(["added"]);
});

test("a config folder behind a symlink is read through it", async () => {
  const dir = await checkout({ ".config/mise/config.toml": "a" }, { "elsewhere/config.toml": "b" });
  rmSync(join(dir, ".config"), { recursive: true, force: true });
  mkdirSync(join(dir, ".config"));
  symlinkSync(join(dir, "elsewhere"), join(dir, ".config/mise"));

  const need = await miseConfigChange(dir, "base");

  expect(need?.details.files.map((f) => [f.path, f.status])).toEqual([[".config/mise/config.toml", "modified"]]);
});

test("the digest names the checkout's config alone, and changes with it", async () => {
  const head = { "mise.toml": "[env]\nA = 2\n" };
  const first = await miseConfigChange(await checkout({ "mise.toml": "[env]\nA = 1\n" }, head), "base");
  const otherBase = await miseConfigChange(await checkout({}, head), "base");
  const changed = await miseConfigChange(await checkout({}, { "mise.toml": "[env]\nA = 3\n" }), "base");
  const renamed = await miseConfigChange(await checkout({}, { ".mise.toml": "[env]\nA = 2\n" }), "base");

  expect(first!.digest).toMatch(/^[0-9a-f]{64}$/);
  expect(otherBase!.digest).toBe(first!.digest);
  expect(changed!.digest).not.toBe(first!.digest);
  expect(renamed!.digest).not.toBe(first!.digest);
});

test("only plain versions of registry tools count as a version change", async () => {
  const base = '[tools]\nbun = "1.4"\n"npm:x" = "1"\n[env]\nA = "1"\n';
  const only = async (head: Record<string, string>) => setsOnlyVersions(await checkout({ "mise.toml": base }, head), "HEAD", "base");
  const tools = (line: string) => ({ "mise.toml": base.replace("[env]", `${line}\n[env]`) });
  expect(await only(tools('caddy = "2.10.2"\nnode = ["24", "lts"]'))).toBe(true);
  expect(await only({ "mise.toml": base.replace("1.4", "1.5").replace('"npm:x" = "1"\n', "") })).toBe(true);
  for (const line of [
    '"npm:y" = "1"',
    '"npm:x" = "2"',
    'node = "path:/tmp/x"',
    `node = "{{ exec(command='id') }}"`,
    'node = { version = "24", postinstall = "id" }',
    'node = "24"\n[hooks]\nenter = "id"',
  ]) {
    expect(await only(line.startsWith('"npm:x"') ? { "mise.toml": base.replace('"npm:x" = "1"', line) } : tools(line))).toBe(false);
  }
  expect(await only({ "mise.toml": base.replace('A = "1"', 'A = "2"') })).toBe(false);
  expect(await only({ "mise.toml": base, ".tool-versions": "node 24\n" })).toBe(false);
  expect(await only({ "mise.toml": "not toml" })).toBe(false);
});
