import { useEffect, useRef, useState } from "react";
import {
  errorMessage,
  type EditableDaemonConfig,
  type EditableDiscordConfig,
  type EditableSlackConfig,
  type McpServerInfo,
  type ProjectsSettingsResponse,
  type SessionSummary,
  type Workspace,
} from "@lagrange/shared";
import type { LagrangeClient } from "../api";
import { usePlatform } from "../platform";
import {
  DEFAULT_ACCENT_COLOR,
  DEFAULT_BACKDROP_OPACITY,
  MINIMAL_FONT_OPTIONS,
  THEME_OPTIONS,
  isHexColor,
  type MinimalFontId,
  type ThemeId,
} from "../theme";
import { ProjectIcon, type WorkspaceIconInfo } from "./SessionRow";
import { SchedulesModal } from "./SchedulesModal";

export type SettingsTab = "general" | "projects" | "schedules" | "discord" | "slack";

interface SettingsModalProps {
  client: LagrangeClient;
  workspaces: Workspace[];
  sessions: SessionSummary[];
  activeWorkspaceId?: string | null;
  initialTab?: SettingsTab;
  theme: ThemeId;
  onChangeTheme: (theme: ThemeId) => void;
  accent: string;
  onChangeAccent: (accent: string) => void;
  minimalFont: MinimalFontId;
  onChangeMinimalFont: (font: MinimalFontId) => void;
  backdropOpacity: number;
  onChangeBackdropOpacity: (percent: number) => void;
  inboxMode: boolean;
  onChangeInboxMode: (enabled: boolean) => void;
  onOpenSession: (sessionId: string) => void;
  onEditConnection?: () => void;
  onConfigSaved?: (config: EditableDaemonConfig) => void;
  onClose: () => void;
}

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

function formatEnvText(env: Record<string, string> | undefined): string {
  if (!env) {
    return "";
  }
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

function parseEnvText(
  raw: string,
): { env: Record<string, string>; error?: undefined } | { env?: undefined; error: string } {
  const env: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eq = line.indexOf("=");
    if (eq === -1) {
      return { error: `Invalid environment variable on line ${i + 1}: expected KEY=VALUE.` };
    }
    const key = line.slice(0, eq).trim();
    if (!key || key.includes("\0")) {
      return { error: `Invalid environment variable name on line ${i + 1}.` };
    }
    env[key] = line.slice(eq + 1);
  }
  return { env };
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

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      if (comma === -1) {
        reject(new Error("Failed to encode image."));
        return;
      }
      resolve(result.slice(comma + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file."));
    reader.readAsDataURL(file);
  });
}

export function SettingsModal({
  client,
  workspaces,
  sessions,
  activeWorkspaceId = null,
  initialTab = "general",
  theme,
  onChangeTheme,
  accent,
  onChangeAccent,
  minimalFont,
  onChangeMinimalFont,
  backdropOpacity,
  onChangeBackdropOpacity,
  inboxMode,
  onChangeInboxMode,
  onOpenSession,
  onEditConnection,
  onConfigSaved,
  onClose,
}: SettingsModalProps) {
  const platform = usePlatform();
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showSecrets, setShowSecrets] = useState(false);
  const [accentDraft, setAccentDraft] = useState(accent);
  const [inboxModeDraft, setInboxModeDraft] = useState(inboxMode);
  const [projectData, setProjectData] = useState<ProjectsSettingsResponse | null>(null);
  const [backdropBusy, setBackdropBusy] = useState(false);
  const backdropInputRef = useRef<HTMLInputElement | null>(null);
  const [iconBusy, setIconBusy] = useState(false);
  const iconInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setAccentDraft(accent);
  }, [accent]);

  useEffect(() => {
    setInboxModeDraft(inboxMode);
  }, [inboxMode]);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    activeWorkspaceId ?? "__global__",
  );

  const [publicHost, setPublicHost] = useState("");
  const [autoApprove, setAutoApprove] = useState(true);
  const [scanDepth, setScanDepth] = useState(3);
  const [autoCompactEnabled, setAutoCompactEnabled] = useState(true);
  const [autoCompactK, setAutoCompactK] = useState(160);
  const [postPushCompactK, setPostPushCompactK] = useState(80);
  const [acpEnvText, setAcpEnvText] = useState("");

  const [discord, setDiscord] = useState<EditableDiscordConfig>(EMPTY_DISCORD);
  const [discordUsersText, setDiscordUsersText] = useState("");
  const [discordDirty, setDiscordDirty] = useState(false);

  const [slack, setSlack] = useState<EditableSlackConfig>(EMPTY_SLACK);
  const [slackUsersText, setSlackUsersText] = useState("");
  const [slackDirty, setSlackDirty] = useState(false);
  const [foldersBusy, setFoldersBusy] = useState(false);
  const [pathInputMode, setPathInputMode] = useState<null | "root" | "add">(null);
  const [pathInputValue, setPathInputValue] = useState("");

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
        setAcpEnvText(formatEnvText(cfg.acpEnv));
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

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      const parsedEnv = parseEnvText(acpEnvText);
      if (parsedEnv.error) {
        setError(parsedEnv.error);
        return;
      }
      const patch: Partial<EditableDaemonConfig> = {
        publicHost: publicHost.trim() || undefined,
        autoApprove,
        scanDepth: Math.max(1, Math.min(8, Math.round(scanDepth) || 3)),
        autoCompact: {
          enabled: autoCompactEnabled,
          tokenThreshold: Math.max(10, Math.round(autoCompactK) || 160) * 1000,
          postPushTokenThreshold: Math.max(0, Math.round(postPushCompactK) || 0) * 1000,
        },
        acpEnv: parsedEnv.env,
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
      if (inboxModeDraft !== inboxMode) {
        onChangeInboxMode(inboxModeDraft);
      }
      setDiscordDirty(false);
      setSlackDirty(false);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const applyWorkspaceFolders = async (
    workspaceId: string,
    body: { path?: string; folders?: string[] },
  ) => {
    setFoldersBusy(true);
    setError(null);
    try {
      await client.updateWorkspaceFolders(workspaceId, body);
      const refreshed = await client.getProjectSettings();
      setProjectData(refreshed);
      setPathInputMode(null);
      setPathInputValue("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setFoldersBusy(false);
    }
  };

  const handleChangeRoot = async (project: ProjectsSettingsResponse["projects"][number]) => {
    if (platform.pickWorkspaceFolder) {
      const picked = await platform.pickWorkspaceFolder();
      if (picked) {
        await applyWorkspaceFolders(project.workspaceId, { path: picked });
      }
    } else {
      setPathInputMode("root");
      setPathInputValue(project.path);
    }
  };

  const handleAddFolder = async (project: ProjectsSettingsResponse["projects"][number]) => {
    if (platform.pickWorkspaceFolder) {
      const picked = await platform.pickWorkspaceFolder();
      if (picked) {
        await applyWorkspaceFolders(project.workspaceId, {
          folders: [...project.folders, picked],
        });
      }
    } else {
      setPathInputMode("add");
      setPathInputValue("");
    }
  };

  const handleSubmitPathInput = async (project: ProjectsSettingsResponse["projects"][number]) => {
    const trimmed = pathInputValue.trim();
    if (!trimmed) {
      return;
    }
    if (pathInputMode === "root") {
      await applyWorkspaceFolders(project.workspaceId, { path: trimmed });
    } else if (pathInputMode === "add") {
      await applyWorkspaceFolders(project.workspaceId, {
        folders: [...project.folders, trimmed],
      });
    }
  };

  const handleUploadWorkspaceImage = async (
    kind: "backdrop" | "icon",
    workspaceId: string,
    file: File,
  ) => {
    const setBusy = kind === "backdrop" ? setBackdropBusy : setIconBusy;
    setBusy(true);
    setError(null);
    try {
      const base64 = await readFileAsBase64(file);
      if (kind === "backdrop") {
        await client.uploadWorkspaceBackdrop(workspaceId, file.type || "image/jpeg", base64);
      } else {
        const isSvg = file.type === "image/svg+xml" || file.name.toLowerCase().endsWith(".svg");
        const mime = file.type || (isSvg ? "image/svg+xml" : "image/png");
        await client.uploadWorkspaceIcon(workspaceId, mime, base64);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveWorkspaceImage = async (kind: "backdrop" | "icon", workspaceId: string) => {
    const setBusy = kind === "backdrop" ? setBackdropBusy : setIconBusy;
    setBusy(true);
    setError(null);
    try {
      if (kind === "backdrop") {
        await client.deleteWorkspaceBackdrop(workspaceId);
      } else {
        await client.deleteWorkspaceIcon(workspaceId);
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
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
          {(["general", "projects", "schedules", "discord", "slack"] as const).map((t) => (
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
                  : t === "schedules"
                    ? "Schedules"
                    : t === "discord"
                      ? "Discord"
                      : "Slack"}
            </button>
          ))}
        </div>

        <div className="settings-body">
          {tab === "schedules" && (
            <SchedulesModal
              client={client}
              workspaces={workspaces}
              sessions={sessions}
              activeWorkspaceId={activeWorkspaceId}
              onOpenSession={onOpenSession}
              onClose={onClose}
            />
          )}

          {loading && tab !== "schedules" && <div className="settings-hint">Loading config...</div>}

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

              <div className="settings-field">
                <span className="settings-label">Workspace Backdrop Presence</span>
                <div className="backdrop-slider-row">
                  <input
                    type="range"
                    min={0}
                    max={100}
                    step={2}
                    aria-label="Workspace Backdrop Presence"
                    className="backdrop-range-input"
                    value={backdropOpacity}
                    onChange={(e) => onChangeBackdropOpacity(Number(e.target.value))}
                  />
                  <span className="backdrop-slider-val">
                    {backdropOpacity === 0 ? "Off" : `${backdropOpacity}%`}
                  </span>
                  {backdropOpacity !== DEFAULT_BACKDROP_OPACITY && (
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => onChangeBackdropOpacity(DEFAULT_BACKDROP_OPACITY)}
                    >
                      Reset
                    </button>
                  )}
                </div>
                <span className="settings-hint">
                  Controls the visibility of per-project veiled canvas art (set per project under Projects &amp; MCP).
                </span>
              </div>

              <label className="settings-checkbox">
                <input
                  type="checkbox"
                  checked={inboxModeDraft}
                  onChange={(e) => setInboxModeDraft(e.target.checked)}
                />
                <span>Inbox mode</span>
              </label>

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

              <label className="settings-field">
                <span className="settings-label">ACP Environment Variables</span>
                <textarea
                  rows={4}
                  className="settings-input settings-textarea"
                  placeholder={"KEY=value\n# lines starting with # are ignored"}
                  spellCheck={false}
                  value={acpEnvText}
                  onChange={(e) => setAcpEnvText(e.target.value)}
                />
                <span className="settings-hint">
                  One KEY=value per line, passed to newly spawned agy acp processes (including turn 1).
                </span>
              </label>
            </div>
          )}

          {!loading && tab === "projects" && projectData && (() => {
            const selectedProject =
              selectedProjectId === "__global__"
                ? null
                : projectData.projects.find((p) => p.workspaceId === selectedProjectId) ?? null;
            const selectedWorkspace = selectedProject
              ? workspaces.find((w) => w.id === selectedProject.workspaceId) ?? null
              : null;
            const selectedBackdropUrl =
              selectedWorkspace?.backdropUpdatedAt
                ? client.getWorkspaceBackdropUrl(
                    selectedWorkspace.id,
                    selectedWorkspace.backdropUpdatedAt,
                  )
                : null;
            const selectedIcon: WorkspaceIconInfo | null =
              selectedWorkspace?.iconUpdatedAt
                ? {
                    url: client.getWorkspaceIconUrl(
                      selectedWorkspace.id,
                      selectedWorkspace.iconUpdatedAt,
                    ),
                    mask: Boolean(selectedWorkspace.iconMask),
                  }
                : null;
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
                    onChange={(e) => {
                      setSelectedProjectId(e.target.value);
                      setPathInputMode(null);
                      setPathInputValue("");
                    }}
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
                        <span className="settings-info-val" title={selectedProject.path}>
                          {selectedProject.path}
                        </span>
                        <button
                          type="button"
                          className="settings-inline-btn"
                          disabled={foldersBusy}
                          onClick={() => void handleChangeRoot(selectedProject)}
                        >
                          Change
                        </button>
                      </div>
                      {(selectedProject.antigravityProjectId || selectedProject.folders.length > 1) && (
                        <div className="settings-info-row" style={{ alignItems: "flex-start" }}>
                          <span className="settings-info-key" style={{ paddingTop: 2 }}>
                            Folders
                          </span>
                          <div className="settings-folder-list">
                            {selectedProject.folders.slice(1).map((folder) => (
                              <div key={folder} className="settings-folder-item">
                                <span className="settings-info-val" title={folder}>
                                  {folder}
                                </span>
                                <div className="settings-folder-actions">
                                  <button
                                    type="button"
                                    className="settings-inline-btn"
                                    disabled={foldersBusy}
                                    title="Make this the project's main directory"
                                    onClick={() =>
                                      void applyWorkspaceFolders(selectedProject.workspaceId, {
                                        path: folder,
                                        folders: [
                                          folder,
                                          ...selectedProject.folders.filter((f) => f !== folder),
                                        ],
                                      })
                                    }
                                  >
                                    Set root
                                  </button>
                                  <button
                                    type="button"
                                    className="settings-inline-btn"
                                    disabled={foldersBusy}
                                    title="Remove folder from project"
                                    onClick={() =>
                                      void applyWorkspaceFolders(selectedProject.workspaceId, {
                                        folders: selectedProject.folders.filter((f) => f !== folder),
                                      })
                                    }
                                  >
                                    ×
                                  </button>
                                </div>
                              </div>
                            ))}
                            <div>
                              <button
                                type="button"
                                className="settings-inline-btn"
                                disabled={foldersBusy}
                                onClick={() => void handleAddFolder(selectedProject)}
                              >
                                + Add folder
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                      {pathInputMode && (
                        <div className="settings-inline-path-row">
                          <input
                            type="text"
                            className="settings-input"
                            placeholder={
                              pathInputMode === "root"
                                ? "New root directory path"
                                : "Additional directory path"
                            }
                            value={pathInputValue}
                            onChange={(e) => setPathInputValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void handleSubmitPathInput(selectedProject);
                              } else if (e.key === "Escape") {
                                setPathInputMode(null);
                              }
                            }}
                            autoFocus
                          />
                          <button
                            type="button"
                            className="secondary-btn"
                            disabled={foldersBusy || !pathInputValue.trim()}
                            onClick={() => void handleSubmitPathInput(selectedProject)}
                          >
                            Apply
                          </button>
                          <button
                            type="button"
                            className="secondary-btn"
                            disabled={foldersBusy}
                            onClick={() => setPathInputMode(null)}
                          >
                            Cancel
                          </button>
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

                    <div className="settings-section-title">Project Icon</div>
                    <div className="backdrop-project-card">
                      <div className="project-icon-row">
                        {selectedIcon && (
                          selectedIcon.mask ? (
                            <span className="project-icon-preview-box">
                              <ProjectIcon
                                icon={selectedIcon}
                                className="project-icon-preview"
                                alt={`${selectedProject.name} icon`}
                              />
                            </span>
                          ) : (
                            <ProjectIcon
                              icon={selectedIcon}
                              className="project-icon-preview"
                              alt={`${selectedProject.name} icon`}
                            />
                          )
                        )}
                        <div className="backdrop-project-actions">
                          <input
                            ref={iconInputRef}
                            type="file"
                            accept="image/jpeg,image/png,image/webp,image/avif,image/svg+xml,.svg"
                            style={{ display: "none" }}
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              e.target.value = "";
                              if (file && selectedProject) {
                                void handleUploadWorkspaceImage("icon", selectedProject.workspaceId, file);
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="secondary-btn"
                            disabled={iconBusy}
                            onClick={() => iconInputRef.current?.click()}
                          >
                            {iconBusy
                              ? "Uploading..."
                              : selectedIcon
                                ? "Replace Icon…"
                                : "Choose Icon…"}
                          </button>
                          {selectedIcon && (
                            <button
                              type="button"
                              className="secondary-btn schedules-btn-danger"
                              disabled={iconBusy}
                              onClick={() =>
                                void handleRemoveWorkspaceImage("icon", selectedProject.workspaceId)
                              }
                            >
                              Remove
                            </button>
                          )}
                        </div>
                      </div>
                      <span className="settings-hint">
                        Shown in front of each conversation for this workspace. SVG icons automatically invert for light and dark themes.
                      </span>
                    </div>

                    <div className="settings-section-title">Canvas Backdrop</div>
                    <div className="backdrop-project-card">
                      {selectedBackdropUrl && (
                        <div className="backdrop-preview-box">
                          <div
                            className="backdrop-preview-half left"
                            style={{ backgroundImage: `url("${selectedBackdropUrl}")` }}
                          />
                          <div
                            className="backdrop-preview-half right"
                            style={{ backgroundImage: `url("${selectedBackdropUrl}")` }}
                          />
                        </div>
                      )}
                      <div className="backdrop-project-actions">
                        <input
                          ref={backdropInputRef}
                          type="file"
                          accept="image/jpeg,image/png,image/webp,image/avif"
                          style={{ display: "none" }}
                          onChange={(e) => {
                            const file = e.target.files?.[0];
                            e.target.value = "";
                            if (file && selectedProject) {
                              void handleUploadWorkspaceImage("backdrop", selectedProject.workspaceId, file);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="secondary-btn"
                          disabled={backdropBusy}
                          onClick={() => backdropInputRef.current?.click()}
                        >
                          {backdropBusy
                            ? "Uploading..."
                            : selectedBackdropUrl
                              ? "Replace Image…"
                              : "Choose Image…"}
                        </button>
                        {selectedBackdropUrl && (
                          <button
                            type="button"
                            className="secondary-btn schedules-btn-danger"
                            disabled={backdropBusy}
                            onClick={() =>
                              void handleRemoveWorkspaceImage("backdrop", selectedProject.workspaceId)
                            }
                          >
                            Remove
                          </button>
                        )}
                      </div>
                      <span className="settings-hint">
                        Anchored to the left and right margins behind conversations in this workspace. Stored locally in Lagrange app data.
                      </span>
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
            {tab !== "projects" && tab !== "schedules" && (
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
