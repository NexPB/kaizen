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

test("a missing config gives no MCP server, no extra tool and the sandbox on", async () => {
  const missing = join(mkdtempSync(join(tmpdir(), "kaizen-config-")), "agents.json");
  const loaded = await loadAgentConfig("o", "r", missing);
  expect(loaded).toEqual({
    config: { mcpServers: {}, allowedTools: [], env: [], seedEnvFile: false, sandbox: { enabled: true, allowedDomains: [] }, checks: null, plan: null },
    problems: [],
  });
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
    env: [],
    seedEnvFile: false,
    sandbox: { enabled: true, allowedDomains: [] },
    checks: null,
    plan: null,
  });
  expect(mcpConfigArgs(app.config)).toEqual(["--mcp-config", JSON.stringify({ mcpServers: app.config.mcpServers })]);

  const elsewhere = await loadAgentConfig("someone", "else", path);
  expect(elsewhere.config).toEqual({
    mcpServers: { docs: { type: "http", url: "https://docs.example/mcp" }, db: { command: "db-mcp" } },
    allowedTools: ["mcp__docs"],
    env: [],
    seedEnvFile: false,
    sandbox: { enabled: true, allowedDomains: [] },
    checks: null,
    plan: null,
  });
});

test("a repo's env names add to the global ones, and its seedEnvFile wins", async () => {
  const path = configFile({
    env: ["DATABASE_URL"],
    seedEnvFile: true,
    repos: {
      "acme/app": { env: ["STRIPE_TEST_KEY", "DATABASE_URL"], seedEnvFile: false },
      "acme/api": { env: ["REDIS_URL"] },
    },
  });

  const pick = async (repo: string) => {
    const { env, seedEnvFile } = (await loadAgentConfig("acme", repo, path)).config;
    return { env, seedEnvFile };
  };
  expect(await pick("app")).toEqual({ env: ["DATABASE_URL", "STRIPE_TEST_KEY"], seedEnvFile: false });
  expect(await pick("api")).toEqual({ env: ["DATABASE_URL", "REDIS_URL"], seedEnvFile: true });
  expect(await pick("other")).toEqual({ env: ["DATABASE_URL"], seedEnvFile: true });
  const local = configFile({ repos: { "acme/app": { seedEnvFile: true } } });
  expect((await loadAgentConfig("acme", "app", local)).config.seedEnvFile).toBe(true);
  expect((await loadAgentConfig("acme", "api", local)).config.seedEnvFile).toBe(false);
});

test("a repo's sandbox domains add to the global ones, and its sandbox.enabled wins", async () => {
  const path = configFile({
    sandbox: { allowedDomains: ["pkgs.example", "cdn.example"] },
    repos: {
      "o/off": { sandbox: { enabled: false } },
      "o/more": { sandbox: { allowedDomains: ["cdn.example", "git.example"] } },
    },
  });

  expect((await loadAgentConfig("o", "off", path)).config.sandbox).toEqual({
    enabled: false,
    allowedDomains: ["pkgs.example", "cdn.example"],
  });
  expect((await loadAgentConfig("o", "more", path)).config.sandbox).toEqual({
    enabled: true,
    allowedDomains: ["pkgs.example", "cdn.example", "git.example"],
  });
  const globalOff = configFile({ sandbox: { enabled: false }, repos: { "o/on": { sandbox: { enabled: true } } } });
  expect((await loadAgentConfig("o", "other", globalOff)).config.sandbox.enabled).toBe(false);
  expect((await loadAgentConfig("o", "on", globalOff)).config.sandbox.enabled).toBe(true);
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

test("a stdio server with a relative path in its args or cwd is left out and named", async () => {
  const path = configFile({
    mcpServers: {
      dot: { command: "node", args: ["./server.js"] },
      up: { command: "node", args: ["--inspect", "../server.js"] },
      bare: { command: "python", args: ["tools/mcp.py"] },
      tilde: { command: "node", args: ["~/mcp/server.js"] },
      flag: { command: "mcp", args: ["--config=./mcp.json"] },
      here: { command: "node", args: ["."] },
      unset: { command: "node", args: ["${KAIZEN_UNSET_VAR}/server.js"] },
      volume: { command: "docker", args: ["run", "-v", "./data:/data", "img"] },
      cwd: { command: "mcp", cwd: "tools" },
      remote: { type: "http", url: "https://mcp.example/x", args: ["./ignored"] },
      npx: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github@1.0.0"] },
      github: { command: "/usr/bin/docker", args: ["run", "-i", "--rm", "-e", "TOKEN", "ghcr.io/github/github-mcp-server"] },
      hub: { command: "podman", args: ["run", "-i", "mcp/fetch"] },
      uv: { command: "uvx", args: ["--from", "git+https://github.com/o/r", "mcp", "--root=/srv/data", "--url", "https://x/y"] },
      home: { command: "node", args: ["${HOME}/mcp/server.js", "${KAIZEN_UNSET_VAR:-/opt/mcp}/x.js"], cwd: "/opt/mcp" },
    },
  });
  const { config, problems } = await loadAgentConfig("o", "r", path);
  expect(Object.keys(config.mcpServers)).toEqual(["remote", "npx", "github", "hub", "uv", "home"]);
  const left = (name: string, why: string) => `Left out MCP server "${name}" of ${path}: ${why}`;
  const arg = (name: string, value: string) =>
    left(name, `its argument ${value} is a relative path, which would name a file of the pull request's checkout`);
  expect(problems).toEqual([
    arg("dot", "./server.js"),
    arg("up", "../server.js"),
    arg("bare", "tools/mcp.py"),
    arg("tilde", "~/mcp/server.js"),
    arg("flag", "--config=./mcp.json"),
    arg("here", "."),
    arg("unset", "${KAIZEN_UNSET_VAR}/server.js"),
    arg("volume", "./data:/data"),
    left("cwd", "its cwd tools is a relative path, which would run it in the pull request's checkout"),
  ]);
});

test("a config that is not JSON or not in shape fails, naming the file", async () => {
  const notJson = configFile("{ mcpServers: ");
  await expect(loadAgentConfig("o", "r", notJson)).rejects.toThrow(`${notJson} is not a valid Kaizen agent config: `);
  const badTools = configFile({ repos: { "o/r": { allowedTools: "Read" } } });
  await expect(loadAgentConfig("o", "r", badTools)).rejects.toThrow(`"repos.o/r.allowedTools" must be an array of strings`);
  await expect(loadAgentConfig("o", "r", configFile([]))).rejects.toThrow("the top level must be an object");
  await expect(loadAgentConfig("o", "r", configFile({ mcpServers: { a: "x" } }))).rejects.toThrow('"mcpServers" must map');
  await expect(loadAgentConfig("o", "r", configFile({ env: "DATABASE_URL" }))).rejects.toThrow(
    '"env" must be an array of environment variable names',
  );
  await expect(loadAgentConfig("o", "r", configFile({ repos: { "o/r": { env: ["A=1"] } } }))).rejects.toThrow(
    '"repos.o/r.env" must be an array of environment variable names',
  );
  await expect(loadAgentConfig("o", "r", configFile({ seedEnvFile: "yes" }))).rejects.toThrow(
    '"seedEnvFile" must be true or false',
  );
  await expect(loadAgentConfig("o", "r", configFile({ sandbox: { enabled: "no" } }))).rejects.toThrow(
    '"sandbox.enabled" must be true or false',
  );
  await expect(loadAgentConfig("o", "r", configFile({ repos: { "o/r": { sandbox: { allowedDomains: "x" } } } }))).rejects.toThrow(
    '"repos.o/r.sandbox.allowedDomains" must be an array of strings',
  );
});

test("checks come from the repo's own entry, and one that a PR could change or docker would misread is refused", async () => {
  const checks = { compose: "/c/checks.yml", steps: ["install", "e2e"], env: ["TOKEN"] };
  const load = (value: unknown) => loadAgentConfig("o", "r", configFile({ repos: { "o/r": { checks: value } } }));

  expect((await load(checks)).config).toMatchObject({ checks, env: [] });
  expect((await load({ compose: "/c/checks.yml", steps: ["e2e"] })).config.checks?.env).toEqual([]);
  const lock = { step: "lock", manifest: "web/package.json", lockfile: "web/pnpm-lock.yaml" };
  expect((await load(checks)).config.checks?.lock).toBeNull();
  expect((await load({ ...checks, lock })).config.checks?.lock).toEqual(lock);
  expect(load({ ...checks, lock: { ...lock, step: "-v" } })).rejects.toThrow('"repos.o/r.checks.lock.step" must be a service name');
  expect(load({ ...checks, lock: { ...lock, lockfile: "../x" } })).rejects.toThrow('"repos.o/r.checks.lock.lockfile" must be a path');
  expect(load({ ...checks, compose: "checks.yml" })).rejects.toThrow('"repos.o/r.checks.compose" must be the absolute path');
  expect(load({ ...checks, steps: [] })).rejects.toThrow('"repos.o/r.checks.steps" must be an array of one or more');
  expect(load({ ...checks, steps: ["--privileged"] })).rejects.toThrow('"repos.o/r.checks.steps" must be an array of one or more');
  expect(load({ ...checks, steps: ["e2e", "e2e"] })).rejects.toThrow("names a service twice");
  expect(load({ ...checks, env: ["A=1"] })).rejects.toThrow('"repos.o/r.checks.env" must be an array of environment');
});
