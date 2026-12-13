import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { StreamMessage } from "./agent.ts";

const PROJECTS_DIR = resolve(homedir(), ".claude", "projects");

/**
 * Follows the transcripts that forked skills of a Claude session write, such as `/code-review`'s, and hands each
 * assistant message to `onMessage` in order. `claude -p` holds a fork's messages back from stdout until the fork
 * ends, but appends them to `<projects>/<cwd slug>/<session>/subagents/agent-*.jsonl` as it works.
 */
export class ForkTail {
  /** Bytes already read, per transcript; null = an Agent tool call's, which stdout streams live. */
  private read = new Map<string, number | null>();
  private queue = Promise.resolve();
  private readonly glob: Bun.Glob;
  /** True once a fork's transcript was read, so stdout's copy of its messages is a duplicate. */
  tailed = false;

  constructor(
    sessionId: string,
    private onMessage: (message: StreamMessage) => void,
    private projectsDir = PROJECTS_DIR,
  ) {
    this.glob = new Bun.Glob(`*/${sessionId}/subagents/agent-*.meta.json`);
  }

  /** Skips what the session's transcripts hold so far, from forks of earlier replies. */
  async start(): Promise<void> {
    // Claude makes the folder at its first session, which can be the one this tail follows.
    if (!existsSync(this.projectsDir)) return;
    for await (const meta of this.glob.scan({ cwd: this.projectsDir, absolute: true })) {
      const path = transcriptOf(meta);
      this.read.set(path, Bun.file(path).size);
    }
  }

  /** Reads what the transcripts gained since the last call; calls run one after another. */
  drain(): Promise<void> {
    this.queue = this.queue.then(() => this.readNew()).catch(() => {});
    return this.queue;
  }

  private async readNew(): Promise<void> {
    for await (const meta of this.glob.scan({ cwd: this.projectsDir, absolute: true })) {
      const path = transcriptOf(meta);
      if (!this.read.has(path)) {
        // The meta file can be mid-write; it is read again on the next call.
        const info = (await Bun.file(meta).json().catch(() => null)) as { toolUseId?: string } | null;
        if (!info) continue;
        this.read.set(path, info.toolUseId ? null : 0);
      }
      const offset = this.read.get(path);
      if (offset === null || offset === undefined) continue;

      const bytes = await Bun.file(path).slice(offset).bytes();
      const end = bytes.lastIndexOf(0x0a) + 1;
      if (end === 0) continue;
      this.read.set(path, offset + end);
      this.tailed = true;
      for (const line of new TextDecoder().decode(bytes.subarray(0, end)).split("\n")) {
        if (!line.trim()) continue;
        let message: StreamMessage;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.type === "assistant") this.onMessage(message);
      }
    }
  }
}

function transcriptOf(meta: string): string {
  return meta.replace(/\.meta\.json$/, ".jsonl");
}
