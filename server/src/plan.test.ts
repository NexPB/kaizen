import { expect, test } from "bun:test";
import { nextSlice, parsePlan, planItems } from "./plan.ts";
import type { Slice } from "./types.ts";

const PLAN = `# Plan

| Now | Target |
|---|---|
| Next.js | Vite |

| # | Slice | Status | PR |
|---|---|---|---|
| 1 | Type safety | done | [#152](https://github.com/o/r/pull/152) |
| 2 | Smoke tests | in review | [#153](https://github.com/o/r/pull/153) |
| 3 | Navigation wrapper | todo | |
| | **Release part 1** | todo | |
| 4 | shadcn | todo | |

| Another | table |
`;

const slice = (number: number, status: Slice["status"], prId: number | null = null) => ({ id: 9, number, status, prId }) as Slice;

test("a plan's rows are those of its Slice and Status table, gates without a number included", () => {
  expect(parsePlan(PLAN)).toEqual([
    { number: 1, name: "Type safety", status: "done", prUrl: "https://github.com/o/r/pull/152" },
    { number: 2, name: "Smoke tests", status: "in review", prUrl: "https://github.com/o/r/pull/153" },
    { number: 3, name: "Navigation wrapper", status: "todo", prUrl: null },
    { number: null, name: "Release part 1", status: "todo", prUrl: null },
    { number: 4, name: "shadcn", status: "todo", prUrl: null },
  ]);
  expect(parsePlan("no table")).toEqual([]);
});

test("a slice waits for the pull request before it, and a gate stops the plan", () => {
  const rows = parsePlan(PLAN);
  const open = planItems(rows, [], (row) => (row.number === 2 ? "OPEN" : null));
  expect(nextSlice(open)).toEqual({ next: null, blocker: "Merge the pull request of slice 2 first" });

  const merged = planItems(rows, [], (row) => (row.number === 2 ? "MERGED" : null));
  expect(merged[1]!.state).toBe("done");
  expect(nextSlice(merged)).toEqual({ next: 3, blocker: null });

  const gated = planItems(rows, [slice(3, "opened", 1)], (row) => (row.number === 2 || row.number === 3 ? "MERGED" : null));
  expect(nextSlice(gated).blocker).toStartWith("Release part 1 comes first");
});

test("a slice in Kaizen is active until its pull request opens, and a closed one can start again", () => {
  const rows = parsePlan(PLAN);
  const state = (s: Slice, pr: "OPEN" | "CLOSED" | null) =>
    planItems(rows, [s], (row) => (row.number === 2 ? "MERGED" : row.number === 3 ? pr : null))[2];
  expect(state(slice(3, "asking"), null)).toMatchObject({ state: "active", sliceId: 9 });
  expect(state(slice(3, "opened", 1), "OPEN")).toMatchObject({ state: "review" });
  expect(state(slice(3, "opened", 1), "CLOSED")).toMatchObject({ state: "todo" });
});
