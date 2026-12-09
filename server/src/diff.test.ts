import { expect, test } from "bun:test";
import { parseUnifiedDiff } from "./diff.ts";

test("splits files and reads their status", () => {
  const changed = [
    "diff --git a/lib/a.ex b/lib/a.ex",
    "index 1..2 100644",
    "--- a/lib/a.ex",
    "+++ b/lib/a.ex",
    "@@ -10,3 +10,3 @@ defmodule A do",
    " keep",
    "-old",
    "+new file mode",
    " keep",
    "\\ No newline at end of file",
  ];
  const renamed = ["diff --git a/b.txt b/c.txt", "similarity index 90%", "rename from b.txt", "rename to c.txt"];
  const binary = ["diff --git a/i.png b/i.png", "index 1..2 100644", "Binary files a/i.png and b/i.png differ"];
  const added = ["diff --git a/new.ts b/new.ts", "new file mode 100644", "--- /dev/null", "+++ b/new.ts", "@@ -0,0 +1 @@", "+hello"];
  const diff = [...changed, ...renamed, ...binary, ...added, ""].join("\n");

  expect(parseUnifiedDiff(diff)).toEqual([
    { path: "lib/a.ex", oldPath: "lib/a.ex", status: "modified", binary: false, patch: `${changed.join("\n")}\n` },
    { path: "c.txt", oldPath: "b.txt", status: "renamed", binary: false, patch: `${renamed.join("\n")}\n` },
    { path: "i.png", oldPath: "i.png", status: "modified", binary: true, patch: `${binary.join("\n")}\n` },
    { path: "new.ts", oldPath: "new.ts", status: "added", binary: false, patch: `${added.join("\n")}\n` },
  ]);
});
