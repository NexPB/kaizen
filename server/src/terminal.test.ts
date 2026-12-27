import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rex } from "./terminal.ts";

const { PATH, TMPDIR } = process.env;
afterAll(() => {
  process.env.PATH = PATH;
  if (TMPDIR === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = TMPDIR;
});

test("a terminal that does not open leaves no script with the agent's variables", async () => {
  const bin = mkdtempSync(join(tmpdir(), "kaizen-bin-"));
  const temp = mkdtempSync(join(tmpdir(), "kaizen-tmp-"));
  Object.assign(process.env, { PATH: bin, TMPDIR: temp });
  const open = () => rex.open("t", "/", { TOKEN: "secret" }, ["claude"]);

  expect(await rex.problem()).toContain("no `rex`");
  await expect(open()).rejects.toThrow("rex");
  expect(readdirSync(temp)).toEqual([]);

  writeFileSync(join(bin, "rex"), "#!/bin/sh\n[ $1 = whoami ] && exit 0\necho refused >&2; exit 1\n");
  chmodSync(join(bin, "rex"), 0o755);
  expect(await rex.problem()).toBeNull();
  await expect(open()).rejects.toThrow("refused");
  expect(readdirSync(temp)).toEqual([]);

  writeFileSync(join(bin, "rex"), "#!/bin/sh\necho no server >&2; exit 1\n");
  expect(await rex.problem()).toContain("does not answer: no server");
});
