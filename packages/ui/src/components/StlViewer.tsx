import { useEffect, useRef, useState } from "react";
import { errorMessage } from "@lagrange/shared";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { ThreeMFLoader } from "three/examples/jsm/loaders/3MFLoader.js";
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
  roughness: number;
  metalness: number;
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
  roughness: 0.5,
  metalness: 0.08,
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
  roughness: 0.44,
  metalness: 0.14,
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

function upgradeThreeMfMaterials(
  root: THREE.Object3D,
  palette: StlPalette,
  themeMaterials: THREE.MeshStandardMaterial[],
): void {
  const converted = new Map<THREE.Material, THREE.Material>();

  const convertMaterial = (mat: THREE.Material): THREE.Material => {
    const existing = converted.get(mat);
    if (existing) {
      return existing;
    }
    if (mat instanceof THREE.MeshPhongMaterial) {
      const isDefault =
        mat.name === THREE.Loader.DEFAULT_MATERIAL_NAME && !mat.map && !mat.vertexColors;
      const standard = new THREE.MeshStandardMaterial({
        name: mat.name,
        color: isDefault ? palette.mesh : mat.color.clone(),
        map: mat.map,
        vertexColors: mat.vertexColors,
        transparent: mat.transparent || mat.opacity < 1,
        opacity: mat.opacity,
        flatShading: mat.flatShading,
        roughness: palette.roughness,
        metalness: palette.metalness,
      });
      if (isDefault) {
        themeMaterials.push(standard);
      }
      converted.set(mat, standard);
      mat.dispose();
      return standard;
    }
    converted.set(mat, mat);
    return mat;
  };

  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) {
      return;
    }
    if (!obj.geometry.getAttribute("normal")) {
      obj.geometry.computeVertexNormals();
    }
    if (Array.isArray(obj.material)) {
      obj.material = obj.material.map(convertMaterial);
    } else if (obj.material) {
      obj.material = convertMaterial(obj.material);
    }
  });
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

  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }

    let disposed = false;
    const abort = new AbortController();
    setLoading(true);
    setErrorMsg(null);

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
    const themeMaterials: THREE.MeshStandardMaterial[] = [];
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
        mat.roughness = palette.roughness;
        mat.metalness = palette.metalness;
      }
      grid?.setPalette(palette);
      contactShadow?.setOpacity(palette.shadowOpacity);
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
        const res = await fetch(src, { signal: abort.signal });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const buffer = await res.arrayBuffer();
        if (disposed) {
          return;
        }

        let loadedObject: THREE.Object3D;
        if (isThreeMf(src, res.headers.get("content-type"), buffer)) {
          const loader = new ThreeMFLoader();
          const group = loader.parse(buffer);
          upgradeThreeMfMaterials(group, palette, themeMaterials);
          loadedObject = group;
        } else {
          const loader = new STLLoader();
          const geometry = loader.parse(buffer);
          geometry.computeVertexNormals();
          const material = new THREE.MeshStandardMaterial({
            color: palette.mesh,
            roughness: palette.roughness,
            metalness: palette.metalness,
          });
          themeMaterials.push(material);
          loadedObject = new THREE.Mesh(geometry, material);
        }

        // Rotate CAD Z-up models onto Three.js Y-up floor, centered on X/Z with bottom at Y=0.
        loadedObject.rotation.x = -Math.PI / 2;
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

        const targetY = size.y * 0.45;
        const fovRad = (camera.fov * Math.PI) / 180;
        const dist = (radius / Math.sin(fovRad / 2)) * 1.25;
        camera.near = Math.max(dist / 500, 0.01);
        camera.far = Math.max(dist * 20, 1000);
        camera.position.set(dist * 0.72, targetY + dist * 0.55, dist * 0.78);
        controls.target.set(0, targetY, 0);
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
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
      }
      resizeObserver.disconnect();
      themeObserver.disconnect();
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

  return (
    <div className="stl-viewer">
      <div className="stl-viewer-stage">
        <div ref={hostRef} className="stl-viewer-host" />
        <div className="stl-viewer-label" title={label || src}>
          {title}
        </div>
        {loading && <div className="stl-viewer-overlay">Loading 3D model...</div>}
        {errorMsg && <div className="stl-viewer-overlay error">Failed to load 3D model: {errorMsg}</div>}
      </div>
    </div>
  );
}
