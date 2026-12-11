import { existsSync } from "node:fs";
import { resolve, sep } from "node:path";
import { exec } from "./exec.ts";

/** `status` is the HTTP status that fits the refusal. */
export class EditorError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * Opens `path`, relative to the checkout at `root`, in VS Code in a window on `root`, at `line` (1-based) when given.
 * Throws EditorError when `path` leads out of `root` (400) or is not in it (404).
 */
export async function openInEditor(root: string, path: string, line: number | null = null, run = exec): Promise<void> {
  const file = resolve(root, path);
  if (!file.startsWith(root + sep)) throw new EditorError(`${path} is outside the checkout`, 400);
  if (!existsSync(file)) throw new EditorError(`${path} is not in ${root}`, 404);
  await run(["code", root, "--goto", line ? `${file}:${line}` : file]);
}
