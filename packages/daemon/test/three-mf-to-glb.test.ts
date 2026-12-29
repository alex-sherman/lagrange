import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { convertThreeMfToGlb, extractThreeMfModelXml, serveThreeMfAsGlb } from "../src/three-mf-to-glb";

/** Minimal ZIP builder for unit tests (supports stored or deflated entries). */
function buildZip(entries: Array<{ name: string; content: string; deflate?: boolean }>): Uint8Array {
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = new TextEncoder().encode(entry.name);
    const rawBytes = new TextEncoder().encode(entry.content);
    const bodyBytes = entry.deflate ? new Uint8Array(deflateRawSync(rawBytes)) : rawBytes;
    const method = entry.deflate ? 8 : 0;

    const local = new Uint8Array(30 + nameBytes.length + bodyBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, bodyBytes.length, true);
    lv.setUint32(22, rawBytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(bodyBytes, 30 + nameBytes.length);
    localParts.push(local);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, bodyBytes.length, true);
    cv.setUint32(24, rawBytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += local.length;
  }

  const cdSize = cdParts.reduce((sum, p) => sum + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);

  const total = new Uint8Array(offset + cdSize + 22);
  let pos = 0;
  for (const p of [...localParts, ...cdParts, eocd]) {
    total.set(p, pos);
    pos += p.length;
  }
  return total;
}

function readGlbJson(glb: Uint8Array): Record<string, unknown> {
  const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  expect(view.getUint32(0, true)).toBe(0x46546c67); // "glTF"
  expect(view.getUint32(4, true)).toBe(2);
  expect(view.getUint32(8, true)).toBe(glb.byteLength);
  const jsonLen = view.getUint32(12, true);
  expect(view.getUint32(16, true)).toBe(0x4e4f534a); // "JSON"
  const jsonText = new TextDecoder().decode(glb.subarray(20, 20 + jsonLen));
  return JSON.parse(jsonText) as Record<string, unknown>;
}

describe("3MF to GLB converter", () => {
  test("converts multi-part colored 3MF with lagrange:explode metadata into valid Y-up GLB", () => {
    const modelXml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
      '  <metadata name="lagrange:explode">{&quot;Bracket&quot;: [0, -50, 20], &quot;Core&quot;: [0, 0, 0]}</metadata>',
      "  <resources>",
      '    <basematerials id="1">',
      '      <base name="Amber" displaycolor="#D97706FF"/>',
      '      <base name="Glass" displaycolor="#3B82F680"/>',
      "    </basematerials>",
      '    <object id="2" type="model" name="Bracket" pid="1" pindex="0">',
      "      <mesh>",
      "        <vertices>",
      '          <vertex x="0" y="0" z="0"/>',
      '          <vertex x="10" y="0" z="0"/>',
      '          <vertex x="0" y="10" z="5"/>',
      "        </vertices>",
      "        <triangles>",
      '          <triangle v1="0" v2="1" v3="2"/>',
      "        </triangles>",
      "      </mesh>",
      "    </object>",
      '    <object id="3" type="model" name="Core" pid="1" pindex="1">',
      "      <mesh>",
      "        <vertices>",
      '          <vertex x="0" y="0" z="0"/>',
      '          <vertex x="5" y="0" z="0"/>',
      '          <vertex x="0" y="5" z="0"/>',
      "        </vertices>",
      "        <triangles>",
      '          <triangle v1="0" v2="1" v3="2"/>',
      "        </triangles>",
      "      </mesh>",
      "    </object>",
      "  </resources>",
      "  <build>",
      '    <item objectid="2"/>',
      '    <item objectid="3" transform="1 0 0 0 1 0 0 0 1 20 30 40"/>',
      "  </build>",
      "</model>",
    ].join("\n");

    const zip = buildZip([
      { name: "[Content_Types].xml", content: "<Types/>", deflate: true },
      { name: "3D/3dmodel.model", content: modelXml, deflate: true },
    ]);

    expect(extractThreeMfModelXml(zip)).toContain("<basematerials");
    const glb = convertThreeMfToGlb(zip);
    expect(glb).not.toBeNull();

    const json = readGlbJson(glb!);
    const nodes = json.nodes as Array<Record<string, unknown>>;
    const materials = json.materials as Array<Record<string, unknown>>;

    expect(nodes).toHaveLength(3); // Bracket, Core, __lagrange_3mf_root__
    expect(nodes[0]).toMatchObject({
      name: "Bracket",
      mesh: 0,
      extras: { explode: [0, -50, 20] },
    });
    expect(nodes[1]).toMatchObject({
      name: "Core",
      mesh: 1,
      matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 20, 30, 40, 1],
      extras: { explode: [0, 0, 0] },
    });
    expect(nodes[2]).toMatchObject({
      name: "__lagrange_3mf_root__",
      children: [0, 1],
    });

    expect(materials).toHaveLength(2);
    expect(materials[0]).toMatchObject({ name: "Amber", alphaMode: "OPAQUE" });
    expect(materials[1]).toMatchObject({ name: "Glass", alphaMode: "BLEND" });
  });

  test("returns null for non-ZIP input so callers fall back cleanly", () => {
    expect(convertThreeMfToGlb(new TextEncoder().encode("not a zip"))).toBeNull();
  });

  test("serveThreeMfAsGlb returns ETag and 304 Not Modified on matching If-None-Match", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "lagrange-3mf-etag-"));
    try {
      const filePath = path.join(dir, "part.3mf");
      const modelXml = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
        "  <resources>",
        '    <object id="1" type="model" name="Part">',
        "      <mesh>",
        '        <vertices><vertex x="0" y="0" z="0"/><vertex x="10" y="0" z="0"/><vertex x="0" y="10" z="0"/></vertices>',
        '        <triangles><triangle v1="0" v2="1" v3="2"/></triangles>',
        "      </mesh>",
        "    </object>",
        "  </resources>",
        '  <build><item objectid="1"/></build>',
        "</model>",
      ].join("\n");
      writeFileSync(filePath, buildZip([{ name: "3D/3dmodel.model", content: modelXml }]));

      const res1 = serveThreeMfAsGlb(new Request("http://localhost/model?format=glb"), filePath, {
        "Access-Control-Allow-Origin": "*",
      });
      expect(res1).not.toBeNull();
      expect(res1!.status).toBe(200);
      expect(res1!.headers.get("content-type")).toBe("model/gltf-binary");
      const etag = res1!.headers.get("etag");
      expect(etag).toBeTruthy();

      const res304 = serveThreeMfAsGlb(
        new Request("http://localhost/model?format=glb", {
          headers: { "If-None-Match": etag! },
        }),
        filePath,
        { "Access-Control-Allow-Origin": "*" },
      );
      expect(res304).not.toBeNull();
      expect(res304!.status).toBe(304);
      expect(res304!.headers.get("etag")).toBe(etag);
      expect(res304!.headers.get("access-control-allow-origin")).toBe("*");
      expect(await res304!.text()).toBe("");

      // Weak ETag form also matches
      const resWeak304 = serveThreeMfAsGlb(
        new Request("http://localhost/model?format=glb", {
          headers: { "If-None-Match": `W/${etag!}` },
        }),
        filePath,
      );
      expect(resWeak304!.status).toBe(304);

      // Mismatched ETag returns fresh 200
      const resMiss = serveThreeMfAsGlb(
        new Request("http://localhost/model?format=glb", {
          headers: { "If-None-Match": '"stale-etag"' },
        }),
        filePath,
      );
      expect(resMiss!.status).toBe(200);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
