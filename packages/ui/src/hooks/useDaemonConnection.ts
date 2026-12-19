import { useCallback, useEffect, useMemo, useState } from "react";
import { errorMessage } from "@lagrange/shared";
import { LagrangeClient } from "../api";
import type { DaemonConnection, PlatformAdapter } from "../platform";

export function useDaemonConnection(platform: PlatformAdapter) {
  const [connection, setConnection] = useState<DaemonConnection | null>(null);
  const [connectionLoaded, setConnectionLoaded] = useState(false);
  const [editingConnection, setEditingConnection] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);

  // Resolve initial connection from platform adapter
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const conn = await platform.getConnection();
        if (!cancelled) {
          setConnection(conn);
          setConnectionLoaded(true);
        }
      } catch (err) {
        if (!cancelled) {
          setBootError(errorMessage(err));
          setConnectionLoaded(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [platform]);

  const client = useMemo(
    () => (connection ? new LagrangeClient(connection) : null),
    [connection],
  );

  useEffect(() => {
    if (!client) {
      return;
    }
    setBootError(null);
    client.connect();
    return () => {
      client.disconnect();
    };
  }, [client]);

  const saveConnection = useCallback(
    async (conn: DaemonConnection) => {
      if (platform.saveConnection) {
        await platform.saveConnection(conn);
      }
      setConnection(conn);
      setEditingConnection(false);
      setBootError(null);
    },
    [platform],
  );

  return {
    connection,
    connectionLoaded,
    editingConnection,
    setEditingConnection,
    client,
    bootError,
    setBootError,
    saveConnection,
  };
}
