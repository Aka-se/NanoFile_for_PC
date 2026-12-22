import type { ParsedMesh3D, Mesh3DPart } from './localParsers';

export type MeshViewMode = 'texture' | 'material' | 'wireframe';

export interface MeshViewerController {
  setMode: (mode: MeshViewMode) => void;
  setAlphaCutout: (enabled: boolean) => void;
  resetView: () => void;
  refreshTextures: () => void;
  destroy: () => void;
}

const MATERIAL_PALETTE: [number, number, number][] = [
  [0.52, 0.68, 0.96],
  [0.95, 0.64, 0.42],
  [0.48, 0.80, 0.56],
  [0.75, 0.54, 0.96],
  [0.95, 0.46, 0.56],
  [0.36, 0.78, 0.80],
  [0.90, 0.76, 0.36],
  [0.64, 0.72, 0.82],
  [0.86, 0.56, 0.76],
  [0.58, 0.78, 0.44],
];

export function computeSmoothNormals(positions: Float32Array, indices: Uint32Array): Float32Array {
  const normals = new Float32Array(positions.length);
  for (let i = 0; i < indices.length; i += 3) {
    const a = indices[i] * 3;
    const b = indices[i + 1] * 3;
    const c = indices[i + 2] * 3;
    const ax = positions[a], ay = positions[a + 1], az = positions[a + 2];
    const ux = positions[b] - ax, uy = positions[b + 1] - ay, uz = positions[b + 2] - az;
    const vx = positions[c] - ax, vy = positions[c + 1] - ay, vz = positions[c + 2] - az;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    normals[a] += nx; normals[a + 1] += ny; normals[a + 2] += nz;
    normals[b] += nx; normals[b + 1] += ny; normals[b + 2] += nz;
    normals[c] += nx; normals[c + 1] += ny; normals[c + 2] += nz;
  }
  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2]);
    if (len > 1e-6) {
      normals[i] /= len;
      normals[i + 1] /= len;
      normals[i + 2] /= len;
    } else {
      normals[i] = 0;
      normals[i + 1] = 1;
      normals[i + 2] = 0;
    }
  }
  return normals;
}

function buildWireIndices(triIndices: Uint32Array): Uint32Array {
  // Cap wireframe edges at 120k lines so huge meshes stay 60fps in wireframe
  const triCount = Math.floor(triIndices.length / 3);
  const stride = Math.max(1, Math.ceil((triCount * 3) / 120000));
  const outCount = Math.ceil(triCount / stride) * 6;
  const lines = new Uint32Array(outCount);
  let w = 0;
  for (let t = 0; t < triCount; t += stride) {
    const a = triIndices[t * 3];
    const b = triIndices[t * 3 + 1];
    const c = triIndices[t * 3 + 2];
    lines[w++] = a; lines[w++] = b;
    lines[w++] = b; lines[w++] = c;
    lines[w++] = c; lines[w++] = a;
  }
  return w === lines.length ? lines : lines.subarray(0, w);
}

function buildMeshParts(mesh: ParsedMesh3D): Mesh3DPart[] {
  if (mesh.parts && mesh.parts.length > 0) {
    return mesh.parts;
  }
  const positions = new Float32Array(mesh.vertices);
  const indices = new Uint32Array(mesh.faces);
  const normals = computeSmoothNormals(positions, indices);
  return [
    {
      materialId: 0,
      materialName: mesh.format,
      positions,
      normals,
      uvs: null,
      indices,
      textureUrl: null,
    },
  ];
}

function buildMvpAndNormal(
  rotY: number,
  rotX: number,
  panX: number,
  panY: number,
  zoom: number,
  aspect: number
): { mvp: Float32Array; rotMat: Float32Array } {
  const cy = Math.cos(rotY), sy = Math.sin(rotY);
  const cx = Math.cos(rotX), sx = Math.sin(rotX);

  // Right-handed Y-up orbit:
  // Dragging right (rotY+) rotates front (+Z) toward +X (right)
  // Dragging down (rotX+) tilts front (+Z) toward -Y (down)
  // R = Rx(rotX) * Ry(rotY)
  const r00 = cy, r01 = 0, r02 = sy;
  const r10 = sx * sy, r11 = cx, r12 = -sx * cy;
  const r20 = -cx * sy, r21 = sx, r22 = cx * cy;

  const rotMat = new Float32Array([
    r00, r10, r20,
    r01, r11, r21,
    r02, r12, r22,
  ]);

  const dist = 3.25 / Math.max(0.25, zoom);
  const fov = (38 * Math.PI) / 180;
  const f = 1 / Math.tan(fov / 2);
  const near = 0.05;
  const far = 60.0;
  const nf = 1 / (near - far);

  const px = f / Math.max(0.2, aspect);
  const py = f;
  const pz = (far + near) * nf;
  const pw = 2 * far * near * nf;

  // ModelView = Translate(panX, panY, -dist) * R (column-major)
  const tx = panX;
  const ty = panY;
  const tz = -dist;

  // MVP = P * MV (column-major)
  const mvp = new Float32Array(16);
  // Column 0
  mvp[0] = px * r00;
  mvp[1] = py * r10;
  mvp[2] = pz * r20;
  mvp[3] = -r20;
  // Column 1
  mvp[4] = px * r01;
  mvp[5] = py * r11;
  mvp[6] = pz * r21;
  mvp[7] = -r21;
  // Column 2
  mvp[8] = px * r02;
  mvp[9] = py * r12;
  mvp[10] = pz * r22;
  mvp[11] = -r22;
  // Column 3
  mvp[12] = px * tx;
  mvp[13] = py * ty;
  mvp[14] = pz * tz + pw;
  mvp[15] = -tz;

  return { mvp, rotMat };
}

interface GpuPartBuffers {
  part: Mesh3DPart;
  vao: WebGLVertexArrayObject | null;
  posBuf: WebGLBuffer | null;
  normBuf: WebGLBuffer | null;
  uvBuf: WebGLBuffer | null;
  idxBuf: WebGLBuffer | null;
  wireBuf: WebGLBuffer | null;
  indexCount: number;
  wireCount: number;
  hasUv: boolean;
  texture: WebGLTexture | null;
  loadedUrl: string | null;
  color: [number, number, number];
}

const VS_SRC = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPos;
layout(location = 1) in vec3 aNorm;
layout(location = 2) in vec2 aUv;

uniform mat4 uMvp;
uniform mat3 uRot;

out vec3 vNormal;
out vec2 vUv;

void main() {
  vNormal = uRot * aNorm;
  vUv = aUv;
  gl_Position = uMvp * vec4(aPos, 1.0);
}`;

const FS_SRC = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec2 vUv;

uniform sampler2D uTex;
uniform int uUseTex;
uniform int uAlphaCutout;
uniform int uIsWire;
uniform vec3 uBaseColor;

out vec4 outColor;

void main() {
  if (uIsWire == 1) {
    outColor = vec4(0.49, 0.83, 0.99, 0.68);
    return;
  }

  vec3 N = normalize(vNormal);
  if (!gl_FrontFacing) N = -N;

  // Crisp studio 3-point lighting (two-sided, never dark or culled)
  vec3 L1 = normalize(vec3(0.45, 0.72, 0.78));
  vec3 L2 = normalize(vec3(-0.65, 0.25, 0.45));
  vec3 L3 = normalize(vec3(0.0, -0.55, -0.75));
  float diff1 = max(dot(N, L1), 0.0);
  float diff2 = max(dot(N, L2), 0.0) * 0.38;
  float diff3 = max(dot(N, L3), 0.0) * 0.22;
  float shade = clamp(0.42 + diff1 * 0.62 + diff2 + diff3, 0.28, 1.12);

  if (uUseTex == 1) {
    vec4 texel = texture(uTex, vUv);
    if (uAlphaCutout == 1 && texel.a < 0.35) discard;
    // Keep painted albedo vibrant while revealing 3D form
    vec3 lit = texel.rgb * (0.52 + 0.52 * shade);
    outColor = vec4(lit, 1.0);
  } else {
    outColor = vec4(uBaseColor * shade, 1.0);
  }
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

function createProgram(gl: WebGL2RenderingContext): WebGLProgram | null {
  const vs = compileShader(gl, gl.VERTEX_SHADER, VS_SRC);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FS_SRC);
  if (!vs || !fs) return null;
  const prog = gl.createProgram();
  if (!prog) return null;
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

function loadUrlIntoGlTexture(
  gl: WebGL2RenderingContext,
  url: string,
  onReady: (tex: WebGLTexture) => void
): void {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    if (gl.isContextLost()) return;
    const tex = gl.createTexture();
    if (!tex) return;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    // MHW UVs use DirectX top-left origin (v=0 at top), matching UNPACK_FLIP_Y_WEBGL = false
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    onReady(tex);
  };
  img.src = url;
}

export function initWebGLMeshViewer(
  canvas: HTMLCanvasElement,
  wrap: HTMLElement,
  mesh: ParsedMesh3D,
  options?: {
    initialMode?: MeshViewMode;
    alphaCutout?: boolean;
  }
): MeshViewerController | null {
  const gl = canvas.getContext('webgl2', {
    antialias: true,
    alpha: false,
    depth: true,
    preserveDrawingBuffer: false,
  });
  if (!gl) return null;

  const program = createProgram(gl);
  if (!program) return null;

  const uMvp = gl.getUniformLocation(program, 'uMvp');
  const uRot = gl.getUniformLocation(program, 'uRot');
  const uUseTex = gl.getUniformLocation(program, 'uUseTex');
  const uAlphaCutout = gl.getUniformLocation(program, 'uAlphaCutout');
  const uIsWire = gl.getUniformLocation(program, 'uIsWire');
  const uBaseColor = gl.getUniformLocation(program, 'uBaseColor');

  const parts = buildMeshParts(mesh);
  const gpuParts: GpuPartBuffers[] = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part.positions.length || !part.indices.length) continue;

    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);

    const posBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, part.positions, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

    const normBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
    gl.bufferData(gl.ARRAY_BUFFER, part.normals, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);

    let uvBuf: WebGLBuffer | null = null;
    const hasUv = Boolean(part.uvs && part.uvs.length === (part.positions.length / 3) * 2);
    if (hasUv && part.uvs) {
      uvBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
      gl.bufferData(gl.ARRAY_BUFFER, part.uvs, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
    } else {
      gl.disableVertexAttribArray(2);
      gl.vertexAttrib2f(2, 0, 0);
    }

    const idxBuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, part.indices, gl.STATIC_DRAW);

    const wireData = buildWireIndices(part.indices);
    const wireBuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, wireBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, wireData, gl.STATIC_DRAW);

    gl.bindVertexArray(null);

    const color = MATERIAL_PALETTE[Math.abs(part.materialId) % MATERIAL_PALETTE.length];
    gpuParts.push({
      part,
      vao,
      posBuf,
      normBuf,
      uvBuf,
      idxBuf,
      wireBuf,
      indexCount: part.indices.length,
      wireCount: wireData.length,
      hasUv,
      texture: null,
      loadedUrl: null,
      color,
    });
  }

  let viewMode: MeshViewMode = options?.initialMode || 'texture';
  let alphaCutout = options?.alphaCutout !== false;
  const defaultRotY = mesh.format === 'MOD3' ? 0.0 : 0.55;
  const defaultRotX = mesh.format === 'MOD3' ? 0.12 : 0.25;
  let rotY = defaultRotY;
  let rotX = defaultRotX;
  let panX = 0;
  let panY = 0;
  let zoom = 1.0;
  let destroyed = false;
  let rafId = 0;

  const draw = () => {
    rafId = 0;
    if (destroyed || gl.isContextLost()) return;
    const rect = wrap.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    gl.viewport(0, 0, w, h);
    gl.clearColor(0.082, 0.102, 0.141, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.CULL_FACE);

    gl.useProgram(program);
    const { mvp, rotMat } = buildMvpAndNormal(rotY, rotX, panX, panY, zoom, w / h);
    gl.uniformMatrix4fv(uMvp, false, mvp);
    gl.uniformMatrix3fv(uRot, false, rotMat);
    gl.uniform1i(uAlphaCutout, alphaCutout ? 1 : 0);

    for (let i = 0; i < gpuParts.length; i++) {
      const gp = gpuParts[i];
      gl.bindVertexArray(gp.vao);

      if (viewMode === 'wireframe') {
        // Subtle dark depth pass first so back wireframe stays readable
        gl.enable(gl.POLYGON_OFFSET_FILL);
        gl.polygonOffset(1.0, 1.0);
        gl.uniform1i(uIsWire, 0);
        gl.uniform1i(uUseTex, 0);
        gl.uniform3f(uBaseColor, 0.14, 0.17, 0.23);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gp.idxBuf);
        gl.drawElements(gl.TRIANGLES, gp.indexCount, gl.UNSIGNED_INT, 0);
        gl.disable(gl.POLYGON_OFFSET_FILL);

        gl.uniform1i(uIsWire, 1);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gp.wireBuf);
        gl.drawElements(gl.LINES, gp.wireCount, gl.UNSIGNED_INT, 0);
      } else {
        gl.uniform1i(uIsWire, 0);
        const useTexture = viewMode === 'texture' && gp.hasUv && gp.texture !== null;
        if (useTexture && gp.texture) {
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, gp.texture);
          gl.uniform1i(uUseTex, 1);
        } else {
          gl.uniform1i(uUseTex, 0);
          if (viewMode === 'material') {
            gl.uniform3f(uBaseColor, gp.color[0], gp.color[1], gp.color[2]);
          } else {
            // Soft clean neutral tint per material in texture mode when texture isn't matched
            const tint = gp.color;
            gl.uniform3f(
              uBaseColor,
              0.52 + tint[0] * 0.26,
              0.54 + tint[1] * 0.24,
              0.58 + tint[2] * 0.24
            );
          }
        }
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gp.idxBuf);
        gl.drawElements(gl.TRIANGLES, gp.indexCount, gl.UNSIGNED_INT, 0);
      }
    }
    gl.bindVertexArray(null);
  };

  const scheduleDraw = () => {
    if (!rafId && !destroyed) {
      rafId = requestAnimationFrame(draw);
    }
  };

  const syncTextures = () => {
    for (const gp of gpuParts) {
      const url = gp.part.textureUrl || null;
      if (url && url !== gp.loadedUrl) {
        gp.loadedUrl = url;
        loadUrlIntoGlTexture(gl, url, (tex) => {
          if (destroyed) {
            gl.deleteTexture(tex);
            return;
          }
          if (gp.texture) gl.deleteTexture(gp.texture);
          gp.texture = tex;
          scheduleDraw();
        });
      }
    }
  };

  syncTextures();
  scheduleDraw();

  // Pointer interactions: Left-drag = natural orbit (follows mouse), Right-drag or Shift+drag = Pan, Wheel = Zoom
  let modeDrag: 'none' | 'orbit' | 'pan' = 'none';
  let sx = 0, sy = 0, oy = rotY, ox = rotX, opx = panX, opy = panY;

  const onPointerDown = (e: PointerEvent) => {
    if (e.button === 2 || e.button === 1 || e.shiftKey) {
      modeDrag = 'pan';
    } else {
      modeDrag = 'orbit';
    }
    sx = e.clientX;
    sy = e.clientY;
    oy = rotY;
    ox = rotX;
    opx = panX;
    opy = panY;
    try {
      wrap.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events
    }
  };

  const onPointerMove = (e: PointerEvent) => {
    if (modeDrag === 'none') return;
    const dx = e.clientX - sx;
    const dy = e.clientY - sy;
    if (modeDrag === 'orbit') {
      rotY = oy + dx * 0.0095;
      rotX = Math.max(-1.52, Math.min(1.52, ox + dy * 0.0095));
    } else {
      const rect = wrap.getBoundingClientRect();
      const panScale = 2.4 / (Math.max(120, Math.min(rect.width, rect.height)) * Math.max(0.3, zoom));
      panX = opx + dx * panScale;
      panY = opy - dy * panScale;
    }
    scheduleDraw();
  };

  const onPointerUp = () => {
    modeDrag = 'none';
  };

  const onContextMenu = (e: MouseEvent) => {
    e.preventDefault();
  };

  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    zoom = Math.max(0.35, Math.min(8.0, zoom * (e.deltaY < 0 ? 1.14 : 0.88)));
    scheduleDraw();
  };

  wrap.addEventListener('pointerdown', onPointerDown);
  wrap.addEventListener('pointermove', onPointerMove);
  wrap.addEventListener('pointerup', onPointerUp);
  wrap.addEventListener('pointercancel', onPointerUp);
  wrap.addEventListener('contextmenu', onContextMenu);
  wrap.addEventListener('wheel', onWheel, { passive: false });

  let resizeObs: ResizeObserver | null = null;
  if ('ResizeObserver' in window) {
    resizeObs = new ResizeObserver(() => scheduleDraw());
    resizeObs.observe(wrap);
  }

  return {
    setMode(m: MeshViewMode) {
      viewMode = m;
      scheduleDraw();
    },
    setAlphaCutout(enabled: boolean) {
      alphaCutout = enabled;
      scheduleDraw();
    },
    resetView() {
      rotY = defaultRotY;
      rotX = defaultRotX;
      panX = 0;
      panY = 0;
      zoom = 1.0;
      scheduleDraw();
    },
    refreshTextures() {
      syncTextures();
      scheduleDraw();
    },
    destroy() {
      destroyed = true;
      if (rafId) cancelAnimationFrame(rafId);
      if (resizeObs) resizeObs.disconnect();
      wrap.removeEventListener('pointerdown', onPointerDown);
      wrap.removeEventListener('pointermove', onPointerMove);
      wrap.removeEventListener('pointerup', onPointerUp);
      wrap.removeEventListener('pointercancel', onPointerUp);
      wrap.removeEventListener('contextmenu', onContextMenu);
      wrap.removeEventListener('wheel', onWheel);
      if (!gl.isContextLost()) {
        for (const gp of gpuParts) {
          if (gp.texture) gl.deleteTexture(gp.texture);
          if (gp.posBuf) gl.deleteBuffer(gp.posBuf);
          if (gp.normBuf) gl.deleteBuffer(gp.normBuf);
          if (gp.uvBuf) gl.deleteBuffer(gp.uvBuf);
          if (gp.idxBuf) gl.deleteBuffer(gp.idxBuf);
          if (gp.wireBuf) gl.deleteBuffer(gp.wireBuf);
          if (gp.vao) gl.deleteVertexArray(gp.vao);
        }
        gl.deleteProgram(program);
      }
    },
  };
}

// Shared offscreen WebGL2 context for mini hover snapshots (avoids hitting browser WebGL context limits)
let miniGlCanvas: HTMLCanvasElement | null = null;
let miniGl: WebGL2RenderingContext | null = null;
let miniProgram: WebGLProgram | null = null;

function ensureMiniGl(): { canvas: HTMLCanvasElement; gl: WebGL2RenderingContext; program: WebGLProgram } | null {
  if (miniGl && miniProgram && miniGlCanvas && !miniGl.isContextLost()) {
    return { canvas: miniGlCanvas, gl: miniGl, program: miniProgram };
  }
  miniGlCanvas = document.createElement('canvas');
  miniGlCanvas.width = 664;
  miniGlCanvas.height = 448;
  miniGl = miniGlCanvas.getContext('webgl2', {
    antialias: true,
    alpha: false,
    depth: true,
    preserveDrawingBuffer: true,
  });
  if (!miniGl) return null;
  miniProgram = createProgram(miniGl);
  if (!miniProgram) return null;
  return { canvas: miniGlCanvas, gl: miniGl, program: miniProgram };
}

// One-shot crisp WebGL2 snapshot for hover popover mini 3D previews (zero holes, real textures!)
export function renderMiniMeshSnapshot(canvas: HTMLCanvasElement, mesh: ParsedMesh3D): boolean {
  const ctx2d = canvas.getContext('2d');
  if (!ctx2d) return false;
  const mini = ensureMiniGl();
  if (!mini) return false;
  const { canvas: glCanvas, gl, program } = mini;

  const w = Math.max(1, Math.round((canvas.clientWidth || 332) * Math.min(window.devicePixelRatio || 1, 2)));
  const h = Math.max(1, Math.round((canvas.clientHeight || 224) * Math.min(window.devicePixelRatio || 1, 2)));
  canvas.width = w;
  canvas.height = h;
  if (glCanvas.width !== w || glCanvas.height !== h) {
    glCanvas.width = w;
    glCanvas.height = h;
  }

  const uMvp = gl.getUniformLocation(program, 'uMvp');
  const uRot = gl.getUniformLocation(program, 'uRot');
  const uUseTex = gl.getUniformLocation(program, 'uUseTex');
  const uAlphaCutout = gl.getUniformLocation(program, 'uAlphaCutout');
  const uIsWire = gl.getUniformLocation(program, 'uIsWire');
  const uBaseColor = gl.getUniformLocation(program, 'uBaseColor');

  const parts = buildMeshParts(mesh);
  const rotY = mesh.format === 'MOD3' ? 0.25 : 0.6;
  const rotX = 0.14;
  const { mvp, rotMat } = buildMvpAndNormal(rotY, rotX, 0, 0, 1.05, w / h);

  const renderFrame = (texMap: Map<number, WebGLTexture>) => {
    if (gl.isContextLost()) return;
    gl.viewport(0, 0, w, h);
    gl.clearColor(0.082, 0.102, 0.141, 1.0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.CULL_FACE);

    gl.useProgram(program);
    gl.uniformMatrix4fv(uMvp, false, mvp);
    gl.uniformMatrix3fv(uRot, false, rotMat);
    gl.uniform1i(uAlphaCutout, 1);
    gl.uniform1i(uIsWire, 0);

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part.positions.length || !part.indices.length) continue;

      const posBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, posBuf);
      gl.bufferData(gl.ARRAY_BUFFER, part.positions, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

      const normBuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, normBuf);
      gl.bufferData(gl.ARRAY_BUFFER, part.normals, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);

      let uvBuf: WebGLBuffer | null = null;
      const tex = texMap.get(i) || null;
      if (tex && part.uvs && part.uvs.length === (part.positions.length / 3) * 2) {
        uvBuf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, uvBuf);
        gl.bufferData(gl.ARRAY_BUFFER, part.uvs, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(2);
        gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.uniform1i(uUseTex, 1);
      } else {
        gl.disableVertexAttribArray(2);
        gl.vertexAttrib2f(2, 0, 0);
        gl.uniform1i(uUseTex, 0);
        const col = MATERIAL_PALETTE[Math.abs(part.materialId) % MATERIAL_PALETTE.length];
        gl.uniform3f(uBaseColor, 0.52 + col[0] * 0.28, 0.54 + col[1] * 0.26, 0.58 + col[2] * 0.26);
      }

      const idxBuf = gl.createBuffer();
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuf);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, part.indices, gl.STATIC_DRAW);
      gl.drawElements(gl.TRIANGLES, part.indices.length, gl.UNSIGNED_INT, 0);

      gl.deleteBuffer(posBuf);
      gl.deleteBuffer(normBuf);
      if (uvBuf) gl.deleteBuffer(uvBuf);
      gl.deleteBuffer(idxBuf);
    }
    gl.flush();
    ctx2d.clearRect(0, 0, w, h);
    ctx2d.drawImage(glCanvas, 0, 0, w, h);
  };

  const texMap = new Map<number, WebGLTexture>();
  renderFrame(texMap);

  const pendingUrls = parts.map((p, idx) => ({ idx, url: p.textureUrl })).filter((x): x is { idx: number; url: string } => Boolean(x.url));
  if (pendingUrls.length > 0) {
    let remaining = pendingUrls.length;
    for (const item of pendingUrls) {
      loadUrlIntoGlTexture(gl, item.url, (tex) => {
        texMap.set(item.idx, tex);
        if (canvas.isConnected) {
          renderFrame(texMap);
        }
        remaining -= 1;
        if (remaining <= 0 && !gl.isContextLost()) {
          texMap.forEach((t) => gl.deleteTexture(t));
          texMap.clear();
        }
      });
    }
  }
  return true;
}
