import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import { buildTarGzBlob } from './archiveEngine';

export interface SampleFileSeedVersion {
  ver: number;
  time: string;
  note: string;
  docRev: string;
  milestone?: boolean;
  file: File;
}

export interface SampleFileSeed {
  id: string;
  folderId: string;
  alsoIn: string[];
  colorTag?: 'red' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple';
  modifiedOffsetHours: number;
  versions: SampleFileSeedVersion[];
}

// ============================================================================
// 1. MULTI-SHEET ARCHITECTURAL CAD DXF GENERATOR (4 AUTO-DETECTED FRAMES)
// ============================================================================
function buildArchitecturalDxf(variant: 'v2' | 'v1'): string {
  const out: string[] = ['0', 'SECTION', '2', 'ENTITIES'];

  const addLine = (x1: number, y1: number, x2: number, y2: number, layer: string, aci: number) => {
    out.push('0', 'LINE', '8', layer, '62', String(aci), '10', x1.toFixed(1), '20', y1.toFixed(1), '11', x2.toFixed(1), '21', y2.toFixed(1));
  };

  const addRect = (x: number, y: number, w: number, h: number, layer: string, aci: number) => {
    out.push(
      '0', 'LWPOLYLINE', '8', layer, '62', String(aci), '90', '4', '70', '1',
      '10', x.toFixed(1), '20', y.toFixed(1),
      '10', (x + w).toFixed(1), '20', y.toFixed(1),
      '10', (x + w).toFixed(1), '20', (y + h).toFixed(1),
      '10', x.toFixed(1), '20', (y + h).toFixed(1)
    );
  };

  const addCircle = (cx: number, cy: number, r: number, layer: string, aci: number) => {
    out.push('0', 'CIRCLE', '8', layer, '62', String(aci), '10', cx.toFixed(1), '20', cy.toFixed(1), '40', r.toFixed(1));
  };

  const addArc = (cx: number, cy: number, r: number, sa: number, ea: number, layer: string, aci: number) => {
    out.push('0', 'ARC', '8', layer, '62', String(aci), '10', cx.toFixed(1), '20', cy.toFixed(1), '40', r.toFixed(1), '50', String(sa), '51', String(ea));
  };

  const addText = (x: number, y: number, h: number, text: string, layer: string, aci: number) => {
    out.push('0', 'TEXT', '8', layer, '62', String(aci), '10', x.toFixed(1), '20', y.toFixed(1), '40', String(h), '1', text);
  };

  // Helper: draw base structural shell & grid inside each frame at origin (ox, oy)
  const drawFrameAndBaseShell = (ox: number, oy: number, title: string, sheetCode: string) => {
    const fw = 12800;
    const fh = 8800;
    // Outer + inner A1 title frame
    addRect(ox, oy, fw, fh, '图框', 8);
    addRect(ox + 180, oy + 180, fw - 360, fh - 360, '图框', 7);
    // Title block bottom-right
    addRect(ox + fw - 3600, oy + 180, 3420, 920, '图框', 7);
    addLine(ox + fw - 3600, oy + 640, ox + fw - 180, oy + 640, '图框', 8);
    addText(ox + fw - 3440, oy + 760, 210, title, '图框', 7);
    addText(ox + fw - 3440, oy + 320, 145, `静安艺术馆一层 · ${sheetCode} · 1:100`, '图框', 8);
    addText(ox + 420, oy + fh - 560, 240, title, '图框', 7);

    // Architectural grid axes (A-D horizontal, 1-5 vertical)
    const bx = ox + 1600;
    const by = oy + 1800;
    const colXs = [0, 2400, 4800, 7200, 9600];
    const rowYs = [0, 2000, 4000, 5600];

    colXs.forEach((dx, idx) => {
      addLine(bx + dx, by - 550, bx + dx, by + 6150, '轴线标注', 3);
      addCircle(bx + dx, by - 820, 240, '轴线标注', 3);
      addText(bx + dx - 70, by - 900, 170, String(idx + 1), '轴线标注', 3);
    });
    const rowLabels = ['A', 'B', 'C', 'D'];
    rowYs.forEach((dy, idx) => {
      addLine(bx - 550, by + dy, bx + 10150, by + dy, '轴线标注', 3);
      addCircle(bx - 820, by + dy, 240, '轴线标注', 3);
      addText(bx - 890, by + dy - 75, 170, rowLabels[idx], '轴线标注', 3);
    });

    // Outer load-bearing walls (double-line 240mm wall)
    addRect(bx, by, 9600, 5600, '墙体_原结构', 7);
    addRect(bx + 240, by + 240, 9120, 5120, '墙体_原结构', 7);
    // Structural columns 450x450
    for (const dx of colXs) {
      for (const dy of [0, 5600]) {
        addRect(bx + dx - 225, by + dy - 225, 450, 450, '墙体_原结构', 7);
      }
    }
    // Interior center columns
    addRect(bx + 2400 - 200, by + 2000 - 200, 400, 400, '墙体_原结构', 7);
    addRect(bx + 7200 - 200, by + 2000 - 200, 400, 400, '墙体_原结构', 7);
    addRect(bx + 2400 - 200, by + 4000 - 200, 400, 400, '墙体_原结构', 7);
    addRect(bx + 7200 - 200, by + 4000 - 200, 400, 400, '墙体_原结构', 7);

    return { bx, by };
  };

  const gapX = 14800;
  const gapY = 10800;

  // --- SHEET 1: 拆墙砌墙定位图 (Top-Left) ---
  {
    const { bx, by } = drawFrameAndBaseShell(0, gapY, '01 拆墙砌墙定位图', 'A-01');
    // Demolished walls (ACI 1 = Red) with X hatching
    const drawDemoWall = (x: number, y: number, w: number, h: number) => {
      addRect(x, y, w, h, '墙体_拆除', 1);
      addLine(x, y, x + w, y + h, '墙体_拆除', 1);
      addLine(x + w, y, x, y + h, '墙体_拆除', 1);
    };
    drawDemoWall(bx + 2400, by + 240, 200, 1760);
    drawDemoWall(bx + 4600, by + 2000, 2600, 200);
    drawDemoWall(bx + 7000, by + 4000, 200, 1360);
    addText(bx + 2700, by + 1000, 160, '拆除原砌体墙 200mm', '墙体_拆除', 1);
    addText(bx + 4850, by + 2350, 160, '打通中庭共享展厅', '墙体_拆除', 1);

    // New masonry/gypsum partition walls (ACI 5 = Blue)
    addRect(bx + 240, by + 3820, 2160, 180, '墙体_新建', 5);
    addRect(bx + 7200, by + 240, 180, 1760, '墙体_新建', 5);
    addRect(bx + 7380, by + 1820, 2020, 180, '墙体_新建', 5);
    if (variant === 'v2') {
      // V2 refinement: curved reception backdrop + tea room partition
      addRect(bx + 7200, by + 3820, 2160, 180, '墙体_新建', 5);
      addArc(bx + 4800, by + 4850, 1150, 180, 360, '墙体_新建', 5);
      addText(bx + 7520, by + 4220, 155, '新建轻钢龙骨隔墙 180mm', '墙体_新建', 5);
    }
    addText(bx + 420, by + 4220, 155, '新建洞石饰面墙', '墙体_新建', 5);
    addText(bx + 7520, by + 950, 155, '新建设备间与茶水间', '墙体_新建', 5);
  }

  // --- SHEET 2: 平面布置图 (Top-Right) ---
  {
    const { bx, by } = drawFrameAndBaseShell(gapX, gapY, '02 平面布置图', 'A-02');
    // Spiral Atrium Staircase at center (4800, 2900)
    const sx = bx + 4800;
    const sy = by + 2950;
    addCircle(sx, sy, 1280, '平面家具', 4);
    addCircle(sx, sy, 480, '平面家具', 4);
    for (let deg = 0; deg < 270; deg += 15) {
      const rad = (deg * Math.PI) / 180;
      addLine(
        sx + Math.cos(rad) * 480,
        sy + Math.sin(rad) * 480,
        sx + Math.cos(rad) * 1280,
        sy + Math.sin(rad) * 1280,
        '平面家具',
        4
      );
    }
    addText(sx - 420, sy - 1650, 165, '中庭旋转楼梯', '平面家具', 4);

    // Reception desk & seating lounge (West wing)
    addRect(bx + 620, by + 880, 1380, 560, '平面家具', 4);
    addRect(bx + 620, by + 2350, 1240, 480, '平面家具', 4);
    addRect(bx + 620, by + 3060, 1240, 320, '平面家具', 4);
    addText(bx + 760, by + 1080, 145, '导览接待台', '平面家具', 4);
    addText(bx + 820, by + 2520, 145, '南向休息区', '平面家具', 4);

    // Exhibition plinths (East wing)
    addRect(bx + 7560, by + 2420, 1420, 680, '平面家具', 4);
    addRect(bx + 7560, by + 3560, 1420, 680, '平面家具', 4);
    addText(bx + 7800, by + 2690, 145, '雕塑展台 A', '平面家具', 4);
    addText(bx + 7800, by + 3830, 145, '雕塑展台 B', '平面家具', 4);

    // Entry door swing arc
    addArc(bx + 4200, by + 240, 900, 0, 90, '平面家具', 4);
    addArc(bx + 5400, by + 240, 900, 90, 180, '平面家具', 4);
    addText(bx + 4320, by + 560, 150, '主入口大堂', '轴线标注', 3);
  }

  // --- SHEET 3: 天花灯具布置图 (Bottom-Left) ---
  {
    const { bx, by } = drawFrameAndBaseShell(0, 0, '03 天花灯具布置图', 'A-03');
    // Skylight ceiling louver grid in center
    const lx = bx + 2800;
    const ly = by + 1100;
    addRect(lx, ly, 4000, 3400, '天花格栅', 2);
    for (let x = lx + 250; x < lx + 4000; x += 250) {
      addLine(x, ly, x, ly + 3400, '天花格栅', 2);
    }
    addText(lx + 1100, ly + 3580, 160, '中庭电动调光天窗格栅 CH=7200', '天花格栅', 2);

    // Perimeter recessed cove ceiling
    addRect(bx + 540, by + 540, 8520, 4520, '天花格栅', 2);

    // Track spotlights (ACI 30 = Orange)
    const spotRows = [
      { y: by + 840, xs: [1000, 1800, 2600, 3400, 6200, 7000, 7800, 8600] },
      { y: by + 4760, xs: [1000, 1800, 2600, 3400, 4800, 6200, 7000, 7800, 8600] },
    ];
    for (const row of spotRows) {
      addLine(bx + 800, row.y, bx + 8800, row.y, '灯具点位', 30);
      for (const dx of row.xs) {
        addCircle(bx + dx, row.y, 110, '灯具点位', 30);
        addLine(bx + dx - 80, row.y - 80, bx + dx + 80, row.y + 80, '灯具点位', 30);
      }
    }
    // Linear wall-washers along East & West gallery walls
    addLine(bx + 420, by + 900, bx + 420, by + 4700, '灯具点位', 30);
    addLine(bx + 9180, by + 900, bx + 9180, by + 4700, '灯具点位', 30);
    addText(bx + 700, by + 4960, 145, '3000K Ra97 磁吸洗墙轨道灯带', '灯具点位', 30);
  }

  // --- SHEET 4: 立面索引与地面铺装图 (Bottom-Right) ---
  {
    const { bx, by } = drawFrameAndBaseShell(gapX, 0, '04 立面索引与地面铺装图', 'A-04');
    // Travertine stone tile paving grid 800x800mm
    for (let x = bx + 400; x <= bx + 9200; x += 800) {
      addLine(x, by + 300, x, by + 5300, '天花格栅', 8);
    }
    for (let y = by + 400; y <= by + 5200; y += 800) {
      addLine(bx + 300, y, bx + 9300, y, '天花格栅', 8);
    }
    // Elevation Index Markers (ACI 6 = Magenta)
    const drawElevIndex = (cx: number, cy: number, code: string) => {
      addCircle(cx, cy, 320, '立面索引', 6);
      addLine(cx - 320, cy, cx + 320, cy, '立面索引', 6);
      addLine(cx, cy - 320, cx, cy + 320, '立面索引', 6);
      addText(cx - 90, cy + 65, 140, code, '立面索引', 6);
      addText(cx - 115, cy - 220, 120, 'E01', '立面索引', 6);
    };
    drawElevIndex(bx + 2600, by + 2800, 'A');
    drawElevIndex(bx + 4800, by + 2800, 'B');
    drawElevIndex(bx + 7000, by + 2800, 'C');
    addText(bx + 3300, by + 950, 155, '意大利罗马洞石 800x800 亚光对缝铺贴', '立面索引', 6);
  }

  out.push('0', 'ENDSEC', '0', 'EOF');
  return out.join('\n');
}

// ============================================================================
// 2. 3D MODELS: WAVEFRONT OBJ (SPIRAL ATRIUM STAIR) + STL (LAMP) + GLTF (PBR)
// ============================================================================
function buildSpiralStairObj(): string {
  const verts: string[] = [];
  const faces: string[] = [];
  let vOffset = 0;

  const addBox = (
    cx: number,
    cy: number,
    cz: number,
    sx: number,
    sy: number,
    sz: number,
    rotY = 0
  ) => {
    const cos = Math.cos(rotY);
    const sin = Math.sin(rotY);
    const hx = sx / 2;
    const hy = sy / 2;
    const hz = sz / 2;
    const corners = [
      [-hx, -hy, -hz],
      [hx, -hy, -hz],
      [hx, hy, -hz],
      [-hx, hy, -hz],
      [-hx, -hy, hz],
      [hx, -hy, hz],
      [hx, hy, hz],
      [-hx, hy, hz],
    ];
    for (const [lx, ly, lz] of corners) {
      const rx = lx * cos - lz * sin + cx;
      const rz = lx * sin + lz * cos + cz;
      verts.push(`v ${rx.toFixed(4)} ${(ly + cy).toFixed(4)} ${rz.toFixed(4)}`);
    }
    const idx = (i: number) => vOffset + i;
    const boxFaces = [
      [1, 3, 2], [1, 4, 3],
      [5, 6, 7], [5, 7, 8],
      [1, 2, 6], [1, 6, 5],
      [4, 8, 7], [4, 7, 3],
      [1, 5, 8], [1, 8, 4],
      [2, 3, 7], [2, 7, 6],
    ];
    for (const [a, b, c] of boxFaces) {
      faces.push(`f ${idx(a)} ${idx(b)} ${idx(c)}`);
    }
    vOffset += 8;
  };

  const addCylinder = (cx: number, y0: number, y1: number, cz: number, r: number, segs: number) => {
    const botStart = vOffset + 1;
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      verts.push(`v ${(cx + Math.cos(a) * r).toFixed(4)} ${y0.toFixed(4)} ${(cz + Math.sin(a) * r).toFixed(4)}`);
    }
    const topStart = vOffset + 1 + segs;
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      verts.push(`v ${(cx + Math.cos(a) * r).toFixed(4)} ${y1.toFixed(4)} ${(cz + Math.sin(a) * r).toFixed(4)}`);
    }
    const botCenter = vOffset + 1 + segs * 2;
    verts.push(`v ${cx.toFixed(4)} ${y0.toFixed(4)} ${cz.toFixed(4)}`);
    const topCenter = botCenter + 1;
    verts.push(`v ${cx.toFixed(4)} ${y1.toFixed(4)} ${cz.toFixed(4)}`);

    for (let i = 0; i < segs; i++) {
      const next = (i + 1) % segs;
      const b0 = botStart + i;
      const b1 = botStart + next;
      const t0 = topStart + i;
      const t1 = topStart + next;
      faces.push(`f ${b0} ${b1} ${t1}`);
      faces.push(`f ${b0} ${t1} ${t0}`);
      faces.push(`f ${botCenter} ${b1} ${b0}`);
      faces.push(`f ${topCenter} ${t0} ${t1}`);
    }
    vOffset += segs * 2 + 2;
  };

  const lines: string[] = [
    '# 静安艺术馆 · 中庭旋转楼梯雕塑体块',
    '# Generated for Qingxia 3D Preview (Multi-Part)',
  ];
  const emitPart = (partName: string, fn: () => void) => {
    verts.length = 0;
    faces.length = 0;
    fn();
    lines.push(`o ${partName}`);
    lines.push(...verts);
    lines.push(...faces);
  };

  // Part 1: Base gallery plinth
  emitPart('底座台基_BasePlinth', () => {
    addCylinder(0, -0.18, 0, 0, 2.35, 32);
  });

  // Part 2: Central travertine core column
  emitPart('中庭承重柱_CoreColumn', () => {
    addCylinder(0, 0, 3.85, 0, 0.36, 20);
  });

  // Part 3: Upper landing ring platform
  emitPart('二层观景平台_UpperLanding', () => {
    addBox(-1.15, 3.65, -0.95, 1.85, 0.14, 1.35, 0);
  });

  // Part 4: 24 sculptural cantilevered spiral treads
  const steps = 24;
  emitPart('悬挑螺旋踏步_SpiralTreads', () => {
    for (let i = 0; i < steps; i++) {
      const t = i / (steps - 1);
      const angle = t * Math.PI * 1.55;
      const y = 0.14 + t * 3.45;
      const midR = 1.05;
      addBox(Math.cos(angle) * midR, y, Math.sin(angle) * midR, 1.35, 0.085, 0.42, -angle);
    }
  });

  // Part 5: Outer slender balustrade posts + curved handrail
  emitPart('外侧栏杆扶手_OuterBalustrade', () => {
    const postR = 1.66;
    for (let i = 0; i < steps; i++) {
      const t = i / (steps - 1);
      const angle = t * Math.PI * 1.55;
      const y = 0.14 + t * 3.45;
      addBox(Math.cos(angle) * postR, y + 0.48, Math.sin(angle) * postR, 0.05, 0.92, 0.05, -angle);
      if (i < steps - 1) {
        const nextAngle = ((i + 1) / (steps - 1)) * Math.PI * 1.55;
        const midA = (angle + nextAngle) / 2;
        addBox(Math.cos(midA) * postR, y + 0.96, Math.sin(midA) * postR, 0.07, 0.07, 0.38, -midA);
      }
    }
  });

  return `${lines.join('\n')}\n`;
}

function buildLampStl(): string {
  // Revolved profile [radius, y] for Lumen industrial table lamp
  const profile: Array<[number, number]> = [
    [0.001, 0.0],
    [0.85, 0.0],
    [0.85, 0.22],
    [0.72, 0.26],
    [0.14, 0.3],
    [0.12, 1.65],
    [0.42, 1.72],
    [0.98, 1.85],
    [1.06, 2.02],
    [0.94, 2.38],
    [0.64, 2.66],
    [0.24, 2.8],
    [0.001, 2.82],
  ];
  const segs = 28;
  const lines: string[] = ['solid LumenTableLamp'];

  const emitTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    lines.push(
      `  facet normal ${nx.toFixed(5)} ${ny.toFixed(5)} ${nz.toFixed(5)}`,
      '    outer loop',
      `      vertex ${a[0].toFixed(4)} ${a[1].toFixed(4)} ${a[2].toFixed(4)}`,
      `      vertex ${b[0].toFixed(4)} ${b[1].toFixed(4)} ${b[2].toFixed(4)}`,
      `      vertex ${c[0].toFixed(4)} ${c[1].toFixed(4)} ${c[2].toFixed(4)}`,
      '    endloop',
      '  endfacet'
    );
  };

  for (let p = 0; p < profile.length - 1; p++) {
    const [r0, y0] = profile[p];
    const [r1, y1] = profile[p + 1];
    for (let s = 0; s < segs; s++) {
      const a0 = (s / segs) * Math.PI * 2;
      const a1 = ((s + 1) / segs) * Math.PI * 2;
      const p00: [number, number, number] = [Math.cos(a0) * r0, y0, Math.sin(a0) * r0];
      const p10: [number, number, number] = [Math.cos(a1) * r0, y0, Math.sin(a1) * r0];
      const p01: [number, number, number] = [Math.cos(a0) * r1, y1, Math.sin(a0) * r1];
      const p11: [number, number, number] = [Math.cos(a1) * r1, y1, Math.sin(a1) * r1];
      emitTri(p00, p10, p11);
      emitTri(p00, p11, p01);
    }
  }
  lines.push('endsolid LumenTableLamp');
  return lines.join('\n');
}

function buildPbrReceptionDeskGltf(): string {
  // Build a crisp 2-material PBR box assembly (warm travertine monolith + anodized champagne bronze plinth)
  const buildBoxArrays = (cx: number, cy: number, cz: number, sx: number, sy: number, sz: number) => {
    const hx = sx / 2, hy = sy / 2, hz = sz / 2;
    const faceDefs: Array<{ n: [number, number, number]; pts: [number, number, number][] }> = [
      { n: [0, 0, 1], pts: [[-hx, -hy, hz], [hx, -hy, hz], [hx, hy, hz], [-hx, hy, hz]] },
      { n: [0, 0, -1], pts: [[hx, -hy, -hz], [-hx, -hy, -hz], [-hx, hy, -hz], [hx, hy, -hz]] },
      { n: [0, 1, 0], pts: [[-hx, hy, hz], [hx, hy, hz], [hx, hy, -hz], [-hx, hy, -hz]] },
      { n: [0, -1, 0], pts: [[-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz]] },
      { n: [1, 0, 0], pts: [[hx, -hy, hz], [hx, -hy, -hz], [hx, hy, -hz], [hx, hy, hz]] },
      { n: [-1, 0, 0], pts: [[-hx, -hy, -hz], [-hx, -hy, hz], [-hx, hy, hz], [-hx, hy, -hz]] },
    ];
    const pos: number[] = [];
    const norm: number[] = [];
    const idx: number[] = [];
    let min = [Infinity, Infinity, Infinity];
    let max = [-Infinity, -Infinity, -Infinity];
    let v = 0;
    for (const f of faceDefs) {
      for (const [x, y, z] of f.pts) {
        const px = x + cx, py = y + cy, pz = z + cz;
        pos.push(px, py, pz);
        norm.push(f.n[0], f.n[1], f.n[2]);
        min = [Math.min(min[0], px), Math.min(min[1], py), Math.min(min[2], pz)];
        max = [Math.max(max[0], px), Math.max(max[1], py), Math.max(max[2], pz)];
      }
      idx.push(v, v + 1, v + 2, v, v + 2, v + 3);
      v += 4;
    }
    return {
      pos: new Float32Array(pos),
      norm: new Float32Array(norm),
      idx: new Uint16Array(idx),
      min,
      max,
    };
  };

  // Part 0: Travertine upper stone monolith
  const topBox = buildBoxArrays(0, 0.62, 0, 2.8, 0.88, 0.92);
  // Part 1: Recessed brushed champagne-bronze plinth base
  const baseBox = buildBoxArrays(0, 0.09, 0, 2.46, 0.18, 0.68);

  const chunks = [
    new Uint8Array(topBox.pos.buffer),
    new Uint8Array(topBox.norm.buffer),
    new Uint8Array(topBox.idx.buffer),
    new Uint8Array(baseBox.pos.buffer),
    new Uint8Array(baseBox.norm.buffer),
    new Uint8Array(baseBox.idx.buffer),
  ];

  // Align every chunk to 4 bytes
  const offsets: number[] = [];
  let totalBytes = 0;
  for (const c of chunks) {
    const padded = (totalBytes + 3) & ~3;
    offsets.push(padded);
    totalBytes = padded + c.byteLength;
  }
  const merged = new Uint8Array(totalBytes);
  chunks.forEach((c, i) => merged.set(c, offsets[i]));

  let binStr = '';
  for (let i = 0; i < merged.length; i++) binStr += String.fromCharCode(merged[i]);
  const b64 = btoa(binStr);

  const gltf = {
    asset: { version: '2.0', generator: 'Qingxia Sample PBR Generator' },
    scene: 0,
    scenes: [{ name: 'GalleryReceptionDesk', nodes: [0] }],
    nodes: [{ name: 'ReceptionMonolith', mesh: 0 }],
    materials: [
      {
        name: 'RomanTravertineStone',
        pbrMetallicRoughness: {
          baseColorFactor: [0.89, 0.85, 0.78, 1.0],
          metallicFactor: 0.04,
          roughnessFactor: 0.72,
        },
      },
      {
        name: 'AnodizedChampagneBronze',
        pbrMetallicRoughness: {
          baseColorFactor: [0.68, 0.56, 0.42, 1.0],
          metallicFactor: 0.88,
          roughnessFactor: 0.28,
        },
      },
    ],
    meshes: [
      {
        name: 'ReceptionDeskMesh',
        primitives: [
          { attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 },
          { attributes: { POSITION: 3, NORMAL: 4 }, indices: 5, material: 1 },
        ],
      },
    ],
    buffers: [{ byteLength: totalBytes, uri: `data:application/octet-stream;base64,${b64}` }],
    bufferViews: [
      { buffer: 0, byteOffset: offsets[0], byteLength: chunks[0].byteLength, target: 34962 },
      { buffer: 0, byteOffset: offsets[1], byteLength: chunks[1].byteLength, target: 34962 },
      { buffer: 0, byteOffset: offsets[2], byteLength: chunks[2].byteLength, target: 34963 },
      { buffer: 0, byteOffset: offsets[3], byteLength: chunks[3].byteLength, target: 34962 },
      { buffer: 0, byteOffset: offsets[4], byteLength: chunks[4].byteLength, target: 34962 },
      { buffer: 0, byteOffset: offsets[5], byteLength: chunks[5].byteLength, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 24, type: 'VEC3', min: topBox.min, max: topBox.max },
      { bufferView: 1, componentType: 5126, count: 24, type: 'VEC3' },
      { bufferView: 2, componentType: 5123, count: 36, type: 'SCALAR' },
      { bufferView: 3, componentType: 5126, count: 24, type: 'VEC3', min: baseBox.min, max: baseBox.max },
      { bufferView: 4, componentType: 5126, count: 24, type: 'VEC3' },
      { bufferView: 5, componentType: 5123, count: 36, type: 'SCALAR' },
    ],
  };

  return JSON.stringify(gltf, null, 2);
}

// ============================================================================
// 3. SYNTHETIC WARM AMBIENT CHIME WAV AUDIO (16-BIT PCM)
// ============================================================================
function buildAmbientChimeWav(): Blob {
  const sampleRate = 22050;
  const durationSec = 3.2;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataBytes = numSamples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);

  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  // Gentle architectural gallery ambient Cmaj9 chord shimmer
  const freqs = [261.63, 329.63, 392.0, 493.88, 587.33];
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const attack = Math.min(1, t / 0.45);
    const release = Math.max(0, Math.min(1, (durationSec - t) / 1.2));
    const env = attack * release;
    let sample = 0;
    freqs.forEach((f, idx) => {
      const delay = idx * 0.14;
      if (t >= delay) {
        const localT = t - delay;
        const decay = Math.exp(-localT * 0.72);
        sample += Math.sin(2 * Math.PI * f * localT) * decay * (0.24 / freqs.length);
      }
    });
    const clamped = Math.max(-1, Math.min(1, sample * env * 2.2));
    view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

// ============================================================================
// 4. TEXT / VECTOR / DATA / LATEX / CODE CONTENT
// ============================================================================
const JSON_CONFIG_V2 = JSON.stringify(
  {
    project: '静安艺术馆 · 空间智能照明与环境控制',
    version: '2.4.0',
    updatedAt: '2026-12-21T14:20:00+08:00',
    protocol: {
      dimming: 'DALI-2 + DMX512',
      gatewayIp: '192.168.18.40',
      pollIntervalMs: 500,
      daylightHarvesting: true,
    },
    scenes: [
      {
        id: 'scene-morning',
        name: '晨光开馆模式',
        schedule: '09:00 - 11:30',
        targetLux: 260,
        cctKelvin: 3500,
        skylightLouverAngleDeg: 38,
        zones: { atrium: 0.65, westGallery: 0.82, teaPavilion: 0.58 },
      },
      {
        id: 'scene-midday',
        name: '正午恒照度防眩模式',
        schedule: '11:30 - 16:00',
        targetLux: 280,
        cctKelvin: 3200,
        skylightLouverAngleDeg: 64,
        zones: { atrium: 0.42, westGallery: 0.78, teaPavilion: 0.5 },
      },
      {
        id: 'scene-evening',
        name: '暮色夜展重点洗墙',
        schedule: '16:00 - 21:00',
        targetLux: 220,
        cctKelvin: 2700,
        skylightLouverAngleDeg: 90,
        zones: { atrium: 0.88, westGallery: 0.94, teaPavilion: 0.72 },
      },
    ],
    sensors: {
      luxThresholdWarning: 320,
      ugrMaxLimit: 16,
      humidityTargetPct: [45, 55],
      co2PpmMax: 850,
    },
  },
  null,
  2
);

const JSON_CONFIG_V1 = JSON.stringify(
  {
    project: '静安艺术馆 · 空间智能照明与环境控制',
    version: '2.1.0',
    updatedAt: '2026-12-15T10:10:00+08:00',
    protocol: {
      dimming: 'DALI-2',
      gatewayIp: '192.168.18.40',
      pollIntervalMs: 1000,
      daylightHarvesting: false,
    },
    scenes: [
      {
        id: 'scene-morning',
        name: '日间常规开馆',
        schedule: '09:00 - 17:00',
        targetLux: 300,
        cctKelvin: 4000,
        skylightLouverAngleDeg: 25,
        zones: { atrium: 0.75, westGallery: 0.85, teaPavilion: 0.6 },
      },
      {
        id: 'scene-evening',
        name: '夜间闭馆巡检',
        schedule: '17:00 - 21:00',
        targetLux: 180,
        cctKelvin: 3000,
        skylightLouverAngleDeg: 90,
        zones: { atrium: 0.6, westGallery: 0.7, teaPavilion: 0.45 },
      },
    ],
    sensors: {
      luxThresholdWarning: 350,
      ugrMaxLimit: 19,
      humidityTargetPct: [40, 60],
      co2PpmMax: 1000,
    },
  },
  null,
  2
);

const MARKDOWN_SPEC_V2 = `# 静安艺术馆 · 深化交付与出图规范 (V2)

> 适用阶段：施工图终审与现场精装交底  
> 维护人：建筑室内一体化项目组 · 2026年12月

## 1. 目录与命名规范

所有交付文件须统一遵循 \`模块编号_空间名称_专业内容_日期\` 命名方式，禁止出现 \`最终版_改2\` 等模糊后缀：

- **建筑平面与节点**：统一输出 \`.dwg\` / \`.dxf\` 与 \`A1 PDF\` 双格式
- **三维体块与精模**：统一以 \`.obj\` / \`.gltf\` / \`.skp\` 归档，贴图路径采用相对目录
- **主材与工程量表**：使用 \`.xlsx\` 多表结构或 \`.csv\` 导出给造价系统

## 2. 光学与材质验收底线

1. 展厅主光源统一采用 **3000K / Ra ≥ 97** 专业博物馆级光学灯具，统一眩光值 \`UGR ≤ 16\`
2. 罗马洞石采用 **800 × 800 mm 亚光密缝铺贴**，拼缝控制在 \`1.5 mm\` 以内
3. 天窗电动铝百叶须与照度传感器联动，避免强直射光直接落入书画展墙

## 3. 自动化打包脚本示例

\`\`\`bash
# 校验图纸图层并归档交付包
npx cad-audit --strict ./drawings/A-01_atrium.dxf
zip -r 静安艺术馆_终审交付包.zip ./drawings ./specs ./renders
\`\`\`

## 4. 下阶段里程碑

- **12月24日**：完成中庭旋转楼梯 1:1 扶手弧度打样确认
- **12月28日**：机电、灯光、幕墙三方综合天花点位终版会签
`;

const MARKDOWN_SPEC_V1 = `# 静安艺术馆 · 深化交付与出图规范 (V1 初稿)

> 适用阶段：方案扩初阶段  
> 维护人：建筑室内一体化项目组 · 2026年12月

## 1. 目录与命名规范

交付文件按专业分目录存放：

- **平面图纸**：输出 \`.dwg\` 与 \`PDF\`
- **渲染效果图**：输出 4K \`PNG\` 或 \`JPG\`

## 2. 光学与材质控制要点

1. 展厅光源采用 3500K / Ra ≥ 95 射灯，眩光值 \`UGR ≤ 19\`
2. 洞石地砖采用 800 × 800 mm 干挂与湿贴结合

## 3. 待确认事项

- 中庭旋转楼梯栏板玻璃透光率待二审确认
`;

const LATEX_DAYLIGHT_DOC = `\\title{静安艺术馆中庭自然采光系数与眩光控制推导}
\\author{建筑物理与照明深化组}
\\date{2026年12月}

\\section{自然采光系数（Daylight Factor）核算}
根据《建筑采光设计标准》GB 50033，美术馆一层中庭在阴天标准全云天空工况下的采光系数 $DF$ 定义为室内参考点照度 $E_i$ 与室外无遮挡水平照度 $E_o$ 之比：
\\[
DF = \\frac{E_i}{E_o} \\times 100\\% = \\frac{A_g \\cdot \\tau_w \\cdot \\theta \\cdot M}{A_{total} \\cdot (1 - R^2)}
\\]
其中天窗透光净面积 $A_g = 112\\,\\text{m}^2$，低铁夹胶玻璃透射比 $\\tau_w = 0.68$，百叶遮阳折减后实测 $DF \\approx 3.4\\%$，满足展陈柔和漫射光要求。

\\section{统一眩光值（UGR）评估}
为避免高对比度展墙产生视觉疲劳，展厅任意观察视角的统一眩光值须满足 $UGR \\le 16$：
\\begin{equation}
UGR = 8 \\log_{10} \\left( \\frac{0.25}{L_b} \\sum_{i=1}^{n} \\frac{L_i^2 \\cdot \\omega_i}{p_i^2} \\right)
\\end{equation}
通过将 3000K 轨道射灯遮光角提升至 $38^\\circ$ 并采用深黑防眩蜂窝格栅，核算最大 $UGR = 14.2$。

\\section{中庭混响时间（Sabine 公式）校验}
考虑洞石墙面与微穿孔吸声天花共同作用，中庭 500Hz 中频混响时间 $T_{60}$ 为：
\\[
T_{60} = \\frac{0.161 \\cdot V}{\\sum_{j} S_j \\alpha_j} \\approx 1.18\\,\\text{s}
\\]
该数值兼顾空间开阔听感与导览语音清晰度。
`;

const CSV_LIGHTING_CIRCUITS = `回路编号,所在区域,灯具类型,色温(K),显色指数,单灯功率(W),数量(套),总功率(W),调光协议,备注
LT-01,一层主入口大堂,深藏防眩筒灯,3000,Ra97,12,18,216,DALI-2,与迎宾感应联动
LT-02,中庭旋转楼梯,踏步嵌入式微光灯带,2700,Ra95,8,24,192,DALI-2,每级踏步防眩遮光罩
LT-03,中庭天花格栅,线性洗墙泛光灯,3500,Ra97,24,14,336,DALI-2,日间自动追光补偿
LT-04,西侧雕塑展厅,博物馆变焦轨道射灯,3000,Ra98,18,22,396,DMX512,配蜂窝防眩网格
LT-05,东侧书画展墙,偏光洗墙轨道灯,3000,Ra98,20,16,320,DALI-2,照度严格限制 ≤150lx
LT-06,南向接待客厅,定制磨砂玻璃台灯,2700,Ra97,10,6,60,0-10V,Lumen 01 联名款
LT-07,禅意茶室庭院,低位石材地脚灯,2700,Ra92,4,12,48,开关控制,IP66 户外防水
LT-08,水景外立面,水下微光柱脚投光灯,3000,Ra90,15,10,150,DMX512,IP68 防腐不锈钢
LT-09,艺术商店区,嵌入式磁吸格栅射灯,3500,Ra97,14,16,224,DALI-2,高显指突出画册色彩
LT-10,疏散与应急通道,双面超薄安全出口灯,5000,Ra80,3,14,42,消防强启,集中电源 EPS 供电`;

const SVG_FLOOR_FLOW = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 620" width="960" height="620">
  <defs>
    <pattern id="grid" width="32" height="32" patternUnits="userSpaceOnUse">
      <path d="M 32 0 L 0 0 0 32" fill="none" stroke="#eef1f6" stroke-width="1"/>
    </pattern>
    <marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#2563eb"/>
    </marker>
  </defs>
  <rect width="960" height="620" fill="#fbfcfd"/>
  <rect x="36" y="36" width="888" height="548" rx="14" fill="url(#grid)" stroke="#dde2ec" stroke-width="1.5"/>
  <!-- Title Header -->
  <text x="64" y="82" font-family="system-ui, sans-serif" font-size="20" font-weight="600" fill="#181b20">静安艺术馆 · 一层空间流线与自然光分区</text>
  <text x="64" y="106" font-family="system-ui, sans-serif" font-size="12.5" fill="#6b7280">比例 1:100 · 观众无障碍动线（蓝）与中庭天光扩散范围（暖米）</text>
  <!-- Architectural Rooms -->
  <rect x="72" y="138" width="816" height="388" fill="#ffffff" stroke="#1f2937" stroke-width="3.5"/>
  <!-- West Lounge -->
  <rect x="74" y="140" width="218" height="234" fill="#f7f4ee" stroke="#9ca3af" stroke-width="1.5"/>
  <text x="183" y="252" text-anchor="middle" font-family="system-ui, sans-serif" font-size="14" font-weight="600" fill="#374151">南向接待客厅</text>
  <text x="183" y="274" text-anchor="middle" font-family="system-ui, sans-serif" font-size="11.5" fill="#6b7280">自然侧光 · 2700K</text>
  <!-- Atrium Skylight Zone -->
  <rect x="292" y="140" width="356" height="384" fill="#fdfaf2" stroke="#d6cfc0" stroke-width="1.5" stroke-dasharray="6 4"/>
  <circle cx="470" cy="316" r="82" fill="#f3ede0" stroke="#92754f" stroke-width="2"/>
  <circle cx="470" cy="316" r="28" fill="#ffffff" stroke="#92754f" stroke-width="1.5"/>
  <text x="470" y="212" text-anchor="middle" font-family="system-ui, sans-serif" font-size="15" font-weight="600" fill="#1f2937">中庭共享光井 &amp; 旋转楼梯</text>
  <text x="470" y="424" text-anchor="middle" font-family="system-ui, sans-serif" font-size="12" fill="#85653d">天窗采光系数 DF 3.4% · UGR 14.2</text>
  <!-- East Gallery -->
  <rect x="648" y="140" width="238" height="248" fill="#f4f7fb" stroke="#9ca3af" stroke-width="1.5"/>
  <text x="767" y="252" text-anchor="middle" font-family="system-ui, sans-serif" font-size="14" font-weight="600" fill="#1e3a8a">主雕塑与书画展厅</text>
  <text x="767" y="274" text-anchor="middle" font-family="system-ui, sans-serif" font-size="11.5" fill="#64748b">3000K Ra98 轨道洗墙</text>
  <!-- Tea Courtyard -->
  <rect x="648" y="388" width="238" height="136" fill="#f2f7f3" stroke="#9ca3af" stroke-width="1.5"/>
  <text x="767" y="460" text-anchor="middle" font-family="system-ui, sans-serif" font-size="14" font-weight="600" fill="#166534">禅意苔藓茶室</text>
  <!-- Circulation Path -->
  <path d="M 470 554 L 470 468 C 470 444, 340 444, 340 370 L 340 270 C 340 200, 595 200, 595 270 L 595 312 L 735 312 L 735 440"
        fill="none" stroke="#2563eb" stroke-width="3" stroke-dasharray="8 6" marker-end="url(#arrow)"/>
  <!-- Legend -->
  <circle cx="88" cy="554" r="5" fill="#2563eb"/>
  <text x="100" y="558" font-family="system-ui, sans-serif" font-size="12" fill="#4b5563">推荐观展流线</text>
  <rect x="212" y="547" width="14" height="14" rx="3" fill="#fdfaf2" stroke="#92754f"/>
  <text x="234" y="558" font-family="system-ui, sans-serif" font-size="12" fill="#4b5563">中庭漫射天光区</text>
  <rect x="356" y="547" width="14" height="14" rx="3" fill="#f4f7fb" stroke="#9ca3af"/>
  <text x="378" y="558" font-family="system-ui, sans-serif" font-size="12" fill="#4b5563">恒照度展陈区</text>
</svg>`;

const TS_PARAMETRIC_SCRIPT = `/**
 * 静安艺术馆 · 中庭电动天窗百叶防眩角度计算脚本
 * 根据太阳高度角与室外照度，实时输出最优百叶倾角（0° 水平全开 ~ 90° 全闭）
 */
export interface SkylightSensorInput {
  solarAltitudeDeg: number;
  outdoorLux: number;
  targetIndoorLux: number;
  season: 'summer' | 'winter' | 'equinox';
}

export interface LouverCommand {
  angleDeg: number;
  dimmerCompensationPct: number;
  mode: 'daylight-harvest' | 'anti-glare' | 'evening-assist';
}

export function computeOptimalLouverAngle(input: SkylightSensorInput): LouverCommand {
  const { solarAltitudeDeg, outdoorLux, targetIndoorLux, season } = input;

  if (outdoorLux < 3500 || solarAltitudeDeg < 8) {
    return {
      angleDeg: 85,
      dimmerCompensationPct: 90,
      mode: 'evening-assist',
    };
  }

  // Prevent direct beam sunlight from striking gallery exhibition walls
  const seasonalBias = season === 'summer' ? 12 : season === 'winter' ? -6 : 0;
  const antiGlareBase = Math.max(22, Math.min(82, 92 - solarAltitudeDeg * 0.72 + seasonalBias));

  const estimatedIndoorLux = outdoorLux * 0.034 * Math.cos((antiGlareBase * Math.PI) / 180);
  const deficit = Math.max(0, targetIndoorLux - estimatedIndoorLux);
  const dimmerCompensationPct = Math.min(100, Math.round((deficit / targetIndoorLux) * 100));

  return {
    angleDeg: Math.round(antiGlareBase),
    dimmerCompensationPct,
    mode: outdoorLux > 45000 ? 'anti-glare' : 'daylight-harvest',
  };
}
`;

const YAML_RENDER_PRESET = `# 静安艺术馆 · 离线渲染农场出图预设
project: jingan-art-museum-2026
engine: CoronaRenderer-12
color_space: ACEScg

cameras:
  - name: CAM_01_Atrium_Stair_Day
    resolution: [4800, 3600]
    aspect: 4:3
    hdri: HDRI_Overcast_Soft_8K.exr
    exposure_ev: -0.35
    denoise_blend: 0.65

  - name: CAM_02_Water_Facade_Diffused
    resolution: [4800, 3600]
    aspect: 4:3
    hdri: HDRI_Morning_Mist_8K.exr
    exposure_ev: 0.15
    denoise_blend: 0.60

output:
  format: PNG_16BIT
  elements:
    - CMasking_ID
    - CGeometry_ZDepth
    - CShading_LightMix
  auto_archive_previous_version: true
`;

// ============================================================================
// 5. BINARY OFFICE / EPUB / ZIP BUILDERS (XLSX, DOCX, PPTX, EPUB, ZIP)
// ============================================================================
function buildMultiSheetXlsxFile(lastModified: number): File {
  const wb = XLSX.utils.book_new();

  const sheet1 = XLSX.utils.aoa_to_sheet([
    ['主材编号', '材料名称', '规格 / 厚度', '表面工艺', '应用空间', '估算面积(m²)', '综合单价(元)', '封样状态'],
    ['ST-01', '意大利罗马洞石', '800×800×20mm', '亚光批灰填孔', '一层中庭地面与墙面', 680, 1180, '已封样'],
    ['WD-01', '欧洲直纹白橡木饰面', '1220×2800×18mm', '天然哑光木蜡油', '接待客厅墙面与天花', 420, 760, '已封样'],
    ['WD-02', '日本赤松垂直格栅', '28×45mm 净距28mm', '炭化防潮清漆', '禅意茶室隔断', 135, 920, '已封样'],
    ['MT-01', '拉丝香槟阳极氧化铝', '3.0mm 折弯定制', '超细发丝纹', '导览台底座与踢脚线', 210, 640, '已封样'],
    ['GL-01', '超白低铁夹胶玻璃', '12+1.52PVB+12mm', '双面防眩 AR 镀膜', '旋转楼梯栏板与天窗', 186, 1350, '待复核'],
    ['PL-01', '米灰微水泥艺术涂料', '3.5mm 三遍批刮', '哑光抗污罩面', '主展厅墙面与柱体', 1120, 380, '已封样'],
  ]);

  const sheet2 = XLSX.utils.aoa_to_sheet([
    ['空间名称', '设计照度(lx)', '实测仿真(lx)', '色温(K)', '显色指数', '眩光 UGR', '结论'],
    ['一层主入口大堂', 250, 264, 3000, 'Ra 97', 13.8, '合格'],
    ['中庭旋转楼梯', 260, 282, 3200, 'Ra 97', 14.2, '合格'],
    ['西侧雕塑展厅', 300, 310, 3000, 'Ra 98', 14.6, '合格'],
    ['东侧书画展墙', 150, 146, 3000, 'Ra 98', 12.9, '合格'],
    ['禅意茶室', 180, 185, 2700, 'Ra 95', 13.1, '合格'],
  ]);

  const sheet3 = XLSX.utils.aoa_to_sheet([
    ['节点序号', '阶段任务', '责任专业', '计划完成日期', '当前进度'],
    ['M1', '拆墙砌墙定位放线验收', '土建 / 室内', '2026-12-26', '进行中 (85%)'],
    ['M2', '综合天花机电点位会签', '机电 / 灯光', '2026-12-28', '审核中'],
    ['M3', '旋转楼梯钢结构吊装', '钢构 / 幕墙', '2027-01-08', '工厂加工中'],
    ['M4', '罗马洞石大板预排版', '石材深化', '2027-01-15', '待启动'],
  ]);

  XLSX.utils.book_append_sheet(wb, sheet1, '主材编码总表');
  XLSX.utils.book_append_sheet(wb, sheet2, '灯具选型与照度');
  XLSX.utils.book_append_sheet(wb, sheet3, '施工节点进度');

  const ab = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  return new File([ab], '静安艺术馆_主材清单与造价汇总.xlsx', {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    lastModified,
  });
}

async function buildDocxFile(lastModified: number): Promise<File> {
  const zip = new JSZip();
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/></w:pPr>
      <w:r><w:t>静安艺术馆 · 室内精装施工技术交底书</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>本交底书面向土建拆改、石材干挂、木作饰面及专业展陈照明施工单位，重点明确一层中庭旋转楼梯、罗马洞石墙地面与隐藏线性风口的收口精度要求。</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>一、罗马洞石排版与密缝控制</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>所有洞石大板进场前须在石材厂完成 1:1 湿铺预排版并拍照留档，天然孔洞采用同色树脂微填，成品表面保持自然亚光质感，墙地对缝偏差不得超过 1.0mm。</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>二、关键节点允许偏差标准表</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>分项工程</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>控制要点</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>允许偏差</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>洞石墙面干挂</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>立面垂直度 / 接缝高低差</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>≤ 1.5mm / ≤ 0.5mm</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>欧洲白橡木饰面</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>通高木纹顺纹对花 / 阴角收口</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>≤ 1.0mm</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>天花隐形风口与灯槽</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>与建筑轴线平行度 / 无漏光</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>≤ 2.0mm</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>三、样板先行验收机制</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>大面积施工前须在东侧展厅完成 3m×3m 实体样板段（含微水泥墙、洞石踢脚、磁吸轨道洗墙效果），经业主、设计师与监理三方共同签字封样后方可全面展开。</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`;

  zip.file('word/document.xml', documentXml);
  const blob = await zip.generateAsync({ type: 'blob' });
  return new File([blob], '室内装饰施工技术交底书.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    lastModified,
  });
}

async function buildPptxFile(lastModified: number): Promise<File> {
  const zip = new JSZip();

  const makeSlideXml = (title: string, bullets: string[]) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
        <p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Content"/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
        <p:txBody>
          ${bullets.map((b) => `<a:p><a:r><a:t>${b}</a:t></a:r></a:p>`).join('\n          ')}
        </p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`;

  const slides: Array<{ title: string; bullets: string[] }> = [
    {
      title: '静安艺术馆 · 照明与材质深化汇报',
      bullets: [
        '项目定位：建筑室内一体化极简美术馆空间（总面积 4,280 m²）',
        '设计核心：以柔和漫射自然天光为基底，克制材质肌理突出展陈主体',
        '汇报范围：光影策略 · 主材封样 · 旋转楼梯构造 · 施工排期',
      ],
    },
    {
      title: '01. 自然天光与人工补光协同策略',
      bullets: [
        '中庭天窗加设电动防眩铝百叶，依据太阳高度角实时调节倾角（22°–82°）',
        '展陈主照明统一采用 3000K / Ra ≥ 98 博物馆级变焦射灯，控制 UGR ≤ 14.6',
        '书画展墙采用偏光洗墙配光，严格将展品表面照度稳定在 150 lx 以内',
      ],
    },
    {
      title: '02. 核心材质色卡与触感层次',
      bullets: [
        '地面与中庭主墙：意大利罗马洞石（800×800 亚光密缝，微暖米白基底）',
        '休憩客厅与茶室：欧洲直纹白橡木 + 日本赤松垂直格栅，柔化声学混响',
        '细节五金与导览台：拉丝香槟阳极氧化铝，与微水泥墙面形成温润对比',
      ],
    },
    {
      title: '03. 下阶段深化与施工交付里程碑',
      bullets: [
        '12月26日：完成一层拆墙砌墙定位放线与隐蔽管线复核',
        '12月28日：机电风口、消防喷淋与灯光轨道综合天花图纸终审会签',
        '01月15日：东侧展厅 3m×3m 实体样板段完工并组织三方封样',
      ],
    },
  ];

  slides.forEach((s, i) => {
    zip.file(`ppt/slides/slide${i + 1}.xml`, makeSlideXml(s.title, s.bullets));
  });

  const blob = await zip.generateAsync({ type: 'blob' });
  return new File([blob], '静安艺术馆_照明与材质深化汇报.pptx', {
    type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    lastModified,
  });
}

async function buildEpubFile(lastModified: number): Promise<File> {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip');
  zip.file(
    'META-INF/container.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
  );
  zip.file(
    'OEBPS/content.opf',
    `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>现代美术馆自然光与空间材质设计手册</dc:title>
    <dc:creator>清匣建筑设计研究室</dc:creator>
  </metadata>
  <manifest>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch3" href="ch3.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
    <itemref idref="ch3"/>
  </spine>
</package>`
  );
  zip.file(
    'OEBPS/ch1.xhtml',
    `<html><head><title>第一章 · 光线的秩序</title></head><body>
      <h1>第一章 · 光线的秩序</h1>
      <p>在当代美术馆建筑中，光线并非单纯用于照亮物体的工具，而是界定空间尺度、呼吸感与时间流逝的核心材料。</p>
      <p>相较于直射阳光带来的强烈明暗切线，经过天窗格栅二次漫反射后的柔光能够让洞石、清水混凝土与织物显露出细腻的微表面层次。</p>
      <p>在静安艺术馆的中庭方案里，我们通过 38° 电动遮阳百叶与 3000K 隐藏式洗墙灯带的平滑过渡，让空间从晨光到暮色始终维持安静、低眩光的观展氛围。</p>
    </body></html>`
  );
  zip.file(
    'OEBPS/ch2.xhtml',
    `<html><head><title>第二章 · 材料的克制与对话</title></head><body>
      <h1>第二章 · 材料的克制与对话</h1>
      <p>当展陈内容本身已具备丰富的色彩与肌理，空间主材的种类应当被严格控制在三至四种以内。</p>
      <p>亚光罗马洞石提供沉稳的建筑体块感，欧洲白橡木与亚麻织物在人体可触及的尺度引入温度，拉丝香槟铝则以极细的线条收束所有转角与缝隙。</p>
      <p>好的节点构造应当被“感受”而非被“看见”——踢脚线内退 8mm 形成的阴影缝，正是让墙面仿佛悬浮于地面之上的关键。</p>
    </body></html>`
  );
  zip.file(
    'OEBPS/ch3.xhtml',
    `<html><head><title>第三章 · 施工图深化与版本协同</title></head><body>
      <h1>第三章 · 施工图深化与版本协同</h1>
      <p>一套完整的室内施工图往往横跨拆墙砌墙、平面布置、天花灯具、地面铺装与立面索引十余个分项图幅。</p>
      <p>在高频修改的深化阶段，保持同名文件自动留存历史版本、随时将新旧两版并排对照，能够显著降低机电与石材错漏碰缺的风险。</p>
    </body></html>`
  );

  const blob = await zip.generateAsync({ type: 'blob' });
  return new File([blob], '现代美术馆自然光设计手册.epub', {
    type: 'application/epub+zip',
    lastModified,
  });
}

async function buildSampleArchiveZip(dxfText: string, lastModified: number): Promise<File> {
  const zip = new JSZip();
  zip.file('README.md', MARKDOWN_SPEC_V2);
  zip.file('config/lighting_scenes.json', JSON_CONFIG_V2);
  zip.file('tables/lighting_circuits.csv', CSV_LIGHTING_CIRCUITS);
  zip.file('drawings/atrium_construction_set.dxf', dxfText);
  zip.file('docs/daylight_ugr_formula.tex', LATEX_DAYLIGHT_DOC);
  zip.file('scripts/louver_controller.ts', TS_PARAMETRIC_SCRIPT);
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  return new File([blob], '施工图深化资料打包_V2.zip', {
    type: 'application/zip',
    lastModified,
  });
}

async function buildSampleArchiveTarGz(lastModified: number): Promise<File> {
  const blob = await buildTarGzBlob([
    { path: 'specs/deliverables_readme.md', textContent: MARKDOWN_SPEC_V2 },
    { path: 'config/lighting_scenes.json', textContent: JSON_CONFIG_V2 },
    { path: 'scripts/louver_controller.ts', textContent: TS_PARAMETRIC_SCRIPT },
    { path: 'render/corona_preset.yaml', textContent: YAML_RENDER_PRESET },
  ]);
  return new File([blob], '项目规范与脚本归档.tar.gz', {
    type: 'application/gzip',
    lastModified,
  });
}

// ============================================================================
// PUBLIC BUILDER: RETURNS ALL CURATED MULTI-FORMAT REFERENCE SEEDS
// ============================================================================
export async function buildSampleReferenceSeeds(): Promise<SampleFileSeed[]> {
  const now = Date.now();
  const h = (hoursAgo: number) => now - hoursAgo * 3600 * 1000;

  const dxfV2Text = buildArchitecturalDxf('v2');
  const dxfV1Text = buildArchitecturalDxf('v1');
  const objText = buildSpiralStairObj();
  const stlText = buildLampStl();
  const gltfText = buildPbrReceptionDeskGltf();
  const wavBlob = buildAmbientChimeWav();

  const [docxFile, pptxFile, epubFile, zipFile, tarGzFile] = await Promise.all([
    buildDocxFile(h(14)),
    buildPptxFile(h(9)),
    buildEpubFile(h(30)),
    buildSampleArchiveZip(dxfV2Text, h(6)),
    buildSampleArchiveTarGz(h(5.5)),
  ]);
  const xlsxFile = buildMultiSheetXlsxFile(h(11));

  // Real 3-page searchable PDF 1.4 generator (Helvetica + clean architectural vector diagrams)
  const buildReviewPdfBytes = (revLabel: string, stairRadius: string): ArrayBuffer => {
    const escPdf = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const textCmd = (x: number, y: number, size: number, txt: string, bold = false) =>
      `BT /${bold ? 'F2' : 'F1'} ${size} Tf 1 0 0 1 ${x} ${y} Tm (${escPdf(txt)}) Tj ET`;

    const page1Stream = [
      '0.96 0.97 0.98 rg 36 742 523 64 re f',
      '0.10 0.14 0.22 rg',
      textCmd(52, 778, 17, `JINGAN ART MUSEUM - ARCHITECTURAL REVIEW SPEC (${revLabel})`, true),
      '0.35 0.42 0.52 rg',
      textCmd(52, 756, 10, 'Document Code: DOC-2026-A01  |  Discipline: Interior & Lighting  |  Page 1 of 3'),
      '0.84 0.87 0.91 RG 0.8 w 36 734 m 559 734 l S',
      '0.12 0.16 0.24 rg',
      textCmd(42, 704, 13, '1. Atrium Spatial Proportions & Structural Clearances', true),
      textCmd(42, 682, 10.5, '- Primary Atrium Skylight Clear Height: CH = 7200 mm (motorized louvers)'),
      textCmd(42, 664, 10.5, `- Cantilevered Spiral Staircase Outer Radius: R = ${stairRadius} (24 treads, steel core)`),
      textCmd(42, 646, 10.5, '- Floor Finish Material Code: TRAV-01 Italian Roman Travertine 800x800mm Honed'),
      textCmd(42, 628, 10.5, '- Wall Cladding Tolerance: <= 1.5 mm per 2000 mm straightedge inspection'),
      // Vector floorplan schematic box
      '0.98 0.985 0.995 rg 42 360 512 242 re f',
      '0.78 0.82 0.88 RG 1 w 42 360 512 242 re S',
      '0.22 0.36 0.62 RG 1.4 w 84 402 428 158 re S',
      '0.22 0.36 0.62 RG 0.9 w 206 402 m 206 560 l S 390 402 m 390 560 l S',
      // Spiral stair circle schematic
      '0.85 0.38 0.18 RG 1.4 w 298 481 m 334 481 l 298 445 m 298 517 l S',
      '0.85 0.38 0.18 RG 1.4 w 262 445 72 72 re S',
      '0.18 0.25 0.38 rg',
      textCmd(102, 534, 10, 'WEST GALLERY (TRAV-01)', true),
      textCmd(254, 534, 10, 'CENTRAL ATRIUM', true),
      textCmd(412, 534, 10, 'EAST SCULPTURE HALL', true),
      textCmd(246, 422, 9.5, `SPIRAL STAIR R=${stairRadius}`),
      textCmd(42, 332, 12, '2. Key Revision Notes for Design Sign-off', true),
      textCmd(42, 310, 10, 'A. Verify clear headroom >= 2350 mm beneath upper landing beam at Axis B-3.'),
      textCmd(42, 292, 10, 'B. Align magnetic track lighting groove with 800mm stone paving module.'),
      textCmd(42, 274, 10, 'C. Confirm acoustic plaster absorption coefficient NRC >= 0.75 in Atrium.'),
      '0.50 0.56 0.64 rg',
      textCmd(42, 48, 9, 'Qingxia Review Spec PDF  |  Searchable Keywords: TRAV-01, Atrium, 3000K, UGR, DALI-2  |  Page 1 / 3'),
    ].join('\n');

    const page2Stream = [
      '0.96 0.97 0.98 rg 36 742 523 64 re f',
      '0.10 0.14 0.22 rg',
      textCmd(52, 778, 16, 'SECTION 2 - LIGHTING & DAYLIGHTING SPECIFICATION', true),
      '0.35 0.42 0.52 rg',
      textCmd(52, 756, 10, `Document Code: DOC-2026-A02  |  Revision: ${revLabel}  |  Page 2 of 3`),
      '0.12 0.16 0.24 rg',
      textCmd(42, 704, 13, '1. Gallery Illumination & Glare Control Targets', true),
      textCmd(42, 682, 10.5, '- Color Temperature Standard: 3000K Warm Neutral (SDCM <= 2)'),
      textCmd(42, 664, 10.5, '- Color Rendering Index: Ra >= 97, R9 >= 92 for artwork fidelity'),
      textCmd(42, 646, 10.5, '- Unified Glare Rating: UGR <= 16 across all main exhibition halls'),
      textCmd(42, 628, 10.5, '- Control Protocol: DALI-2 individual dimming + DMX512 skylight louver link'),
      textCmd(42, 610, 10.5, '- Daylight Factor: DF >= 3.2% at central atrium floor under overcast sky'),
      // Table grid
      '0.95 0.96 0.98 rg 42 544 512 28 re f',
      '0.80 0.84 0.90 RG 0.8 w 42 404 512 168 re S',
      '42 544 m 554 544 l S 42 510 m 554 510 l S 42 476 m 554 476 l S 42 440 m 554 440 l S',
      '0.12 0.16 0.24 rg',
      textCmd(52, 554, 9.5, 'CIRCUIT ID       ZONE                    TARGET LUX     CCT / CRI        PROTOCOL', true),
      textCmd(52, 523, 9.5, 'LT-01            Atrium Wall Wash        300 lux        3000K / Ra97     DALI-2'),
      textCmd(52, 489, 9.5, 'LT-02            Sculpture Plinth Spot   450 lux        3000K / Ra97     DALI-2'),
      textCmd(52, 453, 9.5, 'LT-03            Reception Desk Cove     250 lux        2700K / Ra95     DALI-2'),
      textCmd(52, 417, 9.5, 'LT-04            Skylight Louver Motor   Auto-Lux       Daylight Sync    DMX512'),
      textCmd(42, 360, 12, '2. Emergency & Night Mode Override', true),
      textCmd(42, 338, 10, '- Night security scene locks Atrium linear coves at 15% output (45 lux).'),
      textCmd(42, 320, 10, '- UV filtration film on skylight glazing blocks >= 99.4% below 400nm.'),
      '0.50 0.56 0.64 rg',
      textCmd(42, 48, 9, 'Qingxia Review Spec PDF  |  Lighting & DALI-2 Schedule  |  Page 2 / 3'),
    ].join('\n');

    const page3Stream = [
      '0.96 0.97 0.98 rg 36 742 523 64 re f',
      '0.10 0.14 0.22 rg',
      textCmd(52, 778, 16, 'SECTION 3 - MATERIAL SCHEDULE & SIGN-OFF CHECKLIST', true),
      '0.35 0.42 0.52 rg',
      textCmd(52, 756, 10, `Document Code: DOC-2026-A03  |  Revision: ${revLabel}  |  Page 3 of 3`),
      '0.12 0.16 0.24 rg',
      textCmd(42, 704, 13, '1. Approved Material Codes & Samples', true),
      textCmd(42, 682, 10.5, '- TRAV-01 : Italian Roman Travertine, honed matte, dry-hang + epoxy grout'),
      textCmd(42, 664, 10.5, '- MET-04  : Champagne Anodized Aluminum, brushed #240, anti-fingerprint'),
      textCmd(42, 646, 10.5, '- PLST-02 : Mineral Micro-Cement Acoustic Plaster, warm off-white #F4F2EE'),
      textCmd(42, 628, 10.5, '- GLZ-03  : Low-Iron Laminated Acoustic Glass 12+1.52PVB+12mm'),
      // Sign-off checklist box
      '0.98 0.985 0.995 rg 42 420 512 178 re f',
      '0.78 0.82 0.88 RG 1 w 42 420 512 178 re S',
      '0.12 0.16 0.24 rg',
      textCmd(56, 570, 11, 'FINAL REVIEW SIGN-OFF ITEMS:', true),
      textCmd(56, 544, 10, '[OK] 01. Architectural CAD DWG/DXF layer alignment verified against Axis A-D.'),
      textCmd(56, 522, 10, '[OK] 02. 3D Spiral Staircase OBJ mesh clash check cleared at Landing Level.'),
      textCmd(56, 500, 10, '[PENDING] 03. Lighting 3000K Ra97 field mock-up on TRAV-01 stone wall.'),
      textCmd(56, 478, 10, '[PENDING] 04. Acoustic reverberation test RT60 <= 1.1s inside Atrium.'),
      textCmd(56, 444, 9.5, 'Reviewer Tip: Use Pin or Rect Annotation tool above to log revision comments on this PDF.'),
      '0.50 0.56 0.64 rg',
      textCmd(42, 48, 9, 'Qingxia Review Spec PDF  |  Material Schedule & Sign-Off  |  Page 3 / 3'),
    ].join('\n');

    const encoder = new TextEncoder();
    const objects: string[] = [
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >>\nendobj\n',
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 6 0 R /F2 7 0 R >> >> /Contents 8 0 R >>\nendobj\n',
      '4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 6 0 R /F2 7 0 R >> >> /Contents 9 0 R >>\nendobj\n',
      '5 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 6 0 R /F2 7 0 R >> >> /Contents 10 0 R >>\nendobj\n',
      '6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
      '7 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n',
      `8 0 obj\n<< /Length ${encoder.encode(page1Stream).length} >>\nstream\n${page1Stream}\nendstream\nendobj\n`,
      `9 0 obj\n<< /Length ${encoder.encode(page2Stream).length} >>\nstream\n${page2Stream}\nendstream\nendobj\n`,
      `10 0 obj\n<< /Length ${encoder.encode(page3Stream).length} >>\nstream\n${page3Stream}\nendstream\nendobj\n`,
    ];

    let body = '%PDF-1.4\n';
    const offsets: number[] = [0];
    for (const obj of objects) {
      offsets.push(encoder.encode(body).length);
      body += obj;
    }
    const xrefOffset = encoder.encode(body).length;
    body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i < offsets.length; i++) {
      body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
    const bytes = encoder.encode(body);
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  };

  const pdfV2File = new File([buildReviewPdfBytes('REV 02', '2400mm')], '静安艺术馆_建筑与照明审图说明.pdf', {
    type: 'application/pdf',
    lastModified: h(1.8),
  });
  const pdfV1File = new File([buildReviewPdfBytes('REV 01', '2200mm')], '静安艺术馆_建筑与照明审图说明.pdf', {
    type: 'application/pdf',
    lastModified: h(26),
  });

  return [
    // 0. Real Multi-Page Searchable PDF Review Specification
    {
      id: 'f-sample-pdf-review',
      folderId: 'samples-office-pub',
      alsoIn: ['jingan-samples', 'proj-jingan'],
      colorTag: 'red',
      modifiedOffsetHours: 1.8,
      versions: [
        {
          ver: 2,
          time: '今天 14:25',
          note: '3 页真实可检索 PDF 规范（支持缩略图侧栏、全文检索高亮、页码跳转与审图批注）',
          docRev: 'REV 02 · 3 页规范 PDF',
          milestone: true,
          file: pdfV2File,
        },
        {
          ver: 1,
          time: '昨天 14:00',
          note: '初版审图说明 PDF（螺旋楼梯外径 2200mm）',
          docRev: 'REV 01 · 初稿 PDF',
          file: pdfV1File,
        },
      ],
    },
    // 1. Multi-sheet CAD DXF (4 sheets + 8 layers + 2 versions)
    {
      id: 'f-sample-cad-dxf',
      folderId: 'samples-cad-3d',
      alsoIn: ['jingan-samples', 'proj-jingan'],
      colorTag: 'blue',
      modifiedOffsetHours: 1.5,
      versions: [
        {
          ver: 2,
          time: '今天 14:40',
          note: '完善 01 拆墙砌墙 · 02 平面 · 03 天花灯具 · 04 立面索引四图幅与弧形接待墙',
          docRev: 'REV 02 · 四图幅深化',
          milestone: true,
          file: new File([dxfV2Text], '一层展厅整套施工图_拆墙砌墙平面天花灯具.dxf', {
            type: 'application/dxf',
            lastModified: h(1.5),
          }),
        },
        {
          ver: 1,
          time: '昨天 17:20',
          note: '初版施工图框架与原结构轴网定位',
          docRev: 'REV 01 · 拆改初稿',
          file: new File([dxfV1Text], '一层展厅整套施工图_拆墙砌墙平面天花灯具.dxf', {
            type: 'application/dxf',
            lastModified: h(22),
          }),
        },
      ],
    },
    // 2. 3D OBJ Spiral Staircase Sculpture
    {
      id: 'f-sample-3d-obj',
      folderId: 'samples-cad-3d',
      alsoIn: ['jingan-samples', 'proj-jingan'],
      colorTag: 'purple',
      modifiedOffsetHours: 3,
      versions: [
        {
          ver: 1,
          time: '今天 13:10',
          note: '24 级悬挑螺旋踏步与中庭柱体三维体块（支持 PBR / 白模 / 线框切换）',
          docRev: 'OBJ 精模',
          file: new File([objText], '中庭旋转楼梯雕塑体块.obj', {
            type: 'text/plain',
            lastModified: h(3),
          }),
        },
      ],
    },
    // 3. 3D glTF 2.0 PBR Reception Desk
    {
      id: 'f-sample-3d-gltf',
      folderId: 'samples-cad-3d',
      alsoIn: ['jingan-samples'],
      colorTag: 'orange',
      modifiedOffsetHours: 4.5,
      versions: [
        {
          ver: 1,
          time: '今天 11:35',
          note: '含罗马洞石台面与香槟阳极铝底座双材质 PBR 节点',
          docRev: 'glTF 2.0 PBR',
          file: new File([gltfText], '展厅导览台_PBR材质精模.gltf', {
            type: 'model/gltf+json',
            lastModified: h(4.5),
          }),
        },
      ],
    },
    // 4. 3D STL Industrial Table Lamp
    {
      id: 'f-sample-3d-stl',
      folderId: 'samples-cad-3d',
      alsoIn: ['jingan-samples', 'proj-lamp'],
      modifiedOffsetHours: 8,
      versions: [
        {
          ver: 1,
          time: '今天 08:20',
          note: 'Lumen 01 工业台灯 3D 打印手板模型（旋转体网格）',
          docRev: 'STL 手板',
          file: new File([stlText], 'Lumen_台灯结构手板.stl', {
            type: 'model/stl',
            lastModified: h(8),
          }),
        },
      ],
    },
    // 5. Interactive JSON Config (with 2 versions for diff + JSON Tree viewer)
    {
      id: 'f-sample-json',
      folderId: 'samples-data-media',
      alsoIn: ['jingan-samples', 'proj-jingan'],
      colorTag: 'green',
      modifiedOffsetHours: 2.2,
      versions: [
        {
          ver: 2,
          time: '今天 14:05',
          note: '新增正午恒照度防眩场景与 DALI-2 + DMX512 联动参数',
          docRev: 'v2.4 · 树形可检索',
          milestone: true,
          file: new File([JSON_CONFIG_V2], '展厅智能调光与传感场景配置.json', {
            type: 'application/json',
            lastModified: h(2.2),
          }),
        },
        {
          ver: 1,
          time: '12月15日 10:10',
          note: '初版基础开闭馆调光配置',
          docRev: 'v2.1 · 初版',
          file: new File([JSON_CONFIG_V1], '展厅智能调光与传感场景配置.json', {
            type: 'application/json',
            lastModified: h(144),
          }),
        },
      ],
    },
    // 6. Markdown Document (with 2 versions for real side-by-side text diff)
    {
      id: 'f-sample-md',
      folderId: 'samples-office-pub',
      alsoIn: ['jingan-samples', 'proj-jingan'],
      colorTag: 'yellow',
      modifiedOffsetHours: 3.5,
      versions: [
        {
          ver: 2,
          time: '今天 12:30',
          note: '补充 3000K Ra97 验收底线与自动化校验脚本',
          docRev: 'V2 · 终审规范',
          milestone: true,
          file: new File([MARKDOWN_SPEC_V2], '项目深化交付与出图规范_README.md', {
            type: 'text/markdown',
            lastModified: h(3.5),
          }),
        },
        {
          ver: 1,
          time: '12月13日 15:40',
          note: '扩初阶段出图规范初稿',
          docRev: 'V1 · 初稿',
          file: new File([MARKDOWN_SPEC_V1], '项目深化交付与出图规范_README.md', {
            type: 'text/markdown',
            lastModified: h(180),
          }),
        },
      ],
    },
    // 7. LaTeX Formula Document (KaTeX rendered)
    {
      id: 'f-sample-tex',
      folderId: 'samples-office-pub',
      alsoIn: ['jingan-samples'],
      colorTag: 'red',
      modifiedOffsetHours: 5,
      versions: [
        {
          ver: 1,
          time: '今天 11:00',
          note: '含采光系数 DF、统一眩光值 UGR 与混响时间 Sabine 推导公式',
          docRev: 'LaTeX 公式排版',
          file: new File([LATEX_DAYLIGHT_DOC], '中庭自然采光与UGR眩光推导.tex', {
            type: 'application/x-tex',
            lastModified: h(5),
          }),
        },
      ],
    },
    // 8. Real Multi-Sheet XLSX Workbook
    {
      id: 'f-sample-xlsx',
      folderId: 'samples-office-pub',
      alsoIn: ['jingan-samples'],
      colorTag: 'green',
      modifiedOffsetHours: 11,
      versions: [
        {
          ver: 1,
          time: '今天 05:00',
          note: '内置 3 张真实工作表（主材编码 / 照度验收 / 施工进度）',
          docRev: '真实 3 表 XLSX',
          file: xlsxFile,
        },
      ],
    },
    // 9. Real DOCX Word Document
    {
      id: 'f-sample-docx',
      folderId: 'samples-office-pub',
      alsoIn: ['jingan-samples'],
      modifiedOffsetHours: 14,
      versions: [
        {
          ver: 1,
          time: '昨天 21:40',
          note: '含多级标题、正文与施工偏差验收表格的真实 DOCX',
          docRev: '真实 Word 文档',
          file: docxFile,
        },
      ],
    },
    // 10. Real 4-Slide PPTX Presentation
    {
      id: 'f-sample-pptx',
      folderId: 'samples-office-pub',
      alsoIn: ['jingan-samples'],
      colorTag: 'orange',
      modifiedOffsetHours: 9,
      versions: [
        {
          ver: 1,
          time: '昨天 23:10',
          note: '4 页可翻页演示文稿（照明策略 / 材质色卡 / 交付节点）',
          docRev: '4 页 PPTX',
          file: pptxFile,
        },
      ],
    },
    // 11. Real 3-Chapter EPUB E-book
    {
      id: 'f-sample-epub',
      folderId: 'samples-office-pub',
      alsoIn: ['jingan-samples'],
      modifiedOffsetHours: 30,
      versions: [
        {
          ver: 1,
          time: '昨天 09:50',
          note: '3 章节可切换阅读的 EPUB 3 电子手册',
          docRev: 'EPUB 电子书',
          file: epubFile,
        },
      ],
    },
    // 12. Structured CSV Data Table
    {
      id: 'f-sample-csv',
      folderId: 'samples-data-media',
      alsoIn: ['jingan-samples'],
      modifiedOffsetHours: 7,
      versions: [
        {
          ver: 1,
          time: '今天 09:05',
          note: '10 路展陈与中庭照明回路功率与调光协议清单',
          docRev: 'CSV 数据表',
          file: new File([CSV_LIGHTING_CIRCUITS], '灯具回路与功率负荷明细.csv', {
            type: 'text/csv',
            lastModified: h(7),
          }),
        },
      ],
    },
    // 13. Vector SVG Floor Flow Diagram
    {
      id: 'f-sample-svg',
      folderId: 'samples-data-media',
      alsoIn: ['jingan-samples'],
      colorTag: 'blue',
      modifiedOffsetHours: 4,
      versions: [
        {
          ver: 1,
          time: '今天 12:00',
          note: '矢量无损一层空间流线与天光分区图（支持无极缩放）',
          docRev: 'SVG 矢量图',
          file: new File([SVG_FLOOR_FLOW], '一层展厅流线与光影分区示意.svg', {
            type: 'image/svg+xml',
            lastModified: h(4),
          }),
        },
      ],
    },
    // 14. Playable WAV Ambient Gallery Soundscape
    {
      id: 'f-sample-wav',
      folderId: 'samples-data-media',
      alsoIn: ['jingan-samples'],
      modifiedOffsetHours: 10,
      versions: [
        {
          ver: 1,
          time: '昨天 22:15',
          note: '3.2 秒 Cmaj9 美术馆空间环境声景试听（可直接播放）',
          docRev: 'PCM WAV 音频',
          file: new File([wavBlob], '展厅中庭环境声景_试听.wav', {
            type: 'audio/wav',
            lastModified: h(10),
          }),
        },
      ],
    },
    // 15. Real Extractable ZIP Archive
    {
      id: 'f-sample-zip',
      folderId: 'samples-data-media',
      alsoIn: ['jingan-samples'],
      colorTag: 'purple',
      modifiedOffsetHours: 6,
      versions: [
        {
          ver: 1,
          time: '今天 10:15',
          note: '内含 6 份多格式真实文件的 ZIP 归档（支持展开目录树与一键解压）',
          docRev: '可解压 ZIP',
          file: zipFile,
        },
      ],
    },
    // 15b. Real Extractable TAR.GZ Archive
    {
      id: 'f-sample-targz',
      folderId: 'samples-data-media',
      alsoIn: ['jingan-samples'],
      colorTag: 'purple',
      modifiedOffsetHours: 5.5,
      versions: [
        {
          ver: 1,
          time: '今天 10:45',
          note: '原生流式 TAR.GZ 归档包（免外部工具直接浏览目录与解压单文件）',
          docRev: 'TAR.GZ 归档',
          file: tarGzFile,
        },
      ],
    },
    // 16. TypeScript Parametric Code
    {
      id: 'f-sample-ts',
      folderId: 'samples-data-media',
      alsoIn: ['jingan-samples'],
      modifiedOffsetHours: 12,
      versions: [
        {
          ver: 1,
          time: '昨天 20:00',
          note: '中庭天窗百叶防眩角度实时算法脚本',
          docRev: 'TypeScript 源码',
          file: new File([TS_PARAMETRIC_SCRIPT], '中庭参数化百叶角度计算.ts', {
            type: 'text/typescript',
            lastModified: h(12),
          }),
        },
      ],
    },
    // 17. YAML Render Farm Preset
    {
      id: 'f-sample-yaml',
      folderId: 'samples-data-media',
      alsoIn: ['jingan-samples'],
      modifiedOffsetHours: 16,
      versions: [
        {
          ver: 1,
          time: '昨天 16:30',
          note: 'Corona 渲染农场 ACEScg 与 HDRI 机位配置',
          docRev: 'YAML 配置',
          file: new File([YAML_RENDER_PRESET], '渲染农场出图预设.yaml', {
            type: 'text/yaml',
            lastModified: h(16),
          }),
        },
      ],
    },
  ];
}
