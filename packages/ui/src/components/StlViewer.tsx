import { useEffect, useRef, useState } from "react";
import { errorMessage } from "@lagrange/shared";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { unzipSync } from "three/examples/jsm/libs/fflate.module.js";
import { ThreeMFLoader } from "three/examples/jsm/loaders/3MFLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";

interface StlViewerProps {
  src: string;
  label?: string;
}

function displayLabel(label: string | undefined, src: string): string {
  const raw = (label || src).trim().replace(/^file:\/\//i, "").replace(/\\/g, "/");
  const withoutQuery = raw.split(/[?#]/)[0] ?? raw;
  const parts = withoutQuery.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? raw;
}

interface StlPalette {
  mesh: number;
  specular: number;
  shininess: number;
  gridMajor: number;
  gridMinor: number;
  gridMajorAlpha: number;
  gridMinorAlpha: number;
  hemiSky: number;
  hemiGround: number;
  hemiIntensity: number;
  keyColor: number;
  keyIntensity: number;
  rimColor: number;
  rimIntensity: number;
  shadowOpacity: number;
}

const LIGHT_PALETTE: StlPalette = {
  mesh: 0xc6c3bc,
  specular: 0x2e2e2e,
  shininess: 32,
  gridMajor: 0x1c1a16,
  gridMinor: 0x1c1a16,
  gridMajorAlpha: 0.16,
  gridMinorAlpha: 0.07,
  hemiSky: 0xffffff,
  hemiGround: 0xd8d3c9,
  hemiIntensity: 0.95,
  keyColor: 0xfffaf2,
  keyIntensity: 1.05,
  rimColor: 0xdfe4ea,
  rimIntensity: 0.55,
  shadowOpacity: 0.24,
};

const DARK_PALETTE: StlPalette = {
  mesh: 0x9c9a94,
  specular: 0x3a3a3a,
  shininess: 38,
  gridMajor: 0xebe4d8,
  gridMinor: 0xebe4d8,
  gridMajorAlpha: 0.16,
  gridMinorAlpha: 0.065,
  hemiSky: 0xf5f2ec,
  hemiGround: 0x1e1d1b,
  hemiIntensity: 0.78,
  keyColor: 0xfff6ea,
  keyIntensity: 1.25,
  rimColor: 0xd8dde4,
  rimIntensity: 0.85,
  shadowOpacity: 0.52,
};

function readStlThemePalette(): StlPalette {
  const isLight = getComputedStyle(document.documentElement).colorScheme === "light";
  return isLight ? LIGHT_PALETTE : DARK_PALETTE;
}

function resolveModelFetchUrl(src: string): string {
  if (!/\.3mf(?:$|[?&#])/i.test(src) || /[?&]format=/i.test(src)) {
    return src;
  }
  if (/\/(?:artifacts\/file|s\/[^/]+\/asset)\?/i.test(src)) {
    return `${src}&format=glb`;
  }
  return src;
}

function isGlb(src: string, contentType: string | null, buffer: ArrayBuffer): boolean {
  if (contentType && /model\/gltf-binary/i.test(contentType)) {
    return true;
  }
  if (/\.glb(?:$|[?&#])/i.test(src)) {
    return true;
  }
  if (buffer.byteLength >= 4) {
    const bytes = new Uint8Array(buffer, 0, 4);
    if (bytes[0] === 0x67 && bytes[1] === 0x6c && bytes[2] === 0x54 && bytes[3] === 0x46) {
      return true;
    }
  }
  return false;
}

function isThreeMf(src: string, contentType: string | null, buffer: ArrayBuffer): boolean {
  if (contentType && /model\/3mf/i.test(contentType)) {
    return true;
  }
  if (/\.3mf(?:$|[?&#])/i.test(src)) {
    return true;
  }
  if (buffer.byteLength >= 4) {
    const bytes = new Uint8Array(buffer, 0, 4);
    if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
      return true;
    }
  }
  return false;
}

function prepareGlbMaterials(
  root: THREE.Object3D,
  palette: StlPalette,
  themeMaterials: THREE.MeshPhongMaterial[],
): void {
  const converted = new Map<THREE.Material, THREE.Material>();

  const convertMaterial = (mat: THREE.Material): THREE.Material => {
    const existing = converted.get(mat);
    if (existing) {
      return existing;
    }
    if (mat instanceof THREE.MeshStandardMaterial) {
      const isDefault = Boolean(mat.userData?.lagrangeDefault);
      const phong = new THREE.MeshPhongMaterial({
        name: mat.name,
        color: isDefault ? palette.mesh : mat.color.clone(),
        map: mat.map,
        vertexColors: mat.vertexColors,
        transparent: mat.transparent || mat.opacity < 1,
        opacity: mat.opacity,
        flatShading: mat.flatShading,
        specular: palette.specular,
        shininess: palette.shininess,
      });
      if (isDefault) {
        themeMaterials.push(phong);
      }
      converted.set(mat, phong);
      mat.dispose();
      return phong;
    }
    converted.set(mat, mat);
    return mat;
  };

  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) {
      return;
    }
    if (Array.isArray(obj.material)) {
      obj.material = obj.material.map(convertMaterial);
    } else if (obj.material) {
      obj.material = convertMaterial(obj.material);
    }
  });
}

function prepareThreeMfMaterials(
  root: THREE.Object3D,
  palette: StlPalette,
  themeMaterials: THREE.MeshPhongMaterial[],
): void {
  const seen = new Set<THREE.Material>();

  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) {
      return;
    }
    if (!obj.geometry.getAttribute("normal")) {
      obj.geometry.computeVertexNormals();
    }
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      if (!mat || seen.has(mat)) {
        continue;
      }
      seen.add(mat);
      if (mat instanceof THREE.MeshPhongMaterial) {
        const isDefault =
          mat.name === THREE.Loader.DEFAULT_MATERIAL_NAME && !mat.map && !mat.vertexColors;
        if (isDefault) {
          mat.color.setHex(palette.mesh);
          themeMaterials.push(mat);
        }
        mat.specular.setHex(palette.specular);
        mat.shininess = palette.shininess;
        if (mat.opacity < 1) {
          mat.transparent = true;
        }
      }
    }
  });
}

interface ExplodePart {
  object: THREE.Object3D;
  basePosition: THREE.Vector3;
  offset: THREE.Vector3;
}

const EXPLODE_SCALE = 0.85;

export function parseThreeMfExplodeMetadata(buffer: ArrayBuffer): Map<string, THREE.Vector3> {
  const result = new Map<string, THREE.Vector3>();
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(buffer));
  } catch {
    return result;
  }

  const decoder = new TextDecoder();
  for (const [entryPath, bytes] of Object.entries(files)) {
    if (!/\.model$/i.test(entryPath)) {
      continue;
    }
    const xml = decoder.decode(bytes);
    const match =
      /<metadata\b[^>]*\bname\s*=\s*["']lagrange:explode["'][^>]*>([\s\S]*?)<\/metadata>/i.exec(
        xml,
      );
    if (!match?.[1]) {
      continue;
    }
    const raw = match[1]
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&")
      .trim();
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      for (const [name, vec] of Object.entries(parsed as Record<string, unknown>)) {
        if (
          Array.isArray(vec) &&
          vec.length === 3 &&
          vec.every((n) => typeof n === "number" && Number.isFinite(n))
        ) {
          result.set(name.trim(), new THREE.Vector3(vec[0], vec[1], vec[2]));
        }
      }
    } catch {
      // Ignore malformed explode metadata and fall back to radial explosion.
    }
  }
  return result;
}

function readUserDataExplode(obj: THREE.Object3D): THREE.Vector3 | null {
  const raw = obj.userData?.explode;
  if (
    Array.isArray(raw) &&
    raw.length === 3 &&
    raw.every((n) => typeof n === "number" && Number.isFinite(n))
  ) {
    return new THREE.Vector3(raw[0], raw[1], raw[2]);
  }
  return null;
}

export function collectExplodeParts(
  group: THREE.Group,
  assemblyCenter: THREE.Vector3,
  explodeVectors?: Map<string, THREE.Vector3>,
): ExplodePart[] {
  let container: THREE.Object3D = group;
  let candidates: THREE.Object3D[] = group.children;
  while (
    candidates.length === 1 &&
    !(candidates[0] instanceof THREE.Mesh) &&
    candidates[0]!.children.length > 0
  ) {
    container = candidates[0]!;
    candidates = container.children;
  }
  if (candidates.length <= 1) {
    return [];
  }

  const parts: ExplodePart[] = [];
  const partBox = new THREE.Box3();
  const partCenter = new THREE.Vector3();
  const worldDelta = new THREE.Vector3();

  for (const obj of candidates) {
    const parent = obj.parent;
    const explicit = readUserDataExplode(obj) ?? explodeVectors?.get(obj.name.trim());
    let offset: THREE.Vector3;

    if (explicit) {
      if (parent === container || parent === group || !parent) {
        offset = explicit.clone();
      } else {
        const worldOrigin = container.localToWorld(new THREE.Vector3(0, 0, 0));
        const worldTip = container.localToWorld(explicit.clone());
        offset = parent.worldToLocal(worldTip).sub(parent.worldToLocal(worldOrigin));
      }
    } else {
      partBox.setFromObject(obj);
      if (partBox.isEmpty()) {
        continue;
      }
      partBox.getCenter(partCenter);
      worldDelta.subVectors(partCenter, assemblyCenter);

      const worldTarget = partCenter.clone().addScaledVector(worldDelta, EXPLODE_SCALE);
      const localBase = parent ? parent.worldToLocal(partCenter.clone()) : partCenter.clone();
      const localTarget = parent ? parent.worldToLocal(worldTarget) : worldTarget;
      offset = localTarget.sub(localBase);
    }

    parts.push({
      object: obj,
      basePosition: obj.position.clone(),
      offset,
    });
  }

  return parts.length > 1 ? parts : [];
}

function resolveHoveredPartName(hit: THREE.Object3D, stopAt: THREE.Object3D): string | null {
  let cur: THREE.Object3D | null = hit;
  while (cur && cur !== stopAt) {
    const name = cur.name.trim();
    if (name && !name.startsWith("__lagrange_")) {
      return name;
    }
    cur = cur.parent;
  }
  return null;
}

function disposeObject3D(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();

  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) {
      return;
    }
    geometries.add(obj.geometry);
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      if (!mat) {
        continue;
      }
      materials.add(mat);
      if ("map" in mat && mat.map instanceof THREE.Texture) {
        textures.add(mat.map);
      }
    }
  });

  for (const tex of textures) {
    tex.dispose();
  }
  for (const mat of materials) {
    mat.dispose();
  }
  for (const geo of geometries) {
    geo.dispose();
  }
}

interface FadedGrid {
  object: THREE.LineSegments;
  geometry: THREE.BufferGeometry;
  material: THREE.ShaderMaterial;
  setPalette: (palette: StlPalette) => void;
  dispose: () => void;
}

function createFadedGrid(size: number, divisions: number, palette: StlPalette): FadedGrid {
  const half = size * 0.5;
  const step = size / divisions;
  const positions: number[] = [];
  const isMajor: number[] = [];

  for (let i = 0; i <= divisions; i++) {
    const coord = -half + i * step;
    const major = i === divisions / 2 || i % 4 === 0 ? 1 : 0;
    positions.push(-half, 0, coord, half, 0, coord);
    isMajor.push(major, major);
    positions.push(coord, 0, -half, coord, 0, half);
    isMajor.push(major, major);
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("aMajor", new THREE.Float32BufferAttribute(isMajor, 1));

  const uniforms = {
    uRadius: { value: half },
    uMajorColor: { value: new THREE.Color(palette.gridMajor) },
    uMinorColor: { value: new THREE.Color(palette.gridMinor) },
    uMajorAlpha: { value: palette.gridMajorAlpha },
    uMinorAlpha: { value: palette.gridMinorAlpha },
  };

  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms,
    vertexShader: `
      attribute float aMajor;
      varying float vMajor;
      varying vec2 vXZ;
      void main() {
        vMajor = aMajor;
        vXZ = position.xz;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: `
      uniform float uRadius;
      uniform vec3 uMajorColor;
      uniform vec3 uMinorColor;
      uniform float uMajorAlpha;
      uniform float uMinorAlpha;
      varying float vMajor;
      varying vec2 vXZ;
      void main() {
        float dist = length(vXZ) / max(uRadius, 0.0001);
        float fade = 1.0 - smoothstep(0.15, 0.98, dist);
        vec3 color = mix(uMinorColor, uMajorColor, vMajor);
        float alpha = mix(uMinorAlpha, uMajorAlpha, vMajor) * fade;
        if (alpha < 0.003) discard;
        gl_FragColor = vec4(color, alpha);
      }
    `,
  });

  const object = new THREE.LineSegments(geometry, material);

  return {
    object,
    geometry,
    material,
    setPalette(next) {
      uniforms.uMajorColor.value.setHex(next.gridMajor);
      uniforms.uMinorColor.value.setHex(next.gridMinor);
      uniforms.uMajorAlpha.value = next.gridMajorAlpha;
      uniforms.uMinorAlpha.value = next.gridMinorAlpha;
    },
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}

function createContactShadow(sizeX: number, sizeZ: number, opacity: number) {
  const texSize = 128;
  const canvas = document.createElement("canvas");
  canvas.width = texSize;
  canvas.height = texSize;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const grad = ctx.createRadialGradient(
      texSize / 2,
      texSize / 2,
      texSize * 0.06,
      texSize / 2,
      texSize / 2,
      texSize * 0.5,
    );
    grad.addColorStop(0, "rgba(0, 0, 0, 1)");
    grad.addColorStop(0.5, "rgba(0, 0, 0, 0.36)");
    grad.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, texSize, texSize);
  }

  const texture = new THREE.CanvasTexture(canvas);
  const geometry = new THREE.PlaneGeometry(Math.max(sizeX, 0.01) * 1.45, Math.max(sizeZ, 0.01) * 1.45);
  geometry.rotateX(-Math.PI / 2);
  const material = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    opacity,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.y = 0.001;

  return {
    mesh,
    setOpacity(next: number) {
      material.opacity = next;
    },
    dispose() {
      geometry.dispose();
      material.dispose();
      texture.dispose();
    },
  };
}

export function StlViewer({ src, label }: StlViewerProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const applyExplodeRef = useRef<((amount: number) => void) | null>(null);

  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [canExplode, setCanExplode] = useState(false);
  const [explode, setExplode] = useState(0);
  const [hoveredPart, setHoveredPart] = useState<string | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }

    let disposed = false;
    const abort = new AbortController();
    setLoading(true);
    setErrorMsg(null);
    setCanExplode(false);
    setExplode(0);
    setHoveredPart(null);
    applyExplodeRef.current = null;

    const width = Math.max(host.clientWidth, 320);
    const height = Math.max(host.clientHeight, 260);

    let palette = readStlThemePalette();
    const scene = new THREE.Scene();

    const camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 10000);

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    } catch (err) {
      setLoading(false);
      setErrorMsg(`WebGL unavailable: ${errorMessage(err)}`);
      return;
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height, false);
    renderer.domElement.className = "stl-canvas";
    host.replaceChildren(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;

    const hemi = new THREE.HemisphereLight(palette.hemiSky, palette.hemiGround, palette.hemiIntensity);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(palette.keyColor, palette.keyIntensity);
    keyLight.position.set(1.2, 1.8, 1.4);
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(palette.rimColor, palette.rimIntensity);
    rimLight.position.set(-1.5, 0.9, -1.3);
    scene.add(rimLight);

    let rafId: number | null = null;
    let interacting = false;
    let modelRoot: THREE.Group | null = null;
    let explodeParts: ExplodePart[] = [];
    let currentExplode = 0;
    const themeMaterials: THREE.MeshPhongMaterial[] = [];
    let grid: FadedGrid | null = null;
    let contactShadow: ReturnType<typeof createContactShadow> | null = null;

    const applyThemePalette = () => {
      if (disposed) {
        return;
      }
      palette = readStlThemePalette();
      hemi.color.setHex(palette.hemiSky);
      hemi.groundColor.setHex(palette.hemiGround);
      hemi.intensity = palette.hemiIntensity;
      keyLight.color.setHex(palette.keyColor);
      keyLight.intensity = palette.keyIntensity;
      rimLight.color.setHex(palette.rimColor);
      rimLight.intensity = palette.rimIntensity;
      for (const mat of themeMaterials) {
        mat.color.setHex(palette.mesh);
        mat.specular.setHex(palette.specular);
        mat.shininess = palette.shininess;
      }
      grid?.setPalette(palette);
      contactShadow?.setOpacity(palette.shadowOpacity * (1 - currentExplode * 0.7));
    };

    const scheduleRender = () => {
      if (disposed || rafId !== null) {
        return;
      }
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (disposed) {
          return;
        }
        const needsMore = controls.update();
        renderer.render(scene, camera);
        if (interacting || needsMore) {
          scheduleRender();
        }
      });
    };

    const onControlStart = () => {
      interacting = true;
      scheduleRender();
    };
    const onControlEnd = () => {
      interacting = false;
      scheduleRender();
    };
    const onControlChange = () => {
      scheduleRender();
    };

    controls.addEventListener("start", onControlStart);
    controls.addEventListener("end", onControlEnd);
    controls.addEventListener("change", onControlChange);

    const raycaster = new THREE.Raycaster();
    const pointer = new THREE.Vector2();
    let lastHovered: string | null = null;

    const onPointerMove = (e: PointerEvent) => {
      if (disposed || interacting || !modelRoot) {
        return;
      }
      const rect = renderer.domElement.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return;
      }
      pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
      raycaster.setFromCamera(pointer, camera);
      const firstHit = raycaster.intersectObject(modelRoot, true)[0];
      const next = firstHit ? resolveHoveredPartName(firstHit.object, modelRoot) : null;
      if (next !== lastHovered) {
        lastHovered = next;
        setHoveredPart(next);
      }
    };

    const onPointerLeave = () => {
      if (lastHovered !== null) {
        lastHovered = null;
        setHoveredPart(null);
      }
    };

    renderer.domElement.addEventListener("pointermove", onPointerMove);
    renderer.domElement.addEventListener("pointerleave", onPointerLeave);

    const resizeObserver = new ResizeObserver(() => {
      if (disposed) {
        return;
      }
      const nextW = Math.max(host.clientWidth, 1);
      const nextH = Math.max(host.clientHeight, 1);
      camera.aspect = nextW / nextH;
      camera.updateProjectionMatrix();
      renderer.setSize(nextW, nextH, false);
      scheduleRender();
    });
    resizeObserver.observe(host);

    const themeObserver = new MutationObserver(() => {
      applyThemePalette();
      scheduleRender();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "style"],
    });

    void (async () => {
      try {
        const fetchUrl = resolveModelFetchUrl(src);
        const res = await fetch(fetchUrl, { signal: abort.signal });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const buffer = await res.arrayBuffer();
        if (disposed) {
          return;
        }

        const contentType = res.headers.get("content-type");
        let loadedObject: THREE.Object3D;
        let loadedGroup: THREE.Group | null = null;
        let explodeVectors: Map<string, THREE.Vector3> | undefined;
        let needsZUpRotation = true;

        if (isGlb(fetchUrl, contentType, buffer)) {
          const loader = new GLTFLoader();
          const gltf = await loader.parseAsync(buffer, "");
          if (disposed) {
            disposeObject3D(gltf.scene);
            return;
          }
          prepareGlbMaterials(gltf.scene, palette, themeMaterials);
          loadedGroup = gltf.scene;
          loadedObject = gltf.scene;
          needsZUpRotation = false;
        } else if (isThreeMf(fetchUrl, contentType, buffer)) {
          const loader = new ThreeMFLoader();
          const group = loader.parse(buffer);
          prepareThreeMfMaterials(group, palette, themeMaterials);
          explodeVectors = parseThreeMfExplodeMetadata(buffer);
          loadedGroup = group;
          loadedObject = group;
        } else {
          const loader = new STLLoader();
          const geometry = loader.parse(buffer);
          geometry.computeVertexNormals();
          const material = new THREE.MeshPhongMaterial({
            color: palette.mesh,
            specular: palette.specular,
            shininess: palette.shininess,
          });
          themeMaterials.push(material);
          loadedObject = new THREE.Mesh(geometry, material);
        }

        // Rotate CAD Z-up models onto Three.js Y-up floor, centered on X/Z with bottom at Y=0.
        if (needsZUpRotation) {
          loadedObject.rotation.x = -Math.PI / 2;
        }
        modelRoot = new THREE.Group();
        modelRoot.add(loadedObject);
        modelRoot.updateMatrixWorld(true);

        const box = new THREE.Box3().setFromObject(modelRoot);
        const center = new THREE.Vector3();
        const size = new THREE.Vector3();
        if (!box.isEmpty()) {
          box.getCenter(center);
          box.getSize(size);
          modelRoot.position.set(-center.x, -box.min.y, -center.z);
          modelRoot.updateMatrixWorld(true);
        }

        const sphere = new THREE.Sphere();
        if (!box.isEmpty()) {
          box.getBoundingSphere(sphere);
        }
        const radius = Math.max(sphere.radius, 0.001);
        const gridSize = Math.max(size.x, size.z) * 2.2 || radius * 3.6;
        grid = createFadedGrid(gridSize, 16, palette);
        scene.add(grid.object);

        contactShadow = createContactShadow(size.x, size.z, palette.shadowOpacity);
        scene.add(contactShadow.mesh);

        scene.add(modelRoot);

        const target = new THREE.Vector3(0, size.y * 0.5, 0);
        if (loadedGroup) {
          explodeParts = collectExplodeParts(loadedGroup, target, explodeVectors);
          if (explodeParts.length > 1) {
            applyExplodeRef.current = (amount: number) => {
              currentExplode = amount;
              for (const part of explodeParts) {
                part.object.position.copy(part.basePosition).addScaledVector(part.offset, amount);
              }
              contactShadow?.setOpacity(palette.shadowOpacity * (1 - amount * 0.7));
              scheduleRender();
            };
            setCanExplode(true);
          }
        }

        // Fit camera tightly to the projected bounding box from an isometric angle.
        const viewDir = new THREE.Vector3(0.72, 0.55, 0.78).normalize();
        const right = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), viewDir).normalize();
        const up = new THREE.Vector3().crossVectors(viewDir, right).normalize();
        const tanHalfV = Math.tan(((camera.fov * Math.PI) / 180) * 0.5);
        const tanHalfH = tanHalfV * Math.max(camera.aspect, 0.1);
        const pad = 1.18;
        const halfX = size.x * 0.5;
        const halfY = size.y * 0.5;
        const halfZ = size.z * 0.5;

        let dist = 0;
        const corner = new THREE.Vector3();
        for (const sx of [-1, 1]) {
          for (const sy of [-1, 1]) {
            for (const sz of [-1, 1]) {
              corner.set(sx * halfX, sy * halfY, sz * halfZ);
              const px = Math.abs(corner.dot(right));
              const py = Math.abs(corner.dot(up));
              const pz = corner.dot(viewDir);
              dist = Math.max(dist, pz + (py * pad) / tanHalfV, pz + (px * pad) / tanHalfH);
            }
          }
        }
        dist = Math.max(dist, radius * 0.5, 0.01);

        camera.near = Math.max(dist / 500, 0.01);
        camera.far = Math.max(dist * 25, 1000);
        camera.position.copy(target).addScaledVector(viewDir, dist);
        controls.target.copy(target);
        camera.updateProjectionMatrix();
        controls.update();
        scheduleRender();

        setLoading(false);
      } catch (err) {
        if (!disposed && !abort.signal.aborted) {
          setLoading(false);
          setErrorMsg(errorMessage(err));
        }
      }
    })();

    return () => {
      disposed = true;
      abort.abort();
      applyExplodeRef.current = null;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
      }
      resizeObserver.disconnect();
      themeObserver.disconnect();
      renderer.domElement.removeEventListener("pointermove", onPointerMove);
      renderer.domElement.removeEventListener("pointerleave", onPointerLeave);
      controls.removeEventListener("start", onControlStart);
      controls.removeEventListener("end", onControlEnd);
      controls.removeEventListener("change", onControlChange);
      controls.dispose();
      if (modelRoot) {
        disposeObject3D(modelRoot);
      }
      grid?.dispose();
      contactShadow?.dispose();
      renderer.dispose();
      host.replaceChildren();
    };
  }, [src]);

  const title = displayLabel(label, src);
  const activeLabel = hoveredPart ?? title;

  return (
    <div className="stl-viewer">
      <div className="stl-viewer-stage">
        <div ref={hostRef} className="stl-viewer-host" />
        <div className="stl-viewer-bar">
          <div
            className={`stl-viewer-label${hoveredPart ? " is-hovered" : ""}`}
            title={hoveredPart ?? label ?? src}
          >
            {activeLabel}
          </div>
          {canExplode && (
            <label className="stl-viewer-explode">
              <span>Explode</span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.01}
                value={explode}
                aria-label="Explode assembly"
                onChange={(e) => {
                  const next = Number(e.target.value);
                  setExplode(next);
                  applyExplodeRef.current?.(next);
                }}
              />
            </label>
          )}
        </div>
        {loading && <div className="stl-viewer-overlay">Loading 3D model...</div>}
        {errorMsg && <div className="stl-viewer-overlay error">Failed to load 3D model: {errorMsg}</div>}
      </div>
    </div>
  );
}
