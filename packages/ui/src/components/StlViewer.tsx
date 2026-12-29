import { useEffect, useRef, useState } from "react";
import { errorMessage } from "@lagrange/shared";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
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

const LIGHT_PALETTE = {
  mesh: 0xa49f96,
  gridCenter: 0xc2bdb4,
  gridMinor: 0xe3dfd8,
  hemiSky: 0xffffff,
  hemiGround: 0xd8d3c9,
};

const DARK_PALETTE = {
  mesh: 0xd4d2ce,
  gridCenter: 0x4c5054,
  gridMinor: 0x333639,
  hemiSky: 0xfaf6f0,
  hemiGround: 0x2a2724,
};

function readStlThemePalette() {
  const isLight = getComputedStyle(document.documentElement).colorScheme === "light";
  return isLight ? LIGHT_PALETTE : DARK_PALETTE;
}

function disposeGrid(grid: THREE.GridHelper): void {
  grid.geometry.dispose();
  const mats = Array.isArray(grid.material) ? grid.material : [grid.material];
  for (const m of mats) {
    m.dispose();
  }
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

    const hemi = new THREE.HemisphereLight(palette.hemiSky, palette.hemiGround, 0.95);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xfff8ee, 1.1);
    keyLight.position.set(1.2, 1.8, 1.4);
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0xefe6d8, 0.4);
    rimLight.position.set(-1.4, 0.8, -1.2);
    scene.add(rimLight);

    let rafId: number | null = null;
    let interacting = false;
    let geometry: THREE.BufferGeometry | null = null;
    let material: THREE.MeshStandardMaterial | null = null;
    let grid: THREE.GridHelper | null = null;
    let gridSize: number | null = null;

    const applyThemePalette = () => {
      if (disposed) {
        return;
      }
      palette = readStlThemePalette();
      hemi.color.setHex(palette.hemiSky);
      hemi.groundColor.setHex(palette.hemiGround);
      material?.color.setHex(palette.mesh);
      if (gridSize !== null) {
        if (grid) {
          scene.remove(grid);
          disposeGrid(grid);
        }
        grid = new THREE.GridHelper(gridSize, 16, palette.gridCenter, palette.gridMinor);
        scene.add(grid);
      }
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

        const loader = new STLLoader();
        geometry = loader.parse(buffer);
        geometry.computeVertexNormals();

        // Rotate CAD Z-up models onto Three.js Y-up floor, centered on X/Z with bottom at Y=0.
        geometry.rotateX(-Math.PI / 2);
        geometry.computeBoundingBox();
        const box = geometry.boundingBox ?? new THREE.Box3();
        const center = new THREE.Vector3();
        const size = new THREE.Vector3();
        box.getCenter(center);
        box.getSize(size);
        geometry.translate(-center.x, -box.min.y, -center.z);
        geometry.computeBoundingSphere();

        const radius = Math.max(geometry.boundingSphere?.radius ?? 1, 0.001);
        gridSize = Math.max(size.x, size.z) * 1.8 || radius * 3;
        grid = new THREE.GridHelper(gridSize, 16, palette.gridCenter, palette.gridMinor);
        scene.add(grid);

        material = new THREE.MeshStandardMaterial({
          color: palette.mesh,
          roughness: 0.68,
          metalness: 0.04,
        });

        const mesh = new THREE.Mesh(geometry, material);
        scene.add(mesh);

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
      geometry?.dispose();
      material?.dispose();
      if (grid) {
        disposeGrid(grid);
      }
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
        {errorMsg && <div className="stl-viewer-overlay error">Failed to load STL: {errorMsg}</div>}
      </div>
    </div>
  );
}
