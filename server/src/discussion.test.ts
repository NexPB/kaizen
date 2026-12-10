import { expect, test } from "bun:test";
import { appendDiscussionEvent, insertDiscussion, latestDiscussion, upsertPullRequest } from "./db.ts";
import { ask, DiscussionError, showDiscussion } from "./discussion.ts";

const meta = { title: "t", author: "a", state: "OPEN", isDraft: false, baseRef: "main", headRef: "f", headSha: "aaa" };

test("keeps a discussion's events in order and shows the PR's latest", () => {
  const pr = upsertPullRequest("https://github.com/o/talk/pull/1", { owner: "o", repo: "talk", number: 1 }, meta);
  expect(latestDiscussion(pr.id)).toBeNull();

  const first = insertDiscussion(pr.id, crypto.randomUUID(), "aaa");
  appendDiscussionEvent(first.id, "user", "/code-review 1");
  appendDiscussionEvent(first.id, "text", "No bugs");
  expect(showDiscussion(first.id)?.events.map((e) => [e.seq, e.kind, e.text])).toEqual([
    [1, "user", "/code-review 1"],
    [2, "text", "No bugs"],
  ]);
  expect(showDiscussion(first.id)).not.toHaveProperty("sessionId");

  const second = insertDiscussion(pr.id, crypto.randomUUID(), "bbb");
  expect(latestDiscussion(pr.id)?.id).toBe(second.id);
});

test("refuses a question in a discussion a newer code review replaced", () => {
  const pr = upsertPullRequest("https://github.com/o/talk/pull/2", { owner: "o", repo: "talk", number: 2 }, meta);
  const old = insertDiscussion(pr.id, crypto.randomUUID(), "aaa");
  insertDiscussion(pr.id, crypto.randomUUID(), "bbb");

  expect(() => ask(old.id, pr, "Why?")).toThrow(DiscussionError);
  expect(showDiscussion(old.id)?.events).toEqual([]);
});
