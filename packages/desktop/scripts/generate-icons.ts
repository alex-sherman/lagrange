import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";

// Pure-TypeScript supersampled rasterizer for assets/lagrange-logo.svg (Depth & Weave)
// Produces crisp anti-aliased desktop PNG/ICO and mobile launcher icons.

type RGB = [number, number, number];
type RGBA = [number, number, number, number];

const COS45 = Math.SQRT1_2;
const SIN45 = Math.SQRT1_2;

// Tight framing (~90% of bounds) so taskbar/Start Menu/favicon icons stay bold & legible
const ICON_SCALE = 1.72;

const BG_DARK: RGB = [0x11, 0x12, 0x12];

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function lerpRgb(a: RGB, b: RGB, t: number): RGB {
  const k = clamp01(t);
  return [
    a[0] + (b[0] - a[0]) * k,
    a[1] + (b[1] - a[1]) * k,
    a[2] + (b[2] - a[2]) * k,
  ];
}

function sampleStops(stops: Array<[number, RGB]>, t: number): RGB {
  const k = clamp01(t);
  for (let i = 0; i < stops.length - 1; i++) {
    const [t0, c0] = stops[i]!;
    const [t1, c1] = stops[i + 1]!;
    if (k <= t1) {
      return lerpRgb(c0, c1, (k - t0) / (t1 - t0));
    }
  }
  return stops[stops.length - 1]![1];
}

function blendOver(dst: RGBA, sr: number, sg: number, sb: number, sa: number): RGBA {
  if (sa <= 0) return dst;
  const da = dst[3];
  const outA = sa + da * (1 - sa);
  if (outA <= 1e-6) return [0, 0, 0, 0];
  return [
    (sr * sa + dst[0] * da * (1 - sa)) / outA,
    (sg * sa + dst[1] * da * (1 - sa)) / outA,
    (sb * sa + dst[2] * da * (1 - sa)) / outA,
    outA,
  ];
}

function rectDist(px: number, py: number, x0: number, y0: number, x1: number, y1: number): number {
  const dx = Math.max(x0 - px, 0, px - x1);
  const dy = Math.max(y0 - py, 0, py - y1);
  return Math.hypot(dx, dy);
}

function lDist(px: number, py: number): number {
  const dStem = rectDist(px, py, 172, 172, 210, 340);
  const dFoot = rectDist(px, py, 172, 304, 340, 340);
  return Math.min(dStem, dFoot);
}

function ellipseDist(u: number, v: number, rx: number, ry: number): number {
  const f = (u * u) / (rx * rx) + (v * v) / (ry * ry) - 1;
  const gx = (2 * u) / (rx * rx);
  const gy = (2 * v) / (ry * ry);
  const gradLen = Math.hypot(gx, gy);
  return gradLen > 1e-6 ? Math.abs(f) / gradLen : 1e6;
}

const L_STOPS: Array<[number, RGB]> = [
  [0, [0xff, 0xff, 0xff]],
  [0.55, [0xea, 0xed, 0xf1]],
  [1, [0xc9, 0xd1, 0xd9]],
];

const BACK_RING_STOPS: Array<[number, RGB]> = [
  [0, [0x08, 0x73, 0x36]],
  [0.65, [0x0b, 0x99, 0x48]],
  [1, [0x0d, 0xb8, 0x57]],
];

const FRONT_RING_STOPS: Array<[number, RGB]> = [
  [0, [0x0d, 0xb8, 0x57]],
  [0.55, [0x19, 0xdb, 0x6c]],
  [1, [0x48, 0xf5, 0x94]],
];

const ORB_STOPS: Array<[number, RGB]> = [
  [0, [0x9e, 0xff, 0xc8]],
  [0.38, [0x14, 0xd9, 0x6a]],
  [0.82, [0x09, 0x9c, 0x49]],
  [1, [0x06, 0x6e, 0x33]],
];

function sampleLogo(x512: number, y512: number, logoScale = ICON_SCALE): RGBA {
  const x = (x512 - 256) / logoScale + 256;
  const y = (y512 - 256) / logoScale + 256;

  const dx = x - 256;
  const dy = y - 256;

  // Rotated ellipse coordinates for rotate(-45) around (256, 256)
  const u = dx * COS45 - dy * SIN45;
  const v = dx * SIN45 + dy * COS45;

  const rx = 166;
  const ry = 76;
  const halfStroke = 6.0;
  const dEll = ellipseDist(u, v, rx, ry);
  const onEllipse = dEll <= halfStroke;

  let out: RGBA = [0, 0, 0, 0];

  // 1. Back half of orbital ring (v < 0)
  if (onEllipse && v < 0) {
    const base = sampleStops(BACK_RING_STOPS, (v + ry) / ry);
    // Cast shadow from L monogram shifted by (3, 4)
    const dShadow = lDist(x - 3, y - 4);
    const sh = 0.55 * Math.exp(-(dShadow * dShadow) / (2 * 5 * 5));
    const k = 1 - sh;
    out = [base[0] * k, base[1] * k, base[2] * k, 1];
  }

  // 2. Geometric L monogram: M172 172 H210 V304 H340 V340 H172 Z
  const inL =
    (x >= 172 && x <= 210 && y >= 172 && y <= 340) ||
    (x >= 172 && x <= 340 && y >= 304 && y <= 340);
  if (inL) {
    const tL = ((x - 172) + (y - 172)) / (2 * 168);
    let col = sampleStops(L_STOPS, tL);

    // Subtle top-left rim highlight
    const onRim =
      (x <= 173.8 && y >= 172 && y <= 340) ||
      (y <= 173.8 && x >= 172 && x <= 210) ||
      (x >= 210 && x <= 340 && y >= 304 && y <= 305.8);
    if (onRim) {
      col = lerpRgb(col, [255, 255, 255], 0.65);
    }

    // Cast shadow of front orbital ring onto L foot (ring shifted +5 in y)
    const dxs = x - 256;
    const dys = y - 261;
    const us = dxs * COS45 - dys * SIN45;
    const vs = dxs * SIN45 + dys * COS45;
    if (vs >= -8) {
      const dEllSh = Math.max(0, ellipseDist(us, vs, rx, ry) - 7);
      const fade = clamp01((vs + 8) / 10);
      const sh = 0.38 * fade * Math.exp(-(dEllSh * dEllSh) / (2 * 5 * 5));
      const k = 1 - sh;
      col = [col[0] * k, col[1] * k, col[2] * k];
    }

    out = [col[0], col[1], col[2], 1];
  }

  // 3. Front half of orbital ring (v >= 0)
  if (onEllipse && v >= 0) {
    let col = sampleStops(FRONT_RING_STOPS, v / ry);
    // Tapered inner specular highlight along shifted ellipse (v + 1.5)
    if (v > 6) {
      const dHi = ellipseDist(u, v + 1.5, rx, ry);
      if (dHi <= 1.4) {
        const hiAlpha = 0.68 * clamp01((v - 6) / (ry - 6));
        col = lerpRgb(col, [0xd4, 0xff, 0xe7], hiAlpha);
      }
    }
    out = [col[0], col[1], col[2], 1];
  }

  // 4. Soft drop shadow beneath equilibrium sphere
  const orbShDist = Math.hypot(x - 256, y - 259);
  if (orbShDist < 36) {
    const edge = Math.max(0, orbShDist - 20);
    const shA = 0.38 * Math.exp(-(edge * edge) / (2 * 4 * 4));
    out = blendOver(out, 0, 0, 0, shA);
  }

  // 5. Central Lagrange equilibrium sphere (cx=256, cy=256, r=22)
  if (dx * dx + dy * dy <= 22 * 22) {
    const hx = 256 - 22 * 0.24;
    const hy = 256 - 22 * 0.36;
    const tOrb = Math.hypot(x - hx, y - hy) / (44 * 0.68);
    const col = sampleStops(ORB_STOPS, tOrb);
    out = [col[0], col[1], col[2], 1];
  }

  return out;
}

interface RenderOptions {
  ssaa?: number;
  logoScale?: number;
  background?: RGB | null;
  roundMask?: boolean;
}

function renderRgba(size: number, opts: RenderOptions = {}): Uint8Array {
  const ssaa = opts.ssaa ?? 4;
  const logoScale = opts.logoScale ?? ICON_SCALE;
  const bg = opts.background ?? null;
  const roundMask = opts.roundMask ?? false;

  const out = new Uint8Array(size * size * 4);
  const totalSamples = ssaa * ssaa;
  const scale = 512 / size;
  const rLimit = 256 * 256;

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
          if (roundMask) {
            const rx = x512 - 256;
            const ry = y512 - 256;
            if (rx * rx + ry * ry > rLimit) continue;
          }

          let c = sampleLogo(x512, y512, logoScale);
          if (bg) {
            c = [
              c[0] * c[3] + bg[0] * (1 - c[3]),
              c[1] * c[3] + bg[1] * (1 - c[3]),
              c[2] * c[3] + bg[2] * (1 - c[3]),
              1,
            ];
          }
          if (c[3] > 0) {
            rSum += c[0] * c[3];
            gSum += c[1] * c[3];
            bSum += c[2] * c[3];
            aSum += c[3];
          }
        }
      }

      const idx = (py * size + px) * 4;
      if (aSum > 0) {
        out[idx] = Math.min(255, Math.round(rSum / aSum));
        out[idx + 1] = Math.min(255, Math.round(gSum / aSum));
        out[idx + 2] = Math.min(255, Math.round(bSum / aSum));
        out[idx + 3] = Math.min(255, Math.round((aSum / totalSamples) * 255));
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
  png: encodePng(size, size, renderRgba(size, { ssaa: size <= 48 ? 6 : 4 })),
}));

const png256 = frames[frames.length - 1]!.png;
const ico = encodeIco(frames);

writeFileSync(path.join(assetsDir, "lagrange-icon.png"), png256);
writeFileSync(path.join(assetsDir, "lagrange-icon.ico"), ico);
console.log(`Generated assets/lagrange-icon.png (${png256.length} bytes) and assets/lagrange-icon.ico (${ico.length} bytes).`);

// Update Android adaptive & legacy launcher icons if present
const androidResDir = path.join(repoRoot, "packages/mobile/android/app/src/main/res");
if (existsSync(androidResDir)) {
  const androidDensities: Array<{ dir: string; launcher: number; foreground: number }> = [
    { dir: "mipmap-mdpi", launcher: 48, foreground: 108 },
    { dir: "mipmap-hdpi", launcher: 72, foreground: 162 },
    { dir: "mipmap-xhdpi", launcher: 96, foreground: 216 },
    { dir: "mipmap-xxhdpi", launcher: 144, foreground: 324 },
    { dir: "mipmap-xxxhdpi", launcher: 192, foreground: 432 },
  ];
  for (const { dir, launcher, foreground } of androidDensities) {
    const outDir = path.join(androidResDir, dir);
    if (!existsSync(outDir)) continue;
    const ssaa = launcher <= 96 ? 4 : 3;
    writeFileSync(
      path.join(outDir, "ic_launcher.png"),
      encodePng(launcher, launcher, renderRgba(launcher, { ssaa, logoScale: 1.54, background: BG_DARK })),
    );
    writeFileSync(
      path.join(outDir, "ic_launcher_round.png"),
      encodePng(launcher, launcher, renderRgba(launcher, { ssaa, logoScale: 1.48, background: BG_DARK, roundMask: true })),
    );
    writeFileSync(
      path.join(outDir, "ic_launcher_foreground.png"),
      encodePng(foreground, foreground, renderRgba(foreground, { ssaa: foreground <= 216 ? 3 : 2, logoScale: 1.12 })),
    );
  }
  console.log("Updated Android launcher mipmap icons.");
}

// Update iOS AppIcon if present
const iosIconPath = path.join(repoRoot, "packages/mobile/ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png");
if (existsSync(iosIconPath)) {
  writeFileSync(
    iosIconPath,
    encodePng(1024, 1024, renderRgba(1024, { ssaa: 2, logoScale: 1.56, background: BG_DARK })),
  );
  console.log("Updated iOS AppIcon-512@2x.png.");
}
