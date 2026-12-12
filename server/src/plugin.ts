import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git } from "./git.ts";

// A `--plugin-dir` plugin replaces an installed plugin of the same name, so this one avoids a common name.
const PLUGIN_NAME = "kaizen-base";

const FOLDERS = ["skills", "agents", "commands"];

/** What `basePlugin` exported: `dir` is null when nothing was; `refused` lists `.claude/` paths left out. */
export type BasePlugin = { dir: string | null; refused: string[] };

/**
 * Writes `.claude/skills`, `.claude/agents` and `.claude/commands` of `refs/remotes/origin/<baseRef>`, as
 * `basePermissions` last fetched it, into a new plugin directory named `kaizen-base` for `--plugin-dir`.
 * Leaves out symlinks, submodules, and each skill folder, agent or command whose Markdown frontmatter defines hooks.
 * The caller removes `dir`.
 */
export async function basePlugin(cwd: string, baseRef: string, signal?: AbortSignal): Promise<BasePlugin> {
  const ref = `refs/remotes/origin/${baseRef}`;
  const listed = await git(
    cwd,
    ["ls-tree", "-r", "-z", "--full-tree", ref, "--", ...FOLDERS.map((f) => `.claude/${f}/`)],
    signal,
  ).catch(() => "");
  const files = listed
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const [meta, path] = entry.split("\t") as [string, string];
      const [mode, type, sha] = meta.split(" ") as [string, string, string];
      return { mode, type, sha, path, unit: unitOf(path) };
    })
    .filter((f) => f.type === "blob" && (f.mode === "100644" || f.mode === "100755"))
    // A tree object can hold `..` or empty segments that no checkout would write.
    .filter((f) => f.path.split("/").every((s) => s !== "" && s !== "." && s !== ".."));

  const contents = new Map<string, Uint8Array>();
  const refused = new Set<string>();
  for (const f of files) {
    const bytes = await blob(cwd, f.sha, signal);
    contents.set(f.path, bytes);
    if (f.path.endsWith(".md") && definesHooks(new TextDecoder().decode(bytes))) refused.add(f.unit);
  }
  const kept = files.filter((f) => !refused.has(f.unit));
  if (kept.length === 0) return { dir: null, refused: [...refused] };

  const dir = await mkdtemp(join(tmpdir(), "kaizen-plugin-"));
  try {
    await mkdir(join(dir, ".claude-plugin"));
    await writeFile(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: PLUGIN_NAME }));
    for (const f of kept) {
      const target = join(dir, f.path.slice(".claude/".length));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, contents.get(f.path)!, { mode: f.mode === "100755" ? 0o755 : 0o644 });
    }
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
  return { dir, refused: [...refused] };
}

/** A skill loads as its whole folder; an agent or a command as its one file. */
function unitOf(path: string): string {
  const parts = path.split("/");
  return parts[1] === "skills" && parts.length > 3 ? parts.slice(0, 3).join("/") : path;
}

async function blob(cwd: string, sha: string, signal?: AbortSignal): Promise<Uint8Array> {
  const proc = Bun.spawn(["git", "cat-file", "blob", sha], { cwd, stdout: "pipe", stderr: "pipe", signal });
  const [bytes, stderr, code] = await Promise.all([
    new Response(proc.stdout).bytes(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(stderr.trim() || `git cat-file exited with ${code}`);
  return bytes;
}

// Claude Code runs the frontmatter hooks of a plugin's skills, and no permission rule stops them.
const HOOKS_KEY = /^\s*(?:\?\s*)?["']?hooks["']?\s*:/im;

/** Returns whether `markdown`'s YAML frontmatter has a `hooks` key, at any depth. */
export function definesHooks(markdown: string): boolean {
  const lines = markdown.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return false;
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  const frontmatter = lines.slice(1, end < 0 ? undefined : end).join("\n");
  if (HOOKS_KEY.test(frontmatter)) return true;
  // Catches keys the pattern misses: flow mappings, merges and escapes such as `"hoo\x6bs"`.
  try {
    return hasHooksKey(Bun.YAML.parse(frontmatter));
  } catch {
    return false;
  }
}

function hasHooksKey(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  return Object.entries(value).some(([key, v]) => key.toLowerCase() === "hooks" || hasHooksKey(v));
}
