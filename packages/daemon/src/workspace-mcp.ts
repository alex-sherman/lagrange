import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { AcpMcpServerConfig } from "./acp-client";
import { geminiPath, readJsonFile } from "./utils";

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
    const envMap: Record<string, string> = { ...(extraEnv ?? {}) };
    if (raw.env && typeof raw.env === "object" && !Array.isArray(raw.env)) {
      for (const [k, v] of Object.entries(raw.env as Record<string, unknown>)) {
        if (typeof v === "string") {
          envMap[k] = v;
        }
      }
    }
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
  const seenDirs = new Set<string>();
  const seenNames = new Set<string>();
  const result: AcpMcpServerConfig[] = [];

  const pushUnique = (items: AcpMcpServerConfig[]) => {
    for (const item of items) {
      if (seenNames.has(item.name)) {
        continue;
      }
      seenNames.add(item.name);
      result.push(item);
    }
  };

  for (const rawDir of dirs) {
    if (!rawDir) {
      continue;
    }
    const dir = path.resolve(rawDir);
    const key = process.platform === "win32" ? dir.toLowerCase() : dir;
    if (seenDirs.has(key) || !existsSync(dir)) {
      continue;
    }
    seenDirs.add(key);

    const agentsDir = path.join(dir, ".agents");
    if (!existsSync(agentsDir)) {
      continue;
    }

    // 1. Direct workspace .agents/mcp_config.json
    pushUnique(parseMcpConfigFile(path.join(agentsDir, "mcp_config.json")));

    // 2. Workspace plugins under .agents/plugins/<plugin>/mcp_config.json
    const pluginsDir = path.join(agentsDir, "plugins");
    if (!existsSync(pluginsDir)) {
      continue;
    }
    try {
      for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
          continue;
        }
        if (disabledPlugins.has(entry.name)) {
          continue;
        }
        const pluginDir = path.join(pluginsDir, entry.name);
        const manifest = readJsonFile<{ disabled?: boolean }>(path.join(pluginDir, "plugin.json"));
        if (manifest?.disabled === true) {
          continue;
        }
        pushUnique(
          parseMcpConfigFile(path.join(pluginDir, "mcp_config.json"), {
            PLUGIN_ROOT: pluginDir,
          }),
        );
      }
    } catch {
      // Ignore unreadable plugins directory
    }
  }

  return result;
}
