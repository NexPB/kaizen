import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";

type Servers = Record<string, Record<string, unknown>>;

/**
 * The MCP servers, in Claude Code's `mcpServers` shape, and extra allowed tools the comment agent and code review get;
 * the names of the server's environment variables they, mise and test checks get beyond Kaizen's own list;
 * whether checkouts get the clone's ignored `.env` files; and the sandbox they all run in.
 */
export type AgentConfig = {
  mcpServers: Servers;
  allowedTools: string[];
  env: string[];
  seedEnvFile: boolean;
  sandbox: SandboxConfig;
  checks: ChecksConfig | null;
};

/**
 * The checks of a repo's pull requests: `steps` names services of the compose file at absolute path `compose`, in the
 * order they run, and `env` the server's variables the compose file gets, which agents do not.
 */
export type ChecksConfig = { compose: string; steps: string[]; env: string[] };

/** `allowedDomains` adds to the hosts the sandbox lets through by default. */
export type SandboxConfig = { enabled: boolean; allowedDomains: string[] };

const NONE: AgentConfig = {
  mcpServers: {},
  allowedTools: [],
  env: [],
  seedEnvFile: false,
  sandbox: { enabled: true, allowedDomains: [] },
  checks: null,
};

/** `$XDG_CONFIG_HOME/kaizen/agents.json`, with `~/.config` when that variable is unset or relative. */
export function agentConfigPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config"), "kaizen", "agents.json");
}

/**
 * Reads the config at `path` for `owner/repo`: its top-level keys, then those under `repos["owner/repo"]`, whose servers
 * replace top-level ones of the same name, whose tools, env names and sandbox domains add, and whose `seedEnvFile` and
 * `sandbox.enabled` win. `checks` is read under `repos` alone. A missing file gives none, with the sandbox on.
 * `problems` names each stdio server left out because its command, an argument or its `cwd` is a relative path.
 * Throws when the file is not JSON or not in this shape, naming the file.
 */
export async function loadAgentConfig(
  owner: string,
  repo: string,
  path = agentConfigPath(),
): Promise<{ config: AgentConfig; problems: string[] }> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { config: NONE, problems: [] };
    throw e;
  }
  const invalid = (why: string) => new Error(`${path} is not a valid Kaizen agent config: ${why}`);
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (e) {
    throw invalid((e as Error).message);
  }
  if (!isObject(root)) throw invalid("the top level must be an object");
  const repos = root.repos ?? {};
  if (!isObject(repos)) throw invalid('"repos" must be an object');
  const key = `${owner}/${repo}`.toLowerCase();
  const [scope, scoped] = Object.entries(repos).find(([name]) => name.toLowerCase() === key) ?? [key, {}];
  if (!isObject(scoped)) throw invalid(`"repos.${scope}" must be an object`);

  const global = section(root, "", invalid);
  const local = section(scoped, `repos.${scope}.`, invalid);
  const problems: string[] = [];
  const mcpServers: Servers = {};
  for (const [name, server] of Object.entries({ ...global.mcpServers, ...local.mcpServers })) {
    const relative = server.type === undefined || server.type === "stdio" ? relativePath(server) : null;
    if (relative) {
      problems.push(`Left out MCP server "${name}" of ${path}: ${relative}`);
      continue;
    }
    mcpServers[name] = server;
  }
  return {
    config: {
      mcpServers,
      allowedTools: [...new Set([...global.allowedTools, ...local.allowedTools])],
      env: [...new Set([...global.env, ...local.env])],
      seedEnvFile: local.seedEnvFile ?? global.seedEnvFile ?? NONE.seedEnvFile,
      sandbox: {
        enabled: local.enabled ?? global.enabled ?? NONE.sandbox.enabled,
        allowedDomains: [...new Set([...global.allowedDomains, ...local.allowedDomains])],
      },
      checks: scoped.checks === undefined ? null : checksOf(scoped.checks, `repos.${scope}.checks`, invalid),
    },
    problems,
  };
}

// Package names, URLs and container images hold a `/` but name no file.
const SCOPED_PACKAGE = /^@[\w.-]+\//;
const SCHEME = /^[a-z][a-z0-9+.-]+:/i;
const CONTAINER_RUNTIMES = new Set(["docker", "podman"]);

/** Returns why a stdio `server` would run in or read from the pull request's checkout, or null. */
function relativePath(server: Record<string, unknown>): string | null {
  const { command, args, cwd } = server;
  // A server runs in the agent's working directory, the checkout: Claude Code 2.1.346 ignores `cwd`, which is refused
  // relative in case a later version honors it.
  if (typeof command === "string" && /[/\\]/.test(command) && !isAbsolute(command)) {
    return `its command ${command} is a relative path, which would run a file of the pull request's checkout`;
  }
  if (typeof cwd === "string" && !isAbsolute(expand(cwd))) {
    return `its cwd ${cwd} is a relative path, which would run it in the pull request's checkout`;
  }
  const images = typeof command === "string" && CONTAINER_RUNTIMES.has(basename(command));
  for (const arg of Array.isArray(args) ? args : []) {
    if (typeof arg === "string" && isRelativeArg(expand(arg), images)) {
      return `its argument ${arg} is a relative path, which would name a file of the pull request's checkout`;
    }
  }
  return null;
}

function isRelativeArg(arg: string, images: boolean): boolean {
  const value = /^-[^=]*=/.test(arg) ? arg.slice(arg.indexOf("=") + 1) : arg;
  if (value === "." || value === ".." || /^\.\.?[/\\]/.test(value)) return true;
  if (images || isAbsolute(value) || SCOPED_PACKAGE.test(value) || SCHEME.test(value)) return false;
  return /[/\\]/.test(value);
}

// Claude Code expands `${NAME}` and `${NAME:-default}` in a server's config, but not `~`; an unset NAME stays as written.
function expand(value: string): string {
  return value.replace(/\$\{(\w+)(?::-([^}]*))?\}/g, (whole, name: string, fallback?: string) => process.env[name] ?? fallback ?? whole);
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function section(
  value: Record<string, unknown>,
  at: string,
  invalid: (why: string) => Error,
): Omit<AgentConfig, "seedEnvFile" | "sandbox" | "checks"> & { seedEnvFile?: boolean; enabled?: boolean; allowedDomains: string[] } {
  const { mcpServers = {}, allowedTools = [], env = [], seedEnvFile, sandbox = {} } = value;
  if (!isObject(mcpServers) || !Object.values(mcpServers).every(isObject)) {
    throw invalid(`"${at}mcpServers" must map names to server objects`);
  }
  if (!Array.isArray(allowedTools) || !allowedTools.every((t) => typeof t === "string")) {
    throw invalid(`"${at}allowedTools" must be an array of strings`);
  }
  if (!Array.isArray(env) || !env.every((name) => typeof name === "string" && ENV_NAME.test(name))) {
    throw invalid(`"${at}env" must be an array of environment variable names`);
  }
  if (seedEnvFile !== undefined && typeof seedEnvFile !== "boolean") {
    throw invalid(`"${at}seedEnvFile" must be true or false`);
  }
  if (!isObject(sandbox)) throw invalid(`"${at}sandbox" must be an object`);
  const { enabled, allowedDomains = [] } = sandbox;
  if (enabled !== undefined && typeof enabled !== "boolean") throw invalid(`"${at}sandbox.enabled" must be true or false`);
  if (!Array.isArray(allowedDomains) || !allowedDomains.every((d) => typeof d === "string")) {
    throw invalid(`"${at}sandbox.allowedDomains" must be an array of strings`);
  }
  return { mcpServers: mcpServers as Servers, allowedTools, env, seedEnvFile, enabled, allowedDomains };
}

const SERVICE_NAME = /^[A-Za-z0-9_][\w.-]*$/;

function checksOf(value: unknown, at: string, invalid: (why: string) => Error): ChecksConfig {
  if (!isObject(value)) throw invalid(`"${at}" must be an object`);
  const { compose, steps, env = [] } = value;
  if (typeof compose !== "string" || !isAbsolute(compose)) throw invalid(`"${at}.compose" must be the absolute path of a compose file`);
  if (!Array.isArray(steps) || steps.length === 0 || !steps.every((s) => typeof s === "string" && SERVICE_NAME.test(s))) {
    throw invalid(`"${at}.steps" must be an array of one or more service names`);
  }
  if (new Set(steps).size !== steps.length) throw invalid(`"${at}.steps" names a service twice`);
  if (!Array.isArray(env) || !env.every((name) => typeof name === "string" && ENV_NAME.test(name))) {
    throw invalid(`"${at}.env" must be an array of environment variable names`);
  }
  return { compose, steps, env };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Returns the arguments that give `claude` the config's MCP servers, none when it has none. */
export function mcpConfigArgs(config: AgentConfig): string[] {
  return Object.keys(config.mcpServers).length === 0 ? [] : ["--mcp-config", JSON.stringify({ mcpServers: config.mcpServers })];
}
