import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ApprovalNeed } from "./approvals.ts";
import { git } from "./git.ts";
import type { ChangedFile } from "./types.ts";

// The files mise reads in a project directory (mise.jdx.dev/configuration.html), `<env>` and `.local` forms included.
const DIR = String.raw`(?:\.?mise|\.config/mise)`;
const CONFIG = new RegExp(
  String.raw`^(?:\.?mise(?:\.[^/]+)?\.toml|\.tool-versions|\.miserc(?:\.local)?\.toml|\.config/miserc\.toml|\.config/mise(?:\.[^/]+)?\.toml|` +
    String.raw`${DIR}/(?:(?:config|mise)(?:\.[^/]+)?\.toml|conf\.d/[^/]+\.toml|conf\.d/[^/]+/mise(?:\.[^/]+)?\.toml))$`,
);
const CONFIG_DIR = new RegExp(String.raw`^(?:\.config|${DIR}(?:/conf\.d(?:/[^/]+)?)?)$`);

/** Returns the folders `mise install` writes under `env` on `platform`: its data, cache and state folders. */
export function miseDirs(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): string[] {
  const home = env.HOME ?? homedir();
  const under = (xdg: string | undefined, fallback: string) => join(xdg && isAbsolute(xdg) ? xdg : join(home, fallback), "mise");
  return [
    env.MISE_DATA_DIR ?? under(env.XDG_DATA_HOME, ".local/share"),
    env.MISE_CACHE_DIR ?? (platform === "darwin" ? join(home, "Library/Caches/mise") : under(env.XDG_CACHE_HOME, ".cache")),
    env.MISE_STATE_DIR ?? under(env.XDG_STATE_HOME, ".local/state"),
  ];
}

/** Returns whether mise reads `path`, relative to a project's root, as config. */
export function isMiseConfig(path: string): boolean {
  return CONFIG.test(path);
}

/**
 * Compares the mise config files in checkout `cwd` with those on `baseRef` (a ref the checkout's repo has).
 * Returns null when they are the same, none on either side included; else what the reviewer must approve before mise
 * runs there, whose digest covers the checkout's files alone.
 */
export async function miseConfigChange(cwd: string, baseRef: string, signal?: AbortSignal): Promise<ApprovalNeed | null> {
  return changeFrom(await readCheckout(cwd), cwd, baseRef, signal);
}

/** Returns whether the mise config committed on `ref` differs from `baseRef`'s only in versions of tools in mise's registry. */
export async function setsOnlyVersions(cwd: string, ref: string, baseRef: string, signal?: AbortSignal): Promise<boolean> {
  const [head, base] = await Promise.all([readTree(cwd, ref, signal), readTree(cwd, baseRef, signal)]);
  const text = (blob: string | undefined) => (blob ? git(cwd, ["cat-file", "blob", blob], signal) : "");
  for (const path of new Set([...head.keys(), ...base.keys()])) {
    if (head.get(path) === base.get(path)) continue;
    if (!path.endsWith(".toml") || !changesOnlyVersions(await text(base.get(path)), await text(head.get(path)))) return false;
  }
  return true;
}

// A backend such as `npm:`, `path:` or `asdf:` runs code of the package it names, a table can hold `postinstall`, and mise
// runs `exec` in a `{{ }}` template; a name of mise's registry with a version does none of that.
const TOOL = /^[a-z0-9][\w.-]*$/i;
const VERSION = /^[\w.+-]+$/;

function changesOnlyVersions(before: string, after: string): boolean {
  try {
    const [from, to] = [Bun.TOML.parse(before), Bun.TOML.parse(after)] as Record<string, unknown>[];
    const { tools: old = {}, ...rest } = from!;
    const { tools = {}, ...restAfter } = to!;
    if (!Bun.deepEquals(rest, restAfter, true)) return false;
    return Object.entries(tools as object).every(([name, version]) => {
      if (Bun.deepEquals((old as Record<string, unknown>)[name], version, true)) return true;
      return TOOL.test(name) && [version].flat().every((v) => typeof v === "string" && VERSION.test(v));
    });
  } catch {
    return false;
  }
}

/**
 * `miseConfigChange` for the files committed on `ref` in place of a checkout's, with the digest a checkout of `ref`
 * gets when it holds no other mise config file and no symlinked one.
 */
export async function committedMiseConfigChange(
  cwd: string,
  ref: string,
  baseRef: string,
  signal?: AbortSignal,
): Promise<ApprovalNeed | null> {
  const files = new Map<string, Buffer>();
  for (const [path, blob] of await readTree(cwd, ref, signal)) {
    files.set(path, Buffer.from(await git(cwd, ["cat-file", "blob", blob], signal)));
  }
  return changeFrom(files, cwd, baseRef, signal);
}

async function changeFrom(
  head: Map<string, Buffer>,
  cwd: string,
  baseRef: string,
  signal?: AbortSignal,
): Promise<ApprovalNeed | null> {
  const base = await readTree(cwd, baseRef, signal);
  const changed = [...new Set([...head.keys(), ...base.keys()])]
    .filter((path) => {
      const content = head.get(path);
      return !content || !base.has(path) || blobId(content, base.get(path)!.length) !== base.get(path);
    })
    .sort();
  if (changed.length === 0) return null;

  const files: ChangedFile[] = [];
  for (const path of changed) {
    const before = base.has(path) ? await git(cwd, ["cat-file", "blob", base.get(path)!], signal) : null;
    const after = head.get(path) ?? null;
    const status = before === null ? "added" : after === null ? "deleted" : "modified";
    files.push({ path, status, patch: await diffText(before, after) });
  }
  const names = changed.length > 3 ? `${changed.slice(0, 3).join(", ")} and ${changed.length - 3} more` : changed.join(", ");
  const branch = baseRef.replace(/^refs\/remotes\/origin\//, "");
  return {
    kind: "mise-config",
    digest: digestOf(head),
    details: { baseRef: branch, files },
    reason:
      `The mise config differs from ${branch} (${names}), and mise runs commands it names. ` +
      "Approve the change before Kaizen runs mise on it",
  };
}

/** The SHA-256 of a set of files, which changes with any path or byte. */
function digestOf(files: Map<string, Buffer>): string {
  const hash = createHash("sha256");
  for (const path of [...files.keys()].sort()) {
    hash.update(path).update("\0").update(createHash("sha256").update(files.get(path)!).digest("hex")).update("\0");
  }
  return hash.digest("hex");
}

/** Reads the mise config files in `cwd` as mise sees them: symlinks followed, ignored and untracked files included. */
async function readCheckout(cwd: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  async function visit(dir: string | null): Promise<void> {
    for (const name of await readdir(join(cwd, dir ?? ""))) {
      const path = dir === null ? name : `${dir}/${name}`;
      if (!isMiseConfig(path) && !CONFIG_DIR.test(path)) continue;
      const info = await stat(join(cwd, path)).catch(() => null);
      if (info?.isFile() && isMiseConfig(path)) files.set(path, await readFile(join(cwd, path)));
      else if (info?.isDirectory() && CONFIG_DIR.test(path)) await visit(path);
    }
  }
  await visit(null);
  return files;
}

/** Lists the mise config files committed on `ref`, each with its blob id; none when `ref` does not exist. */
async function readTree(cwd: string, ref: string, signal?: AbortSignal): Promise<Map<string, string>> {
  const [root, nested] = await Promise.all([
    git(cwd, ["ls-tree", "-z", ref], signal),
    git(cwd, ["ls-tree", "-r", "-z", ref, "--", "mise", ".mise", ".config"], signal),
  ]).catch(() => ["", ""]);
  const files = new Map<string, string>();
  for (const entry of `${root}\0${nested}`.split("\0")) {
    const match = entry.match(/^\d+ blob (\w+)\t(.+)$/s);
    if (match && isMiseConfig(match[2]!)) files.set(match[2]!, match[1]!);
  }
  return files;
}

/** Returns the git blob id of `content`, in SHA-1 or, for a 64-character `length`, SHA-256. */
function blobId(content: Buffer, length: number): string {
  return createHash(length === 64 ? "sha256" : "sha1")
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest("hex");
}

/** Returns the unified diff's hunks from `before` to `after`, null standing for a missing file. */
async function diffText(before: string | null, after: Buffer | null): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "kaizen-mise-diff-"));
  try {
    const side = async (name: string, content: string | Buffer | null) => {
      if (content === null) return "/dev/null";
      await writeFile(join(dir, name), content);
      return join(dir, name);
    };
    const proc = Bun.spawn(
      ["git", "diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "--", await side("a", before), await side("b", after)],
      { stdout: "pipe", stderr: "ignore", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } },
    );
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const start = out.search(/^@@/m);
    return start === -1 ? "" : out.slice(start);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
