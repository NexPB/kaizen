import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getGrouping, saveGrouping, upsertPullRequest } from "./db.ts";
import { parseUnifiedDiff } from "./diff.ts";
import { buildGroupingPrompt, groupingState, OTHER_LABEL, parseGrouping, startGrouping } from "./grouping.ts";

const files = parseUnifiedDiff(
  [
    "diff --git a/bun.lock b/bun.lock",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "diff --git a/src/app.ts b/src/app.ts",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,2 +1,2 @@ export function start() {",
    "-x",
    "+y",
    " z",
    "diff --git a/src/app.test.ts b/src/app.test.ts",
    "@@ -1 +1 @@",
    "-p",
    "+q",
    "",
  ].join("\n"),
);

const pr = upsertPullRequest("https://github.com/o/grouping/pull/1", { owner: "o", repo: "grouping", number: 1 }, {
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

test("keeps each known path in the first group that names it and collects the rest", () => {
  const grouping = parseGrouping(
    {
      summary: " Starts the app. ",
      groups: [
        { label: "Start", summary: "Why.", paths: ["src/app.ts", "elsewhere.ts"] },
        { label: "Again", summary: "Dup.", paths: ["src/app.ts"] },
        { label: "Tests", summary: "Cover it.", paths: ["src/app.test.ts", "src/app.ts"] },
      ],
    },
    files,
  );
  expect(grouping.summary).toBe("Starts the app.");
  expect(grouping.groups).toEqual([
    { label: "Start", summary: "Why.", paths: ["src/app.ts"] },
    { label: "Tests", summary: "Cover it.", paths: ["src/app.test.ts"] },
    { label: OTHER_LABEL, summary: "", paths: ["bun.lock"] },
  ]);
  expect(grouping.digests).toEqual(Object.fromEntries(files.map((f) => [f.path, f.digest])));

  expect(parseGrouping(null, files).groups).toEqual([{ label: OTHER_LABEL, summary: "", paths: files.map((f) => f.path) }]);
});

test("lists every file in the manifest and leaves out the bodies of generated files", () => {
  const prompt = buildGroupingPrompt(pr, files);
  expect(prompt).toContain("src/app.ts  modified  +1/-1  @@ export function start() {");
  expect(prompt).toContain("bun.lock  modified  +1/-1  [generated]");
  expect(prompt).toContain("### bun.lock\n(generated file, diff left out)");
  expect(prompt).toContain("### src/app.ts\n@@ -1,2 +1,2 @@ export function start() {\n-x\n+y\n z");
});

test("cuts each patch to its first lines when the patches are too long together", () => {
  const big = parseUnifiedDiff(
    ["diff --git a/big.ts b/big.ts", "@@ -0,0 +1,5000 @@", ...Array.from({ length: 5000 }, (_, i) => `+line ${i} ${"x".repeat(40)}`), ""].join("\n"),
  );
  const prompt = buildGroupingPrompt(pr, big);
  expect(prompt).toContain("+line 78 ");
  expect(prompt).not.toContain("+line 79 ");
  expect(prompt).toContain("[4921 more lines not shown]");
});

test("keeps one grouping per PR", () => {
  expect(getGrouping(pr.id)).toBeNull();
  const first = parseGrouping({ summary: "One", groups: [] }, files);
  saveGrouping(pr.id, first);
  expect(getGrouping(pr.id)).toEqual(first);

  const second = { ...parseGrouping({ summary: "Two", groups: [] }, files), createdAt: "2026-12-11T00:00:00.000Z" };
  saveGrouping(pr.id, second);
  expect(getGrouping(pr.id)).toEqual(second);
});

test("the grouping agent loads no project settings or MCP servers", async () => {
  const bin = mkdtempSync(join(tmpdir(), "kaizen-bin-"));
  writeFileSync(join(bin, "claude"), `#!/bin/sh\ncat > /dev/null\nprintf '%s\\0' "$@" > ${bin}/argv\n`);
  chmodSync(join(bin, "claude"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    expect(startGrouping(pr, files)).toBe(true);
    while (groupingState(pr.id).running) await Bun.sleep(20);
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
