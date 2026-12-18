import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";

// Pure-TypeScript 4x supersampled rasterizer for assets/lagrange-logo.svg
// Produces crisp anti-aliased PNG (256x256) and multi-size Windows ICO (16..256).

const WHITE: [number, number, number] = [0xf1, 0xf3, 0xf5];
const GREEN: [number, number, number] = [0x0c, 0xce, 0x61];

const COS45 = Math.SQRT1_2;
const SIN45 = Math.SQRT1_2;

// Tight framing (~90% of bounds) so taskbar/Start Menu/favicon icons stay bold & legible
const ICON_SCALE = 1.72;

function sampleLogo(x512: number, y512: number): [number, number, number, number] {
  const x = (x512 - 256) / ICON_SCALE + 256;
  const y = (y512 - 256) / ICON_SCALE + 256;

  // Central green equilibrium dot: cx=256, cy=256, r=22
  const dx = x - 256;
  const dy = y - 256;
  if (dx * dx + dy * dy <= 22 * 22) {
    return [GREEN[0], GREEN[1], GREEN[2], 255];
  }

  // Rotated ellipse coordinates for rotate(-45) around (256, 256)
  const u = dx * COS45 - dy * SIN45;
  const v = dx * SIN45 + dy * COS45;

  const rx = 166;
  const ry = 76;
  const halfStroke = 6.2;
  const f = (u * u) / (rx * rx) + (v * v) / (ry * ry) - 1;
  const gx = (2 * u) / (rx * rx);
  const gy = (2 * v) / (ry * ry);
  const gradLen = Math.hypot(gx, gy);
  const onEllipse = gradLen > 1e-6 && Math.abs(f) / gradLen <= halfStroke;

  // Front half of ellipse (v >= 0) passes IN FRONT OF the L foot
  if (onEllipse && v >= 0) {
    return [GREEN[0], GREEN[1], GREEN[2], 255];
  }

  // Geometric L monogram: M172 172 H210 V304 H340 V340 H172 Z
  const inL =
    (x >= 172 && x <= 210 && y >= 172 && y <= 340) ||
    (x >= 172 && x <= 340 && y >= 304 && y <= 340);
  if (inL) {
    return [WHITE[0], WHITE[1], WHITE[2], 255];
  }

  // Back half of ellipse (v < 0) passes BEHIND the L stem
  if (onEllipse) {
    return [GREEN[0], GREEN[1], GREEN[2], 255];
  }

  return [0, 0, 0, 0];
}

function renderRgba(size: number, ssaa = 4): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const totalSamples = ssaa * ssaa;
  const scale = 512 / size;

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;
      for (let sy = 0; sy < ssaa; sy++) {
        const y512 = (py + (sy + 0.5) / ssaa) * scale;
        for (let sx = 0; sx < ssaa; sx++) {
          const x512 = (px + (sx + 0.5) / ssaa) * scale;
          const c = sampleLogo(x512, y512);
          if (c[3] > 0) {
            rSum += c[0];
            gSum += c[1];
            bSum += c[2];
            aSum += 1;
          }
        }
      }
      const idx = (py * size + px) * 4;
      if (aSum > 0) {
        out[idx] = Math.round(rSum / aSum);
        out[idx + 1] = Math.round(gSum / aSum);
        out[idx + 2] = Math.round(bSum / aSum);
        out[idx + 3] = Math.round((aSum / totalSamples) * 255);
      }
    }
  }
  return out;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0; // filter: None
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), rowStart + 1);
  }
  const compressed = deflateSync(raw, { level: 9 });

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const chunks = [sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", compressed), pngChunk("IEND", new Uint8Array(0))];
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const png = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    png.set(c, offset);
    offset += c.length;
  }
  return png;
}

function encodeIco(frames: Array<{ size: number; png: Uint8Array }>): Uint8Array {
  const headerSize = 6 + frames.length * 16;
  const totalSize = headerSize + frames.reduce((sum, f) => sum + f.png.length, 0);
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  view.setUint16(0, 0, true); // reserved
  view.setUint16(2, 1, true); // type = 1 (ICO)
  view.setUint16(4, frames.length, true);

  let dataOffset = headerSize;
  frames.forEach((frame, idx) => {
    const entryOffset = 6 + idx * 16;
    out[entryOffset] = frame.size >= 256 ? 0 : frame.size;
    out[entryOffset + 1] = frame.size >= 256 ? 0 : frame.size;
    out[entryOffset + 2] = 0;
    out[entryOffset + 3] = 0;
    view.setUint16(entryOffset + 4, 1, true); // color planes
    view.setUint16(entryOffset + 6, 32, true); // bpp
    view.setUint32(entryOffset + 8, frame.png.length, true);
    view.setUint32(entryOffset + 12, dataOffset, true);
    out.set(frame.png, dataOffset);
    dataOffset += frame.png.length;
  });

  return out;
}

const repoRoot = path.resolve(import.meta.dir, "../../..");
const assetsDir = path.join(repoRoot, "assets");
mkdirSync(assetsDir, { recursive: true });

const sizes = [16, 24, 32, 48, 64, 128, 256];
const frames = sizes.map((size) => ({
  size,
  png: encodePng(size, size, renderRgba(size, size <= 48 ? 6 : 4)),
}));

const png256 = frames[frames.length - 1]!.png;
const ico = encodeIco(frames);

writeFileSync(path.join(assetsDir, "lagrange-icon.png"), png256);
writeFileSync(path.join(assetsDir, "lagrange-icon.ico"), ico);
console.log(`Generated assets/lagrange-icon.png (${png256.length} bytes) and assets/lagrange-icon.ico (${ico.length} bytes).`);
