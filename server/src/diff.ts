import type { FileDiff } from "./types.ts";

/** Splits `git diff` unified output into one entry per file, each holding that file's own patch. */
export function parseUnifiedDiff(diff: string): FileDiff[] {
  const files: FileDiff[] = [];
  let file: FileDiff | null = null;
  let patch: string[] = [];
  const close = () => {
    if (!file) return;
    file.patch = `${patch.join("\n")}\n`;
    file.digest = new Bun.CryptoHasher("sha1").update(file.patch).digest("hex");
  };

  for (const raw of diff.replace(/\n$/, "").split("\n")) {
    if (raw.startsWith("diff --git ")) {
      close();
      const match = raw.match(/^diff --git a\/(.+) b\/(.+)$/);
      const oldPath = match?.[1] ?? "";
      const path = match?.[2] ?? oldPath;
      file = { path, oldPath, status: "modified", binary: false, patch: "", digest: "" };
      patch = [raw];
      files.push(file);
      continue;
    }
    if (!file) continue;
    patch.push(raw);

    // Hunk lines start with a marker character, so none of them can match these headers.
    if (raw.startsWith("new file mode")) {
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
  close();

  return files;
}
