import { useEffect, useRef, useState } from "react";
import { errorMessage } from "@lagrange/shared";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";

interface StlViewerProps {
  src: string;
  label?: string;
}

interface ModelStats {
  triangles: number;
  sizeX: number;
  sizeY: number;
  sizeZ: number;
}

function displayLabel(label: string | undefined, src: string): string {
  const raw = (label || src).trim().replace(/^file:\/\//i, "").replace(/\\/g, "/");
  const withoutQuery = raw.split(/[?#]/)[0] ?? raw;
  const parts = withoutQuery.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? raw;
}

export function StlViewer({ src, label }: StlViewerProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const resetViewRef = useRef<(() => void) | null>(null);
  const materialRef = useRef<THREE.MeshStandardMaterial | null>(null);
  const renderOnceRef = useRef<(() => void) | null>(null);

  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [stats, setStats] = useState<ModelStats | null>(null);
  const [wireframe, setWireframe] = useState(false);

  useEffect(() => {
    if (materialRef.current) {
      materialRef.current.wireframe = wireframe;
      renderOnceRef.current?.();
    }
  }, [wireframe]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }

    let disposed = false;
    const abort = new AbortController();
    setLoading(true);
    setErrorMsg(null);
    setStats(null);

    const width = Math.max(host.clientWidth, 320);
    const height = Math.max(host.clientHeight, 260);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x131516);

    const camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 10000);

    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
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

    const hemi = new THREE.HemisphereLight(0xf1f3f5, 0x1b241f, 0.9);
    scene.add(hemi);

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.15);
    keyLight.position.set(1.2, 1.8, 1.4);
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0x45d483, 0.45);
    rimLight.position.set(-1.4, 0.8, -1.2);
    scene.add(rimLight);

    let rafId: number | null = null;
    let interacting = false;
    let geometry: THREE.BufferGeometry | null = null;
    let material: THREE.MeshStandardMaterial | null = null;
    let grid: THREE.GridHelper | null = null;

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

    renderOnceRef.current = scheduleRender;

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
        geometry.computeBoundingBox();

        const rawBox = geometry.boundingBox ?? new THREE.Box3();
        const rawSize = new THREE.Vector3();
        rawBox.getSize(rawSize);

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
        const gridSize = Math.max(size.x, size.z) * 1.8 || radius * 3;
        grid = new THREE.GridHelper(gridSize, 16, 0x3f8946, 0x262a2d);
        scene.add(grid);

        material = new THREE.MeshStandardMaterial({
          color: 0xc2d1c8,
          roughness: 0.42,
          metalness: 0.12,
          wireframe,
        });
        materialRef.current = material;

        const mesh = new THREE.Mesh(geometry, material);
        scene.add(mesh);

        const fitCamera = () => {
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
        };

        resetViewRef.current = fitCamera;
        fitCamera();

        const posAttr = geometry.getAttribute("position");
        setStats({
          triangles: posAttr ? Math.round(posAttr.count / 3) : 0,
          sizeX: rawSize.x,
          sizeY: rawSize.y,
          sizeZ: rawSize.z,
        });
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
      resetViewRef.current = null;
      materialRef.current = null;
      renderOnceRef.current = null;
      resizeObserver.disconnect();
      controls.removeEventListener("start", onControlStart);
      controls.removeEventListener("end", onControlEnd);
      controls.removeEventListener("change", onControlChange);
      controls.dispose();
      geometry?.dispose();
      material?.dispose();
      grid?.geometry.dispose();
      if (grid) {
        const mats = Array.isArray(grid.material) ? grid.material : [grid.material];
        for (const m of mats) {
          m.dispose();
        }
      }
      renderer.dispose();
      host.replaceChildren();
    };
  }, [src]);

  const title = displayLabel(label, src);

  return (
    <div className="stl-viewer">
      <div className="stl-viewer-head">
        <span className="stl-viewer-title" title={label || src}>
          {title}
        </span>
        <div className="stl-viewer-meta">
          {stats && (
            <span className="stl-viewer-stats">
              {stats.sizeX.toFixed(1)} × {stats.sizeY.toFixed(1)} × {stats.sizeZ.toFixed(1)} mm ·{" "}
              {stats.triangles.toLocaleString()} tris
            </span>
          )}
          <button
            type="button"
            className={`icon-btn${wireframe ? " active" : ""}`}
            onClick={() => setWireframe((v) => !v)}
          >
            Wireframe
          </button>
          <button
            type="button"
            className="icon-btn"
            onClick={() => resetViewRef.current?.()}
          >
            Reset
          </button>
        </div>
      </div>
      <div className="stl-viewer-stage">
        <div ref={hostRef} className="stl-viewer-host" />
        {loading && <div className="stl-viewer-overlay">Loading 3D model...</div>}
        {errorMsg && <div className="stl-viewer-overlay error">Failed to load STL: {errorMsg}</div>}
      </div>
    </div>
  );
}
