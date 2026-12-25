import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { McpServerInfo, McpServerScope } from "@lagrange/shared";
import type { AcpMcpServerConfig } from "./acp-client";
import { geminiPath, parseStringRecord, pathKey, readJsonFile } from "./utils";

export const BUILTIN_LAGRANGE_MCP_SERVER: McpServerInfo = {
  name: "lagrange",
  command: "bun",
  args: ["run", "mcp-server.ts"],
  scope: "builtin",
  source: "built-in",
  enabled: true,
};

interface RawMcpServerEntry {
  command?: unknown;
  args?: unknown;
  env?: unknown;
  disabled?: unknown;
}

interface RawMcpConfigFile {
  mcpServers?: Record<string, RawMcpServerEntry>;
}

function readDisabledPlugins(): Set<string> {
  const disabled = new Set<string>();
  const parsed = readJsonFile<{ plugins?: Record<string, { enabled?: boolean }> }>(
    geminiPath("config", "config.json"),
  );
  if (parsed?.plugins && typeof parsed.plugins === "object") {
    for (const [name, cfg] of Object.entries(parsed.plugins)) {
      if (cfg && cfg.enabled === false) {
        disabled.add(name);
      }
    }
  }
  return disabled;
}

function createUniqueCollector<T>(keyOf: (item: T) => string, initial: T[] = []): {
  items: T[];
  push: (next: T[]) => void;
} {
  const items = [...initial];
  const seen = new Set(initial.map(keyOf));
  return {
    items,
    push(next: T[]) {
      for (const item of next) {
        const key = keyOf(item);
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        items.push(item);
      }
    },
  };
}

function listWorkspaceAgentsDirs(dirs: string[]): string[] {
  const seenDirs = new Set<string>();
  const agentsDirs: string[] = [];
  for (const rawDir of dirs) {
    if (!rawDir) {
      continue;
    }
    const dir = path.resolve(rawDir);
    const key = pathKey(dir);
    if (seenDirs.has(key) || !existsSync(dir)) {
      continue;
    }
    seenDirs.add(key);
    const agentsDir = path.join(dir, ".agents");
    if (existsSync(agentsDir)) {
      agentsDirs.push(agentsDir);
    }
  }
  return agentsDirs;
}

function forEachPluginDir(
  pluginsDir: string,
  disabledPlugins: Set<string>,
  visitor: (pluginName: string, pluginDir: string, disabledReason?: string) => void,
): void {
  if (!existsSync(pluginsDir)) {
    return;
  }
  try {
    for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const pluginDir = path.join(pluginsDir, entry.name);
      const manifest = readJsonFile<{ disabled?: boolean }>(path.join(pluginDir, "plugin.json"));
      const disabledReason = disabledPlugins.has(entry.name)
        ? "plugin disabled in global config"
        : manifest?.disabled === true
          ? "plugin disabled in plugin.json"
          : undefined;
      visitor(entry.name, pluginDir, disabledReason);
    }
  } catch {
    // Ignore unreadable plugins directory
  }
}

function parseMcpConfigFile(
  filePath: string,
  extraEnv?: Record<string, string>,
): AcpMcpServerConfig[] {
  const parsed = readJsonFile<RawMcpConfigFile>(filePath);
  if (!parsed?.mcpServers || typeof parsed.mcpServers !== "object") {
    return [];
  }
  const out: AcpMcpServerConfig[] = [];
  for (const [name, raw] of Object.entries(parsed.mcpServers)) {
    if (!raw || typeof raw !== "object" || raw.disabled === true) {
      continue;
    }
    if (typeof raw.command !== "string" || !raw.command.trim()) {
      continue;
    }
    const args = Array.isArray(raw.args)
      ? raw.args.filter((a): a is string => typeof a === "string")
      : [];
    const envMap: Record<string, string> = { ...(extraEnv ?? {}), ...(parseStringRecord(raw.env) ?? {}) };
    const env = Object.entries(envMap).map(([k, v]) => ({ name: k, value: v }));
    out.push({ name, command: raw.command, args, env });
  }
  return out;
}

export function loadWorkspaceMcpServers(
  dirs: string[],
  disabledPluginsOverride?: Set<string>,
): AcpMcpServerConfig[] {
  const disabledPlugins = disabledPluginsOverride ?? readDisabledPlugins();
  const collector = createUniqueCollector<AcpMcpServerConfig>((item) => item.name);

  for (const agentsDir of listWorkspaceAgentsDirs(dirs)) {
    collector.push(parseMcpConfigFile(path.join(agentsDir, "mcp_config.json")));
    forEachPluginDir(path.join(agentsDir, "plugins"), disabledPlugins, (_name, pluginDir, disabledReason) => {
      if (disabledReason) {
        return;
      }
      collector.push(
        parseMcpConfigFile(path.join(pluginDir, "mcp_config.json"), { PLUGIN_ROOT: pluginDir }),
      );
    });
  }

  return collector.items;
}

function inspectMcpConfigFile(
  filePath: string,
  scope: McpServerScope,
  source: string,
  pluginDisabledReason?: string,
): McpServerInfo[] {
  const parsed = readJsonFile<RawMcpConfigFile>(filePath);
  if (!parsed?.mcpServers || typeof parsed.mcpServers !== "object") {
    return [];
  }
  const out: McpServerInfo[] = [];
  for (const [name, raw] of Object.entries(parsed.mcpServers)) {
    if (!raw || typeof raw !== "object") {
      continue;
    }
    const command = typeof raw.command === "string" ? raw.command.trim() : "";
    const args = Array.isArray(raw.args)
      ? raw.args.filter((a): a is string => typeof a === "string")
      : [];
    const entryDisabled = raw.disabled === true;
    const disabledReason = pluginDisabledReason ?? (entryDisabled ? "disabled in config" : undefined);
    out.push({
      name,
      command: command || "(stdio/http)",
      args,
      scope,
      source,
      enabled: !disabledReason,
      ...(disabledReason ? { disabledReason } : {}),
    });
  }
  return out;
}

function inspectPluginsDir(
  pluginsDir: string,
  scope: McpServerScope,
  disabledPlugins: Set<string>,
): McpServerInfo[] {
  const out: McpServerInfo[] = [];
  forEachPluginDir(pluginsDir, disabledPlugins, (pluginName, pluginDir, disabledReason) => {
    out.push(
      ...inspectMcpConfigFile(
        path.join(pluginDir, "mcp_config.json"),
        scope,
        pluginName,
        disabledReason,
      ),
    );
  });
  return out;
}

const mcpInfoKey = (item: McpServerInfo) => `${item.name}::${item.source}`;

export function inspectGlobalMcpServers(
  appDataDir = "antigravity",
  disabledPluginsOverride?: Set<string>,
): McpServerInfo[] {
  const disabledPlugins = disabledPluginsOverride ?? readDisabledPlugins();
  const collector = createUniqueCollector<McpServerInfo>(mcpInfoKey, [BUILTIN_LAGRANGE_MCP_SERVER]);

  collector.push(
    inspectMcpConfigFile(
      geminiPath("config", "mcp_config.json"),
      "global",
      "~/.gemini/config/mcp_config.json",
    ),
  );
  collector.push(
    inspectMcpConfigFile(
      geminiPath(appDataDir, "mcp_config.json"),
      "global",
      `~/.gemini/${appDataDir}/mcp_config.json`,
    ),
  );
  collector.push(
    inspectPluginsDir(geminiPath("config", "plugins"), "global-plugin", disabledPlugins),
  );

  return collector.items;
}

export function inspectWorkspaceMcpServers(
  dirs: string[],
  disabledPluginsOverride?: Set<string>,
): McpServerInfo[] {
  const disabledPlugins = disabledPluginsOverride ?? readDisabledPlugins();
  const collector = createUniqueCollector<McpServerInfo>(mcpInfoKey);

  for (const agentsDir of listWorkspaceAgentsDirs(dirs)) {
    collector.push(
      inspectMcpConfigFile(
        path.join(agentsDir, "mcp_config.json"),
        "workspace",
        ".agents/mcp_config.json",
      ),
    );
    collector.push(
      inspectPluginsDir(path.join(agentsDir, "plugins"), "workspace-plugin", disabledPlugins),
    );
  }

  return collector.items;
}
