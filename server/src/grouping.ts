import { NO_PROJECT_CONFIG } from "./agent.ts";
import { dataDir, getGrouping, saveGrouping } from "./db.ts";
import type { FileDiff, FileGroup, Grouping, GroupingState, PullRequest } from "./types.ts";

const MODEL = "sonnet";
const TIMEOUT_MS = 300_000;
// Past this many characters of patches in total, each patch is cut to `PATCH_LINES`.
const PATCH_CHAR_LIMIT = 200_000;
const PATCH_LINES = 80;
const GENERATED = /(^|\/)(bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|mix\.lock|Cargo\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|go\.sum|composer\.lock)$|\.min\.(js|css)$|\.snap$/;
export const OTHER_LABEL = "Other changes";

const running = new Set<number>();
const errors = new Map<number, string>();

export function groupingState(prId: number): GroupingState {
  return { running: running.has(prId), error: errors.get(prId) ?? null, grouping: getGrouping(prId) };
}

/** Starts the grouping agent on `files` without waiting for it; returns false while it already runs on the PR. */
export function startGrouping(pr: PullRequest, files: FileDiff[]): boolean {
  if (running.has(pr.id)) return false;
  running.add(pr.id);
  errors.delete(pr.id);
  runGrouping(pr, files)
    .then((grouping) => saveGrouping(pr.id, grouping))
    .catch((e: Error) => errors.set(pr.id, e.message))
    .finally(() => running.delete(pr.id));
  return true;
}

async function runGrouping(pr: PullRequest, files: FileDiff[]): Promise<Grouping> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("CLAUDE")));
  const proc = Bun.spawn(
    [
      "claude",
      "-p",
      ...NO_PROJECT_CONFIG,
      "--output-format", "json",
      "--model", MODEL,
      "--tools", "",
      "--no-session-persistence",
      "--json-schema", JSON.stringify(GROUPING_SCHEMA),
    ],
    {
      cwd: dataDir,
      env,
      stdin: new Response(buildGroupingPrompt(pr, files)),
      stdout: "pipe",
      stderr: "pipe",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(stderr.trim() || `claude exited with ${code}`);
  const result = JSON.parse(stdout) as { is_error?: boolean; result?: string; structured_output?: unknown };
  if (result.is_error || result.structured_output === undefined) {
    throw new Error(result.result?.trim() || "The agent gave no grouping");
  }
  return parseGrouping(result.structured_output, files);
}

function isGenerated(file: FileDiff): boolean {
  return GENERATED.test(file.path);
}

/** Lines of `file`'s patch from its first hunk on; the git headers before it tell the agent nothing new. */
function hunkLines(file: FileDiff): string[] {
  const lines = file.patch.replace(/\n$/, "").split("\n");
  const start = lines.findIndex((l) => l.startsWith("@@"));
  return start === -1 ? [] : lines.slice(start);
}

function manifestLine(file: FileDiff): string {
  const lines = hunkLines(file);
  const added = lines.filter((l) => l.startsWith("+")).length;
  const removed = lines.filter((l) => l.startsWith("-")).length;
  const from = file.status === "renamed" ? ` (from ${file.oldPath})` : "";
  const contexts = [
    ...new Set(lines.flatMap((l) => (l.startsWith("@@") ? [l.split("@@")[2]?.trim() ?? ""] : [])).filter(Boolean)),
  ].slice(0, 3);
  const tag = isGenerated(file) ? "[generated]" : file.binary ? "[binary]" : contexts.map((c) => `@@ ${c}`).join(" / ");
  return [`${file.path}${from}`, file.status, `+${added}/-${removed}`, tag].filter(Boolean).join("  ");
}

function patchSection(file: FileDiff, cut: boolean): string {
  const header = `### ${file.path}`;
  if (file.binary) return `${header}\n(binary file, no diff shown)`;
  if (isGenerated(file)) return `${header}\n(generated file, diff left out)`;
  const lines = hunkLines(file);
  if (!cut || lines.length <= PATCH_LINES) return [header, ...lines].join("\n");
  return [header, ...lines.slice(0, PATCH_LINES), `[${lines.length - PATCH_LINES} more lines not shown]`].join("\n");
}

export function buildGroupingPrompt(pr: PullRequest, files: FileDiff[]): string {
  const whole = files.map((f) => patchSection(f, false));
  const cut = whole.join("\n\n").length > PATCH_CHAR_LIMIT;
  const patches = cut ? files.map((f) => patchSection(f, true)) : whole;

  return [
    `Pull request ${pr.url} ("${pr.title}") merges ${pr.headRef} into ${pr.baseRef}.`,
    "Sort its changed files into review groups, so the reviewer reads the PR one intent at a time instead of file by file.",
    "",
    "- Group by intent, not by directory. One feature that touches several modules is one group.",
    "- Use the fewest groups that still separate independent intents. A typical PR has 1 to 5 groups.",
    "- Put tests, fixtures and stories in a group of their own, apart from the code they cover.",
    "- Order groups by review priority: the core change first, supporting changes next, mechanical changes",
    "  (lockfiles, generated files, formatting) last.",
    "- Put every path of the manifest in exactly one group, spelled exactly as in the manifest.",
    "- A label has at most four words. A summary says why over what, in one to three sentences of Markdown.",
    "- `summary` at the top level says what the whole PR is for, for a reviewer who has not read it yet.",
    "",
    `Manifest (${files.length} files):`,
    "",
    ...files.map(manifestLine),
    "",
    cut ? "Patches (cut to their first lines):" : "Patches:",
    "",
    patches.join("\n\n"),
  ].join("\n");
}

export const GROUPING_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    groups: {
      type: "array",
      items: {
        type: "object",
        properties: {
          label: { type: "string" },
          summary: { type: "string" },
          paths: { type: "array", items: { type: "string" } },
        },
        required: ["label", "summary", "paths"],
        additionalProperties: false,
      },
    },
  },
  required: ["summary", "groups"],
  additionalProperties: false,
};

/**
 * Returns the agent's grouping of `files`. Each path is kept in the first group that names it, and paths
 * the agent left out end up in a last group labelled `OTHER_LABEL`.
 */
export function parseGrouping(report: unknown, files: FileDiff[]): Grouping {
  const { summary, groups } = (report ?? {}) as { summary?: unknown; groups?: unknown };
  const known = new Set(files.map((f) => f.path));
  const claimed = new Set<string>();
  const parsed: FileGroup[] = [];
  for (const entry of Array.isArray(groups) ? (groups as Record<string, unknown>[]) : []) {
    const { label, summary: groupSummary, paths } = entry ?? {};
    const mine = (Array.isArray(paths) ? paths : []).filter(
      (p): p is string => typeof p === "string" && known.has(p) && !claimed.has(p),
    );
    for (const p of mine) claimed.add(p);
    if (mine.length === 0) continue;
    parsed.push({
      label: typeof label === "string" && label.trim() ? label.trim() : OTHER_LABEL,
      summary: typeof groupSummary === "string" ? groupSummary.trim() : "",
      paths: mine,
    });
  }
  const rest = files.map((f) => f.path).filter((p) => !claimed.has(p));
  if (rest.length > 0) parsed.push({ label: OTHER_LABEL, summary: "", paths: rest });

  return {
    summary: typeof summary === "string" ? summary.trim() : "",
    groups: parsed,
    digests: Object.fromEntries(files.map((f) => [f.path, f.digest])),
    createdAt: new Date().toISOString(),
  };
}
