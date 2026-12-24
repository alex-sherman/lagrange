import type { ChatBinding, ChatPlatform } from "@lagrange/shared";
import { json } from "../../http-helpers";
import type { ChatBindingController } from "../config";

export interface ChatRouteContext {
  listAllChatBindings: () => ChatBinding[];
  getChatBridge: (platform: ChatPlatform) => ChatBindingController | undefined;
}

export async function handleChatRoutes(
  req: Request,
  _url: URL,
  parts: string[],
  ctx: ChatRouteContext,
): Promise<Response | null> {
  // /chat/bindings
  if (parts[0] === "chat" && parts[1] === "bindings" && parts.length === 2 && req.method === "GET") {
    return json({ bindings: ctx.listAllChatBindings() });
  }

  // /sessions/:id/chat/:platform/pause
  if (
    parts[0] === "sessions" &&
    parts[2] === "chat" &&
    (parts[3] === "discord" || parts[3] === "slack") &&
    parts[4] === "pause" &&
    parts.length === 5 &&
    req.method === "POST"
  ) {
    const bridge = ctx.getChatBridge(parts[3]);
    if (!bridge) {
      return json({ error: `${parts[3]} bridge is not active` }, 404);
    }
    const body = (await req.json().catch(() => ({}))) as { paused?: boolean };
    const paused = body.paused ?? true;
    const ok = bridge.setSessionPaused(parts[1]!, paused);
    if (!ok) {
      return json({ error: `No ${parts[3]} binding for session` }, 404);
    }
    return json({ bindings: ctx.listAllChatBindings() });
  }

  // /sessions/:id/chat/:platform
  if (
    parts[0] === "sessions" &&
    parts[2] === "chat" &&
    (parts[3] === "discord" || parts[3] === "slack") &&
    parts.length === 4 &&
    req.method === "DELETE"
  ) {
    const bridge = ctx.getChatBridge(parts[3]);
    if (!bridge) {
      return json({ error: `${parts[3]} bridge is not active` }, 404);
    }
    const ok = bridge.unbindSession(parts[1]!);
    if (!ok) {
      return json({ error: `No ${parts[3]} binding for session` }, 404);
    }
    return json({ ok: true, bindings: ctx.listAllChatBindings() });
  }

  return null;
}
