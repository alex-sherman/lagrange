import type { ChatBinding, ChatPlatform } from "@lagrange/shared";
import { json } from "../../http-helpers";
import type { ChatBindingController } from "../config";

export interface ChatRouteContext {
  listAllChatBindings: () => ChatBinding[];
  getChatBridge: (platform: ChatPlatform) => ChatBindingController | undefined;
}

export async function handleChatRoutes(
  req: Request,
  parts: string[],
  ctx: ChatRouteContext,
): Promise<Response | null> {
  // /chat/bindings
  if (parts[0] === "chat" && parts[1] === "bindings" && parts.length === 2 && req.method === "GET") {
    return json({ bindings: ctx.listAllChatBindings() });
  }

  // /sessions/:id/chat/:platform(/pause)
  if (parts[0] !== "sessions" || parts[2] !== "chat") {
    return null;
  }
  const platform = parts[3];
  if (platform !== "discord" && platform !== "slack") {
    return null;
  }
  const isPause = parts.length === 5 && parts[4] === "pause" && req.method === "POST";
  const isUnbind = parts.length === 4 && req.method === "DELETE";
  if (!isPause && !isUnbind) {
    return null;
  }

  const bridge = ctx.getChatBridge(platform);
  if (!bridge) {
    return json({ error: `${platform} bridge is not active` }, 404);
  }
  const sessionId = parts[1]!;
  if (isPause) {
    const body = (await req.json().catch(() => ({}))) as { paused?: boolean };
    if (!bridge.setSessionPaused(sessionId, body.paused ?? true)) {
      return json({ error: `No ${platform} binding for session` }, 404);
    }
    return json({ bindings: ctx.listAllChatBindings() });
  }

  if (!bridge.unbindSession(sessionId)) {
    return json({ error: `No ${platform} binding for session` }, 404);
  }
  return json({ ok: true, bindings: ctx.listAllChatBindings() });
}
