import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listViewed, recordTriage, setViewed, triagedDigests, upsertPullRequest } from "./db.ts";
import { parseUnifiedDiff } from "./diff.ts";
import { buildTriagePrompt, parseTriage, startTriage, triageState } from "./triage.ts";

const diff = [
  "diff --git a/bun.lock b/bun.lock",
  "@@ -1 +1 @@",
  "-a",
  "+b",
  "diff --git a/src/app.ts b/src/app.ts",
  "@@ -1 +1 @@",
  "-x",
  "+y",
  "",
].join("\n");
const files = parseUnifiedDiff(diff);

const pr = upsertPullRequest("https://github.com/o/triage/pull/1", { owner: "o", repo: "triage", number: 1 }, {
  title: "t",
  author: "a",
  state: "OPEN",
  isDraft: false,
  baseRef: "main",
  headRef: "feature",
  headSha: "aaa",
  isCrossRepository: false,
  headRepo: "o/r",
  maintainerCanModify: false,
  body: "",
});

test("keeps only skips of files it was shown, with a reason", () => {
  const report = {
    skip: [
      { path: "bun.lock", reason: " Lockfile regenerated " },
      { path: "elsewhere.ts", reason: "Not in the PR" },
      { path: "src/app.ts", reason: "" },
    ],
  };
  expect(parseTriage(report, files)).toEqual([
    { path: "bun.lock", digest: files[0]!.digest, reason: "Lockfile regenerated" },
    { path: "src/app.ts", digest: files[1]!.digest, reason: null },
  ]);
  expect(parseTriage(null, files).every((v) => v.reason === null)).toBe(true);
});

test("marks skipped changes viewed and remembers every verdict", () => {
  recordTriage(pr.id, parseTriage({ skip: [{ path: "bun.lock", reason: "Lockfile regenerated" }] }, files));

  expect(listViewed(pr.id)).toEqual([{ path: "bun.lock", digest: files[0]!.digest, runId: null }]);
  expect(triageState(pr.id).skipped).toEqual([
    { path: "bun.lock", digest: files[0]!.digest, reason: "Lockfile regenerated" },
  ]);
  expect(triagedDigests(pr.id, [...files.map((f) => f.digest), "new"])).toEqual(new Set(files.map((f) => f.digest)));

  // The reviewer can uncheck a skipped file; the agent's note stays.
  setViewed(pr.id, files[0]!, false);
  expect(listViewed(pr.id)).toEqual([]);
  expect(triageState(pr.id).skipped).toHaveLength(1);
});

test("shows the agent at most a fixed number of lines per file", () => {
  const long = parseUnifiedDiff(
    ["diff --git a/big.json b/big.json", "@@ -0,0 +1,200 @@", ...Array.from({ length: 200 }, (_, i) => `+${i}`), ""].join("\n"),
  );
  const prompt = buildTriagePrompt(pr, long);
  expect(prompt).toContain("### big.json");
  expect(prompt).toContain("+77");
  expect(prompt).not.toContain("+78\n");
  expect(prompt).toContain("[122 more lines not shown]");
});

test("the triage agent loads no project settings or MCP servers", async () => {
  const bin = mkdtempSync(join(tmpdir(), "kaizen-bin-"));
  writeFileSync(join(bin, "claude"), `#!/bin/sh\ncat > /dev/null\nprintf '%s\\0' "$@" > ${bin}/argv\n`);
  chmodSync(join(bin, "claude"), 0o755);
  const other = upsertPullRequest("https://github.com/o/triage/pull/2", { owner: "o", repo: "triage", number: 2 }, {
    title: "t",
    author: "a",
    state: "OPEN",
    isDraft: false,
    baseRef: "main",
    headRef: "feature",
    headSha: "bbb",
    isCrossRepository: false,
    headRepo: "o/r",
    maintainerCanModify: false,
    body: "",
  });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    startTriage(other, files);
    while (triageState(other.id).running) await Bun.sleep(20);
  } finally {
    process.env.PATH = path;
  }

  expect(readFileSync(join(bin, "argv"), "utf8").split("\0").slice(0, 4)).toEqual([
    "-p",
    "--setting-sources",
    "user",
    "--strict-mcp-config",
  ]);
});
