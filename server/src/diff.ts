import type { DiffLine, FileDiff, Hunk } from "./types.ts";

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Parses `git diff` unified output into files, hunks and numbered lines. */
export function parseUnifiedDiff(diff: string): FileDiff[] {
  const files: FileDiff[] = [];
  let file: FileDiff | null = null;
  let hunk: Hunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      const match = raw.match(/^diff --git a\/(.+) b\/(.+)$/);
      const oldPath = match?.[1] ?? "";
      const path = match?.[2] ?? oldPath;
      file = { path, oldPath, status: "modified", binary: false, hunks: [] };
      hunk = null;
      files.push(file);
      continue;
    }
    if (!file) continue;

    if (hunk) {
      const marker = raw[0];
      const text = raw.slice(1);
      let line: DiffLine | null = null;
      if (marker === " ") line = { kind: "context", oldLine: oldLine++, newLine: newLine++, text };
      else if (marker === "+") line = { kind: "add", oldLine: null, newLine: newLine++, text };
      else if (marker === "-") line = { kind: "del", oldLine: oldLine++, newLine: null, text };
      else if (marker === "\\") continue;
      if (line) {
        hunk.lines.push(line);
        continue;
      }
    }

    const header = raw.match(HUNK_HEADER);
    if (header) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      hunk = { header: raw, lines: [] };
      file.hunks.push(hunk);
    } else if (raw.startsWith("new file mode")) {
      file.status = "added";
    } else if (raw.startsWith("deleted file mode")) {
      file.status = "deleted";
    } else if (raw.startsWith("rename from ")) {
      file.oldPath = raw.slice("rename from ".length);
      file.status = "renamed";
    } else if (raw.startsWith("rename to ")) {
      file.path = raw.slice("rename to ".length);
    } else if (raw.startsWith("Binary files ")) {
      file.binary = true;
    }
  }

  return files;
}
