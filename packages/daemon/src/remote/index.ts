import type {
  ChatBinding,
  ChatPlatform,
  EditableDaemonConfig,
  EditableDiscordConfig,
  EditableSlackConfig,
  WsServerMessage,
} from "@lagrange/shared";
import type {
  RemoteBridgeHandle,
  RemoteConfigPatchResult,
  RemoteModule,
  RemoteRuntime,
  RemoteServerContext,
} from "../remote-types";
import {
  type ChatBindingController,
  DEFAULT_DISCORD_CHAT_MODEL,
  DEFAULT_DISCORD_THREAD_MODEL,
  DEFAULT_SLACK_MODEL,
  type DiscordBridgeConfig,
  loadDiscordConfig,
  loadSlackConfig,
  normalizeUserIds,
  type SlackBridgeConfig,
} from "./config";
import { startDiscordBridge } from "./discord-bridge";
import {
  formatPublicEndpoint,
  getLanAddresses,
  handleLanInfoRoute,
  loadPublicHost,
  logLanStartupInfo,
  resolveNetworkConfig,
} from "./lan";
import { handleChatRoutes } from "./routes/chat";
import { startSlackBridge } from "./slack-bridge";

export {
  DEFAULT_DISCORD_CHAT_MODEL,
  DEFAULT_DISCORD_THREAD_MODEL,
  DEFAULT_SLACK_MODEL,
  formatPublicEndpoint,
  getLanAddresses,
  logLanStartupInfo as logStartupInfo,
  resolveNetworkConfig,
};
export type { ChatBindingController, DiscordBridgeConfig, SlackBridgeConfig };

export function createRuntime(options: {
  dataDir: string;
  broadcast: (msg: WsServerMessage, sessionId?: string) => void;
  overrides?: Record<string, unknown>;
}): RemoteRuntime {
  let publicHost = loadPublicHost(
    options.dataDir,
    typeof options.overrides?.publicHost === "string" ? options.overrides.publicHost : undefined,
  );
  let slackConfig = loadSlackConfig(
    options.dataDir,
    options.overrides?.slack as Partial<SlackBridgeConfig> | undefined,
  );
  let discordConfig = loadDiscordConfig(
    options.dataDir,
    options.overrides?.discord as Partial<DiscordBridgeConfig> | undefined,
  );

  const chatBridges = new Map<
    ChatPlatform,
    { controller: ChatBindingController; unsub: () => void }
  >();

  const listAllChatBindings = (): ChatBinding[] => {
    const all: ChatBinding[] = [];
    for (const entry of chatBridges.values()) {
      all.push(...entry.controller.listBindings());
    }
    return all;
  };

  const broadcastChatBindings = () => {
    options.broadcast({ type: "chat_bindings_updated", bindings: listAllChatBindings() });
  };

  const registerChatBridge = (controller: ChatBindingController): (() => void) => {
    const prev = chatBridges.get(controller.platform);
    prev?.unsub();
    const unsub = controller.onBindingsChanged(() => {
      broadcastChatBindings();
    });
    chatBridges.set(controller.platform, { controller, unsub });
    broadcastChatBindings();
    return () => {
      const current = chatBridges.get(controller.platform);
      if (current?.controller === controller) {
        current.unsub();
        chatBridges.delete(controller.platform);
        broadcastChatBindings();
      }
    };
  };

  const initialBridges = options.overrides?.chatBridges as ChatBindingController[] | undefined;
  for (const bridge of initialBridges ?? []) {
    registerChatBridge(bridge);
  }

  const chatRouteCtx = {
    listAllChatBindings,
    getChatBridge: (platform: ChatPlatform) => chatBridges.get(platform)?.controller,
  };

  return {
    async handleRoute(
      req: Request,
      url: URL,
      parts: string[],
      ctx: RemoteServerContext,
    ): Promise<Response | null> {
      const lanRes = handleLanInfoRoute(req, url, ctx, publicHost);
      if (lanRes) {
        return lanRes;
      }
      return handleChatRoutes(req, url, parts, chatRouteCtx);
    },

    getEditableConfig(): Partial<EditableDaemonConfig> {
      return {
        ...(publicHost ? { publicHost } : {}),
        ...(slackConfig
          ? { slack: { ...slackConfig, allowedUserIds: [...slackConfig.allowedUserIds] } }
          : {}),
        ...(discordConfig
          ? { discord: { ...discordConfig, allowedUserIds: [...discordConfig.allowedUserIds] } }
          : {}),
      };
    },

    applyConfigPatch(body: Partial<EditableDaemonConfig>): RemoteConfigPatchResult {
      const patch: Record<string, unknown> = {};
      let restartRequired = false;

      if ("publicHost" in body) {
        const trimmed = typeof body.publicHost === "string" ? body.publicHost.trim() : "";
        publicHost = trimmed || undefined;
        patch.publicHost = publicHost;
      }

      if ("slack" in body && body.slack && typeof body.slack === "object") {
        const s = body.slack as Partial<EditableSlackConfig>;
        const nextSlack: EditableSlackConfig = {
          enabled: Boolean(s.enabled),
          appToken: typeof s.appToken === "string" ? s.appToken.trim() : "",
          botToken: typeof s.botToken === "string" ? s.botToken.trim() : "",
          workspacePath:
            typeof s.workspacePath === "string" && s.workspacePath.trim()
              ? s.workspacePath.trim()
              : undefined,
          allowedUserIds: normalizeUserIds(s.allowedUserIds),
          model:
            typeof s.model === "string" && s.model.trim()
              ? s.model.trim()
              : DEFAULT_SLACK_MODEL,
        };
        slackConfig = nextSlack;
        patch.slack = nextSlack;
        restartRequired = true;
      }

      if ("discord" in body && body.discord && typeof body.discord === "object") {
        const d = body.discord as Partial<EditableDiscordConfig>;
        const nextDiscord: EditableDiscordConfig = {
          enabled: Boolean(d.enabled),
          botToken: typeof d.botToken === "string" ? d.botToken.trim() : "",
          allowedUserIds: normalizeUserIds(d.allowedUserIds),
          chatModel:
            typeof d.chatModel === "string" && d.chatModel.trim()
              ? d.chatModel.trim()
              : DEFAULT_DISCORD_CHAT_MODEL,
          threadModel:
            typeof d.threadModel === "string" && d.threadModel.trim()
              ? d.threadModel.trim()
              : DEFAULT_DISCORD_THREAD_MODEL,
        };
        discordConfig = nextDiscord;
        patch.discord = nextDiscord;
        restartRequired = true;
      }

      return { patch, restartRequired };
    },

    startBridges({ daemonUrl, daemonToken, log }): RemoteBridgeHandle {
      const slackBridge = slackConfig?.enabled
        ? startSlackBridge({
            daemonUrl,
            daemonToken,
            dataDir: options.dataDir,
            config: slackConfig,
            log,
          })
        : null;
      const unregSlack = slackBridge ? registerChatBridge(slackBridge) : null;

      const discordBridge = discordConfig?.enabled
        ? startDiscordBridge({
            daemonUrl,
            daemonToken,
            dataDir: options.dataDir,
            config: discordConfig,
            log,
          })
        : null;
      const unregDiscord = discordBridge ? registerChatBridge(discordBridge) : null;

      return {
        stop() {
          unregDiscord?.();
          unregSlack?.();
          discordBridge?.stop();
          slackBridge?.stop();
        },
      };
    },

    unbindSession(sessionId: string): void {
      for (const entry of chatBridges.values()) {
        entry.controller.unbindSession(sessionId);
      }
    },

    dispose(): void {
      for (const entry of chatBridges.values()) {
        entry.unsub();
      }
      chatBridges.clear();
    },
  };
}

export const remoteModule: RemoteModule = {
  resolveNetworkConfig,
  createRuntime,
  logStartupInfo: logLanStartupInfo,
};
