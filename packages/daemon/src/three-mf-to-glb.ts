import { readFileSync, statSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { staticResponse } from "./http-helpers";

interface ThreeMfMaterial {
  name: string;
  rgba: [number, number, number, number]; // linear RGB + alpha
}

interface ThreeMfMeshObject {
  kind: "mesh";
  id: string;
  name: string;
  pid?: string;
  pindex?: number;
  vertices: number[]; // flat [x, y, z, ...]
  trianglesByMat: Map<string, number[]>; // matKey -> flat [v1, v2, v3, ...]
}

interface ThreeMfComponentRef {
  objectId: string;
  matrix?: number[]; // 16-element column-major glTF matrix
}

interface ThreeMfComponentsObject {
  kind: "components";
  id: string;
  name: string;
  components: ThreeMfComponentRef[];
}

type ThreeMfObject = ThreeMfMeshObject | ThreeMfComponentsObject;

interface ThreeMfBuildItem {
  objectId: string;
  matrix?: number[];
}

const DEFAULT_MAT_KEY = "__default__";
const GLB_CACHE_MAX = 24;
const glbCache = new Map<string, { mtimeMs: number; size: number; glb: Uint8Array<ArrayBuffer> }>();

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function parseHexRgba(hex: string): [number, number, number, number] | null {
  const clean = hex.trim().replace(/^#/, "");
  if (clean.length !== 6 && clean.length !== 8) {
    return null;
  }
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const a = clean.length === 8 ? parseInt(clean.slice(6, 8), 16) : 255;
  if ([r, g, b, a].some((v) => Number.isNaN(v))) {
    return null;
  }
  return [srgbToLinear(r / 255), srgbToLinear(g / 255), srgbToLinear(b / 255), a / 255];
}

function parseTransformAttr(raw: string | undefined): number[] | undefined {
  if (!raw) {
    return undefined;
  }
  const nums = raw
    .trim()
    .split(/\s+/)
    .map((s) => Number(s));
  if (nums.length !== 12 || nums.some((n) => !Number.isFinite(n))) {
    return undefined;
  }
  return [
    nums[0]!, nums[1]!, nums[2]!, 0,
    nums[3]!, nums[4]!, nums[5]!, 0,
    nums[6]!, nums[7]!, nums[8]!, 0,
    nums[9]!, nums[10]!, nums[11]!, 1,
  ];
}

function parseAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag)) !== null) {
    attrs[m[1]!] = decodeXmlEntities(m[2] ?? m[3] ?? "");
  }
  return attrs;
}

/** Extract the primary `.model` XML text from a `.3mf` ZIP buffer using node:zlib. */
export function extractThreeMfModelXml(zipBytes: Uint8Array): string | null {
  if (zipBytes.byteLength < 22) {
    return null;
  }
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);

  // Locate End of Central Directory record (0x06054b50)
  const minOffset = Math.max(0, zipBytes.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = zipBytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    return null;
  }

  const entryCount = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder();

  let fallback: { method: number; compressedSize: number; localOffset: number } | null = null;
  let primary: { method: number; compressedSize: number; localOffset: number } | null = null;

  let pos = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > zipBytes.byteLength || view.getUint32(pos, true) !== 0x02014b50) {
      break;
    }
    const method = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);

    const name = decoder.decode(zipBytes.subarray(pos + 46, pos + 46 + nameLen));
    if (/\.model$/i.test(name)) {
      const info = { method, compressedSize, localOffset };
      if (/^3d\/3dmodel\.model$/i.test(name)) {
        primary = info;
        break;
      }
      if (!fallback) {
        fallback = info;
      }
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }

  const chosen = primary ?? fallback;
  if (!chosen || chosen.localOffset + 30 > zipBytes.byteLength) {
    return null;
  }
  if (view.getUint32(chosen.localOffset, true) !== 0x04034b50) {
    return null;
  }
  const localNameLen = view.getUint16(chosen.localOffset + 26, true);
  const localExtraLen = view.getUint16(chosen.localOffset + 28, true);
  const dataStart = chosen.localOffset + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + chosen.compressedSize;
  if (dataEnd > zipBytes.byteLength) {
    return null;
  }

  const rawSlice = zipBytes.subarray(dataStart, dataEnd);
  if (chosen.method === 0) {
    return decoder.decode(rawSlice);
  }
  if (chosen.method === 8) {
    return decoder.decode(inflateRawSync(rawSlice));
  }
  return null;
}

function parseExplodeMetadata(xml: string): Map<string, [number, number, number]> {
  const result = new Map<string, [number, number, number]>();
  const match =
    /<metadata\b[^>]*\bname\s*=\s*["']lagrange:explode["'][^>]*>([\s\S]*?)<\/metadata>/i.exec(xml);
  if (!match?.[1]) {
    return result;
  }
  try {
    const parsed: unknown = JSON.parse(decodeXmlEntities(match[1]).trim());
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return result;
    }
    for (const [name, vec] of Object.entries(parsed as Record<string, unknown>)) {
      if (
        Array.isArray(vec) &&
        vec.length === 3 &&
        vec.every((n) => typeof n === "number" && Number.isFinite(n))
      ) {
        result.set(name.trim(), [vec[0] as number, vec[1] as number, vec[2] as number]);
      }
    }
  } catch {
    // Ignore malformed explode metadata.
  }
  return result;
}

function parseModelXml(xml: string) {
  // Bail out if model uses extensions we don't convert (textures, vertex color groups, beam lattice)
  // so the client can fall back to ThreeMFLoader cleanly.
  if (/<(?:m:)?(?:texture2d|texture2dgroup|colorgroup)\b|<(?:b:)?beamlattice\b/i.test(xml)) {
    return null;
  }

  const explodeMap = parseExplodeMetadata(xml);
  const materials = new Map<string, ThreeMfMaterial>();

  const baseMatsRe = /<basematerials\b([^>]*)>([\s\S]*?)<\/basematerials>/gi;
  let bmMatch: RegExpExecArray | null;
  while ((bmMatch = baseMatsRe.exec(xml)) !== null) {
    const groupAttrs = parseAttrs(bmMatch[1] ?? "");
    const groupId = groupAttrs.id;
    if (!groupId) {
      continue;
    }
    const baseRe = /<base\b([^>]*)\/?>/gi;
    let baseMatch: RegExpExecArray | null;
    let idx = 0;
    while ((baseMatch = baseRe.exec(bmMatch[2] ?? "")) !== null) {
      const attrs = parseAttrs(baseMatch[1] ?? "");
      const rgba = attrs.displaycolor ? parseHexRgba(attrs.displaycolor) : null;
      if (rgba) {
        materials.set(`${groupId}:${idx}`, { name: attrs.name ?? "", rgba });
      }
      idx++;
    }
  }

  const objects = new Map<string, ThreeMfObject>();
  const objRe = /<object\b([^>]*)>([\s\S]*?)<\/object>/gi;
  let objMatch: RegExpExecArray | null;
  while ((objMatch = objRe.exec(xml)) !== null) {
    const attrs = parseAttrs(objMatch[1] ?? "");
    const id = attrs.id;
    if (!id) {
      continue;
    }
    const name = attrs.name ?? "";
    const body = objMatch[2] ?? "";

    const meshMatch = /<mesh\b[^>]*>([\s\S]*?)<\/mesh>/i.exec(body);
    if (meshMatch?.[1]) {
      const meshBody = meshMatch[1];
      const vertices: number[] = [];
      const vertexRe =
        /<vertex\b[^>]*\bx\s*=\s*["']([^"']+)["'][^>]*\by\s*=\s*["']([^"']+)["'][^>]*\bz\s*=\s*["']([^"']+)["'][^>]*\/?>/gi;
      let vMatch: RegExpExecArray | null;
      while ((vMatch = vertexRe.exec(meshBody)) !== null) {
        vertices.push(Number(vMatch[1]), Number(vMatch[2]), Number(vMatch[3]));
      }
      // Fallback if x/y/z attributes appear in non-standard order
      if (vertices.length === 0 && /<vertex\b/i.test(meshBody)) {
        const anyVertexRe = /<vertex\b([^>]*)\/?>/gi;
        while ((vMatch = anyVertexRe.exec(meshBody)) !== null) {
          const va = parseAttrs(vMatch[1] ?? "");
          vertices.push(Number(va.x ?? 0), Number(va.y ?? 0), Number(va.z ?? 0));
        }
      }

      const defaultMatKey =
        attrs.pid && attrs.pindex !== undefined && materials.has(`${attrs.pid}:${attrs.pindex}`)
          ? `${attrs.pid}:${attrs.pindex}`
          : DEFAULT_MAT_KEY;
      const trianglesByMat = new Map<string, number[]>();

      const triRe = /<triangle\b([^>]*)\/?>/gi;
      let tMatch: RegExpExecArray | null;
      while ((tMatch = triRe.exec(meshBody)) !== null) {
        const ta = parseAttrs(tMatch[1] ?? "");
        const v1 = Number(ta.v1);
        const v2 = Number(ta.v2);
        const v3 = Number(ta.v3);
        if (!Number.isInteger(v1) || !Number.isInteger(v2) || !Number.isInteger(v3)) {
          continue;
        }
        const pid = ta.pid ?? attrs.pid;
        const p1 = ta.p1 ?? attrs.pindex;
        const candidateKey = pid && p1 !== undefined ? `${pid}:${p1}` : defaultMatKey;
        const matKey = materials.has(candidateKey) ? candidateKey : defaultMatKey;
        let list = trianglesByMat.get(matKey);
        if (!list) {
          list = [];
          trianglesByMat.set(matKey, list);
        }
        list.push(v1, v2, v3);
      }

      if (vertices.length > 0 && trianglesByMat.size > 0) {
        objects.set(id, {
          kind: "mesh",
          id,
          name,
          pid: attrs.pid,
          pindex: attrs.pindex !== undefined ? Number(attrs.pindex) : undefined,
          vertices,
          trianglesByMat,
        });
      }
      continue;
    }

    const compsMatch = /<components\b[^>]*>([\s\S]*?)<\/components>/i.exec(body);
    if (compsMatch?.[1]) {
      const components: ThreeMfComponentRef[] = [];
      const compRe = /<component\b([^>]*)\/?>/gi;
      let cMatch: RegExpExecArray | null;
      while ((cMatch = compRe.exec(compsMatch[1])) !== null) {
        const ca = parseAttrs(cMatch[1] ?? "");
        if (ca.objectid) {
          components.push({
            objectId: ca.objectid,
            matrix: parseTransformAttr(ca.transform),
          });
        }
      }
      if (components.length > 0) {
        objects.set(id, { kind: "components", id, name, components });
      }
    }
  }

  const buildItems: ThreeMfBuildItem[] = [];
  const buildMatch = /<build\b[^>]*>([\s\S]*?)<\/build>/i.exec(xml);
  if (buildMatch?.[1]) {
    const itemRe = /<item\b([^>]*)\/?>/gi;
    let iMatch: RegExpExecArray | null;
    while ((iMatch = itemRe.exec(buildMatch[1])) !== null) {
      const ia = parseAttrs(iMatch[1] ?? "");
      if (ia.objectid && objects.has(ia.objectid)) {
        buildItems.push({
          objectId: ia.objectid,
          matrix: parseTransformAttr(ia.transform),
        });
      }
    }
  }

  if (buildItems.length === 0) {
    return null;
  }

  return { explodeMap, materials, objects, buildItems };
}

function align4(n: number): number {
  return (n + 3) & ~3;
}

/**
 * Convert a `.3mf` ZIP buffer into a Y-up binary glTF 2.0 (`.glb`) buffer.
 * Preserves per-part names, `<basematerials>` colors/alpha, transforms, and `lagrange:explode`
 * vectors (stored in each node's `extras.explode`). Returns `null` if the `.3mf` uses features
 * outside core meshes/basematerials so callers can fall back to raw `.3mf`.
 */
export function convertThreeMfToGlb(zipBytes: Uint8Array): Uint8Array<ArrayBuffer> | null {
  const xml = extractThreeMfModelXml(zipBytes);
  if (!xml) {
    return null;
  }
  const parsed = parseModelXml(xml);
  if (!parsed) {
    return null;
  }

  const { explodeMap, materials, objects, buildItems } = parsed;

  // Build binary buffer chunks & glTF tables
  const binChunks: Uint8Array[] = [];
  let binLength = 0;

  const bufferViews: Array<{ buffer: number; byteOffset: number; byteLength: number; target: number }> = [];
  const accessors: Array<{
    bufferView: number;
    componentType: number;
    count: number;
    type: "VEC3" | "SCALAR";
    min?: [number, number, number];
    max?: [number, number, number];
  }> = [];

  const appendBin = (typed: ArrayBufferView, target: number): number => {
    const pad = align4(binLength) - binLength;
    if (pad > 0) {
      binChunks.push(new Uint8Array(pad));
      binLength += pad;
    }
    const byteOffset = binLength;
    const raw = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength);
    binChunks.push(raw);
    binLength += raw.byteLength;
    const bvIndex = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset, byteLength: raw.byteLength, target });
    return bvIndex;
  };

  // Materials
  const gltfMaterials: Array<Record<string, unknown>> = [];
  const matIndexByKey = new Map<string, number>();

  const getGltfMaterialIndex = (matKey: string): number => {
    const existing = matIndexByKey.get(matKey);
    if (existing !== undefined) {
      return existing;
    }
    const idx = gltfMaterials.length;
    const mat = materials.get(matKey);
    if (mat) {
      gltfMaterials.push({
        name: mat.name || undefined,
        pbrMetallicRoughness: {
          baseColorFactor: mat.rgba,
          roughnessFactor: 0.46,
          metallicFactor: 0.1,
        },
        alphaMode: mat.rgba[3] < 1 ? "BLEND" : "OPAQUE",
      });
    } else {
      gltfMaterials.push({
        name: "__lagrange_default__",
        pbrMetallicRoughness: {
          baseColorFactor: [0.75, 0.75, 0.75, 1],
          roughnessFactor: 0.46,
          metallicFactor: 0.1,
        },
        extras: { lagrangeDefault: true },
      });
    }
    matIndexByKey.set(matKey, idx);
    return idx;
  };

  // Meshes (deduplicated by 3MF object ID)
  const gltfMeshes: Array<{ name?: string; primitives: Array<Record<string, unknown>> }> = [];
  const meshIndexByObjId = new Map<string, number>();

  const ensureMeshIndex = (obj: ThreeMfMeshObject): number => {
    const existing = meshIndexByObjId.get(obj.id);
    if (existing !== undefined) {
      return existing;
    }
    const posArray = new Float32Array(obj.vertices);
    const vertexCount = posArray.length / 3;
    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < posArray.length; i += 3) {
      const x = posArray[i]!;
      const y = posArray[i + 1]!;
      const z = posArray[i + 2]!;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }

    const posBv = appendBin(posArray, 34962); // ARRAY_BUFFER
    const posAccessor = accessors.length;
    accessors.push({
      bufferView: posBv,
      componentType: 5126, // FLOAT
      count: vertexCount,
      type: "VEC3",
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    });

    const primitives: Array<Record<string, unknown>> = [];
    const useUint32 = vertexCount > 65535;
    for (const [matKey, indices] of obj.trianglesByMat) {
      const idxArray = useUint32 ? new Uint32Array(indices) : new Uint16Array(indices);
      const idxBv = appendBin(idxArray, 34963); // ELEMENT_ARRAY_BUFFER
      const idxAccessor = accessors.length;
      accessors.push({
        bufferView: idxBv,
        componentType: useUint32 ? 5125 : 5123, // UNSIGNED_INT : UNSIGNED_SHORT
        count: indices.length,
        type: "SCALAR",
      });
      primitives.push({
        attributes: { POSITION: posAccessor },
        indices: idxAccessor,
        material: getGltfMaterialIndex(matKey),
      });
    }

    const meshIdx = gltfMeshes.length;
    gltfMeshes.push({ name: obj.name || undefined, primitives });
    meshIndexByObjId.set(obj.id, meshIdx);
    return meshIdx;
  };

  // Nodes
  const gltfNodes: Array<Record<string, unknown>> = [];

  const createNodeForObject = (
    objectId: string,
    matrix?: number[],
    depth = 0,
  ): number | null => {
    if (depth > 16) {
      return null;
    }
    const obj = objects.get(objectId);
    if (!obj) {
      return null;
    }
    const node: Record<string, unknown> = {};
    if (obj.name) {
      node.name = obj.name;
    }
    if (matrix) {
      node.matrix = matrix;
    }
    const explodeVec = obj.name ? explodeMap.get(obj.name.trim()) : undefined;
    if (explodeVec) {
      node.extras = { explode: explodeVec };
    }

    if (obj.kind === "mesh") {
      node.mesh = ensureMeshIndex(obj);
      const idx = gltfNodes.length;
      gltfNodes.push(node);
      return idx;
    }

    const childIndices: number[] = [];
    for (const comp of obj.components) {
      const childIdx = createNodeForObject(comp.objectId, comp.matrix, depth + 1);
      if (childIdx !== null) {
        childIndices.push(childIdx);
      }
    }
    if (childIndices.length === 0) {
      return null;
    }
    node.children = childIndices;
    const idx = gltfNodes.length;
    gltfNodes.push(node);
    return idx;
  };

  const buildNodeIndices: number[] = [];
  for (const item of buildItems) {
    const idx = createNodeForObject(item.objectId, item.matrix);
    if (idx !== null) {
      buildNodeIndices.push(idx);
    }
  }
  if (buildNodeIndices.length === 0 || gltfMeshes.length === 0) {
    return null;
  }

  // Root wrapper node rotates CAD Z-up onto standard glTF Y-up (-90 deg around X)
  const rootNodeIdx = gltfNodes.length;
  gltfNodes.push({
    name: "__lagrange_3mf_root__",
    rotation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2],
    children: buildNodeIndices,
  });

  // Pad BIN chunk to 4-byte boundary
  const binPad = align4(binLength) - binLength;
  if (binPad > 0) {
    binChunks.push(new Uint8Array(binPad));
    binLength += binPad;
  }

  const gltfJson = {
    asset: { version: "2.0", generator: "Lagrange 3MF->GLB" },
    scene: 0,
    scenes: [{ nodes: [rootNodeIdx] }],
    nodes: gltfNodes,
    meshes: gltfMeshes,
    materials: gltfMaterials,
    accessors,
    bufferViews,
    buffers: [{ byteLength: binLength }],
  };

  const jsonBytesRaw = new TextEncoder().encode(JSON.stringify(gltfJson));
  const jsonLength = align4(jsonBytesRaw.byteLength);
  const totalLength = 12 + 8 + jsonLength + 8 + binLength;

  const glb = new Uint8Array(totalLength);
  const glbView = new DataView(glb.buffer);

  // Header
  glbView.setUint32(0, 0x46546c67, true); // "glTF"
  glbView.setUint32(4, 2, true); // version 2
  glbView.setUint32(8, totalLength, true);

  // JSON chunk
  glbView.setUint32(12, jsonLength, true);
  glbView.setUint32(16, 0x4e4f534a, true); // "JSON"
  glb.set(jsonBytesRaw, 20);
  for (let i = 20 + jsonBytesRaw.byteLength; i < 20 + jsonLength; i++) {
    glb[i] = 0x20; // space padding
  }

  // BIN chunk
  const binChunkOffset = 20 + jsonLength;
  glbView.setUint32(binChunkOffset, binLength, true);
  glbView.setUint32(binChunkOffset + 4, 0x004e4942, true); // "BIN\0"
  let writePos = binChunkOffset + 8;
  for (const chunk of binChunks) {
    glb.set(chunk, writePos);
    writePos += chunk.byteLength;
  }

  return glb;
}

/**
 * Convert a `.3mf` file on disk to `.glb` with a small disposable in-memory cache
 * keyed by file path, mtimeMs, and size.
 */
export function convertThreeMfFileToGlb(filePath: string): Uint8Array<ArrayBuffer> | null {
  const st = statSync(filePath);
  const cached = glbCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.glb;
  }

  const raw = readFileSync(filePath);
  const glb = convertThreeMfToGlb(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
  if (!glb) {
    return null;
  }

  if (glbCache.size >= GLB_CACHE_MAX) {
    const oldestKey = glbCache.keys().next().value;
    if (oldestKey !== undefined) {
      glbCache.delete(oldestKey);
    }
  }
  glbCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, glb });
  return glb;
}

function computeGlbEtag(mtimeMs: number, size: number): string {
  return `"3mf-glb-${Math.trunc(mtimeMs).toString(36)}-${size.toString(36)}"`;
}

function matchesIfNoneMatch(header: string | null, etag: string): boolean {
  if (!header) {
    return false;
  }
  const trimmed = header.trim();
  if (trimmed === "*") {
    return true;
  }
  for (const part of trimmed.split(",")) {
    const candidate = part.trim().replace(/^W\//, "");
    if (candidate === etag) {
      return true;
    }
  }
  return false;
}

/**
 * Serve a `.3mf` file as on-the-fly `.glb` with ETag / 304 Not Modified support.
 * Returns `null` if the file cannot be converted (caller should fall back to raw `.3mf`).
 */
export function serveThreeMfAsGlb(
  req: Request,
  filePath: string,
  extraHeaders?: Record<string, string>,
): Response | null {
  const st = statSync(filePath);
  const etag = computeGlbEtag(st.mtimeMs, st.size);
  if (matchesIfNoneMatch(req.headers.get("if-none-match"), etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        "Cache-Control": "no-cache",
        Connection: "close",
        ...extraHeaders,
      },
    });
  }
  const glb = convertThreeMfFileToGlb(filePath);
  if (!glb) {
    return null;
  }
  return staticResponse(new Blob([glb]), "model/gltf-binary", {
    ETag: etag,
    ...extraHeaders,
  });
}
