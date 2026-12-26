import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { ColladaLoader } from 'three/examples/jsm/loaders/ColladaLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js';
import { TDSLoader } from 'three/examples/jsm/loaders/TDSLoader.js';

export type ThreeViewMode = 'pbr' | 'clay' | 'wireframe';
export type ThreeCameraPreset = 'iso' | 'top' | 'front' | 'reset';
export type ThreeSupportedFormat = 'GLB' | 'GLTF' | 'FBX' | 'DAE' | 'OBJ' | 'STL' | 'PLY' | '3DS';

export type ThreeClipAxis = 'x' | 'y' | 'z';

export interface ThreePartInfo {
  id: string;
  name: string;
  triangleCount: number;
  visible: boolean;
}

export interface ThreeClipConfig {
  enabled: boolean;
  axis: ThreeClipAxis;
  /** 0.0 to 1.0 position along the selected bounding-box axis */
  ratio: number;
  invert?: boolean;
}

export interface ThreeModelStats {
  format: string;
  meshCount: number;
  vertexCount: number;
  triangleCount: number;
  materialCount: number;
  textureCount: number;
  hasVertexColors: boolean;
  animationCount: number;
  loadTimeMs: number;
  companionHits: number;
  originalSize: { x: number; y: number; z: number };
  parts: ThreePartInfo[];
}

export interface ThreeViewerOptions {
  resolveCompanionFile?: (requestedNameOrPath: string) => File | null;
  initialMode?: ThreeViewMode;
  initialDoubleSide?: boolean;
  onLoaded?: (stats: ThreeModelStats) => void;
  onError?: (message: string) => void;
}

export interface ThreeViewerController {
  setMode: (mode: ThreeViewMode) => void;
  setDoubleSide: (enabled: boolean) => void;
  setCameraPreset: (preset: ThreeCameraPreset) => void;
  setDarkBackground: (dark: boolean) => void;
  setGridVisible: (visible: boolean) => void;
  setBoundingBoxVisible: (visible: boolean) => void;
  getParts: () => ThreePartInfo[];
  setPartVisible: (id: string, visible: boolean) => void;
  setAllPartsVisible: (visible: boolean) => void;
  setClipping: (cfg: ThreeClipConfig) => void;
  resize: () => void;
  destroy: () => void;
}

function detectSoftwareWebGL(canvas: HTMLCanvasElement): boolean {
  try {
    const gl =
      canvas.getContext('webgl2', { failIfMajorPerformanceCaveat: false }) ||
      canvas.getContext('webgl', { failIfMajorPerformanceCaveat: false });
    if (!gl) return true;
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    if (dbg) {
      const renderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '');
      if (/SwiftShader|llvmpipe|Software|Microsoft Basic Render/i.test(renderer)) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function extractFileNameFromUrl(url: string): string {
  const clean = url.split('?')[0].split('#')[0];
  try {
    return decodeURIComponent(clean.replace(/\\/g, '/'));
  } catch {
    return clean.replace(/\\/g, '/');
  }
}

function disposeMaterial(mat: THREE.Material): void {
  const rec = mat as unknown as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    const val = rec[key];
    if (val && typeof val === 'object' && 'isTexture' in (val as Record<string, unknown>)) {
      (val as THREE.Texture).dispose();
    }
  }
  mat.dispose();
}

export function initThreeModelViewer(
  canvas: HTMLCanvasElement,
  wrap: HTMLElement,
  file: File,
  formatRaw: string,
  options: ThreeViewerOptions = {}
): ThreeViewerController {
  const format = String(formatRaw || '').toUpperCase() as ThreeSupportedFormat;
  const startTime = performance.now();
  let destroyed = false;
  let rafId = 0;
  let dirty = true;
  let companionHits = 0;
  let darkBg = false;
  let currentMode: ThreeViewMode = options.initialMode || 'pbr';
  let doubleSide: boolean =
    options.initialDoubleSide !== undefined
      ? options.initialDoubleSide
      : format === 'DAE' || format === 'OBJ' || format === '3DS';

  const createdObjectUrls: string[] = [];
  const urlCache = new Map<string, string>();
  const originalMaterials = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
  const disposableExtras: THREE.Material[] = [];

  const isSoftwareGl = detectSoftwareWebGL(canvas);

  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: !isSoftwareGl,
      alpha: false,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'WebGL 初始化失败';
    options.onError?.(`无法创建 3D 渲染上下文：${msg}`);
    return {
      setMode: () => {},
      setDoubleSide: () => {},
      setCameraPreset: () => {},
      setDarkBackground: () => {},
      setGridVisible: () => {},
      setBoundingBoxVisible: () => {},
      getParts: () => [],
      setPartVisible: () => {},
      setAllPartsVisible: () => {},
      setClipping: () => {},
      resize: () => {},
      destroy: () => {},
    };
  }

  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.06;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, isSoftwareGl ? 1 : 2));
  renderer.shadowMap.enabled = false;
  renderer.localClippingEnabled = true;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xf3f5f8);

  const pmrem = new THREE.PMREMGenerator(renderer);
  const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environment = envTex;

  const camera = new THREE.PerspectiveCamera(42, 16 / 10, 0.02, 400);
  camera.position.set(3.8, 2.6, 4.2);

  // Architectural studio lighting rig
  const hemiLight = new THREE.HemisphereLight(0xf6f8fc, 0x9aa4b2, 0.72);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(0xfff7ea, 1.45);
  keyLight.position.set(6, 10, 7);
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0xd9e8ff, 0.65);
  rimLight.position.set(-7, 5, -6);
  scene.add(rimLight);

  // Subtle architectural ground grid
  let gridHelper = new THREE.GridHelper(12, 24, 0xcbd5e1, 0xe2e8f0);
  (gridHelper.material as THREE.Material).transparent = true;
  (gridHelper.material as THREE.Material).opacity = 0.72;
  scene.add(gridHelper);

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.09;
  controls.rotateSpeed = 0.85;
  controls.zoomSpeed = 1.0;
  controls.panSpeed = 0.85;
  controls.minDistance = 0.25;
  controls.maxDistance = 60;
  controls.target.set(0, 0.7, 0);

  const clayMaterial = new THREE.MeshStandardMaterial({
    color: 0xe6ebf2,
    roughness: 0.72,
    metalness: 0.05,
    side: doubleSide ? THREE.DoubleSide : THREE.FrontSide,
  });
  const wireMaterial = new THREE.MeshStandardMaterial({
    color: 0x3b6cb7,
    roughness: 0.55,
    metalness: 0.1,
    wireframe: true,
    side: THREE.DoubleSide,
  });
  disposableExtras.push(clayMaterial, wireMaterial);

  let modelRoot: THREE.Object3D | null = null;
  let modelCenterY = 0.7;
  let modelFitDist = 5.2;
  let gridVisible = true;
  let bboxVisible = false;
  let modelNormBox = new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1));
  let bboxHelper: THREE.Box3Helper | null = null;

  // Parts registry for show/hide
  const partsList: ThreePartInfo[] = [];
  const partMeshMap = new Map<string, THREE.Mesh>();

  // Clipping plane + subtle guide frame
  const clipPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 10);
  let clipConfig: ThreeClipConfig = { enabled: false, axis: 'y', ratio: 0.55, invert: false };
  const clipGuideGroup = new THREE.Group();
  const clipFillGeo = new THREE.PlaneGeometry(1, 1);
  const clipFillMat = new THREE.MeshBasicMaterial({
    color: 0x3b82f6,
    transparent: true,
    opacity: 0.08,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const clipFillMesh = new THREE.Mesh(clipFillGeo, clipFillMat);
  const clipEdgesGeo = new THREE.EdgesGeometry(clipFillGeo);
  const clipEdgesMat = new THREE.LineBasicMaterial({ color: 0x3b82f6, transparent: true, opacity: 0.65 });
  const clipBorder = new THREE.LineSegments(clipEdgesGeo, clipEdgesMat);
  clipGuideGroup.add(clipFillMesh, clipBorder);
  clipGuideGroup.visible = false;
  scene.add(clipGuideGroup);
  disposableExtras.push(clipFillMat, clipEdgesMat);

  const scheduleRender = () => {
    if (destroyed) return;
    dirty = true;
    if (rafId) return;
    rafId = requestAnimationFrame(renderFrame);
  };

  const renderFrame = () => {
    rafId = 0;
    if (destroyed) return;
    const stillMoving = controls.update();
    if (dirty || stillMoving) {
      dirty = false;
      renderer.render(scene, camera);
    }
    if (stillMoving) {
      rafId = requestAnimationFrame(renderFrame);
    }
  };

  controls.addEventListener('change', scheduleRender);

  const resize = () => {
    if (destroyed) return;
    const rect = wrap.getBoundingClientRect();
    const w = Math.max(120, Math.floor(rect.width));
    const h = Math.max(120, Math.floor(rect.height));
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h, false);
    scheduleRender();
  };

  const resizeObserver = new ResizeObserver(() => resize());
  resizeObserver.observe(wrap);
  resize();

  const setCameraPreset = (preset: ThreeCameraPreset) => {
    const d = modelFitDist;
    const cy = modelCenterY;
    controls.target.set(0, cy, 0);
    if (preset === 'top') {
      camera.position.set(0.001, cy + d * 1.35, 0.001);
    } else if (preset === 'front') {
      camera.position.set(0, cy, d * 1.25);
    } else {
      // 'iso' or 'reset'
      camera.position.set(d * 0.78, cy + d * 0.56, d * 0.86);
    }
    camera.lookAt(0, cy, 0);
    controls.update();
    scheduleRender();
  };

  const applyClippingToMaterial = (mat: THREE.Material | THREE.Material[]) => {
    const planes = clipConfig.enabled ? [clipPlane] : [];
    const targetSide = clipConfig.enabled || doubleSide ? THREE.DoubleSide : THREE.FrontSide;
    const list = Array.isArray(mat) ? mat : [mat];
    list.forEach((m) => {
      if (!m) return;
      m.clippingPlanes = planes;
      if ('side' in m) {
        m.side = targetSide;
      }
      m.needsUpdate = true;
    });
  };

  const syncAllMaterialsClipAndSide = () => {
    const planes = clipConfig.enabled ? [clipPlane] : [];
    clayMaterial.clippingPlanes = planes;
    clayMaterial.side = clipConfig.enabled || doubleSide ? THREE.DoubleSide : THREE.FrontSide;
    clayMaterial.needsUpdate = true;
    wireMaterial.clippingPlanes = planes;
    wireMaterial.needsUpdate = true;
    originalMaterials.forEach((origMat) => applyClippingToMaterial(origMat));
  };

  const applyViewMode = (mode: ThreeViewMode) => {
    currentMode = mode;
    syncAllMaterialsClipAndSide();

    originalMaterials.forEach((origMat, mesh) => {
      if (mode === 'pbr') {
        mesh.material = origMat;
      } else if (mode === 'clay') {
        mesh.material = clayMaterial;
      } else {
        mesh.material = wireMaterial;
      }
    });
    scheduleRender();
  };

  const setDoubleSide = (enabled: boolean) => {
    doubleSide = enabled;
    syncAllMaterialsClipAndSide();
    scheduleRender();
  };

  const setDarkBackground = (dark: boolean) => {
    darkBg = dark;
    scene.background = new THREE.Color(dark ? 0x161920 : 0xf3f5f8);
    scene.remove(gridHelper);
    gridHelper.geometry.dispose();
    (gridHelper.material as THREE.Material).dispose();
    gridHelper = new THREE.GridHelper(
      12,
      24,
      dark ? 0x334155 : 0xcbd5e1,
      dark ? 0x222938 : 0xe2e8f0
    );
    (gridHelper.material as THREE.Material).transparent = true;
    (gridHelper.material as THREE.Material).opacity = dark ? 0.65 : 0.72;
    gridHelper.visible = gridVisible;
    scene.add(gridHelper);
    scheduleRender();
  };

  const setGridVisible = (visible: boolean) => {
    gridVisible = Boolean(visible);
    gridHelper.visible = gridVisible;
    scheduleRender();
  };

  const setBoundingBoxVisible = (visible: boolean) => {
    bboxVisible = Boolean(visible);
    if (bboxHelper) {
      bboxHelper.visible = bboxVisible;
    }
    scheduleRender();
  };

  const setClipping = (cfg: ThreeClipConfig) => {
    clipConfig = {
      enabled: Boolean(cfg.enabled),
      axis: cfg.axis || 'y',
      ratio: Math.max(0, Math.min(1, Number.isFinite(cfg.ratio) ? cfg.ratio : 0.55)),
      invert: Boolean(cfg.invert),
    };

    const boxSize = new THREE.Vector3();
    const boxCenter = new THREE.Vector3();
    modelNormBox.getSize(boxSize);
    modelNormBox.getCenter(boxCenter);

    const pad = 0.06;
    const minVal = modelNormBox.min[clipConfig.axis] - pad;
    const maxVal = modelNormBox.max[clipConfig.axis] + pad;
    const cutPos = minVal + (maxVal - minVal) * clipConfig.ratio;
    const sign = clipConfig.invert ? 1 : -1;

    if (clipConfig.axis === 'x') {
      clipPlane.normal.set(sign, 0, 0);
      clipGuideGroup.rotation.set(0, Math.PI / 2, 0);
      clipGuideGroup.position.set(cutPos, boxCenter.y, boxCenter.z);
      clipGuideGroup.scale.set(Math.max(0.8, boxSize.z * 1.18), Math.max(0.8, boxSize.y * 1.18), 1);
    } else if (clipConfig.axis === 'z') {
      clipPlane.normal.set(0, 0, sign);
      clipGuideGroup.rotation.set(0, 0, 0);
      clipGuideGroup.position.set(boxCenter.x, boxCenter.y, cutPos);
      clipGuideGroup.scale.set(Math.max(0.8, boxSize.x * 1.18), Math.max(0.8, boxSize.y * 1.18), 1);
    } else {
      clipPlane.normal.set(0, sign, 0);
      clipGuideGroup.rotation.set(-Math.PI / 2, 0, 0);
      clipGuideGroup.position.set(boxCenter.x, cutPos, boxCenter.z);
      clipGuideGroup.scale.set(Math.max(0.8, boxSize.x * 1.18), Math.max(0.8, boxSize.z * 1.18), 1);
    }
    clipPlane.constant = -sign * cutPos;
    clipGuideGroup.visible = clipConfig.enabled;

    syncAllMaterialsClipAndSide();
    scheduleRender();
  };

  const getParts = (): ThreePartInfo[] => partsList.map((p) => ({ ...p }));

  const setPartVisible = (id: string, visible: boolean) => {
    const mesh = partMeshMap.get(id);
    if (mesh) {
      mesh.visible = Boolean(visible);
      const rec = partsList.find((p) => p.id === id);
      if (rec) rec.visible = Boolean(visible);
      scheduleRender();
    }
  };

  const setAllPartsVisible = (visible: boolean) => {
    const v = Boolean(visible);
    partsList.forEach((p) => {
      p.visible = v;
      const mesh = partMeshMap.get(p.id);
      if (mesh) mesh.visible = v;
    });
    scheduleRender();
  };

  // LoadingManager resolves external companion assets (textures, .bin, .mtl) from local workspace
  const loadingManager = new THREE.LoadingManager();
  loadingManager.setURLModifier((url: string) => {
    if (!url || url.startsWith('data:') || url.startsWith('blob:')) return url;
    const cached = urlCache.get(url);
    if (cached) return cached;

    if (options.resolveCompanionFile) {
      const normalized = extractFileNameFromUrl(url);
      const hit = options.resolveCompanionFile(normalized);
      if (hit) {
        const blobUrl = URL.createObjectURL(hit);
        createdObjectUrls.push(blobUrl);
        urlCache.set(url, blobUrl);
        companionHits++;
        return blobUrl;
      }
    }
    return url;
  });

  const finalizeLoadedObject = (root: THREE.Object3D, animationCount = 0) => {
    if (destroyed) return;

    // Normalize scale & position so every model frames cleanly on the ground plane
    root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(root);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);

    const maxDim = Math.max(size.x, size.y, size.z, 0.0001);
    const targetSpan = 4.2;
    const scale = targetSpan / maxDim;

    const wrapper = new THREE.Group();
    root.position.set(-center.x, -box.min.y, -center.z);
    wrapper.scale.setScalar(scale);
    wrapper.add(root);
    wrapper.updateMatrixWorld(true);

    const normBox = new THREE.Box3().setFromObject(wrapper);
    modelNormBox = normBox.clone();
    const normSize = new THREE.Vector3();
    normBox.getSize(normSize);
    modelCenterY = Math.max(0.25, normSize.y * 0.45);
    const radius = Math.max(normSize.length() * 0.5, 1.2);
    const fovRad = (camera.fov * Math.PI) / 180;
    modelFitDist = Math.max(2.6, (radius / Math.sin(fovRad / 2)) * 0.92);

    if (bboxHelper) {
      scene.remove(bboxHelper);
      bboxHelper.dispose();
    }
    bboxHelper = new THREE.Box3Helper(modelNormBox, 0x3b82f6);
    bboxHelper.visible = bboxVisible;
    scene.add(bboxHelper);

    let meshCount = 0;
    let vertexCount = 0;
    let triangleCount = 0;
    let hasVertexColors = false;
    const matSet = new Set<THREE.Material>();
    const texSet = new Set<THREE.Texture>();
    partsList.length = 0;
    partMeshMap.clear();

    wrapper.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        meshCount++;
        let meshTris = 0;
        const geom = mesh.geometry;
        if (geom) {
          const pos = geom.getAttribute('position');
          if (pos) vertexCount += pos.count;
          if (geom.index) {
            meshTris = Math.floor(geom.index.count / 3);
          } else if (pos) {
            meshTris = Math.floor(pos.count / 3);
          }
          triangleCount += meshTris;
          if (!geom.getAttribute('normal')) {
            geom.computeVertexNormals();
          }
          if (geom.getAttribute('color')) {
            hasVertexColors = true;
          }
        }

        if (!mesh.material) {
          mesh.material = new THREE.MeshStandardMaterial({
            color: 0xdce3ec,
            roughness: 0.62,
            metalness: 0.08,
            vertexColors: !!geom?.getAttribute('color'),
          });
        }

        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        mats.forEach((m) => {
          if (!m) return;
          matSet.add(m);
          const rec = m as unknown as Record<string, unknown>;
          for (const key of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap']) {
            const tex = rec[key];
            if (tex && typeof tex === 'object' && 'isTexture' in (tex as Record<string, unknown>)) {
              const t = tex as THREE.Texture;
              texSet.add(t);
              if (key === 'map' || key === 'emissiveMap') {
                t.colorSpace = THREE.SRGBColorSpace;
              }
            }
          }
        });

        const partId = `part-${meshCount}`;
        const rawName = (mesh.name || mesh.parent?.name || '').trim();
        const partName = rawName && rawName !== 'Scene' ? rawName : `部件 #${meshCount}`;
        partsList.push({
          id: partId,
          name: partName,
          triangleCount: meshTris,
          visible: mesh.visible,
        });
        partMeshMap.set(partId, mesh);

        originalMaterials.set(mesh, mesh.material);
      }
    });

    modelRoot = wrapper;
    scene.add(wrapper);
    applyViewMode(currentMode);
    setCameraPreset('iso');

    options.onLoaded?.({
      format,
      meshCount,
      vertexCount,
      triangleCount,
      materialCount: matSet.size,
      textureCount: texSet.size,
      hasVertexColors,
      animationCount,
      loadTimeMs: Math.round(performance.now() - startTime),
      companionHits,
      originalSize: {
        x: Number(size.x.toFixed(2)),
        y: Number(size.y.toFixed(2)),
        z: Number(size.z.toFixed(2)),
      },
      parts: getParts(),
    });
  };

  // Async model loading dispatcher
  (async () => {
    try {
      if (format === 'GLB' || format === 'GLTF') {
        const loader = new GLTFLoader(loadingManager);
        if (format === 'GLB') {
          const buffer = await file.arrayBuffer();
          if (destroyed) return;
          loader.parse(
            buffer,
            '',
            (gltf) => finalizeLoadedObject(gltf.scene, gltf.animations?.length || 0),
            (err) => {
              if (!destroyed) {
                options.onError?.(`GLB 解析失败：${err instanceof Error ? err.message : String(err)}`);
              }
            }
          );
        } else {
          const text = await file.text();
          if (destroyed) return;
          loader.parse(
            text,
            '',
            (gltf) => finalizeLoadedObject(gltf.scene, gltf.animations?.length || 0),
            (err) => {
              if (!destroyed) {
                options.onError?.(`GLTF 解析失败：${err instanceof Error ? err.message : String(err)}`);
              }
            }
          );
        }
      } else if (format === 'FBX') {
        const buffer = await file.arrayBuffer();
        if (destroyed) return;
        const loader = new FBXLoader(loadingManager);
        const group = loader.parse(buffer, '');
        finalizeLoadedObject(group, (group as THREE.Group & { animations?: THREE.AnimationClip[] }).animations?.length || 0);
      } else if (format === 'DAE') {
        const text = await file.text();
        if (destroyed) return;
        const loader = new ColladaLoader(loadingManager);
        const collada = loader.parse(text, '');
        if (!collada || !collada.scene) {
          options.onError?.('DAE 模型场景为空或格式不受支持');
          return;
        }
        finalizeLoadedObject(collada.scene, 0);
      } else if (format === 'OBJ') {
        const text = await file.text();
        if (destroyed) return;
        const objLoader = new OBJLoader(loadingManager);

        // Auto-detect referenced .mtl file (or same-stem .mtl) in workspace
        if (options.resolveCompanionFile) {
          const mtlMatch = text.match(/^\s*mtllib\s+(.+)$/im);
          const candidateNames: string[] = [];
          if (mtlMatch && mtlMatch[1]) {
            candidateNames.push(mtlMatch[1].trim());
          }
          const stem = file.name.replace(/\.[^.]+$/, '');
          candidateNames.push(`${stem}.mtl`);

          for (const cand of candidateNames) {
            const mtlFile = options.resolveCompanionFile(cand);
            if (mtlFile) {
              try {
                const mtlText = await mtlFile.text();
                if (destroyed) return;
                const mtlLoader = new MTLLoader(loadingManager);
                const materials = mtlLoader.parse(mtlText, '');
                materials.preload();
                objLoader.setMaterials(materials);
                companionHits++;
                break;
              } catch {
                // Fall back to geometry-only OBJ if MTL is malformed
              }
            }
          }
        }

        const group = objLoader.parse(text);
        finalizeLoadedObject(group, 0);
      } else if (format === 'STL') {
        const buffer = await file.arrayBuffer();
        if (destroyed) return;
        const loader = new STLLoader(loadingManager);
        const geom = loader.parse(buffer);
        geom.computeVertexNormals();
        const mat = new THREE.MeshStandardMaterial({
          color: 0xd8e0eb,
          roughness: 0.48,
          metalness: 0.14,
          vertexColors: !!geom.getAttribute('color'),
        });
        const mesh = new THREE.Mesh(geom, mat);
        finalizeLoadedObject(mesh, 0);
      } else if (format === 'PLY') {
        const buffer = await file.arrayBuffer();
        if (destroyed) return;
        const loader = new PLYLoader(loadingManager);
        const geom = loader.parse(buffer);
        geom.computeVertexNormals();
        const hasColors = !!geom.getAttribute('color');
        const mat = new THREE.MeshStandardMaterial({
          color: hasColors ? 0xffffff : 0xd8e0eb,
          roughness: 0.56,
          metalness: 0.08,
          vertexColors: hasColors,
        });
        const mesh = new THREE.Mesh(geom, mat);
        finalizeLoadedObject(mesh, 0);
      } else if (format === '3DS') {
        const buffer = await file.arrayBuffer();
        if (destroyed) return;
        const loader = new TDSLoader(loadingManager);
        const group = loader.parse(buffer, '');
        finalizeLoadedObject(group, 0);
      } else {
        options.onError?.(`暂不支持的 3D 模型格式：${format}`);
      }
    } catch (err) {
      if (!destroyed) {
        const msg = err instanceof Error ? err.message : String(err);
        options.onError?.(`${format} 模型解析失败：${msg}`);
      }
    }
  })();

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    resizeObserver.disconnect();
    controls.removeEventListener('change', scheduleRender);
    controls.dispose();

    const disposedMats = new Set<THREE.Material>();
    if (modelRoot) {
      modelRoot.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          const mesh = obj as THREE.Mesh;
          mesh.geometry?.dispose();
          const orig = originalMaterials.get(mesh);
          const mats = orig ? (Array.isArray(orig) ? orig : [orig]) : [];
          mats.forEach((m) => {
            if (m && !disposedMats.has(m)) {
              disposedMats.add(m);
              disposeMaterial(m);
            }
          });
        }
      });
      scene.remove(modelRoot);
      modelRoot = null;
    }
    originalMaterials.clear();
    partMeshMap.clear();
    partsList.length = 0;
    if (bboxHelper) {
      scene.remove(bboxHelper);
      bboxHelper.dispose();
      bboxHelper = null;
    }
    scene.remove(clipGuideGroup);
    clipFillGeo.dispose();
    clipEdgesGeo.dispose();
    disposableExtras.forEach((m) => m.dispose());
    gridHelper.geometry.dispose();
    (gridHelper.material as THREE.Material).dispose();
    envTex.dispose();
    pmrem.dispose();
    renderer.dispose();

    createdObjectUrls.forEach((u) => {
      try {
        URL.revokeObjectURL(u);
      } catch {
        // ignore
      }
    });
    createdObjectUrls.length = 0;
    urlCache.clear();
  };

  return {
    setMode: applyViewMode,
    setDoubleSide,
    setCameraPreset,
    setDarkBackground,
    setGridVisible,
    setBoundingBoxVisible,
    getParts,
    setPartVisible,
    setAllPartsVisible,
    setClipping,
    resize,
    destroy,
  };
}
