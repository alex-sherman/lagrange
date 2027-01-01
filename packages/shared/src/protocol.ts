export interface Workspace {
  id: string;
  name: string;
  path: string;
  archived?: boolean;
  backdropUpdatedAt?: number | null;
  iconUpdatedAt?: number | null;
  iconMask?: boolean;
  createdAt: number;
  updatedAt: number;
}

export type SessionStatus = "idle" | "running" | "needs_approval" | "error";

export interface ConfigOptionChoice {
  value: string;
  name: string;
  description?: string;
}

export interface ConfigOption {
  id: string;
  name: string;
  category?: string;
  currentValue: string;
  options: ConfigOptionChoice[];
}

export interface PendingApprovalOption {
  optionId: string;
  name: string;
  kind?: string;
}

export interface PendingApproval {
  requestId: string;
  title: string;
  kind?: string;
  options: PendingApprovalOption[];
}

export interface ContextUsage {
  used: number;
  size: number;
}

export interface SessionArtifact {
  name: string;
  absPath: string;
  title?: string;
  summary?: string;
  updatedAt: number;
  size: number;
  content: string;
}

export interface ArtifactShare {
  id: string;
  sessionId: string;
  artifactName: string;
  createdAt: number;
}

export interface ArtifactShareResponse {
  share: ArtifactShare;
  path: string;
  url: string;
}

export interface SessionSummary {
  id: string;
  workspaceId: string;
  acpSessionId: string | null;
  cwd: string | null;
  scheduleId?: string | null;
  title: string;
  status: SessionStatus;
  statusText?: string | null;
  unread: boolean;
  archived: boolean;
  pinned: boolean;
  pinnedOrder: number | null;
  resolved: boolean;
  queuedCount: number;
  configOptions: ConfigOption[];
  touchedFiles: string[];
  pendingApproval: PendingApproval | null;
  contextUsage: ContextUsage | null;
  createdAt: number;
  updatedAt: number;
}

export interface PromptAttachment {
  type: "image";
  mimeType: string;
  data: string; // base64
  name?: string;
}

export interface PromptPayload {
  text: string;
  attachments?: PromptAttachment[];
}

export interface ToolCallLocation {
  path: string;
  line?: number;
}

export interface AgentQuestionItem {
  question: string;
  options: string[];
  isMultiSelect?: boolean;
}

export function extractQuestionsFromInput(rawInput: unknown): AgentQuestionItem[] | null {
  if (!rawInput || typeof rawInput !== "object") {
    return null;
  }
  const rawQuestions = (rawInput as { questions?: unknown }).questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    return null;
  }
  const items: AgentQuestionItem[] = [];
  for (const q of rawQuestions) {
    if (!q || typeof q !== "object") {
      continue;
    }
    const obj = q as Record<string, unknown>;
    const question = typeof obj.question === "string" ? obj.question.trim() : "";
    const options = Array.isArray(obj.options)
      ? obj.options
          .filter((o): o is string => typeof o === "string" && o.trim().length > 0)
          .map((o) => o.trim())
      : [];
    if (!question || options.length === 0) {
      continue;
    }
    const isMultiSelect = Boolean(obj.is_multi_select ?? obj.isMultiSelect);
    items.push({ question, options, isMultiSelect });
  }
  return items.length > 0 ? items : null;
}

export type SessionEventPayload =
  | { type: "user_message"; text: string; attachments?: PromptAttachment[] }
  | { type: "agent_message_chunk"; text: string }
  | { type: "agent_question"; questions: AgentQuestionItem[] }
  | {
      type: "tool_call";
      toolCallId: string;
      title: string;
      kind?: string;
      status: string;
      rawInput?: unknown;
      locations?: ToolCallLocation[];
    }
  | {
      type: "tool_call_update";
      toolCallId: string;
      title?: string;
      status?: string;
      rawOutput?: unknown;
      content?: string;
      locations?: ToolCallLocation[];
    }
  | { type: "turn_start" }
  | { type: "turn_end"; stopReason?: string }
  | { type: "permission_request"; approval: PendingApproval }
  | { type: "error"; message: string };

export type SessionEvent = SessionEventPayload & {
  seq: number;
  sessionId: string;
  ts: number;
};

export type VcsKind = "git" | "jj";

export type GitFileSection = "staged" | "unstaged" | "untracked" | "working" | "branch";

export interface GitFileEntry {
  path: string;
  absPath: string;
  status: string;
  section: GitFileSection;
  oldPath?: string;
  touchedBySession?: boolean;
}

export interface GitCommitSessionRef {
  sessionId: string;
  title: string;
  workspaceName: string;
  archived?: boolean;
}

export interface GitCommitSummary {
  changeId: string;
  commitId: string;
  description: string;
  author: string;
  timestamp: string;
  bookmarks: string[];
  isWorkingCopy: boolean;
  isEmpty: boolean;
  isMutable: boolean;
  parentIds: string[];
  hasConflict?: boolean;
  workingCopies?: string[];
  sessions?: GitCommitSessionRef[];
}

export interface GitRepoSummary {
  id: string;
  name: string;
  relPath: string;
  absPath: string;
  vcs: VcsKind;
  branch: string;
  baseBranch?: string;
  baseRev?: string;
  rev?: string;
  isSubmodule: boolean;
  isDirty: boolean;
  changedCount: number;
  files: GitFileEntry[];
}

export interface WorkspaceWorktree {
  path: string;
  name: string;
  branch: string;
  isMain: boolean;
  vcs: VcsKind;
}

export interface VcsStatusFlags {
  hasUncommitted: boolean;
  hasUnpushed: boolean;
}

export interface WorkspaceVcsStatus extends VcsStatusFlags {
  workspaceId: string;
  vcs?: VcsKind;
}

export interface SessionVcsStatus extends VcsStatusFlags {
  sessionId: string;
}

export type ChatPlatform = "discord" | "slack";

export interface ChatBinding {
  platform: ChatPlatform;
  sessionId: string;
  channelId: string;
  channelName: string;
  guildName?: string;
  paused: boolean;
}

export type DiffLineKind = "context" | "add" | "del" | "empty";

export interface SideBySideCell {
  num: number | null;
  text: string;
  kind: DiffLineKind;
}

export interface SideBySideRow {
  left: SideBySideCell;
  right: SideBySideCell;
}

export interface SideBySideHunk {
  header: string;
  oldStart: number;
  newStart: number;
  rows: SideBySideRow[];
}

export interface GitFileDiff {
  repoPath: string;
  filePath: string;
  absPath: string;
  isBinary: boolean;
  isTooLarge?: boolean;
  totalLines?: number;
  additions: number;
  deletions: number;
  hunks: SideBySideHunk[];
}

export interface SessionEventsPage {
  events: SessionEvent[];
  hasMore: boolean;
}

export type WsClientMessage =
  | { type: "subscribe_session"; sessionId: string; sinceSeq?: number; limit?: number }
  | { type: "unsubscribe_session"; sessionId: string }
  | { type: "ping" };

export type ScheduleRunStatus = "running" | "completed" | "failed" | "skipped";

export interface ScheduleRun {
  id: string;
  scheduleId: string;
  sessionId: string | null;
  status: ScheduleRunStatus;
  scheduledFor: number;
  startedAt: number;
  finishedAt: number | null;
  error: string | null;
}

export interface ProjectAction {
  id: string;
  label: string;
  command: string;
  cwd?: string;
  confirm?: boolean;
  desktopOnly?: boolean;
}

export interface ProjectActionRun {
  id: string;
  workspaceId: string;
  actionId: string;
  label: string;
  status: "running" | "succeeded" | "failed";
  exitCode: number | null;
  startedAt: number;
  finishedAt: number | null;
  output: string;
}

export interface Schedule {
  id: string;
  workspaceId: string;
  sessionId: string | null;
  name: string;
  prompt: string;
  cron: string;
  enabled: boolean;
  cwd: string | null;
  configOptions: Record<string, string>;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastRun: ScheduleRun | null;
  createdAt: number;
  updatedAt: number;
}

export type WsServerMessage =
  | { type: "session_event"; event: SessionEvent }
  | {
      type: "session_events";
      sessionId: string;
      events: SessionEvent[];
      replace?: boolean;
      hasMore?: boolean;
    }
  | { type: "session_updated"; session: SessionSummary }
  | { type: "session_deleted"; sessionId: string }
  | { type: "workspace_updated"; workspace: Workspace }
  | { type: "workspace_deleted"; workspaceId: string }
  | { type: "workspaces_reordered"; workspaceIds: string[] }
  | { type: "workspace_vcs_updated"; status: WorkspaceVcsStatus }
  | { type: "project_action_updated"; run: ProjectActionRun }
  | { type: "session_vcs_updated"; status: SessionVcsStatus }
  | { type: "chat_bindings_updated"; bindings: ChatBinding[] }
  | { type: "schedules_updated"; schedules: Schedule[] }
  | { type: "pong" };

export interface DaemonInfo {
  port: number;
  host: string;
  token: string;
  pid: number;
  mock: boolean;
}

export interface LanInfo {
  bindHost: string;
  port: number;
  lanEnabled: boolean;
  urls: string[];
  token: string;
}

export interface AcpListedSession {
  sessionId: string;
  cwd: string;
  title: string;
  updatedAt: string;
}

export interface SessionSearchMatch {
  sessionId: string;
  workspaceId: string;
  title: string;
  snippet: string;
  matchedAt: number;
  eventType: "user_message" | "agent_message";
}

export interface EditableSlackConfig {
  enabled: boolean;
  appToken: string;
  botToken: string;
  workspacePath?: string;
  allowedUserIds: string[];
  model?: string;
}

export interface EditableDiscordConfig {
  enabled: boolean;
  botToken: string;
  allowedUserIds: string[];
  chatModel?: string;
  threadModel?: string;
}

export interface AutoCompactConfig {
  enabled: boolean;
  tokenThreshold: number;
  postPushTokenThreshold: number;
}

export interface EditableDaemonConfig {
  publicHost?: string;
  autoApprove: boolean;
  scanDepth: number;
  autoCompact: AutoCompactConfig;
  acpEnv?: Record<string, string>;
  slack?: EditableSlackConfig;
  discord?: EditableDiscordConfig;
}

export type McpServerScope =
  | "builtin"
  | "global"
  | "global-plugin"
  | "workspace"
  | "workspace-plugin";

export interface McpServerInfo {
  name: string;
  command: string;
  args: string[];
  scope: McpServerScope;
  source: string;
  enabled: boolean;
  disabledReason?: string;
}

export interface ProjectSettingsSummary {
  workspaceId: string;
  name: string;
  path: string;
  folders: string[];
  antigravityProjectId: string | null;
  antigravitySettings: Record<string, unknown>;
  mcpServers: McpServerInfo[];
}

export interface ProjectsSettingsResponse {
  globalMcpServers: McpServerInfo[];
  projects: ProjectSettingsSummary[];
}

export interface QuotaBucket {
  id: string;
  name: string;
  window: string;
  remainingFraction: number;
  resetTime?: string;
}

export interface QuotaGroup {
  name: string;
  description?: string;
  buckets: QuotaBucket[];
}

export const DAEMON_RESTART_EXIT_CODE = 75;

export interface AccountQuota {
  groups: QuotaGroup[];
  fetchedAt: number;
}
