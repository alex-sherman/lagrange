import path from "node:path";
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
import { readJsonFile } from "../utils";
import {
  type ChatBindingController,
  type DiscordBridgeConfig,
  loadDiscordConfig,
  loadSlackConfig,
  normalizeDiscordConfig,
  normalizeSlackConfig,
  type RemoteBridgeFileConfig,
  type SlackBridgeConfig,
} from "./config";
import { startDiscordBridge } from "./discord-bridge";
import {
  formatPublicEndpoint,
  handleLanInfoRoute,
  logLanStartupInfo,
  resolveNetworkConfig,
} from "./lan";
import { handleChatRoutes } from "./routes/chat";
import { startSlackBridge } from "./slack-bridge";

export { formatPublicEndpoint, logLanStartupInfo as logStartupInfo, resolveNetworkConfig };

export function createRuntime(options: {
  dataDir: string;
  broadcast: (msg: WsServerMessage, sessionId?: string) => void;
  overrides?: Record<string, unknown>;
}): RemoteRuntime {
  const fileCfg =
    readJsonFile<RemoteBridgeFileConfig>(path.join(options.dataDir, "config.json")) ?? {};
  const rawPublicHost =
    (typeof options.overrides?.publicHost === "string" ? options.overrides.publicHost : undefined) ??
    process.env.LAGRANGE_PUBLIC_HOST ??
    fileCfg.publicHost;
  let publicHost = typeof rawPublicHost === "string" ? rawPublicHost.trim() || undefined : undefined;
  let slackConfig = loadSlackConfig(
    options.dataDir,
    options.overrides?.slack as Partial<SlackBridgeConfig> | undefined,
    fileCfg,
  );
  let discordConfig = loadDiscordConfig(
    options.dataDir,
    options.overrides?.discord as Partial<DiscordBridgeConfig> | undefined,
    fileCfg,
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
      return handleChatRoutes(req, parts, chatRouteCtx);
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
        const nextSlack = normalizeSlackConfig(body.slack as Partial<EditableSlackConfig>);
        slackConfig = nextSlack;
        patch.slack = nextSlack;
        restartRequired = true;
      }

      if ("discord" in body && body.discord && typeof body.discord === "object") {
        const nextDiscord = normalizeDiscordConfig(body.discord as Partial<EditableDiscordConfig>);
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
