import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { loadConfig } from "../../src/config";
import { formatPublicEndpoint, remoteModule, resolveNetworkConfig } from "../../src/remote/index";
import { startDaemonServer } from "../../src/server";

const tmpRoot = path.resolve(import.meta.dir, "../../../../.test-tmp/remote-suite");

beforeAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  mkdirSync(tmpRoot, { recursive: true });
});

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("remote LAN & bridge config", () => {
  test("formatPublicEndpoint handles plain hostnames, host:port, and full URLs", () => {
    expect(formatPublicEndpoint("lagrange.example.com", 4555)).toBe("http://lagrange.example.com:4555");
    expect(formatPublicEndpoint("lagrange.example.com:8443", 4555)).toBe("http://lagrange.example.com:8443");
    expect(formatPublicEndpoint("https://lagrange.example.com/", 4555)).toBe("https://lagrange.example.com");
  });

  test("resolveNetworkConfig binds 0.0.0.0 when --lan is passed and 127.0.0.1 otherwise", () => {
    const dir = path.join(tmpRoot, "lan-resolve-test");
    mkdirSync(dir, { recursive: true });
    const base = loadConfig(dir, { mock: true });
    expect(base.host).toBe("127.0.0.1");
    expect(resolveNetworkConfig(dir, base, { lan: false }).host).toBe("127.0.0.1");
    expect(resolveNetworkConfig(dir, base, { lan: true }).host).toBe("0.0.0.0");
  });

  test("GET /lan-info puts configured publicHost first and enables lanEnabled", async () => {
    const dir = path.join(tmpRoot, "public-host-test");
    mkdirSync(dir, { recursive: true });
    const cfg = loadConfig(dir, {
      host: "127.0.0.1",
      port: 0,
      mock: true,
    });
    const srv = startDaemonServer({
      dataDir: dir,
      config: cfg,
      token: "pub-tok",
      remote: remoteModule,
      remoteOverrides: { publicHost: "lagrange.mybox.ts.net" },
    });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.info.port}/lan-info`, {
        headers: { Authorization: "Bearer pub-tok" },
      });
      expect(res.status).toBe(200);
      const info = (await res.json()) as { lanEnabled: boolean; urls: string[] };
      expect(info.lanEnabled).toBe(true);
      expect(info.urls[0]).toBe(`http://lagrange.mybox.ts.net:${srv.info.port}`);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test("POST /config updates publicHost and flags restartRequired for bridge changes", async () => {
    const dir = path.join(tmpRoot, "remote-config-test");
    mkdirSync(dir, { recursive: true });
    const cfg = loadConfig(dir, { host: "127.0.0.1", port: 0, mock: true });
    const srv = startDaemonServer({
      dataDir: dir,
      config: cfg,
      token: "rcfg-tok",
      remote: remoteModule,
    });
    const headers = {
      Authorization: "Bearer rcfg-tok",
      "Content-Type": "application/json",
    };
    const base = `http://127.0.0.1:${srv.info.port}`;
    try {
      const postRes = await fetch(`${base}/config`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          publicHost: "https://lagrange.example.com",
        }),
      });
      expect(postRes.status).toBe(200);
      const updated = (await postRes.json()) as {
        config: { publicHost?: string };
        restartRequired: boolean;
      };
      expect(updated.restartRequired).toBe(false);
      expect(updated.config.publicHost).toBe("https://lagrange.example.com");

      const lanRes = await fetch(`${base}/lan-info`, { headers });
      expect(lanRes.status).toBe(200);
      const lan = (await lanRes.json()) as { urls: string[]; lanEnabled: boolean };
      expect(lan.lanEnabled).toBe(true);
      expect(lan.urls[0]).toBe("https://lagrange.example.com");

      const bridgeRes = await fetch(`${base}/config`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          discord: {
            enabled: true,
            botToken: "test-token",
            allowedUserIds: ["111", "222"],
            chatModel: "gemini-4-hydrogen",
            threadModel: "gemini-4-neon",
          },
        }),
      });
      expect(bridgeRes.status).toBe(200);
      const bridgeOut = (await bridgeRes.json()) as {
        config: { discord?: { enabled: boolean; allowedUserIds: string[] } };
        restartRequired: boolean;
      };
      expect(bridgeOut.restartRequired).toBe(true);
      expect(bridgeOut.config.discord?.enabled).toBe(true);
      expect(bridgeOut.config.discord?.allowedUserIds).toEqual(["111", "222"]);
    } finally {
      srv.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
