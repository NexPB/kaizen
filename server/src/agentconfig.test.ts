import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { agentConfigPath, loadAgentConfig, mcpConfigArgs } from "./agentconfig.ts";

function configFile(config: unknown): string {
  const path = join(mkdtempSync(join(tmpdir(), "kaizen-config-")), "agents.json");
  writeFileSync(path, typeof config === "string" ? config : JSON.stringify(config));
  return path;
}

test("the config lives under XDG_CONFIG_HOME, else ~/.config", () => {
  const xdg = process.env.XDG_CONFIG_HOME;
  try {
    process.env.XDG_CONFIG_HOME = "/x/config";
    expect(agentConfigPath()).toBe("/x/config/kaizen/agents.json");
    process.env.XDG_CONFIG_HOME = "relative";
    expect(agentConfigPath()).toBe(join(homedir(), ".config/kaizen/agents.json"));
    delete process.env.XDG_CONFIG_HOME;
    expect(agentConfigPath()).toBe(join(homedir(), ".config/kaizen/agents.json"));
  } finally {
    if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdg;
  }
});

test("a missing config gives no MCP server and no extra tool", async () => {
  const missing = join(mkdtempSync(join(tmpdir(), "kaizen-config-")), "agents.json");
  const loaded = await loadAgentConfig("o", "r", missing);
  expect(loaded).toEqual({ config: { mcpServers: {}, allowedTools: [] }, problems: [] });
  expect(mcpConfigArgs(loaded.config)).toEqual([]);
});

test("a repo's entry adds to the global servers and tools, and replaces a server of the same name", async () => {
  const path = configFile({
    mcpServers: { docs: { type: "http", url: "https://docs.example/mcp" }, db: { command: "db-mcp" } },
    allowedTools: ["mcp__docs"],
    repos: {
      "Acme/App": { mcpServers: { db: { command: "/opt/db-mcp", args: ["--ro"] } }, allowedTools: ["mcp__db", "mcp__docs"] },
      "acme/other": { allowedTools: ["Bash(curl:*)"] },
    },
  });

  const app = await loadAgentConfig("acme", "app", path);
  expect(app.config).toEqual({
    mcpServers: { docs: { type: "http", url: "https://docs.example/mcp" }, db: { command: "/opt/db-mcp", args: ["--ro"] } },
    allowedTools: ["mcp__docs", "mcp__db"],
  });
  expect(mcpConfigArgs(app.config)).toEqual(["--mcp-config", JSON.stringify({ mcpServers: app.config.mcpServers })]);

  const elsewhere = await loadAgentConfig("someone", "else", path);
  expect(elsewhere.config).toEqual({
    mcpServers: { docs: { type: "http", url: "https://docs.example/mcp" }, db: { command: "db-mcp" } },
    allowedTools: ["mcp__docs"],
  });
});

test("a stdio server whose command is a relative path is left out and named", async () => {
  const path = configFile({
    mcpServers: { local: { command: "./bin/mcp" }, nested: { type: "stdio", command: "tools/mcp" }, ok: { command: "npx" } },
  });
  const { config, problems } = await loadAgentConfig("o", "r", path);
  expect(Object.keys(config.mcpServers)).toEqual(["ok"]);
  expect(problems).toEqual([
    `Left out MCP server "local" of ${path}: its command ./bin/mcp is a relative path, which would run a file of the pull request's checkout`,
    `Left out MCP server "nested" of ${path}: its command tools/mcp is a relative path, which would run a file of the pull request's checkout`,
  ]);
});

test("a config that is not JSON or not in shape fails, naming the file", async () => {
  const notJson = configFile("{ mcpServers: ");
  await expect(loadAgentConfig("o", "r", notJson)).rejects.toThrow(`${notJson} is not a valid Kaizen agent config: `);
  const badTools = configFile({ repos: { "o/r": { allowedTools: "Read" } } });
  await expect(loadAgentConfig("o", "r", badTools)).rejects.toThrow(`"repos.o/r.allowedTools" must be an array of strings`);
  await expect(loadAgentConfig("o", "r", configFile([]))).rejects.toThrow("the top level must be an object");
  await expect(loadAgentConfig("o", "r", configFile({ mcpServers: { a: "x" } }))).rejects.toThrow('"mcpServers" must map');
});
