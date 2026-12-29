import { useEffect, useMemo, useRef, type Dispatch, type SetStateAction } from "react";
import type { SidePanelTab } from "./useArtifactsPanel";
import type { PaletteCommand } from "../components/QuickSwitcher";
import {
  MINIMAL_FONT_OPTIONS,
  THEME_OPTIONS,
  type MinimalFontId,
  type ThemeId,
} from "../theme";

export type ModalMode = null | "sessions" | "commands" | "import" | "mobile-info" | "settings";

interface AppCommand extends PaletteCommand {
  hotkey?: { key: string; shift?: boolean; alt?: boolean };
  onHotkey?: () => void;
}

interface UseAppShortcutsOptions {
  modalMode: ModalMode;
  setModalMode: Dispatch<SetStateAction<ModalMode>>;
  activeSessionId: string | null;
  activeSessionArchived: boolean;
  activeSessionResolved: boolean;
  sidebarMode: "projects" | "inbox";
  artifactsOpen: boolean;
  activePanelTab: SidePanelTab | null;
  hasProjectActions: boolean;
  isMobile: boolean;
  isCompact: boolean;
  canPickWorkspaceFolder: boolean;
  onNewSession: () => void;
  onNewGeneralSession: () => void;
  onAddWorkspace: () => void;
  onOpenImport: () => void;
  onOpenSchedules: () => void;
  onToggleReview: () => void;
  onOpenArtifacts: () => void;
  onOpenActions: () => void;
  onCloseArtifacts: () => void;
  onSwapPanelFocus: () => void;
  onOpenPanelDropdown: () => void;
  onOpenModelPicker: () => void;
  onToggleSidebar: () => void;
  onToggleSidebarMode: () => void;
  onCloseSidebar: () => void;
  onEditConnection: () => void;
  onRestartDaemon?: () => void;
  onFocusComposer: () => void;
  onRenameActive: () => void;
  onToggleArchiveActive: () => void;
  onToggleResolveActive: () => void;
  onCancelActiveSession: () => void;
  onSetTheme: (theme: ThemeId) => void;
  onCycleTheme: () => void;
  onSetMinimalFont: (font: MinimalFontId) => void;
  onCycleMinimalFont: () => void;
  onStepFontSize: (step: number) => void;
  onResetFontSize: () => void;
  onStepSidebarFontSize: (step: number) => void;
  onResetSidebarFontSize: () => void;
}

export function useAppShortcuts({
  modalMode,
  setModalMode,
  activeSessionId,
  activeSessionArchived,
  activeSessionResolved,
  sidebarMode,
  artifactsOpen,
  activePanelTab,
  hasProjectActions,
  isMobile,
  isCompact,
  canPickWorkspaceFolder,
  onNewSession,
  onNewGeneralSession,
  onAddWorkspace,
  onOpenImport,
  onOpenSchedules,
  onToggleReview,
  onOpenArtifacts,
  onOpenActions,
  onCloseArtifacts,
  onSwapPanelFocus,
  onOpenPanelDropdown,
  onOpenModelPicker,
  onToggleSidebar,
  onToggleSidebarMode,
  onCloseSidebar,
  onEditConnection,
  onRestartDaemon,
  onFocusComposer,
  onRenameActive,
  onToggleArchiveActive,
  onToggleResolveActive,
  onCancelActiveSession,
  onSetTheme,
  onCycleTheme,
  onSetMinimalFont,
  onCycleMinimalFont,
  onStepFontSize,
  onResetFontSize,
  onStepSidebarFontSize,
  onResetSidebarFontSize,
}: UseAppShortcutsOptions): PaletteCommand[] {
  const commands = useMemo<AppCommand[]>(() => {
    const list: AppCommand[] = [
      {
        id: "switch-session",
        label: "Switch Session",
        shortcut: "Ctrl+K",
        hotkey: { key: "k" },
        run: () => setModalMode("sessions"),
        onHotkey: () => setModalMode((m) => (m === "sessions" ? null : "sessions")),
      },
      {
        id: "import-antigravity",
        label: "Import Antigravity Conversation",
        run: onOpenImport,
      },
      {
        id: "open-schedules",
        label: "Manage Recurring Schedules",
        run: onOpenSchedules,
      },
      {
        id: "toggle-review",
        label: "Toggle Chat / Multi-Repo Review",
        shortcut: "Ctrl+G",
        hotkey: { key: "g" },
        run: onToggleReview,
      },
      {
        id: "toggle-artifacts",
        label: "Toggle Artifacts Panel",
        shortcut: "Ctrl+T",
        hotkey: { key: "t" },
        run: () => {
          if (artifactsOpen && activePanelTab === "artifacts") {
            onCloseArtifacts();
          } else if (activeSessionId) {
            onOpenArtifacts();
            if (isCompact) {
              onCloseSidebar();
            }
          }
        },
        onHotkey: () => {
          if (artifactsOpen && activePanelTab === "artifacts") {
            const artifactsEl = document.querySelector<HTMLElement>(".artifacts-view");
            const isFocused = Boolean(
              artifactsEl && document.activeElement && artifactsEl.contains(document.activeElement),
            );
            if (isFocused) {
              onCloseArtifacts();
            } else {
              artifactsEl?.querySelector<HTMLElement>(".artifacts-body")?.focus({
                preventScroll: true,
              });
            }
          } else if (activeSessionId) {
            onOpenArtifacts();
            if (isCompact) {
              onCloseSidebar();
            }
          }
        },
      },
      {
        id: "toggle-sidebar",
        label: "Toggle Sidebar",
        shortcut: "Ctrl+B",
        hotkey: { key: "b" },
        run: onToggleSidebar,
      },
      {
        id: "toggle-sidebar-mode",
        label:
          sidebarMode === "inbox"
            ? "Sidebar: Switch to Projects View"
            : "Sidebar: Switch to Inbox Mode",
        run: onToggleSidebarMode,
      },
      {
        id: "new-session",
        label: "New Conversation (Fork Current)",
        shortcut: "Ctrl+N",
        hotkey: { key: "n" },
        run: onNewSession,
      },
      {
        id: "new-general-session",
        label: "New Conversation (No Project)",
        shortcut: "Ctrl+Shift+N",
        hotkey: { key: "n", shift: true },
        run: onNewGeneralSession,
      },
    ];

    if (hasProjectActions) {
      list.push({
        id: "open-project-actions",
        label: "Open Project Actions",
        run: onOpenActions,
      });
    }

    if (artifactsOpen) {
      list.push({
        id: "swap-panel-focus",
        label: "Swap Focus Between Chat & Side Panel",
        shortcut: "Ctrl+Tab",
        hotkey: { key: "tab" },
        run: onSwapPanelFocus,
      });
      if (activePanelTab === "artifacts") {
        list.push({
          id: "open-panel-dropdown",
          label: "Switch Artifact",
          shortcut: "Ctrl+Shift+K",
          hotkey: { key: "k", shift: true },
          run: onOpenPanelDropdown,
        });
      }
    }

    if (canPickWorkspaceFolder) {
      list.push({
        id: "add-workspace",
        label: "Add Workspace Folder",
        run: onAddWorkspace,
      });
    }

    if (!isMobile) {
      list.push({
        id: "mobile-lan-info",
        label: "Pair Mobile App (QR / LAN)",
        run: () => setModalMode("mobile-info"),
      });
      if (onRestartDaemon) {
        list.push({
          id: "restart-daemon",
          label: "Restart Daemon",
          run: onRestartDaemon,
        });
      }
    } else {
      list.push({
        id: "change-daemon",
        label: "Change Daemon Connection",
        run: onEditConnection,
      });
    }

    list.push(
      {
        id: "open-settings",
        label: "Open Settings",
        shortcut: "Ctrl+,",
        hotkey: { key: "," },
        run: () => setModalMode("settings"),
        onHotkey: () => setModalMode((m) => (m === "settings" ? null : "settings")),
      },
      {
        id: "focus-composer",
        label: "Focus Prompt Composer",
        shortcut: "Ctrl+L",
        hotkey: { key: "l" },
        run: onFocusComposer,
      },
      {
        id: "reload-ui",
        label: "Reload UI",
        shortcut: "Ctrl+Shift+R",
        hotkey: { key: "r", shift: true },
        run: () => window.location.reload(),
      },
      {
        id: "rename-session",
        label: "Rename Active Conversation",
        shortcut: "Ctrl+R",
        hotkey: { key: "r" },
        run: onRenameActive,
      },
      {
        id: "archive-session",
        label: activeSessionArchived
          ? "Unarchive Active Conversation"
          : "Archive Active Conversation",
        shortcut: "Ctrl+Alt+A",
        hotkey: { key: "a", alt: true },
        run: onToggleArchiveActive,
      },
      {
        id: "open-model-picker",
        label: "Open Model Picker",
        shortcut: "Ctrl+/",
        hotkey: { key: "/" },
        run: onOpenModelPicker,
      },
      {
        id: "resolve-session",
        label: activeSessionResolved
          ? "Unresolve Active Conversation"
          : "Resolve Active Conversation",
        shortcut: "Ctrl+Alt+R",
        hotkey: { key: "r", alt: true },
        run: onToggleResolveActive,
      },
      {
        id: "cancel-turn",
        label: "Cancel Active Agent Turn",
        shortcut: "Ctrl+.",
        hotkey: { key: "." },
        run: onCancelActiveSession,
      },
      {
        id: "cycle-theme",
        label: "Cycle Theme",
        run: onCycleTheme,
      },
      ...THEME_OPTIONS.map((opt) => ({
        id: `theme-${opt.id}`,
        label: `Theme: ${opt.label}`,
        run: () => onSetTheme(opt.id),
      })),
      {
        id: "cycle-minimal-font",
        label: "Cycle Minimal Font",
        run: onCycleMinimalFont,
      },
      ...MINIMAL_FONT_OPTIONS.map((opt) => ({
        id: `font-${opt.id}`,
        label: `Font: ${opt.label}`,
        run: () => onSetMinimalFont(opt.id),
      })),
      {
        id: "font-size-increase",
        label: "Font Size: Increase (+1 px)",
        run: () => onStepFontSize(1),
      },
      {
        id: "font-size-decrease",
        label: "Font Size: Decrease (-1 px)",
        run: () => onStepFontSize(-1),
      },
      {
        id: "font-size-reset",
        label: "Font Size: Reset to Default",
        run: onResetFontSize,
      },
      {
        id: "sidebar-font-size-increase",
        label: "Projects Panel Font Size: Increase (+1 px)",
        run: () => onStepSidebarFontSize(1),
      },
      {
        id: "sidebar-font-size-decrease",
        label: "Projects Panel Font Size: Decrease (-1 px)",
        run: () => onStepSidebarFontSize(-1),
      },
      {
        id: "sidebar-font-size-reset",
        label: "Projects Panel Font Size: Reset to Default",
        run: onResetSidebarFontSize,
      },
    );

    return list;
  }, [
    setModalMode,
    activeSessionId,
    activeSessionArchived,
    activeSessionResolved,
    sidebarMode,
    artifactsOpen,
    activePanelTab,
    hasProjectActions,
    isMobile,
    isCompact,
    canPickWorkspaceFolder,
    onNewSession,
    onNewGeneralSession,
    onAddWorkspace,
    onOpenImport,
    onOpenSchedules,
    onToggleReview,
    onOpenArtifacts,
    onOpenActions,
    onCloseArtifacts,
    onSwapPanelFocus,
    onOpenPanelDropdown,
    onOpenModelPicker,
    onToggleSidebar,
    onToggleSidebarMode,
    onCloseSidebar,
    onEditConnection,
    onRestartDaemon,
    onFocusComposer,
    onRenameActive,
    onToggleArchiveActive,
    onToggleResolveActive,
    onCancelActiveSession,
    onSetTheme,
    onCycleTheme,
    onSetMinimalFont,
    onCycleMinimalFont,
    onStepFontSize,
    onResetFontSize,
    onStepSidebarFontSize,
    onResetSidebarFontSize,
  ]);

  const commandsRef = useRef(commands);
  commandsRef.current = commands;
  const modalModeRef = useRef(modalMode);
  modalModeRef.current = modalMode;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && modalModeRef.current) {
        e.preventDefault();
        setModalMode(null);
        return;
      }

      const ctrl = e.ctrlKey || e.metaKey;
      if (!ctrl) {
        return;
      }

      const key = e.key.toLowerCase();
      if (key === "p" && e.shiftKey && !e.altKey) {
        e.preventDefault();
        setModalMode((m) => (m === "commands" ? null : "commands"));
        return;
      }

      const cmd = commandsRef.current.find((c) => {
        if (!c.hotkey) {
          return false;
        }
        if (Boolean(c.hotkey.shift) !== e.shiftKey) {
          return false;
        }
        if (Boolean(c.hotkey.alt) !== e.altKey) {
          return false;
        }
        if (c.hotkey.key === key) {
          return true;
        }
        if (c.hotkey.alt && c.hotkey.key.length === 1 && /^[a-z]$/.test(c.hotkey.key)) {
          return e.code === `Key${c.hotkey.key.toUpperCase()}`;
        }
        return false;
      });
      if (cmd) {
        e.preventDefault();
        (cmd.onHotkey ?? cmd.run)();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setModalMode]);

  return commands;
}
