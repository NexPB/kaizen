import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EditorError, openInEditor } from "./editor.ts";

function checkout(): string {
  const root = mkdtempSync(join(tmpdir(), "kaizen-editor-"));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/app.ts"), "");
  return root;
}

test("opens the file in a window on the checkout", async () => {
  const root = checkout();
  const calls: string[][] = [];
  await openInEditor(root, "src/app.ts", null, async (cmd) => (calls.push(cmd), ""));
  await openInEditor(root, "src/app.ts", 12, async (cmd) => (calls.push(cmd), ""));
  expect(calls).toEqual([
    ["code", root, "--goto", join(root, "src/app.ts")],
    ["code", root, "--goto", `${join(root, "src/app.ts")}:12`],
  ]);
});

test("refuses a path that leaves the checkout or is not in it", async () => {
  const root = checkout();
  const never = async () => {
    throw new Error("ran the editor");
  };
  for (const [path, status] of [["../etc/passwd", 400], ["/etc/passwd", 400], ["src/gone.ts", 404]] as const) {
    const error = await openInEditor(root, path, null, never).catch((e) => e);
    expect(error).toBeInstanceOf(EditorError);
    expect(error.status).toBe(status);
  }
});
