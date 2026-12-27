import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exec } from "./exec.ts";

/** Runs a program in a terminal the reviewer sees; a terminal is named by the id `open` returns. */
export type Terminal = {
  /** Why no terminal can open on this machine, null when one can. */
  problem: () => Promise<string | null>;
  /** Runs `argv` in `cwd` with the variables of `env` and no others. */
  open: (title: string, cwd: string, env: Record<string, string>, argv: string[]) => Promise<string>;
  /** Brings the terminal to the front; false when it is closed. */
  show: (id: string) => Promise<boolean>;
  /** Ends the terminal and its program; does nothing when it is already closed. */
  close: (id: string) => Promise<void>;
};

const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;

// Bun looks a program up on the PATH the server started with unless it is given an environment.
const run = (args: string[]) => exec(["rex", ...args], { env: process.env });

/** Terminals as tabs of the Rex session Kaizen's server runs in. */
export const rex: Terminal = {
  problem: async () => {
    if (!Bun.which("rex", { PATH: process.env.PATH })) return "Terminals open in Rex, and there is no `rex` on the server's PATH";
    return run(["whoami", "--json"]).then(() => null, (e: Error) => `Terminals open in Rex, which does not answer: ${e.message}`);
  },
  open: async (title, cwd, env, argv) => {
    const { TERM: _, ...rest } = env;
    const vars = Object.entries(rest).map(([name, value]) => quote(`${name}=${value}`));
    const script = join(await mkdtemp(join(tmpdir(), "kaizen-terminal-")), "run.sh");
    // Rex keeps a command's arguments and gives it the login shell's environment, tokens included, so neither is used.
    const command = ["exec env -i", 'TERM="$TERM" COLORTERM="$COLORTERM"', ...vars, ...argv.map(quote)].join(" ");
    await writeFile(script, `rm -r "$(dirname "$0")"\n${command}\n`, { mode: 0o600 });
    const out = await run(["window", "new", title, "-c", cwd, "--json", "--", "sh", script]).catch(async (e) => {
      // It holds the agent's tokens, and deletes itself only when it runs.
      await rm(dirname(script), { recursive: true, force: true });
      throw e;
    });
    return (JSON.parse(out) as { block_ids: string[] }).block_ids[0]!;
  },
  show: async (id) => {
    const windowId = await run(["block", "inspect", id, "--json"]).then(
      (out) => (JSON.parse(out) as { block: { window_id: string } }).block.window_id,
      () => null,
    );
    if (windowId === null) return false;
    await run(["focus", windowId]);
    return true;
  },
  close: async (id) => {
    await run(["block", "close", id]).catch(async (e) => {
      const open = await run(["block", "inspect", id, "--json"]).then(() => true, () => false);
      if (open) throw e;
    });
  },
};
