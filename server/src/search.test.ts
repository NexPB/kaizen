import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { searchCondition } from "./search.ts";

const db = new Database(":memory:");
db.run(`CREATE TABLE pull_requests (number INTEGER, owner TEXT, repo TEXT, title TEXT, author TEXT, state TEXT, is_draft INTEGER)`);
const rows: [number, string, string, string, string, string, number][] = [
  [1, "acme", "api", "Add rate limit to webhooks", "dana", "OPEN", 0],
  [2, "acme", "web", "Fix 100% CPU in sync_worker", "sam", "MERGED", 0],
  [3, "NexPB", "kaizen", "feat(phx): archive pull requests", "NexPB", "OPEN", 1],
  [12, "acme", "api", "Bump deps", "dana", "CLOSED", 0],
];
for (const row of rows) db.run("INSERT INTO pull_requests VALUES (?, ?, ?, ?, ?, ?, ?)", row);

function numbers(search: string): number[] {
  const { sql, params } = searchCondition(search);
  return db
    .query<{ number: number }, (string | number)[]>(`SELECT number FROM pull_requests WHERE ${sql} ORDER BY number`)
    .all(...params)
    .map((r) => r.number);
}

test("matches everything when empty", () => {
  expect(numbers("  ")).toEqual([1, 2, 3, 12]);
});

test("filters by repo, owner, author and state, case-insensitively", () => {
  expect(numbers("repo:acme/API")).toEqual([1, 12]);
  expect(numbers("repo:kaizen")).toEqual([3]);
  expect(numbers("org:acme author:Dana")).toEqual([1, 12]);
  expect(numbers("is:open")).toEqual([1, 3]);
  expect(numbers("is:draft")).toEqual([3]);
  expect(numbers("is:merged is:closed")).toEqual([2, 12]);
  expect(numbers("repo:acme/web repo:acme/api is:open")).toEqual([1]);
});

test("matches every word of the rest in the title, quotes and LIKE wildcards literally", () => {
  expect(numbers("rate webhooks")).toEqual([1]);
  expect(numbers('"limit to"')).toEqual([1]);
  expect(numbers("100%")).toEqual([2]);
  expect(numbers("sync_worker")).toEqual([2]);
  expect(numbers("sync%worker")).toEqual([]);
  expect(numbers("feat(phx):")).toEqual([3]);
});

test("matches a number or #number, and searches an unknown or half-typed qualifier as text", () => {
  expect(numbers("#12")).toEqual([12]);
  expect(numbers("1")).toEqual([1, 2]);
  expect(numbers("is:o")).toEqual([]);
  expect(numbers("phx):")).toEqual([3]);
});
