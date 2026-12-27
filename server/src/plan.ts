import type { PlanConfig } from "./agentconfig.ts";
import { getPullRequest, listSlices, pullRequestIdsByUrl, upsertPullRequest } from "./db.ts";
import { baseRefOf, fetchBase, git } from "./git.ts";
import { fetchPullRequestMeta } from "./github.ts";
import { canonicalUrl, parsePullRequestUrl } from "./prurl.ts";
import type { Plan, PlanItem, PlanRow, Repo, Slice } from "./types.ts";

/**
 * Reads the rows of the first table of `markdown` that has a Slice and a Status column: `#` holds a slice's number and
 * PR a link to its pull request, when the table has them.
 */
export function parsePlan(markdown: string): PlanRow[] {
  const cells = (line: string) => line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
  const lines = markdown.split(/\r?\n/);
  const isRow = (line: string | undefined) => line?.trim().startsWith("|") ?? false;
  const start = lines.findIndex((line) => {
    const names = isRow(line) ? cells(line).map((c) => c.toLowerCase()) : [];
    return names.includes("slice") && names.includes("status");
  });
  if (start < 0) return [];
  const names = cells(lines[start]!).map((c) => c.toLowerCase());
  const end = lines.findIndex((line, i) => i > start && !isRow(line));
  return lines.slice(start + 2, end < 0 ? undefined : end).map((line) => {
    const row = cells(line);
    const cell = (name: string) => row[names.indexOf(name)] ?? "";
    const link = cell("pr").match(/https:\/\/github\.com\/[^\s)]+/)?.[0];
    const ref = link ? parsePullRequestUrl(link) : null;
    return {
      number: /^\d+$/.test(cell("#")) ? Number(cell("#")) : null,
      name: cell("slice").replace(/[*_`]/g, ""),
      status: cell("status").toLowerCase(),
      prUrl: ref && canonicalUrl(ref),
    };
  });
}

/** Whether a row's pull request is open, merged or closed without a merge; null when it has none or that is not known. */
type PrState = "OPEN" | "MERGED" | "CLOSED" | null;

/** Adds to each of `rows` its state, from the repo's `slices` in Kaizen and from `prState`. */
export function planItems(rows: PlanRow[], slices: Slice[], prState: (row: PlanRow, slice: Slice | null) => PrState): PlanItem[] {
  return rows.map((row) => {
    const slice = row.number === null ? null : (slices.findLast((s) => s.number === row.number) ?? null);
    const pr = prState(row, slice);
    const state = (): PlanItem["state"] => {
      if (row.status === "done" || pr === "MERGED") return "done";
      if (slice && slice.status !== "opened" && pr !== "CLOSED") return "active";
      if (pr === "OPEN" || (row.status === "in review" && pr === null)) return "review";
      return "todo";
    };
    return { ...row, state: state(), sliceId: slice?.id ?? null };
  });
}

/** The slice that can start, or why none can: slices go in the plan's order, one at a time, and a gate stops them. */
export function nextSlice(items: PlanItem[]): Pick<Plan, "next" | "blocker"> {
  const item = items.find((i) => i.state !== "done");
  if (!item) return { next: null, blocker: items.length === 0 ? "The plan has no table with Slice and Status columns" : null };
  const stop = (blocker: string) => ({ next: null, blocker });
  if (item.number === null) return stop(`${item.name} comes first: do it, then set it to done in the plan`);
  if (item.state === "active") return stop(`Finish slice ${item.number} first`);
  if (item.state === "review") return stop(`Merge the pull request of slice ${item.number} first`);
  if (item.status === "blocked") return stop(`The plan says slice ${item.number} is blocked`);
  return { next: item.number, blocker: null };
}

/**
 * Reads the plan of `repo` from its branch as last fetched. With `refresh`, fetches the branch first and asks GitHub
 * for the pull requests the plan's rows wait on, and stores those that Kaizen has.
 */
export async function readPlan(repo: Repo, config: PlanConfig, refresh: boolean, fetchMeta = fetchPullRequestMeta): Promise<Plan> {
  const { owner, repo: name, clonePath } = repo;
  const plan = { owner, repo: name, branch: config.branch, url: `https://github.com/${owner}/${name}/blob/${config.branch}/${config.path}` };
  const ref = baseRefOf(config.branch);
  const base = await defaultBranch(clonePath);
  const main = base && baseRefOf(base);
  if (refresh) {
    const branches = [config.branch, ...(base ? [base] : [])];
    await Promise.all(branches.map((branch) => fetchBase(clonePath, branch)));
  }
  const text = await git(clonePath, ["show", `${ref}:${config.path}`]).catch(() => null);
  if (text === null) {
    const error = `${config.path} is not on ${config.branch}, or that branch was never fetched`;
    return { ...plan, items: [], next: null, blocker: null, behind: null, error };
  }
  const rows = parsePlan(text);
  // The slices of an earlier plan have numbers of their own.
  const slices = listSlices(owner, name).filter((s) => s.baseRef === config.branch);
  const sliceUrls = slices.flatMap((s) => (s.prId === null ? [] : getPullRequest(s.prId)!.url));
  const rowUrls = rows.filter((r) => r.status !== "done").flatMap((r) => r.prUrl ?? []);
  const urls = [...new Set([...rowUrls, ...sliceUrls])];
  const ids = pullRequestIdsByUrl(urls);
  const states = new Map(
    await Promise.all(
      urls.map(async (url): Promise<[string, PrState]> => {
        const stored = ids.has(url) ? getPullRequest(ids.get(url)!) : null;
        const fetched = refresh ? await fetchMeta(parsePullRequestUrl(url)!).catch(() => null) : null;
        if (stored && fetched) upsertPullRequest(stored.url, stored, fetched);
        return [url, ((fetched ?? stored)?.state ?? null) as PrState];
      }),
    ),
  );
  const items = planItems(rows, slices, (row, slice) => {
    const url = slice?.prId ? getPullRequest(slice.prId)!.url : row.prUrl;
    return url ? (states.get(url) ?? null) : null;
  });
  return { ...plan, items, ...nextSlice(items), behind: main === null ? null : await behindOf(clonePath, ref, main), error: null };
}

/** Returns the name of origin's default branch, null when the clone does not record one. */
export async function defaultBranch(clonePath: string): Promise<string | null> {
  const ref = await git(clonePath, ["symbolic-ref", "refs/remotes/origin/HEAD"]).catch(() => null);
  return ref && ref.trim().replace("refs/remotes/origin/", "");
}

async function behindOf(clonePath: string, ref: string, main: string): Promise<number | null> {
  return git(clonePath, ["rev-list", "--count", `${ref}..${main}`]).then(Number, () => null);
}
