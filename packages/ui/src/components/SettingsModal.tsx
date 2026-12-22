import { useEffect, useState } from "react";
import {
  errorMessage,
  type EditableDaemonConfig,
  type EditableDiscordConfig,
  type EditableSlackConfig,
  type McpServerInfo,
  type ProjectsSettingsResponse,
} from "@lagrange/shared";
import type { LagrangeClient } from "../api";
import { usePlatform } from "../platform";
import {
  DEFAULT_ACCENT_COLOR,
  FONT_SIZE_DELTA_MAX,
  FONT_SIZE_DELTA_MIN,
  MINIMAL_FONT_OPTIONS,
  THEME_OPTIONS,
  isHexColor,
  type MinimalFontId,
  type ThemeId,
} from "../theme";

interface SettingsModalProps {
  client: LagrangeClient;
  activeWorkspaceId?: string | null;
  theme: ThemeId;
  onChangeTheme: (theme: ThemeId) => void;
  accent: string;
  onChangeAccent: (accent: string) => void;
  minimalFont: MinimalFontId;
  onChangeMinimalFont: (font: MinimalFontId) => void;
  fontSizeDelta: number;
  onChangeFontSizeDelta: (delta: number) => void;
  sidebarFontSizeDelta: number;
  onChangeSidebarFontSizeDelta: (delta: number) => void;
  onEditConnection?: () => void;
  onConfigSaved?: (config: EditableDaemonConfig) => void;
  onClose: () => void;
}

function FontSizeStepper({
  label,
  value,
  onChange,
}: {
  label: string;
  value: number;
  onChange: (next: number) => void;
}) {
  return (
    <div className="settings-field">
      <span className="settings-label">{label}</span>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <button
          type="button"
          className="secondary-btn"
          disabled={value <= FONT_SIZE_DELTA_MIN}
          onClick={() => onChange(value - 1)}
          aria-label={`Decrease ${label.toLowerCase()}`}
        >
          −
        </button>
        <span
          style={{
            fontFamily: "var(--font-mono)",
            fontSize: 12.5,
            minWidth: 64,
            textAlign: "center",
          }}
        >
          {value === 0 ? "Default" : `${value > 0 ? "+" : ""}${value} px`}
        </span>
        <button
          type="button"
          className="secondary-btn"
          disabled={value >= FONT_SIZE_DELTA_MAX}
          onClick={() => onChange(value + 1)}
          aria-label={`Increase ${label.toLowerCase()}`}
        >
          +
        </button>
        {value !== 0 && (
          <button type="button" className="icon-btn" onClick={() => onChange(0)}>
            Reset
          </button>
        )}
      </div>
    </div>
  );
}

type SettingsTab = "general" | "projects" | "discord" | "slack";

const SCOPE_LABELS: Record<McpServerInfo["scope"], string> = {
  builtin: "built-in",
  global: "global",
  "global-plugin": "global plugin",
  workspace: "workspace",
  "workspace-plugin": "workspace plugin",
};

function McpServerList({ servers, emptyText }: { servers: McpServerInfo[]; emptyText: string }) {
  if (servers.length === 0) {
    return <div className="settings-hint">{emptyText}</div>;
  }
  return (
    <div className="settings-mcp-list">
      {servers.map((srv) => {
        const cmdLine = [srv.command, ...srv.args].join(" ");
        return (
          <div
            key={`${srv.scope}:${srv.source}:${srv.name}`}
            className={`settings-mcp-item${srv.enabled ? "" : " disabled"}`}
          >
            <div className="settings-mcp-head">
              <span className="settings-mcp-name">{srv.name}</span>
              <div className="settings-mcp-badges">
                <span className="pill">{SCOPE_LABELS[srv.scope]}</span>
                {srv.source && srv.source !== "built-in" && (
                  <span className="pill" title={srv.source}>
                    {srv.source}
                  </span>
                )}
                <span className={`pill${srv.enabled ? " green" : ""}`}>
                  {srv.enabled ? "enabled" : "disabled"}
                </span>
              </div>
            </div>
            <div className="settings-mcp-cmd" title={cmdLine}>
              {cmdLine}
            </div>
            {srv.disabledReason && (
              <div className="settings-hint">{srv.disabledReason}</div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function parseIdList(raw: string): string[] {
  return raw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const EMPTY_DISCORD: EditableDiscordConfig = {
  enabled: false,
  botToken: "",
  allowedUserIds: [],
  chatModel: "",
  threadModel: "",
};

const EMPTY_SLACK: EditableSlackConfig = {
  enabled: false,
  appToken: "",
  botToken: "",
  workspacePath: "",
  allowedUserIds: [],
  model: "",
};

export function SettingsModal({
  client,
  activeWorkspaceId = null,
  theme,
  onChangeTheme,
  accent,
  onChangeAccent,
  minimalFont,
  onChangeMinimalFont,
  fontSizeDelta,
  onChangeFontSizeDelta,
  sidebarFontSizeDelta,
  onChangeSidebarFontSizeDelta,
  onEditConnection,
  onConfigSaved,
  onClose,
}: SettingsModalProps) {
  const platform = usePlatform();
  const [tab, setTab] = useState<SettingsTab>("general");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [showSecrets, setShowSecrets] = useState(false);
  const [accentDraft, setAccentDraft] = useState(accent);
  const [projectData, setProjectData] = useState<ProjectsSettingsResponse | null>(null);

  useEffect(() => {
    setAccentDraft(accent);
  }, [accent]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    activeWorkspaceId ?? "__global__",
  );

  const [publicHost, setPublicHost] = useState("");
  const [autoApprove, setAutoApprove] = useState(true);
  const [scanDepth, setScanDepth] = useState(3);
  const [autoCompactEnabled, setAutoCompactEnabled] = useState(true);
  const [autoCompactK, setAutoCompactK] = useState(160);
  const [postPushCompactK, setPostPushCompactK] = useState(80);

  const [discord, setDiscord] = useState<EditableDiscordConfig>(EMPTY_DISCORD);
  const [discordUsersText, setDiscordUsersText] = useState("");
  const [discordDirty, setDiscordDirty] = useState(false);

  const [slack, setSlack] = useState<EditableSlackConfig>(EMPTY_SLACK);
  const [slackUsersText, setSlackUsersText] = useState("");
  const [slackDirty, setSlackDirty] = useState(false);

  useEffect(() => {
    let active = true;
    void Promise.all([client.getConfig(), client.getProjectSettings()])
      .then(([cfg, proj]) => {
        if (!active) {
          return;
        }
        setPublicHost(cfg.publicHost ?? "");
        setAutoApprove(cfg.autoApprove);
        setScanDepth(cfg.scanDepth);
        if (cfg.autoCompact) {
          setAutoCompactEnabled(cfg.autoCompact.enabled);
          setAutoCompactK(Math.round(cfg.autoCompact.tokenThreshold / 1000));
          setPostPushCompactK(Math.round(cfg.autoCompact.postPushTokenThreshold / 1000));
        }
        if (cfg.discord) {
          setDiscord(cfg.discord);
          setDiscordUsersText(cfg.discord.allowedUserIds.join(", "));
        }
        if (cfg.slack) {
          setSlack(cfg.slack);
          setSlackUsersText(cfg.slack.allowedUserIds.join(", "));
        }
        setProjectData(proj);
        if (
          activeWorkspaceId &&
          proj.projects.some((p) => p.workspaceId === activeWorkspaceId)
        ) {
          setSelectedProjectId(activeWorkspaceId);
        } else {
          setSelectedProjectId("__global__");
        }
      })
      .catch((err) => {
        if (active) {
          setError(errorMessage(err));
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [client, activeWorkspaceId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setStatusMsg(null);
    try {
      const patch: Partial<EditableDaemonConfig> = {
        publicHost: publicHost.trim() || undefined,
        autoApprove,
        scanDepth: Math.max(1, Math.min(8, Math.round(scanDepth) || 3)),
        autoCompact: {
          enabled: autoCompactEnabled,
          tokenThreshold: Math.max(10, Math.round(autoCompactK) || 160) * 1000,
          postPushTokenThreshold: Math.max(0, Math.round(postPushCompactK) || 0) * 1000,
        },
      };
      if (discordDirty) {
        patch.discord = {
          ...discord,
          allowedUserIds: parseIdList(discordUsersText),
        };
      }
      if (slackDirty) {
        patch.slack = {
          ...slack,
          allowedUserIds: parseIdList(slackUsersText),
        };
      }
      const res = await client.updateConfig(patch);
      onConfigSaved?.(res.config);
      setDiscordDirty(false);
      setSlackDirty(false);
      setStatusMsg(
        res.restartRequired
          ? "Saved — restart the daemon to apply chat bridge changes."
          : "Saved.",
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleRestartDaemon = async () => {
    if (!platform.restartDaemon || restarting) {
      return;
    }
    setRestarting(true);
    setError(null);
    try {
      const restarted = await platform.restartDaemon();
      if (restarted) {
        window.location.reload();
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setRestarting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card settings-modal" onClick={(e) => e.stopPropagation()}>
        <div className="mobile-info-head">
          <div className="mobile-info-title">Settings</div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        <div className="settings-tabs">
          {(["general", "projects", "discord", "slack"] as const).map((t) => (
            <button
              key={t}
              type="button"
              className={`settings-tab${tab === t ? " active" : ""}`}
              onClick={() => setTab(t)}
            >
              {t === "general"
                ? "General"
                : t === "projects"
                  ? "Projects & MCP"
                  : t === "discord"
                    ? "Discord"
                    : "Slack"}
            </button>
          ))}
        </div>

        <div className="settings-body">
          {loading && <div className="settings-hint">Loading config...</div>}

          {!loading && tab === "general" && (
            <div className="settings-form">
              <label className="settings-field">
                <span className="settings-label">Theme</span>
                <select
                  className="settings-input"
                  value={theme}
                  onChange={(e) => onChangeTheme(e.target.value as ThemeId)}
                >
                  {THEME_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <span className="settings-hint">
                  {THEME_OPTIONS.find((opt) => opt.id === theme)?.description ??
                    "Applied immediately."}
                </span>
              </label>

              {theme === "default" ? (
                <div className="settings-field">
                  <span className="settings-label">Highlight Color</span>
                  <div className="accent-picker-row">
                    <input
                      type="color"
                      className="accent-color-input"
                      aria-label="Highlight Color"
                      value={accent}
                      onChange={(e) => onChangeAccent(e.target.value)}
                    />
                    <input
                      type="text"
                      className="settings-input accent-hex-input"
                      value={accentDraft}
                      spellCheck={false}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setAccentDraft(raw);
                        if (isHexColor(raw.trim())) {
                          onChangeAccent(raw.trim());
                        }
                      }}
                      onBlur={() => setAccentDraft(accent)}
                    />
                    {accent !== DEFAULT_ACCENT_COLOR && (
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => onChangeAccent(DEFAULT_ACCENT_COLOR)}
                      >
                        Reset
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <label className="settings-field">
                  <span className="settings-label">Minimal Font</span>
                  <select
                    className="settings-input"
                    value={minimalFont}
                    onChange={(e) => onChangeMinimalFont(e.target.value as MinimalFontId)}
                  >
                    {MINIMAL_FONT_OPTIONS.map((opt) => (
                      <option key={opt.id} value={opt.id}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <span className="settings-hint">
                    {MINIMAL_FONT_OPTIONS.find((opt) => opt.id === minimalFont)?.description}
                  </span>
                </label>
              )}

              <div className="settings-row">
                <FontSizeStepper
                  label="Chat Font Size"
                  value={fontSizeDelta}
                  onChange={onChangeFontSizeDelta}
                />
                <FontSizeStepper
                  label="Projects Panel Font Size"
                  value={sidebarFontSizeDelta}
                  onChange={onChangeSidebarFontSizeDelta}
                />
              </div>

              <label className="settings-field">
                <span className="settings-label">Public Host (QR / Mobile Connect)</span>
                <input
                  type="text"
                  className="settings-input"
                  placeholder="https://lagrange.example.com or my-host"
                  value={publicHost}
                  onChange={(e) => setPublicHost(e.target.value)}
                />
                <span className="settings-hint">
                  Prepended to QR pairing URLs. Include https:// to omit the port.
                </span>
              </label>

              <label className="settings-field">
                <span className="settings-label">Git Repo Scan Depth (1–8)</span>
                <input
                  type="number"
                  min={1}
                  max={8}
                  className="settings-input settings-input-sm"
                  value={scanDepth}
                  onChange={(e) => setScanDepth(Number(e.target.value))}
                />
                <span className="settings-hint">
                  Max directory depth when discovering nested git/jj repositories.
                </span>
              </label>

              <label className="settings-checkbox">
                <input
                  type="checkbox"
                  checked={autoApprove}
                  onChange={(e) => setAutoApprove(e.target.checked)}
                />
                <span>Auto-approve agent tool permissions</span>
              </label>

              <label className="settings-checkbox">
                <input
                  type="checkbox"
                  checked={autoCompactEnabled}
                  onChange={(e) => setAutoCompactEnabled(e.target.checked)}
                />
                <span>Auto-compact long conversations</span>
              </label>

              {autoCompactEnabled && (
                <div className="settings-row">
                  <label className="settings-field">
                    <span className="settings-label">Compact Threshold (k tokens)</span>
                    <input
                      type="number"
                      min={10}
                      max={900}
                      step={10}
                      className="settings-input settings-input-sm"
                      value={autoCompactK}
                      onChange={(e) => setAutoCompactK(Number(e.target.value))}
                    />
                  </label>
                  <label className="settings-field">
                    <span className="settings-label">Post-Push Threshold (k, 0=off)</span>
                    <input
                      type="number"
                      min={0}
                      max={900}
                      step={10}
                      className="settings-input settings-input-sm"
                      value={postPushCompactK}
                      onChange={(e) => setPostPushCompactK(Number(e.target.value))}
                    />
                  </label>
                </div>
              )}
            </div>
          )}

          {!loading && tab === "projects" && projectData && (() => {
            const selectedProject =
              selectedProjectId === "__global__"
                ? null
                : projectData.projects.find((p) => p.workspaceId === selectedProjectId) ?? null;
            const agySettingEntries = selectedProject
              ? Object.entries(selectedProject.antigravitySettings)
              : [];
            return (
              <div className="settings-form">
                <label className="settings-field">
                  <span className="settings-label">Scope</span>
                  <select
                    className="settings-input"
                    value={selectedProject ? selectedProject.workspaceId : "__global__"}
                    onChange={(e) => setSelectedProjectId(e.target.value)}
                  >
                    <option value="__global__">Global (All Projects)</option>
                    {projectData.projects.map((p) => (
                      <option key={p.workspaceId} value={p.workspaceId}>
                        {p.name} ({p.path})
                      </option>
                    ))}
                  </select>
                </label>

                {selectedProject ? (
                  <>
                    <div className="settings-info-card">
                      <div className="settings-info-row">
                        <span className="settings-info-key">Root</span>
                        <span className="settings-info-val">{selectedProject.path}</span>
                      </div>
                      {selectedProject.folders.length > 1 && (
                        <div className="settings-info-row">
                          <span className="settings-info-key">Folders</span>
                          <span className="settings-info-val">
                            {selectedProject.folders.join(", ")}
                          </span>
                        </div>
                      )}
                      {selectedProject.antigravityProjectId && (
                        <div className="settings-info-row">
                          <span className="settings-info-key">Project ID</span>
                          <span className="settings-info-val">
                            {selectedProject.antigravityProjectId}
                          </span>
                        </div>
                      )}
                      {agySettingEntries.length > 0 && (
                        <div className="settings-info-row">
                          <span className="settings-info-key">Settings</span>
                          <span className="settings-info-val">
                            {agySettingEntries
                              .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
                              .join(", ")}
                          </span>
                        </div>
                      )}
                    </div>

                    <div className="settings-section-title">Project MCP Servers</div>
                    <McpServerList
                      servers={selectedProject.mcpServers}
                      emptyText="No workspace-scoped MCP servers (.agents/mcp_config.json or .agents/plugins)."
                    />

                    <div className="settings-section-title">Inherited Global MCP Servers</div>
                    <McpServerList
                      servers={projectData.globalMcpServers}
                      emptyText="No global MCP servers configured."
                    />
                  </>
                ) : (
                  <>
                    <div className="settings-section-title">Global MCP Servers</div>
                    <McpServerList
                      servers={projectData.globalMcpServers}
                      emptyText="No global MCP servers configured."
                    />
                  </>
                )}
              </div>
            );
          })()}

          {!loading && tab === "discord" && (
            <div className="settings-form">
              <label className="settings-checkbox">
                <input
                  type="checkbox"
                  checked={discord.enabled}
                  onChange={(e) => {
                    setDiscord((prev) => ({ ...prev, enabled: e.target.checked }));
                    setDiscordDirty(true);
                  }}
                />
                <span>Enable Discord bridge</span>
              </label>

              <label className="settings-field">
                <span className="settings-label">Bot Token</span>
                <input
                  type={showSecrets ? "text" : "password"}
                  className="settings-input"
                  value={discord.botToken}
                  onChange={(e) => {
                    setDiscord((prev) => ({ ...prev, botToken: e.target.value }));
                    setDiscordDirty(true);
                  }}
                />
              </label>

              <label className="settings-field">
                <span className="settings-label">Allowed User IDs</span>
                <input
                  type="text"
                  className="settings-input"
                  placeholder="123456789012345678, ..."
                  value={discordUsersText}
                  onChange={(e) => {
                    setDiscordUsersText(e.target.value);
                    setDiscordDirty(true);
                  }}
                />
              </label>

              <div className="settings-row">
                <label className="settings-field">
                  <span className="settings-label">Channel / DM Model</span>
                  <input
                    type="text"
                    className="settings-input"
                    placeholder="gemini-4-hydrogen"
                    value={discord.chatModel ?? ""}
                    onChange={(e) => {
                      setDiscord((prev) => ({ ...prev, chatModel: e.target.value }));
                      setDiscordDirty(true);
                    }}
                  />
                </label>

                <label className="settings-field">
                  <span className="settings-label">Thread (!new) Model</span>
                  <input
                    type="text"
                    className="settings-input"
                    placeholder="gemini-4-neon"
                    value={discord.threadModel ?? ""}
                    onChange={(e) => {
                      setDiscord((prev) => ({ ...prev, threadModel: e.target.value }));
                      setDiscordDirty(true);
                    }}
                  />
                </label>
              </div>
            </div>
          )}

          {!loading && tab === "slack" && (
            <div className="settings-form">
              <label className="settings-checkbox">
                <input
                  type="checkbox"
                  checked={slack.enabled}
                  onChange={(e) => {
                    setSlack((prev) => ({ ...prev, enabled: e.target.checked }));
                    setSlackDirty(true);
                  }}
                />
                <span>Enable Slack bridge</span>
              </label>

              <label className="settings-field">
                <span className="settings-label">App Token (xapp-...)</span>
                <input
                  type={showSecrets ? "text" : "password"}
                  className="settings-input"
                  value={slack.appToken}
                  onChange={(e) => {
                    setSlack((prev) => ({ ...prev, appToken: e.target.value }));
                    setSlackDirty(true);
                  }}
                />
              </label>

              <label className="settings-field">
                <span className="settings-label">Bot Token (xoxb-...)</span>
                <input
                  type={showSecrets ? "text" : "password"}
                  className="settings-input"
                  value={slack.botToken}
                  onChange={(e) => {
                    setSlack((prev) => ({ ...prev, botToken: e.target.value }));
                    setSlackDirty(true);
                  }}
                />
              </label>

              <label className="settings-field">
                <span className="settings-label">Allowed User IDs</span>
                <input
                  type="text"
                  className="settings-input"
                  placeholder="U01234567, ..."
                  value={slackUsersText}
                  onChange={(e) => {
                    setSlackUsersText(e.target.value);
                    setSlackDirty(true);
                  }}
                />
              </label>

              <div className="settings-row">
                <label className="settings-field">
                  <span className="settings-label">Default Workspace Path</span>
                  <input
                    type="text"
                    className="settings-input"
                    placeholder="Optional fallback path"
                    value={slack.workspacePath ?? ""}
                    onChange={(e) => {
                      setSlack((prev) => ({ ...prev, workspacePath: e.target.value }));
                      setSlackDirty(true);
                    }}
                  />
                </label>

                <label className="settings-field">
                  <span className="settings-label">Model</span>
                  <input
                    type="text"
                    className="settings-input"
                    placeholder="gemini-4-hydrogen"
                    value={slack.model ?? ""}
                    onChange={(e) => {
                      setSlack((prev) => ({ ...prev, model: e.target.value }));
                      setSlackDirty(true);
                    }}
                  />
                </label>
              </div>
            </div>
          )}

          {error && <div className="connect-error">{error}</div>}
          {statusMsg && <div className="settings-status">{statusMsg}</div>}
        </div>

        <div className="settings-footer">
          <div style={{ display: "flex", gap: 8 }}>
            {(tab === "discord" || tab === "slack") && (
              <button
                type="button"
                className="secondary-btn"
                onClick={() => setShowSecrets((v) => !v)}
              >
                {showSecrets ? "Hide Tokens" : "Show Tokens"}
              </button>
            )}
            {platform.restartDaemon && (
              <button
                type="button"
                className="secondary-btn"
                disabled={restarting}
                onClick={() => void handleRestartDaemon()}
              >
                {restarting ? "Restarting..." : "Restart Daemon"}
              </button>
            )}
            {onEditConnection && (
              <button
                type="button"
                className="secondary-btn"
                onClick={() => {
                  onClose();
                  onEditConnection();
                }}
              >
                Connection...
              </button>
            )}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="secondary-btn" onClick={onClose}>
              Close
            </button>
            {tab !== "projects" && (
              <button
                type="button"
                className="primary-btn"
                disabled={loading || saving}
                onClick={() => void handleSave()}
              >
                {saving ? "Saving..." : "Save"}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
