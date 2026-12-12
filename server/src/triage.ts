import { NO_PROJECT_CONFIG } from "./agent.ts";
import { dataDir, listSkipped, recordTriage, triagedDigests } from "./db.ts";
import type { FileDiff, PullRequest, Triage, ViewedFile } from "./types.ts";

const MODEL = "sonnet";
const TIMEOUT_MS = 180_000;
// Enough of a patch to tell a lockfile or a rename from code; the rest only adds tokens.
const PATCH_LINES = 80;

const running = new Set<number>();
const errors = new Map<number, string>();

export function triageState(prId: number): Triage {
  return { running: running.has(prId), error: errors.get(prId) ?? null, skipped: listSkipped(prId) };
}

/**
 * Starts the triage agent on the changes in `files` it has no verdict on, without waiting for it.
 * Does nothing while it runs on the PR, or after its last attempt failed unless `retry`.
 */
export function startTriage(pr: PullRequest, files: FileDiff[], { retry = false } = {}): void {
  if (running.has(pr.id) || (errors.has(pr.id) && !retry)) return;
  const known = triagedDigests(pr.id, files.map((f) => f.digest));
  const fresh = files.filter((f) => !known.has(f.digest));
  if (fresh.length === 0) return;

  running.add(pr.id);
  errors.delete(pr.id);
  runTriage(pr, fresh)
    .then((verdicts) => recordTriage(pr.id, verdicts))
    .catch((e: Error) => errors.set(pr.id, e.message))
    .finally(() => running.delete(pr.id));
}

async function runTriage(pr: PullRequest, files: FileDiff[]): Promise<(ViewedFile & { reason: string | null })[]> {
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
      "--json-schema", JSON.stringify(TRIAGE_SCHEMA),
    ],
    {
      cwd: dataDir,
      env,
      stdin: new Response(buildTriagePrompt(pr, files)),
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
    throw new Error(result.result?.trim() || "The agent gave no verdict");
  }
  return parseTriage(result.structured_output, files);
}

export function buildTriagePrompt(pr: PullRequest, files: FileDiff[]): string {
  const sections = files.map((f) => {
    const lines = f.patch.replace(/\n$/, "").split("\n");
    const shown = lines.slice(0, PATCH_LINES);
    const cut = lines.length - shown.length;
    return [`### ${f.path}`, ...shown, ...(cut > 0 ? [`[${cut} more lines not shown]`] : [])].join("\n");
  });

  return [
    `Pull request ${pr.url} ("${pr.title}") merges ${pr.headRef} into ${pr.baseRef}.`,
    "Its reviewer checks off files that need no attention before reading the rest. Find those files.",
    "",
    "A file needs no attention only when reading it would teach the reviewer nothing: generated or vendored output,",
    "lockfiles, snapshots, a rename or move without edits, whitespace or formatting only, import order only,",
    "a version bump. A file that changes behaviour, a test, a config with effects, or anything you are unsure about",
    "needs attention: leave it out.",
    "",
    "For each file that needs no attention give its exact path and a reason of at most eight words that the",
    "reviewer can trust without opening the file, like `Lockfile regenerated` or `Formatting only`.",
    "",
    "Files:",
    "",
    ...sections,
  ].join("\n");
}

export const TRIAGE_SCHEMA = {
  type: "object",
  properties: {
    skip: {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: { type: "string" },
          reason: { type: "string" },
        },
        required: ["path", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["skip"],
  additionalProperties: false,
};

/** Returns a verdict per file of `files`: the agent's reason when it skipped the file, null otherwise. */
export function parseTriage(report: unknown, files: FileDiff[]): (ViewedFile & { reason: string | null })[] {
  const entries = (report as { skip?: unknown } | null)?.skip;
  const reasons = new Map<string, string>();
  for (const entry of Array.isArray(entries) ? (entries as Record<string, unknown>[]) : []) {
    const { path, reason } = entry ?? {};
    if (typeof path === "string" && typeof reason === "string" && reason.trim()) reasons.set(path, reason.trim());
  }
  return files.map((f) => ({ path: f.path, digest: f.digest, reason: reasons.get(f.path) ?? null }));
}
