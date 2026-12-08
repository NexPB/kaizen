import { expect, test } from "bun:test";
import { parseUnifiedDiff } from "./diff.ts";

test("numbers lines on both sides and reads file status", () => {
  const diff = [
    "diff --git a/lib/a.ex b/lib/a.ex",
    "index 1..2 100644",
    "--- a/lib/a.ex",
    "+++ b/lib/a.ex",
    "@@ -10,3 +10,3 @@ defmodule A do",
    " keep",
    "-old",
    "+new",
    " keep",
    "\\ No newline at end of file",
    "diff --git a/b.txt b/c.txt",
    "similarity index 90%",
    "rename from b.txt",
    "rename to c.txt",
    "diff --git a/new.ts b/new.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/new.ts",
    "@@ -0,0 +1 @@",
    "+hello",
    "",
  ].join("\n");

  const [a, renamed, added] = parseUnifiedDiff(diff);

  expect(a!.hunks[0]!.lines).toEqual([
    { kind: "context", oldLine: 10, newLine: 10, text: "keep" },
    { kind: "del", oldLine: 11, newLine: null, text: "old" },
    { kind: "add", oldLine: null, newLine: 11, text: "new" },
    { kind: "context", oldLine: 12, newLine: 12, text: "keep" },
  ]);
  expect(renamed).toMatchObject({ status: "renamed", oldPath: "b.txt", path: "c.txt", hunks: [] });
  expect(added).toMatchObject({ status: "added", path: "new.ts" });
  expect(added!.hunks[0]!.lines).toEqual([{ kind: "add", oldLine: null, newLine: 1, text: "hello" }]);
});
