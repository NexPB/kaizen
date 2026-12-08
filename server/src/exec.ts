/** Runs a command to completion and returns stdout; throws with stderr on a non-zero exit. */
export async function exec(cmd: string[], options: { cwd?: string } = {}): Promise<string> {
  const proc = Bun.spawn(cmd, { cwd: options.cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(stderr.trim() || `${cmd[0]} exited with ${code}`);
  return stdout;
}
