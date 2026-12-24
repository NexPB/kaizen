import { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { agentConfigPath } from "./agentconfig.ts";
import { dataDir } from "./db.ts";
import { exec } from "./exec.ts";
import {
  cacheDir,
  cacheEnv,
  claudeSandbox,
  confine,
  DEFAULT_DOMAINS,
  runtime,
  SandboxUnavailableError,
  sandboxNote,
  secretPaths,
  srtSettings,
} from "./sandbox.ts";

const real = { ...runtime };
afterEach(() => Object.assign(runtime, real));

const on = { enabled: true, allowedDomains: ["pkgs.example", "registry.npmjs.org"] };
const off = { enabled: false, allowedDomains: [] };

test("sandboxed commands cannot read credentials, history, Kaizen's config or its token", () => {
  const paths = secretPaths("/home/u");
  for (const path of [".ssh", ".config/gh", ".claude", ".aws", ".config/gcloud", ".kube", ".docker", ".netrc", ".gnupg"]) {
    expect(paths).toContain(`/home/u/${path}`);
  }
  expect(paths).toContain("/home/u/.zsh_history");
  expect(paths).toContain(join(agentConfigPath(), ".."));
  expect(paths).toContain(join(dataDir, "token"));
});

test("claude's sandbox has no unsandboxed retry, asks no one, reaches the default and configured hosts, and guards git refs", () => {
  const gitDir = join(mkdtempSync(join(tmpdir(), "kaizen-git-")), ".git");
  mkdirSync(join(gitDir, "refs/remotes"), { recursive: true });
  writeFileSync(join(gitDir, "packed-refs"), "");

  const settings = claudeSandbox(on, gitDir);

  expect(settings).toEqual({
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: false,
    network: { allowedDomains: [...DEFAULT_DOMAINS, "pkgs.example"], strictAllowlist: true },
    filesystem: {
      allowWrite: [cacheDir],
      denyRead: secretPaths(),
      denyWrite: [join(gitDir, "refs/remotes"), join(gitDir, "packed-refs")],
    },
  });
  expect(claudeSandbox(on, gitDir, ["gh pr view:*"]).excludedCommands).toEqual(["gh pr view:*"]);
});

test("srt may write only the given paths, reach the default and configured hosts, and bind localhost", () => {
  expect(srtSettings(on, ["/w", "/t"])).toMatchObject({
    network: { allowedDomains: [...DEFAULT_DOMAINS, "pkgs.example"], deniedDomains: [], allowLocalBinding: true },
    filesystem: { denyRead: secretPaths(), allowWrite: ["/w", "/t"], denyWrite: [] },
  });
});

test("a command runs through srt with its own settings file and temp folder, removed once disposed", async () => {
  runtime.srt = ["/opt/srt"];
  const confined = await confine(on, "/work", ["/cache"]);
  const argv = confined.wrap(["sh", "-c", "mix test"]);
  const settings = argv[2]!;
  const { TMPDIR, CLAUDE_CODE_TMPDIR } = confined.env({ HOME: "/h" });

  expect(argv).toEqual(["/opt/srt", "--settings", settings, "--", "sh", "-c", "mix test"]);
  expect(JSON.parse(readFileSync(settings, "utf8")).filesystem.allowWrite).toEqual(["/work", TMPDIR, cacheDir, "/cache"]);
  expect(existsSync(TMPDIR!)).toBe(true);
  expect(CLAUDE_CODE_TMPDIR).toBe(TMPDIR);

  await confined.dispose();
  expect(existsSync(settings)).toBe(false);
  expect(existsSync(TMPDIR!)).toBe(false);
});

test("package managers keep their caches in Kaizen's cache folder", async () => {
  const env = await cacheEnv();
  expect(env).toMatchObject({ HEX_HOME: join(cacheDir, "hex"), npm_config_cache: join(cacheDir, "npm"), XDG_CACHE_HOME: join(cacheDir, "xdg") });
  for (const dir of Object.values(env)) expect(existsSync(dir)).toBe(true);
});

test("with the sandbox off, commands run as given", async () => {
  const confined = await confine(off, "/work");
  expect(confined.wrap(["sh", "-c", "mix test"])).toEqual(["sh", "-c", "mix test"]);
  expect(confined.env({ A: "1" })).toEqual({ A: "1" });
});

test("a sandbox that cannot start refuses the run, naming what to install and how to turn it off", async () => {
  runtime.problems = async () => ["bubblewrap (bwrap) not installed", "socat not installed"];

  const refused = sandboxNote(on);

  await expect(refused).rejects.toBeInstanceOf(SandboxUnavailableError);
  await expect(refused).rejects.toThrow(
    "Kaizen runs agents, mise and tests in a sandbox, which cannot start here: bubblewrap (bwrap) not installed, " +
      "socat not installed. ",
  );
  await expect(refused).rejects.toThrow(`or set "sandbox": { "enabled": false } in ${agentConfigPath()} to run them without it`);
  expect(await sandboxNote(off)).toBe(`Not sandboxed: ${agentConfigPath()} turns the sandbox off`);
  runtime.problems = async () => [];
  expect(await sandboxNote(on)).toBeNull();
});

const missing = SandboxManager.checkDependencies().errors;

test.skipIf(missing.length > 0)("a test command in srt cannot read a secret, write outside its checkout or reach other hosts", async () => {
  const root = mkdtempSync(join(homedir(), ".kaizen-sandbox-test-"));
  const work = join(root, "work");
  mkdirSync(work);
  const secret = join(dataDir, "token");
  writeFileSync(secret, "FAKE-SECRET");
  const confined = await confine(on, work);
  const probe = [
    `cat ${secret} 2>/dev/null || echo read-denied`,
    `(echo x > ${root}/outside) 2>/dev/null || echo write-denied`,
    "echo y > inside && echo write-inside",
    "curl -sS -m 10 -o /dev/null https://example.com/ 2>/dev/null || echo example-denied",
    "curl -sS -m 10 -o /dev/null -w '%{http_code}\\n' https://registry.npmjs.org/",
  ].join("; ");
  try {
    const out = await exec(confined.wrap(["sh", "-c", probe]), { cwd: work, env: confined.env(process.env) });
    expect(out.split("\n").filter(Boolean)).toEqual(["read-denied", "write-denied", "write-inside", "example-denied", "200"]);
    expect(existsSync(join(root, "outside"))).toBe(false);
    expect(readFileSync(join(work, "inside"), "utf8")).toBe("y\n");
  } finally {
    await confined.dispose();
    await exec(["rm", "-rf", root, secret]);
  }
}, 60_000);

test.skipIf(missing.length > 0)("a test command in srt can listen on and connect to localhost, as Mix's lock does", async () => {
  const work = mkdtempSync(join(homedir(), ".kaizen-sandbox-test-"));
  const confined = await confine(on, work);
  const script = [
    "const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });",
    "const client = await Bun.connect({ hostname: '127.0.0.1', port: server.port, socket: { data() {} } });",
    "client.end(); server.stop(true); console.log('localhost-ok');",
  ].join(" ");
  try {
    const out = await exec(confined.wrap([process.execPath, "-e", script]), { cwd: work, env: confined.env(process.env) });
    expect(out.trim()).toBe("localhost-ok");
  } finally {
    await confined.dispose();
    await exec(["rm", "-rf", work]);
  }
}, 60_000);

test("a command in the sandbox writes to its own temp folder through TMPDIR", async () => {
  if ((await runtime.problems()).length > 0) return;
  const cwd = mkdtempSync(join(tmpdir(), "kaizen-work-"));
  const confined = await confine(on, cwd);
  const env = confined.env(process.env);
  try {
    const out = await exec(confined.wrap(["sh", "-c", 'echo hi > "$TMPDIR/f" && printf %s "$TMPDIR"']), { cwd, env });
    expect(out).toBe(env.TMPDIR!);
    expect(readFileSync(join(env.TMPDIR!, "f"), "utf8")).toBe("hi\n");
  } finally {
    await confined.dispose();
  }
}, 20_000);
