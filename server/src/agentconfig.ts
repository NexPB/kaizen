import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

type Servers = Record<string, Record<string, unknown>>;

/** The MCP servers, in Claude Code's `mcpServers` shape, and extra allowed tools the comment agent and code review get. */
export type AgentConfig = { mcpServers: Servers; allowedTools: string[] };

/** `$XDG_CONFIG_HOME/kaizen/agents.json`, with `~/.config` when that variable is unset or relative. */
export function agentConfigPath(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  return join(xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config"), "kaizen", "agents.json");
}

/**
 * Reads the config at `path` for `owner/repo`: its top-level servers and tools, then those under `repos["owner/repo"]`,
 * whose servers replace top-level ones of the same name. A missing file gives none.
 * `problems` names each stdio server left out because its command is a relative path.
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
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { config: { mcpServers: {}, allowedTools: [] }, problems: [] };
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
    const command = server.command;
    const stdio = server.type === undefined || server.type === "stdio";
    // A relative command resolves in the agent's working directory, the pull request's checkout.
    if (stdio && typeof command === "string" && /[/\\]/.test(command) && !isAbsolute(command)) {
      problems.push(
        `Left out MCP server "${name}" of ${path}: its command ${command} is a relative path, ` +
          "which would run a file of the pull request's checkout",
      );
      continue;
    }
    mcpServers[name] = server;
  }
  return { config: { mcpServers, allowedTools: [...new Set([...global.allowedTools, ...local.allowedTools])] }, problems };
}

function section(value: Record<string, unknown>, at: string, invalid: (why: string) => Error): AgentConfig {
  const { mcpServers = {}, allowedTools = [] } = value;
  if (!isObject(mcpServers) || !Object.values(mcpServers).every(isObject)) {
    throw invalid(`"${at}mcpServers" must map names to server objects`);
  }
  if (!Array.isArray(allowedTools) || !allowedTools.every((t) => typeof t === "string")) {
    throw invalid(`"${at}allowedTools" must be an array of strings`);
  }
  return { mcpServers: mcpServers as Servers, allowedTools };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Returns the arguments that give `claude` the config's MCP servers, none when it has none. */
export function mcpConfigArgs(config: AgentConfig): string[] {
  return Object.keys(config.mcpServers).length === 0 ? [] : ["--mcp-config", JSON.stringify({ mcpServers: config.mcpServers })];
}
