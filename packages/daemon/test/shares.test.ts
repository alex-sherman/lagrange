import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ArtifactShare, ArtifactShareResponse, SessionSummary, Workspace } from "@lagrange/shared";
import { loadConfig } from "../src/config";
import { startDaemonServer, type RunningDaemon } from "../src/server";

const tmpRoot = path.resolve(import.meta.dir, "../../../.test-tmp/shares-suite");
const tmpAppDataAbs = path.join(tmpRoot, "appdata");
const tmpWorkspace = path.join(tmpRoot, "project");
const acpSessionId = "test-acp-share-session";

describe("read-only artifact sharing", () => {
  let daemon: RunningDaemon;
  let baseUrl: string;
  let token: string;
  let sessionId: string;

  beforeAll(async () => {
    rmSync(tmpRoot, { recursive: true, force: true });
    const brainDir = path.join(tmpAppDataAbs, "brain", acpSessionId);
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(tmpWorkspace, { recursive: true });

    // Seed workspace secret (must never be reachable via /s/:shareId)
    writeFileSync(path.join(tmpWorkspace, "secret.png"), "workspace-secret", "utf8");

    // Seed artifacts + embedded image/STL inside brain/<acpSessionId>
    writeFileSync(
      path.join(brainDir, "design_doc.md"),
      [
        "# Design Doc",
        "",
        "````carousel",
        "![Diagram](chart%201.png)",
        "<!-- slide -->",
        "![Model](part.stl)",
        "````",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(path.join(brainDir, "chart 1.png"), new Uint8Array([137, 80, 78, 71]));
    writeFileSync(path.join(brainDir, "part.stl"), "solid part\nendsolid part\n", "utf8");
    writeFileSync(path.join(brainDir, "part.3mf"), new Uint8Array([0x50, 0x4b, 0x03, 0x04]));
    writeFileSync(path.join(brainDir, "private.txt"), "do not serve", "utf8");
    writeFileSync(
      path.join(brainDir, "demo.html"),
      "<!doctype html><html><body><h1>Live HTML</h1></body></html>",
      "utf8",
    );

    const relAppData = path.relative(path.join(os.homedir(), ".gemini"), tmpAppDataAbs);
    const cfg = loadConfig(tmpRoot, {
      host: "127.0.0.1",
      port: 0,
      mock: true,
      appDataDir: relAppData,
    });
    daemon = startDaemonServer({ dataDir: tmpRoot, config: cfg });
    baseUrl = `http://${daemon.info.host}:${daemon.info.port}`;
    token = daemon.info.token;

    const wsRes = await fetch(`${baseUrl}/workspaces`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ path: tmpWorkspace, name: "ShareTest" }),
    });
    const { workspace } = (await wsRes.json()) as { workspace: Workspace };

    const sessRes = await fetch(`${baseUrl}/acp/sessions/import`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        workspaceId: workspace.id,
        acpSessionId,
        title: "Share Test Session",
      }),
    });
    const { session } = (await sessRes.json()) as { session: SessionSummary };
    sessionId = session.id;
  });

  afterAll(() => {
    daemon.stop();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  const authHeaders = () => ({
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  });

  test("creates idempotent share link, serves shared web shell + JSON data + scoped assets, and isolates files", async () => {
    // Reject missing / traversal artifact names
    const badRes = await fetch(`${baseUrl}/sessions/${sessionId}/artifacts/share`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ name: "../secret.md" }),
    });
    expect(badRes.status).toBe(404);

    // Create share link (idempotent)
    const createRes1 = await fetch(`${baseUrl}/sessions/${sessionId}/artifacts/share`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ name: "design_doc.md" }),
    });
    expect(createRes1.status).toBe(200);
    const body1 = (await createRes1.json()) as ArtifactShareResponse;
    expect(body1.share.artifactName).toBe("design_doc.md");
    expect(body1.path).toBe(`/s/${body1.share.id}`);
    expect(body1.url).toBe(`${baseUrl}/s/${body1.share.id}`);

    const createRes2 = await fetch(`${baseUrl}/sessions/${sessionId}/artifacts/share`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ name: "design_doc.md" }),
    });
    const body2 = (await createRes2.json()) as ArtifactShareResponse;
    expect(body2.share.id).toBe(body1.share.id);

    // Unauthenticated GET /s/:shareId returns web app shell pointing to /s/_app/*
    const pageRes = await fetch(`${baseUrl}${body1.path}`);
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get("content-type")).toContain("text/html");
    expect(pageRes.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const html = await pageRes.text();
    expect(html).toContain("<title>design doc</title>");
    expect(html).toContain('src="/s/_app/main.js"');
    expect(html).toContain('href="/s/_app/styles.css"');

    // Static web bundle assets are served under /s/_app/* without auth
    const jsRes = await fetch(`${baseUrl}/s/_app/main.js`);
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toContain("javascript");
    const badAppRes = await fetch(`${baseUrl}/s/_app/manifest.webmanifest`);
    expect(badAppRes.status).toBe(404);

    // Unauthenticated GET /s/:shareId/data returns raw markdown payload (preserving carousel, etc.)
    const dataRes = await fetch(`${baseUrl}${body1.path}/data`);
    expect(dataRes.status).toBe(200);
    const data = (await dataRes.json()) as { name: string; title: string; content: string };
    expect(data.name).toBe("design_doc.md");
    expect(data.title).toBe("design doc");
    expect(data.content).toContain("````carousel");
    expect(data.content).toContain("<!-- slide -->");

    // Scoped image & STL assets work without auth
    const pngRes = await fetch(`${baseUrl}${body1.path}/asset?name=${encodeURIComponent("chart 1.png")}`);
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await pngRes.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));

    const stlRes = await fetch(`${baseUrl}${body1.path}/asset?name=part.stl`);
    expect(stlRes.status).toBe(200);
    expect(stlRes.headers.get("content-type")).toBe("model/stl");

    const threeMfRes = await fetch(`${baseUrl}${body1.path}/asset?name=part.3mf`);
    expect(threeMfRes.status).toBe(200);
    expect(threeMfRes.headers.get("content-type")).toBe("model/3mf");

    // Non-convertible stub 3MF falls back gracefully to model/3mf even when format=glb is requested
    const fallbackRes = await fetch(`${baseUrl}${body1.path}/asset?name=part.3mf&format=glb`);
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.headers.get("content-type")).toBe("model/3mf");

    // Non-asset files & path traversal are blocked
    const txtRes = await fetch(`${baseUrl}${body1.path}/asset?name=private.txt`);
    expect(txtRes.status).toBe(404);
    const traversalRes = await fetch(
      `${baseUrl}${body1.path}/asset?name=../../../project/secret.png`,
    );
    expect(traversalRes.status).toBe(404);
  });

  test("serves HTML artifacts raw and supports listing and revoking shares", async () => {
    const createRes = await fetch(`${baseUrl}/sessions/${sessionId}/artifacts/share`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ name: "demo.html" }),
    });
    expect(createRes.status).toBe(200);
    const { share, path: sharePath } = (await createRes.json()) as ArtifactShareResponse;

    const htmlRes = await fetch(`${baseUrl}${sharePath}`);
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain("<h1>Live HTML</h1>");

    const listRes = await fetch(`${baseUrl}/sessions/${sessionId}/artifacts/shares`, {
      headers: authHeaders(),
    });
    const { shares } = (await listRes.json()) as { shares: ArtifactShare[] };
    expect(shares.some((s) => s.id === share.id)).toBe(true);

    const delRes = await fetch(`${baseUrl}/sessions/${sessionId}/artifacts/shares/${share.id}`, {
      method: "DELETE",
      headers: authHeaders(),
    });
    expect(delRes.status).toBe(200);

    const afterRevoke = await fetch(`${baseUrl}${sharePath}`);
    expect(afterRevoke.status).toBe(404);
    const dataAfterRevoke = await fetch(`${baseUrl}${sharePath}/data`);
    expect(dataAfterRevoke.status).toBe(404);
  });

  test("supports custom artifact titles reflected in listing, etag, and shared pages", async () => {
    // Reject traversal / missing artifact
    const badRes = await fetch(`${baseUrl}/sessions/${sessionId}/artifacts/title`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ name: "../secret.md", title: "Nope" }),
    });
    expect(badRes.status).toBe(404);

    // Get baseline etag
    const beforeRes = await fetch(`${baseUrl}/sessions/${sessionId}/artifacts`, {
      headers: authHeaders(),
    });
    const before = (await beforeRes.json()) as {
      artifacts: Array<{ name: string; title?: string }>;
      etag: string;
    };
    expect(before.artifacts.find((a) => a.name === "design_doc.md")?.title).toBeUndefined();

    // Set custom title (updates existing share ID to slugified title)
    const setRes = await fetch(`${baseUrl}/sessions/${sessionId}/artifacts/title`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ name: "design_doc.md", title: "  Architecture Spec  " }),
    });
    expect(setRes.status).toBe(200);
    const setBody = (await setRes.json()) as {
      name: string;
      title: string;
      share: ArtifactShare;
    };
    expect(setBody.name).toBe("design_doc.md");
    expect(setBody.title).toBe("Architecture Spec");
    expect(setBody.share.id).toBe("architecture-spec");

    // Listing invalidates etag and includes custom title
    const afterRes = await fetch(
      `${baseUrl}/sessions/${sessionId}/artifacts?etag=${encodeURIComponent(before.etag)}`,
      { headers: authHeaders() },
    );
    const after = (await afterRes.json()) as {
      unchanged?: boolean;
      artifacts: Array<{ name: string; title?: string }>;
    };
    expect(after.unchanged).toBeUndefined();
    expect(after.artifacts.find((a) => a.name === "design_doc.md")?.title).toBe("Architecture Spec");

    // Shared page & data use the slugified path and reflect custom title
    const shareRes = await fetch(`${baseUrl}/sessions/${sessionId}/artifacts/share`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ name: "design_doc.md" }),
    });
    const { path: sharePath } = (await shareRes.json()) as ArtifactShareResponse;
    expect(sharePath).toBe("/s/architecture-spec");
    const html = await (await fetch(`${baseUrl}${sharePath}`)).text();
    expect(html).toContain("<title>Architecture Spec</title>");
    const data = (await (await fetch(`${baseUrl}${sharePath}/data`)).json()) as { title: string };
    expect(data.title).toBe("Architecture Spec");

    // Clearing title reverts to filename-derived title and a random share ID
    const clearRes = await fetch(`${baseUrl}/sessions/${sessionId}/artifacts/title`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ name: "design_doc.md", title: "   " }),
    });
    expect(clearRes.status).toBe(200);
    const clearBody = (await clearRes.json()) as {
      name: string;
      title: null;
      share: ArtifactShare;
    };
    expect(clearBody.name).toBe("design_doc.md");
    expect(clearBody.title).toBeNull();
    expect(clearBody.share.id).not.toBe("architecture-spec");
    const clearedData = (await (await fetch(`${baseUrl}/s/${clearBody.share.id}/data`)).json()) as {
      title: string;
    };
    expect(clearedData.title).toBe("design doc");
    expect((await fetch(`${baseUrl}/s/architecture-spec/data`)).status).toBe(404);
  });
});
