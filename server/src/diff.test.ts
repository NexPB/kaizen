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

  const file = (lines: string[]) => {
    const patch = `${lines.join("\n")}\n`;
    return { patch, digest: new Bun.CryptoHasher("sha1").update(patch).digest("hex") };
  };

  expect(parseUnifiedDiff(diff)).toEqual([
    { path: "lib/a.ex", oldPath: "lib/a.ex", status: "modified", binary: false, ...file(changed) },
    { path: "c.txt", oldPath: "b.txt", status: "renamed", binary: false, ...file(renamed) },
    { path: "i.png", oldPath: "i.png", status: "modified", binary: true, ...file(binary) },
    { path: "new.ts", oldPath: "new.ts", status: "added", binary: false, ...file(added) },
  ]);
});

test("a file's digest changes only with its own patch", () => {
  const a = ["diff --git a/a.ts b/a.ts", "@@ -1 +1 @@", "-x", "+y"];
  const b = (line: string) => ["diff --git a/b.ts b/b.ts", "@@ -1 +1 @@", "-x", line];
  const [a1, b1] = parseUnifiedDiff([...a, ...b("+y")].join("\n"));
  const [a2, b2] = parseUnifiedDiff([...a, ...b("+z")].join("\n"));
  expect(a2!.digest).toBe(a1!.digest);
  expect(b2!.digest).not.toBe(b1!.digest);
});
