/**
 * Runs a command to completion and returns stdout; throws with stderr on a non-zero exit.
 * Aborting `signal` kills the command and throws the abort reason. `stdin` is written to the command's input.
 */
export async function exec(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; signal?: AbortSignal; stdin?: string } = {},
): Promise<string> {
  const { signal } = options;
  signal?.throwIfAborted();
  const stdin = options.stdin === undefined ? undefined : new Response(options.stdin);
  const proc = Bun.spawn(cmd, { cwd: options.cwd, env: options.env, stdin, stdout: "pipe", stderr: "pipe", signal });
  const done = Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  // A killed command's own children can hold its pipes open, so an abort does not wait for them to close.
  const aborted = new Promise<never>((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const [stdout, stderr, code] = await Promise.race([done, aborted]);
  if (code !== 0) throw new Error(stderr.trim() || `${cmd[0]} exited with ${code}`);
  return stdout;
}
