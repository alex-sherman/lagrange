import { useCallback, useEffect, useRef, useState } from "react";
import type { SessionEvent } from "@lagrange/shared";
import type { LagrangeClient } from "../api";

export const INITIAL_MESSAGE_LIMIT = 20;

export function appendEventBatch(
  prev: Record<string, SessionEvent[]>,
  batch: SessionEvent[],
): Record<string, SessionEvent[]> {
  let next: Record<string, SessionEvent[]> | null = null;
  const cloned = new Set<string>();
  for (const ev of batch) {
    const map = next ?? prev;
    const cur = map[ev.sessionId] ?? [];
    const lastSeq = cur[cur.length - 1]?.seq ?? 0;
    if (ev.seq <= lastSeq) {
      continue;
    }
    if (!next) {
      next = { ...prev };
    }
    if (!cloned.has(ev.sessionId)) {
      next[ev.sessionId] = [...cur];
      cloned.add(ev.sessionId);
    }
    next[ev.sessionId]!.push(ev);
  }
  return next ?? prev;
}

export function prependOlderEvents(
  prev: Record<string, SessionEvent[]>,
  sessionId: string,
  incoming: SessionEvent[],
): Record<string, SessionEvent[]> {
  if (incoming.length === 0) {
    return prev;
  }
  const cur = prev[sessionId] ?? [];
  const seen = new Set(cur.map((e) => e.seq));
  const older = incoming.filter((e) => !seen.has(e.seq));
  return older.length > 0 ? { ...prev, [sessionId]: [...older, ...cur] } : prev;
}

export function appendMissedEvents(
  prev: Record<string, SessionEvent[]>,
  sessionId: string,
  incoming: SessionEvent[],
): Record<string, SessionEvent[]> {
  if (incoming.length === 0) {
    return prev;
  }
  const cur = prev[sessionId] ?? [];
  const seen = new Set(cur.map((e) => e.seq));
  const fresh = incoming.filter((e) => !seen.has(e.seq));
  return fresh.length > 0 ? { ...prev, [sessionId]: [...cur, ...fresh] } : prev;
}

interface UseSessionEventsOptions {
  client: LagrangeClient | null;
  activeSessionId: string | null;
  secondarySessionId?: string | null;
  onRefresh: (client: LagrangeClient) => Promise<unknown>;
}

export function useSessionEvents({
  client,
  activeSessionId,
  secondarySessionId = null,
  onRefresh,
}: UseSessionEventsOptions) {
  const [eventsBySession, setEventsBySession] = useState<Record<string, SessionEvent[]>>({});
  const [hasMoreBySession, setHasMoreBySession] = useState<Record<string, boolean>>({});
  const [loadingOlderBySession, setLoadingOlderBySession] = useState<Record<string, boolean>>({});

  const pendingEventsRef = useRef<SessionEvent[]>([]);
  const rafRef = useRef<number | null>(null);
  const eventsRef = useRef<Record<string, SessionEvent[]>>({});
  eventsRef.current = eventsBySession;
  const loadingOlderRef = useRef<Set<string>>(new Set());
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = activeSessionId;
  const secondarySessionIdRef = useRef<string | null>(null);
  secondarySessionIdRef.current = secondarySessionId;
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;

  useEffect(() => {
    pendingEventsRef.current = [];
    loadingOlderRef.current.clear();
    setEventsBySession({});
    setHasMoreBySession({});
    setLoadingOlderBySession({});

    if (!client) {
      return;
    }

    const flushPendingEvents = () => {
      rafRef.current = null;
      const batch = pendingEventsRef.current;
      if (batch.length === 0) {
        return;
      }
      pendingEventsRef.current = [];
      setEventsBySession((prev) => appendEventBatch(prev, batch));
    };

    const enqueueEvents = (items: SessionEvent[]) => {
      if (items.length === 0) {
        return;
      }
      pendingEventsRef.current.push(...items);
      if (rafRef.current === null) {
        rafRef.current = requestAnimationFrame(flushPendingEvents);
      }
    };

    const unsub = client.onMessage((msg) => {
      if (msg.type === "session_event") {
        enqueueEvents([msg.event]);
      } else if (msg.type === "session_events") {
        if (msg.replace) {
          pendingEventsRef.current = pendingEventsRef.current.filter(
            (e) => e.sessionId !== msg.sessionId,
          );
          setEventsBySession((prev) => ({ ...prev, [msg.sessionId]: msg.events }));
          setHasMoreBySession((prev) => ({ ...prev, [msg.sessionId]: Boolean(msg.hasMore) }));
        } else {
          enqueueEvents(msg.events);
        }
      }
    });

    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      unsub();
    };
  }, [client]);

  const subscribeWithLastSeq = useCallback((c: LagrangeClient, sessionId: string) => {
    const existing = eventsRef.current[sessionId] ?? [];
    const lastSeq = existing[existing.length - 1]?.seq ?? 0;
    c.subscribeSession(sessionId, lastSeq, lastSeq === 0 ? INITIAL_MESSAGE_LIMIT : undefined);
  }, []);

  // Subscribe to active session's event stream & mark read (unsubscribe on switch)
  useEffect(() => {
    if (!client || !activeSessionId) {
      return;
    }
    client.ensureConnected();
    subscribeWithLastSeq(client, activeSessionId);
    void client.markRead(activeSessionId);
    return () => {
      client.unsubscribeSession(activeSessionId);
    };
  }, [client, activeSessionId, subscribeWithLastSeq]);

  // Subscribe to optional secondary (side-panel fork) session's event stream
  useEffect(() => {
    if (!client || !secondarySessionId || secondarySessionId === activeSessionId) {
      return;
    }
    client.ensureConnected();
    subscribeWithLastSeq(client, secondarySessionId);
    void client.markRead(secondarySessionId);
    return () => {
      client.unsubscribeSession(secondarySessionId);
    };
  }, [client, secondarySessionId, activeSessionId, subscribeWithLastSeq]);

  // Refresh daemon state and replay missed events when resuming from background or reconnecting
  useEffect(() => {
    if (!client) {
      return;
    }
    let lastRefresh = 0;

    const replayForSession = async (sessionId: string) => {
      const existing = eventsRef.current[sessionId] ?? [];
      const lastSeq = existing[existing.length - 1]?.seq ?? 0;
      if (lastSeq <= 0) {
        const page = await client
          .listEventsPage(sessionId, { limit: INITIAL_MESSAGE_LIMIT })
          .catch(() => null);
        if (page && page.events.length > 0) {
          setEventsBySession((prev) =>
            (prev[sessionId]?.length ?? 0) > 0
              ? appendMissedEvents(prev, sessionId, page.events)
              : { ...prev, [sessionId]: page.events },
          );
          setHasMoreBySession((prev) => ({ ...prev, [sessionId]: page.hasMore }));
        }
        return;
      }
      const missedPage = await client.listEventsPage(sessionId, { since: lastSeq }).catch(() => null);
      if (missedPage && missedPage.events.length > 0) {
        setEventsBySession((prev) => appendMissedEvents(prev, sessionId, missedPage.events));
      }
    };

    const replayMissed = async () => {
      const ids = [activeSessionIdRef.current, secondarySessionIdRef.current].filter(
        (id, idx, arr): id is string => Boolean(id) && arr.indexOf(id) === idx,
      );
      await Promise.all(ids.map((id) => replayForSession(id)));
    };

    const refreshAll = () => {
      void Promise.all([replayMissed(), onRefreshRef.current(client)]).catch(() => {});
    };

    const onResume = () => {
      if (document.visibilityState === "hidden" || Date.now() - lastRefresh < 1500) {
        return;
      }
      lastRefresh = Date.now();
      client.ensureConnected();
      const activeId = activeSessionIdRef.current;
      if (activeId) {
        subscribeWithLastSeq(client, activeId);
      }
      const secondaryId = secondarySessionIdRef.current;
      if (secondaryId && secondaryId !== activeId) {
        subscribeWithLastSeq(client, secondaryId);
      }
      refreshAll();
    };

    const unsubOpen = client.onOpen(refreshAll);
    window.addEventListener("focus", onResume);
    window.addEventListener("online", onResume);
    document.addEventListener("visibilitychange", onResume);
    return () => {
      unsubOpen();
      window.removeEventListener("focus", onResume);
      window.removeEventListener("online", onResume);
      document.removeEventListener("visibilitychange", onResume);
    };
  }, [client, subscribeWithLastSeq]);

  const handleLoadOlder = useCallback(
    async (sessionId: string) => {
      if (!client || loadingOlderRef.current.has(sessionId)) {
        return;
      }
      const existing = eventsRef.current[sessionId] ?? [];
      const oldestSeq = existing[0]?.seq;
      if (!oldestSeq) {
        return;
      }
      loadingOlderRef.current.add(sessionId);
      setLoadingOlderBySession((prev) => ({ ...prev, [sessionId]: true }));
      try {
        const page = await client.listEventsPage(sessionId, {
          before: oldestSeq,
          limit: INITIAL_MESSAGE_LIMIT,
        });
        if (page.events.length > 0) {
          setEventsBySession((prev) => prependOlderEvents(prev, sessionId, page.events));
        }
        setHasMoreBySession((prev) => ({ ...prev, [sessionId]: page.hasMore }));
      } finally {
        loadingOlderRef.current.delete(sessionId);
        setLoadingOlderBySession((prev) => ({ ...prev, [sessionId]: false }));
      }
    },
    [client],
  );

  return {
    eventsBySession,
    hasMoreBySession,
    loadingOlderBySession,
    handleLoadOlder,
  };
}
