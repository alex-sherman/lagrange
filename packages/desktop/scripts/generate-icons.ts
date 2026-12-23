import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";

// Single source of truth for all Lagrange brand icons (SVG, PNG, ICO, Android, iOS).
// Desktop/browser icons are containerless (transparent, no border).
// Mobile icons use a full-bleed Tactile Obsidian vertical gradient (no border; OS adds its own mask/rim).

type RGB = [number, number, number];
type RGBA = [number, number, number, number];

const HEX_TILE_TOP = "#22211e";
const HEX_TILE_BOTTOM = "#131311";
const HEX_MARK_FG = "#eeece6";
const HEX_MARK_FG_LIGHT = "#181715";
const HEX_NODE_GREEN = "#56d760";
const HEX_NODE_GREEN_LIGHT = "#2ea848";

function hexToRgb(hex: string): RGB {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

const TILE_TOP = hexToRgb(HEX_TILE_TOP);
const TILE_BOTTOM = hexToRgb(HEX_TILE_BOTTOM);
const MARK_FG = hexToRgb(HEX_MARK_FG);
const NODE_GREEN = hexToRgb(HEX_NODE_GREEN);

const DEG_TO_RAD = Math.PI / 180;
const TILT_DEG = -18;
const TILT_RAD = TILT_DEG * DEG_TO_RAD;
// Inverse rotation (+18 deg) maps canvas point into unrotated 64x64 mark space
const COS_INV = Math.cos(-TILT_RAD);
const SIN_INV = Math.sin(-TILT_RAD);

// Unrotated 64x64 Lagrange Point geometry (shared by SVG logo & SDF rasterizer)
const CX = 32;
const CY = 32;
const ORBIT_R = 21;
const ACTIVE_ARC_DEG = 120;
const ACTIVE_ARC_RAD = ACTIVE_ARC_DEG * DEG_TO_RAD;
const L4_X = CX;
const L4_Y = CY - ORBIT_R;
const SEC_X = CX + ORBIT_R * Math.sin(ACTIVE_ARC_RAD);
const SEC_Y = CY - ORBIT_R * Math.cos(ACTIVE_ARC_RAD);

const RING_STROKE = 3.0;
const RING_OPACITY = 0.24;
const ARC_STROKE = 4.4;
const PRIMARY_R = 8.0;
const SEC_R = 4.2;
const L4_R = 5.0;
const L4_GLOW_R = 11.5;
const L4_CUTOUT_R = 8.0;
const SEC_CUTOUT_R = 7.0;
const DESKTOP_MARK_SCALE = 9.6;

// Optical-16px browser favicon proportions (larger orbit + bolder strokes for 16x16 legibility)
const FAV_ORBIT_R = 25;
const FAV_L4_Y = CY - FAV_ORBIT_R;
const FAV_SEC_X = CX + FAV_ORBIT_R * Math.sin(ACTIVE_ARC_RAD);
const FAV_SEC_Y = CY - FAV_ORBIT_R * Math.cos(ACTIVE_ARC_RAD);

function fmt(n: number): string {
  return Number(n.toFixed(4)).toString();
}

function buildLogoSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="512" height="512" fill="none">
  <defs>
    <!-- Negative-space cutout mask around orbiting nodes -->
    <mask id="orbit-cutout">
      <rect width="64" height="64" fill="#ffffff" />
      <circle cx="${L4_X}" cy="${L4_Y}" r="${L4_CUTOUT_R}" fill="#000000" />
      <circle cx="${fmt(SEC_X)}" cy="${fmt(SEC_Y)}" r="${SEC_CUTOUT_R}" fill="#000000" />
    </mask>

    <!-- Whisper luminous halo behind the L4 equilibrium node -->
    <radialGradient id="l4-glow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="${HEX_NODE_GREEN}" stop-opacity="0.38" />
      <stop offset="55%" stop-color="${HEX_NODE_GREEN}" stop-opacity="0.12" />
      <stop offset="100%" stop-color="${HEX_NODE_GREEN}" stop-opacity="0" />
    </radialGradient>
  </defs>

  <!-- Bold Dynamic Lagrange Point mark (${TILT_DEG} deg orbital tilt, containerless) -->
  <g transform="translate(256 256) scale(${DESKTOP_MARK_SCALE}) translate(-32 -32) rotate(${TILT_DEG} 32 32)">
    <g mask="url(#orbit-cutout)">
      <circle cx="${CX}" cy="${CY}" r="${ORBIT_R}" stroke="${HEX_MARK_FG}" stroke-width="${RING_STROKE}" opacity="${RING_OPACITY}" />
      <path d="M${L4_X} ${L4_Y} A${ORBIT_R} ${ORBIT_R} 0 0 1 ${fmt(SEC_X)} ${fmt(SEC_Y)}" stroke="${HEX_MARK_FG}" stroke-width="${ARC_STROKE}" stroke-linecap="round" />
    </g>
    <circle cx="${CX}" cy="${CY}" r="${PRIMARY_R}" fill="${HEX_MARK_FG}" />
    <circle cx="${fmt(SEC_X)}" cy="${fmt(SEC_Y)}" r="${SEC_R}" fill="${HEX_MARK_FG}" />
    <circle cx="${L4_X}" cy="${L4_Y}" r="${L4_GLOW_R}" fill="url(#l4-glow)" />
    <circle cx="${L4_X}" cy="${L4_Y}" r="${L4_R}" fill="${HEX_NODE_GREEN}" />
  </g>
</svg>
`;
}

function buildFaviconSvg(): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" fill="none">
  <style>
    .fg-fill { fill: ${HEX_MARK_FG}; }
    .fg-stroke { stroke: ${HEX_MARK_FG}; }
    .ring-ghost { stroke: ${HEX_MARK_FG}; opacity: 0.28; }
    .node { fill: ${HEX_NODE_GREEN}; }
    @media (prefers-color-scheme: light) {
      .fg-fill { fill: ${HEX_MARK_FG_LIGHT}; }
      .fg-stroke { stroke: ${HEX_MARK_FG_LIGHT}; }
      .ring-ghost { stroke: ${HEX_MARK_FG_LIGHT}; opacity: 0.24; }
      .node { fill: ${HEX_NODE_GREEN_LIGHT}; }
    }
  </style>
  <defs>
    <mask id="orbit-cutout">
      <rect width="64" height="64" fill="#ffffff" />
      <g transform="rotate(${TILT_DEG} 32 32)">
        <circle cx="${CX}" cy="${FAV_L4_Y}" r="9.4" fill="#000000" />
        <circle cx="${fmt(FAV_SEC_X)}" cy="${fmt(FAV_SEC_Y)}" r="8.2" fill="#000000" />
      </g>
    </mask>
  </defs>
  <g transform="rotate(${TILT_DEG} 32 32)">
    <g mask="url(#orbit-cutout)">
      <circle cx="${CX}" cy="${CY}" r="${FAV_ORBIT_R}" class="ring-ghost" stroke-width="4.0" />
      <path d="M${CX} ${FAV_L4_Y} A${FAV_ORBIT_R} ${FAV_ORBIT_R} 0 0 1 ${fmt(FAV_SEC_X)} ${fmt(FAV_SEC_Y)}" class="fg-stroke" stroke-width="5.6" stroke-linecap="round" />
    </g>
    <circle cx="${CX}" cy="${CY}" r="9.6" class="fg-fill" />
    <circle cx="${fmt(FAV_SEC_X)}" cy="${fmt(FAV_SEC_Y)}" r="5.2" class="fg-fill" />
    <circle cx="${CX}" cy="${FAV_L4_Y}" r="6.2" class="node" />
  </g>
</svg>
`;
}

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

function blendOver(dst: RGBA, sr: number, sg: number, sb: number, sa: number): RGBA {
  if (sa <= 0) {
    return dst;
  }
  const da = dst[3];
  const outA = sa + da * (1 - sa);
  if (outA <= 1e-6) {
    return [0, 0, 0, 0];
  }
  return [
    (sr * sa + dst[0] * da * (1 - sa)) / outA,
    (sg * sa + dst[1] * da * (1 - sa)) / outA,
    (sb * sa + dst[2] * da * (1 - sa)) / outA,
    outA,
  ];
}

function sampleObsidianGradient(y512: number): RGBA {
  const base = lerpRgb(TILE_TOP, TILE_BOTTOM, y512 / 512);
  return [base[0], base[1], base[2], 1];
}

function sampleMark(x512: number, y512: number, markScale: number): RGBA {
  const dx0 = (x512 - 256) / markScale;
  const dy0 = (y512 - 256) / markScale;
  const mx = CX + dx0 * COS_INV - dy0 * SIN_INV;
  const my = CY + dx0 * SIN_INV + dy0 * COS_INV;

  const rx = mx - CX;
  const ry = my - CY;
  const rDist = Math.hypot(rx, ry);

  const dL4 = Math.hypot(mx - L4_X, my - L4_Y);
  const dSec = Math.hypot(mx - SEC_X, my - SEC_Y);

  let out: RGBA = [0, 0, 0, 0];

  const outsideCutout = dL4 > L4_CUTOUT_R && dSec > SEC_CUTOUT_R;
  if (outsideCutout) {
    if (Math.abs(rDist - ORBIT_R) <= RING_STROKE / 2) {
      out = blendOver(out, MARK_FG[0], MARK_FG[1], MARK_FG[2], RING_OPACITY);
    }

    let cwAngle = Math.atan2(rx, -ry);
    if (cwAngle < 0) {
      cwAngle += Math.PI * 2;
    }
    const halfArc = ARC_STROKE / 2;
    if ((cwAngle <= ACTIVE_ARC_RAD && Math.abs(rDist - ORBIT_R) <= halfArc) || dL4 <= halfArc || dSec <= halfArc) {
      out = [MARK_FG[0], MARK_FG[1], MARK_FG[2], 1];
    }
  }

  if (rDist <= PRIMARY_R) {
    out = [MARK_FG[0], MARK_FG[1], MARK_FG[2], 1];
  }

  if (dSec <= SEC_R) {
    out = [MARK_FG[0], MARK_FG[1], MARK_FG[2], 1];
  }

  if (dL4 <= L4_GLOW_R) {
    const t = dL4 / L4_GLOW_R;
    const edgeMargin = Math.min(x512, 512 - x512, y512, 512 - y512);
    const edgeFade = clamp01(edgeMargin / 24);
    const glowAlpha =
      (t <= 0.55
        ? 0.38 - (0.26 * t) / 0.55
        : 0.12 * (1 - (t - 0.55) / 0.45)) * edgeFade;
    out = blendOver(out, NODE_GREEN[0], NODE_GREEN[1], NODE_GREEN[2], clamp01(glowAlpha));
  }

  if (dL4 <= L4_R) {
    out = [NODE_GREEN[0], NODE_GREEN[1], NODE_GREEN[2], 1];
  }

  return out;
}

interface RenderOptions {
  ssaa?: number;
  markScale?: number;
  obsidianBackground?: boolean;
  roundMask?: boolean;
}

function renderRgba(size: number, opts: RenderOptions = {}): Uint8Array {
  const ssaa = opts.ssaa ?? 4;
  const markScale = opts.markScale ?? DESKTOP_MARK_SCALE;
  const obsidianBackground = opts.obsidianBackground ?? false;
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
            if (rx * rx + ry * ry > rLimit) {
              continue;
            }
          }

          let c: RGBA = obsidianBackground ? sampleObsidianGradient(y512) : [0, 0, 0, 0];
          const mark = sampleMark(x512, y512, markScale);
          c = blendOver(c, mark[0], mark[1], mark[2], mark[3]);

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
    raw[rowStart] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), rowStart + 1);
  }
  const compressed = deflateSync(raw, { level: 9 });

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8;
  ihdr[9] = 6;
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

  view.setUint16(0, 0, true);
  view.setUint16(2, 1, true);
  view.setUint16(4, frames.length, true);

  let dataOffset = headerSize;
  frames.forEach((frame, idx) => {
    const entryOffset = 6 + idx * 16;
    out[entryOffset] = frame.size >= 256 ? 0 : frame.size;
    out[entryOffset + 1] = frame.size >= 256 ? 0 : frame.size;
    out[entryOffset + 2] = 0;
    out[entryOffset + 3] = 0;
    view.setUint16(entryOffset + 4, 1, true);
    view.setUint16(entryOffset + 6, 32, true);
    view.setUint32(entryOffset + 8, frame.png.length, true);
    view.setUint32(entryOffset + 12, dataOffset, true);
    out.set(frame.png, dataOffset);
    dataOffset += frame.png.length;
  });

  return out;
}

const ANDROID_DENSITIES: Array<{ dir: string; launcher: number; foreground: number }> = [
  { dir: "mipmap-mdpi", launcher: 48, foreground: 108 },
  { dir: "mipmap-hdpi", launcher: 72, foreground: 162 },
  { dir: "mipmap-xhdpi", launcher: 96, foreground: 216 },
  { dir: "mipmap-xxhdpi", launcher: 144, foreground: 324 },
  { dir: "mipmap-xxxhdpi", launcher: 192, foreground: 432 },
];

export function ensureIcons(options: { force?: boolean } = {}): boolean {
  const repoRoot = path.resolve(import.meta.dir, "../../..");
  const assetsDir = path.join(repoRoot, "assets");
  const androidResDir = path.join(repoRoot, "packages/mobile/android/app/src/main/res");
  const iosIconDir = path.join(repoRoot, "packages/mobile/ios/App/App/Assets.xcassets/AppIcon.appiconset");
  const iosIconPath = path.join(iosIconDir, "AppIcon-512@2x.png");

  const expectedOutputs = [
    path.join(assetsDir, "lagrange-logo.svg"),
    path.join(assetsDir, "lagrange-favicon.svg"),
    path.join(assetsDir, "lagrange-icon.png"),
    path.join(assetsDir, "lagrange-icon.ico"),
  ];
  if (existsSync(androidResDir)) {
    for (const { dir } of ANDROID_DENSITIES) {
      expectedOutputs.push(
        path.join(androidResDir, dir, "ic_launcher.png"),
        path.join(androidResDir, dir, "ic_launcher_round.png"),
        path.join(androidResDir, dir, "ic_launcher_foreground.png"),
      );
    }
  }
  if (existsSync(iosIconDir)) {
    expectedOutputs.push(iosIconPath);
  }

  if (!options.force) {
    const srcMtime = statSync(import.meta.filename).mtimeMs;
    const upToDate = expectedOutputs.every((p) => existsSync(p) && statSync(p).mtimeMs >= srcMtime);
    if (upToDate) {
      return false;
    }
  }

  mkdirSync(assetsDir, { recursive: true });
  writeFileSync(path.join(assetsDir, "lagrange-logo.svg"), buildLogoSvg());
  writeFileSync(path.join(assetsDir, "lagrange-favicon.svg"), buildFaviconSvg());

  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const frames = sizes.map((size) => ({
    size,
    png: encodePng(size, size, renderRgba(size, { ssaa: size <= 48 ? 6 : 4, markScale: DESKTOP_MARK_SCALE, obsidianBackground: false })),
  }));

  const png256 = frames[frames.length - 1]!.png;
  const ico = encodeIco(frames);

  writeFileSync(path.join(assetsDir, "lagrange-icon.png"), png256);
  writeFileSync(path.join(assetsDir, "lagrange-icon.ico"), ico);

  if (existsSync(androidResDir)) {
    for (const { dir, launcher, foreground } of ANDROID_DENSITIES) {
      const outDir = path.join(androidResDir, dir);
      mkdirSync(outDir, { recursive: true });
      const ssaa = launcher <= 96 ? 4 : 3;
      writeFileSync(
        path.join(outDir, "ic_launcher.png"),
        encodePng(launcher, launcher, renderRgba(launcher, { ssaa, markScale: 6.0, obsidianBackground: true })),
      );
      writeFileSync(
        path.join(outDir, "ic_launcher_round.png"),
        encodePng(launcher, launcher, renderRgba(launcher, { ssaa, markScale: 5.7, obsidianBackground: true, roundMask: true })),
      );
      writeFileSync(
        path.join(outDir, "ic_launcher_foreground.png"),
        encodePng(foreground, foreground, renderRgba(foreground, { ssaa: foreground <= 216 ? 3 : 2, markScale: 4.3, obsidianBackground: false })),
      );
    }
  }

  if (existsSync(iosIconDir)) {
    writeFileSync(
      iosIconPath,
      encodePng(1024, 1024, renderRgba(1024, { ssaa: 2, markScale: 6.2, obsidianBackground: true })),
    );
  }

  console.log(`Generated Lagrange brand assets (${expectedOutputs.length} files).`);
  return true;
}

if (import.meta.main) {
  ensureIcons({ force: true });
}
