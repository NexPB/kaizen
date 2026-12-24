import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentConfigPath, type SandboxConfig } from "./agentconfig.ts";
import { dataDir } from "./db.ts";

/** The hosts sandboxed commands reach without agents.json: package registries and the hosts mise downloads tools from. */
export const DEFAULT_DOMAINS = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "repo.yarnpkg.com",
  "hex.pm",
  "repo.hex.pm",
  "builds.hex.pm",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "index.crates.io",
  "static.crates.io",
  "rubygems.org",
  "index.rubygems.org",
  "proxy.golang.org",
  "sum.golang.org",
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "mise.jdx.dev",
  "mise-versions.jdx.dev",
  "nodejs.org",
];

const HOME_SECRETS = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".config/gcloud",
  ".kube",
  ".docker",
  ".netrc",
  ".git-credentials",
  ".config/git/credentials",
  ".config/gh",
  ".config/hub",
  ".config/op",
  ".config/kaizen",
  ".claude",
  ".claude.json",
  ".npmrc",
  ".yarnrc.yml",
  ".pypirc",
  ".gem/credentials",
  ".cargo/credentials",
  ".cargo/credentials.toml",
  ".hex/hex.config",
  ".m2/settings.xml",
  ".gradle/gradle.properties",
  ".vault-token",
  ".terraform.d",
  ".pgpass",
  ".password-store",
  ".local/share/keyrings",
  ".bash_history",
  ".zsh_history",
  ".zhistory",
  ".histfile",
  ".local/share/fish/fish_history",
  ".python_history",
  ".node_repl_history",
  ".psql_history",
  ".mysql_history",
  ".sqlite_history",
  ".mozilla",
  ".config/google-chrome",
  ".config/chromium",
  ".config/BraveSoftware",
  "Library/Keychains",
  "Library/Cookies",
  "Library/Application Support/Google/Chrome",
  "Library/Application Support/Firefox",
  "Library/Application Support/BraveSoftware",
  "Library/Safari",
  "Library/Messages",
  "Library/Mail",
];

/** The paths sandboxed commands cannot read: credentials, shell history, browser profiles, Kaizen's config and data. */
export function secretPaths(home = homedir()): string[] {
  return [
    ...HOME_SECRETS.map((path) => join(home, path)),
    dirname(agentConfigPath()),
    ...["token", "kaizen.sqlite", "kaizen.sqlite-wal", "kaizen.sqlite-shm"].map((name) => join(dataDir, name)),
  ];
}

/** Where sandboxed commands keep package caches, since they cannot write the user's own. */
export const cacheDir = join(dataDir, "cache");

const CACHES = {
  XDG_CACHE_HOME: "xdg",
  HEX_HOME: "hex",
  npm_config_cache: "npm",
  BUN_INSTALL_CACHE_DIR: "bun",
  YARN_CACHE_FOLDER: "yarn",
  PIP_CACHE_DIR: "pip",
  GOMODCACHE: "go-mod",
  GOCACHE: "go-build",
};

/** Returns the variables that point package managers' caches into `cacheDir`, creating its folders. */
export async function cacheEnv(): Promise<Record<string, string>> {
  const env = Object.fromEntries(Object.entries(CACHES).map(([name, dir]) => [name, join(cacheDir, dir)]));
  for (const dir of Object.values(env)) await mkdir(dir, { recursive: true });
  return env;
}

function domains(config: SandboxConfig): string[] {
  return [...new Set([...DEFAULT_DOMAINS, ...config.allowedDomains])];
}

/** Stands in for the runtime in tests: `problems` names what keeps it from starting here; `srt` runs its CLI. */
export const runtime = {
  problems: async (): Promise<string[]> =>
    (await import("@anthropic-ai/sandbox-runtime")).SandboxManager.checkDependencies().errors,
  srt: [process.execPath, fileURLToPath(import.meta.resolve("@anthropic-ai/sandbox-runtime/dist/cli.js"))],
};

export class SandboxUnavailableError extends Error {}

/**
 * Returns null when `config` turns the sandbox on and it can start here, or the note a run logs when agents.json
 * turns it off.
 * Throws `SandboxUnavailableError`, naming what to install, when it is on and cannot start.
 */
export async function sandboxNote(config: SandboxConfig): Promise<string | null> {
  if (!config.enabled) return `Not sandboxed: ${agentConfigPath()} turns the sandbox off`;
  const problems = await runtime.problems();
  if (problems.length === 0) return null;
  const install =
    process.platform === "linux"
      ? "Install bubblewrap, socat and ripgrep (on Debian or Ubuntu: sudo apt-get install bubblewrap socat ripgrep)"
      : "Install what is missing";
  throw new SandboxUnavailableError(
    `Kaizen runs agents, mise and tests in a sandbox, which cannot start here: ${problems.join(", ")}. ${install}, ` +
      `or set "sandbox": { "enabled": false } in ${agentConfigPath()} to run them without it`,
  );
}

/**
 * The `sandbox` settings for `claude` in a checkout of the clone whose git directory is `gitDir`: Bash writes only in
 * the working directory, temp folders, `cacheDir` and the git directory, never refs Kaizen reads, and reaches only
 * `config`'s hosts.
 * `excludedCommands` run outside it, through the permission rules alone.
 */
export function claudeSandbox(config: SandboxConfig, gitDir: string, excludedCommands: string[] = []): Record<string, unknown> {
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: false,
    ...(excludedCommands.length > 0 && { excludedCommands }),
    network: { allowedDomains: domains(config), strictAllowlist: true },
    filesystem: {
      allowWrite: [cacheDir],
      denyRead: secretPaths(),
      // Claude Code lets a linked worktree's Bash write the clone's whole git directory, hooks and config aside.
      // A missing path would be created on the host to be denied.
      denyWrite: ["refs/remotes", "refs/tags", "packed-refs", "modules"]
        .map((path) => join(gitDir, path))
        .filter((path) => existsSync(path)),
    },
  };
}

/** Runs commands in the sandbox; `wrap` turns an argv into one that runs it there, and `env` adds its temp folder. */
export type Confinement = {
  wrap: (argv: string[]) => string[];
  env: (env: Record<string, string | undefined>) => Record<string, string | undefined>;
  dispose: () => Promise<void>;
};

/**
 * Prepares to run commands in `cwd` in the sandbox, where they may write only `cwd`, a temp folder of their own,
 * `cacheDir` and `writable`, and reach only `config`'s hosts and localhost; they run as given when `config` turns the
 * sandbox off.
 * Call `dispose` once they are done.
 */
export async function confine(config: SandboxConfig, cwd: string, writable: string[] = []): Promise<Confinement> {
  if (!config.enabled) return { wrap: (argv) => argv, env: (env) => env, dispose: async () => {} };
  const dir = await mkdtemp(join(tmpdir(), "kaizen-sandbox-"));
  const tmp = join(dir, "tmp");
  await mkdir(tmp);
  const settings = join(dir, "srt.json");
  await mkdir(cacheDir, { recursive: true });
  await writeFile(settings, JSON.stringify(srtSettings(config, [cwd, tmp, cacheDir, ...writable])));
  return {
    wrap: (argv) => [...runtime.srt, "--settings", settings, "--", ...argv],
    // srt gives the command `CLAUDE_CODE_TMPDIR`, else /tmp/claude, as its TMPDIR, whatever TMPDIR it was started with.
    env: (env) => ({ ...env, TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp }),
    dispose: () => rm(dir, { recursive: true, force: true }),
  };
}

/**
 * The `srt` settings that let commands write only `writable`, reach only `config`'s hosts, and listen on and connect to
 * localhost.
 */
export function srtSettings(config: SandboxConfig, writable: string[]): Record<string, unknown> {
  return {
    // Mix locks `deps` and `_build` with a loopback listener, and test suites reach databases on localhost.
    // On macOS srt then also lets commands listen on every interface.
    network: { allowedDomains: domains(config), deniedDomains: [], allowLocalBinding: true },
    filesystem: { denyRead: secretPaths(), allowWrite: writable, denyWrite: [] },
    ...linuxTools(),
  };
}

// srt finds these on the PATH it runs with, which mise's environment can put a tool's own folder in front of.
function linuxTools(): Record<string, unknown> {
  if (process.platform !== "linux") return {};
  const [bwrap, socat, rg] = ["bwrap", "socat", "rg"].map((name) => Bun.which(name));
  return {
    ...(bwrap && { bwrapPath: bwrap }),
    ...(socat && { socatPath: socat }),
    ...(rg && { ripgrep: { command: rg } }),
  };
}
