// Builds every part for the chosen shape from the settings and the pattern.
// Pure function of the manifold module, so it runs in the web worker and in Node tests.
//
// Coordinates: millimetres, Z up. The design lies in XY (X = width, Y = height) centred on the origin.
// Molds are modelled with the forming plane (where the flat blank sits) at z = 0.

import type { CrossSection, Manifold, ManifoldToplevel } from 'manifold-3d';
import type { BuildInfo, PartId, PartMesh, Pattern, Settings, Vec2 } from '../types';
import { PuffField } from './field.ts';

const SEG = 128;

export interface BuildResult {
  parts: PartMesh[];
  info: BuildInfo;
  warnings: string[];
}

type Freeable = { delete(): void };

class Ctx {
  garbage: Freeable[] = [];
  warnings: string[] = [];
  notes: string[] = [];
  readonly CS: ManifoldToplevel['CrossSection'];
  readonly M: ManifoldToplevel['Manifold'];
  readonly Mesh: ManifoldToplevel['Mesh'];
  readonly s: Settings;
  /** Last thin-strand result, so the check doesn't redo the expensive opening. */
  thinCache: { mat: CrossSection; thin: CrossSection } | null = null;
  constructor(wasm: ManifoldToplevel, s: Settings) {
    this.s = s;
    this.CS = wasm.CrossSection;
    this.M = wasm.Manifold;
    this.Mesh = wasm.Mesh;
  }
  keep<T extends Freeable>(x: T): T {
    this.garbage.push(x);
    return x;
  }
  free() {
    for (const g of this.garbage) {
      try {
        g.delete();
      } catch {
        /* already freed */
      }
    }
  }
  /** A centred rectangle. */
  rect(w: number, h: number): CrossSection {
    return this.keep(this.CS.square([w, h], true));
  }
  /** A kept circle, optionally moved. */
  circle(r: number, n: number, x = 0, y = 0): CrossSection {
    const c = this.keep(this.CS.circle(r, n));
    return x || y ? this.keep(c.translate(x, y)) : c;
  }
  empty(): CrossSection {
    return this.keep(this.CS.square(1, true).subtract(this.CS.square(1, true)));
  }
}

// ---------------------------------------------------------------- design → regions

interface Design {
  /** Material of the design (solid strands, bands, border). */
  material: CrossSection;
  /** The design's silhouette: its outer outline with every opening filled. */
  outline: CrossSection;
  w: number;
  h: number;
}

function readDesign(ctx: Ctx, p: Pattern): Design {
  const { CS } = ctx;
  const frame = ctx.rect(p.frame.w, p.frame.h);
  if (p.mode === 'solid') {
    const shapes = p.shapes.filter((sh) => sh.length).map((sh) => ctx.keep(new CS(sh, 'EvenOdd')));
    if (!shapes.length) throw new Error('No filled shapes found. Switch "Read the SVG as" to another option.');
    // Close hairline gaps between abutting outlined pieces (Illustrator "Outline Stroke" output).
    const u = ctx.keep(CS.union(shapes));
    const material = ctx.keep(ctx.keep(u.offset(0.03, 'Miter', 2)).offset(-0.03, 'Miter', 2));
    return { material, outline: outersOf(ctx, material), w: p.frame.w, h: p.frame.h };
  }
  if (p.mode === 'holes') {
    const shapes = p.shapes.filter((sh) => sh.length).map((sh) => ctx.keep(new CS(sh, 'EvenOdd')));
    const holes = shapes.length ? ctx.keep(CS.union(shapes)) : ctx.empty();
    return { material: ctx.keep(frame.subtract(holes)), outline: frame, w: p.frame.w, h: p.frame.h };
  }
  // strokes
  const pieces: CrossSection[] = [];
  for (const pl of p.strands) {
    const w = Math.max(pl.width, 0.05);
    const pts = pl.closed ? [...pl.pts, pl.pts[0]] : pl.pts;
    for (let i = 0; i + 1 < pts.length; i++) {
      const q = segmentQuad(pts[i], pts[i + 1], w / 2);
      if (q) pieces.push(ctx.keep(new CS([q])));
    }
    for (const pt of pl.pts) pieces.push(ctx.circle(w / 2, 12, pt[0], pt[1]));
  }
  const strands = pieces.length ? ctx.keep(CS.union(pieces)) : ctx.empty();
  return { material: ctx.keep(strands.intersect(frame)), outline: frame, w: p.frame.w, h: p.frame.h };
}

/** Outer contours only (holes filled). */
function outersOf(ctx: Ctx, cs: CrossSection): CrossSection {
  const polys = cs.toPolygons();
  if (!polys.length) return ctx.empty();
  const areas = polys.map(signedArea);
  let big = 0;
  for (let i = 1; i < areas.length; i++) if (Math.abs(areas[i]) > Math.abs(areas[big])) big = i;
  const sign = Math.sign(areas[big]);
  const outers = polys.filter((_, i) => Math.sign(areas[i]) === sign);
  return ctx.keep(new ctx.CS(outers, 'NonZero'));
}

function rotateDesign(ctx: Ctx, d: Design): Design {
  return { material: ctx.keep(d.material.rotate(90)), outline: ctx.keep(d.outline.rotate(90)), w: d.h, h: d.w };
}

/** Design material inside a forming region, plus a solid border just inside its edge. */
function materialIn(ctx: Ctx, d: Design, region: CrossSection, mode: Pattern['mode']): CrossSection {
  let m = ctx.keep(d.material.intersect(region));
  const adj = ctx.s.strandAdjust;
  if (Math.abs(adj) > 1e-3) {
    // grow or shrink every strand evenly; never past the outline
    const before = m.area();
    m = ctx.keep(ctx.keep(m.offset(adj / 2, 'Round')).intersect(region));
    ctx.notes.push(`Strands ${adj > 0 ? 'widened' : 'narrowed'} by ${Math.abs(adj)} mm; solid area ${m.area() >= before ? '+' : ''}${(((m.area() - before) / Math.max(before, 1e-9)) * 100).toFixed(0)}%`);
  }
  if (ctx.s.autoThicken) m = thicken(ctx, m, region);
  const border = Math.max(ctx.s.edgeBorder, mode === 'solid' ? 0 : ctx.s.minStrand);
  if (border > 0) m = ctx.keep(m.add(ctx.keep(region.subtract(ctx.keep(region.offset(-border, 'Round'))))));
  return m;
}

/**
 * Widen strands thinner than the minimum.
 * Thin areas are what a morphological opening (erode then dilate by half the minimum) removes.
 * If most of the design is thin (a fine lattice), the whole design grows evenly, which is fast and keeps
 * openings' shapes; otherwise only the thin areas grow. The outline itself never moves.
 * Width of the thin strands is estimated as 2 × area ÷ perimeter.
 */
function thinOf(ctx: Ctx, cs: CrossSection): CrossSection {
  const m = ctx.s.minStrand;
  const opened = ctx.keep(ctx.keep(cs.offset(-m / 2 + 0.01, 'Round')).offset(m / 2 - 0.01, 'Round'));
  const t = ctx.keep(cs.subtract(opened));
  return ctx.keep(ctx.keep(t.offset(-m * 0.08, 'Round')).offset(m * 0.08, 'Round'));
}

function thicken(ctx: Ctx, mat: CrossSection, region: CrossSection): CrossSection {
  const m = ctx.s.minStrand;
  const widthOf = (cs: CrossSection) => {
    const per = cs.toPolygons().reduce((sum, poly) => sum + perimeter(poly), 0);
    return per > 0 ? (2 * cs.area()) / per : m;
  };
  const before = mat.area();
  let cur = mat;
  let thin = thinOf(ctx, cur);
  if (thin.area() < m * m) {
    ctx.thinCache = { mat, thin };
    return mat;
  }
  const original = widthOf(thin);
  const everywhere = thin.area() > 0.25 * before;
  for (let pass = 0; pass < 3 && thin.area() >= m * m; pass++) {
    const d = pass === 0 ? Math.max(m * 0.08, (m - widthOf(thin)) / 2 + 0.03) : m * 0.08;
    const grown = everywhere ? ctx.keep(cur.offset(d, 'Miter', 2)) : ctx.keep(ctx.CS.union([cur, ctx.keep(thin.offset(d, 'Miter', 2))]));
    cur = ctx.keep(grown.intersect(region));
    thin = thinOf(ctx, cur);
  }
  ctx.thinCache = { mat: cur, thin };
  ctx.notes.push(`Thin strands (about ${original.toFixed(2)} mm) thickened to ${m} mm; solid area +${(((cur.area() - before) / Math.max(before, 1e-9)) * 100).toFixed(0)}%`);
  return cur;
}

function perimeter(poly: Vec2[]): number {
  let p = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) p += Math.hypot(poly[i][0] - poly[j][0], poly[i][1] - poly[j][1]);
  return p;
}

// ---------------------------------------------------------------- shared checks

function checkStrands(ctx: Ctx, mat: CrossSection): CrossSection {
  const m = ctx.s.minStrand;
  const thin = ctx.thinCache?.mat === mat ? ctx.thinCache.thin : thinOf(ctx, mat);
  const a = thin.area();
  if (a > m * m) {
    ctx.warnings.push(`Some strands are thinner than ${m} mm (red on the flat blank, about ${a.toFixed(0)} mm²). Make the design bigger, thicken them, or lower the minimum.`);
  }
  return thin;
}

function checkIslands(ctx: Ctx, blank2D: CrossSection, what: string) {
  const parts = blank2D.decompose().map((x) => ctx.keep(x));
  if (parts.length <= 1) return;
  // ignore specks
  const real = parts.filter((p) => p.area() > 1).length;
  if (real > 1) ctx.warnings.push(`${real - 1} piece${real > 2 ? 's are' : ' is'} not connected to ${what} and would fall out. Bridge them in the design.`);
}

function pinHoles(ctx: Ctx, xy: Vec2[]): CrossSection {
  if (!xy.length) return ctx.empty();
  const r = ctx.s.pinDiameter / 2 + ctx.s.clearance + 0.1;
  return ctx.keep(ctx.CS.union(xy.map(([x, y]) => ctx.circle(r, 32, x, y))));
}

function pinPosts(ctx: Ctx, xy: Vec2[], blankT = ctx.s.meshThickness): Manifold[] {
  const r = ctx.s.pinDiameter / 2;
  const h = blankT + ctx.s.ringThickness - 0.5;
  return xy.map(([x, y]) => ctx.keep(ctx.M.cylinder(h, r, r, 32).translate(x, y, 0)));
}

/** Lift a solid so it rests on z = 0 (print bed). */
function onBed(ctx: Ctx, m: Manifold): Manifold {
  const b = m.boundingBox();
  return ctx.keep(m.translate(0, 0, -b.min[2]));
}

// ---------------------------------------------------------------- entry

export function buildAll(wasm: ManifoldToplevel, s: Settings, pattern: Pattern): BuildResult {
  const ctx = new Ctx(wasm, s);
  try {
    let design = readDesign(ctx, pattern);
    if (design.outline.isEmpty()) throw new Error('The design came out empty. Check the SVG and the size.');
    if ((s.shape === 'bend' && s.bendAlong === 'height') || (s.shape === 'wrap' && s.wrapAlong === 'height')) {
      design = rotateDesign(ctx, design);
    }
    const out: Partial<Record<PartId, Manifold>> = {};
    let stats = { holeCount: 0, openArea: 0 };
    switch (s.shape) {
      case 'dome':
        stats = buildDome(ctx, design, pattern.mode, out);
        break;
      case 'box':
        stats = buildBox(ctx, design, pattern.mode, out);
        break;
      case 'bend':
        stats = buildBend(ctx, design, pattern.mode, out);
        break;
      case 'wrap':
        stats = buildWrap(ctx, design, pattern.mode, out);
        break;
      case 'flat':
        stats = buildFlat(ctx, design, pattern.mode, out);
        break;
    }

    const parts: PartMesh[] = [];
    const dims: BuildInfo['dims'] = {};
    for (const [id, m] of Object.entries(out) as [PartId, Manifold][]) {
      if (!m || m.isEmpty()) continue;
      const b = m.boundingBox();
      dims[id] = [b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]];
      parts.push(toPart(id, m));
    }
    for (const id of ['blank', 'blankBack', 'cavity', 'plug', 'ring', 'cavity2', 'plug2', 'ring2', 'mandrel', 'shell'] as PartId[]) {
      const d = dims[id];
      if (d && Math.max(d[0], d[1]) > s.bedSize) {
        ctx.warnings.push(`The ${LABEL[id]} is ${Math.max(d[0], d[1]).toFixed(0)} mm across, bigger than your ${s.bedSize} mm bed.`);
      }
    }
    return { parts, info: { shape: s.shape, dims, notes: ctx.notes, ...stats }, warnings: ctx.warnings };
  } finally {
    ctx.free();
  }
}

const LABEL: Record<PartId, string> = {
  formed: 'formed piece',
  formedBack: 'back half',
  open: 'open box',
  blank: 'flat blank',
  blankBack: 'back blank',
  inMold: 'blank',
  cavity2: 'front mold cavity',
  plug2: 'front mold plug',
  ring2: 'front clamp ring',
  hinge: 'hinge rings',
  thin: 'thin areas',
  cavity: 'mold cavity',
  plug: 'mold plug',
  ring: 'clamp ring',
  mandrel: 'mandrel',
  shell: 'clamp shell',
};

type Stats = { holeCount: number; openArea: number };

function openStats(ctx: Ctx, region: CrossSection, mat: CrossSection): Stats {
  const open = ctx.keep(region.subtract(mat));
  const ra = region.area();
  return { holeCount: open.decompose().map((x) => ctx.keep(x)).filter((x) => x.area() > 0.05).length, openArea: ra > 0 ? open.area() / ra : 0 };
}

// ---------------------------------------------------------------- dome

function buildDome(ctx: Ctx, d: Design, mode: Pattern['mode'], out: Partial<Record<PartId, Manifold>>): Stats {
  const { s, CS, M } = ctx;
  const a = s.baseDiameter / 2;
  const h = Math.max(0.5, Math.min(s.domeHeight, a));
  const Rs = (a * a + h * h) / (2 * h);
  const C = Rs - h;
  if (s.domeHeight > a) ctx.warnings.push(`Dome height capped at ${a.toFixed(1)} mm (a hemisphere).`);
  const t = s.meshThickness, c = s.clearance, e = Math.max(0, s.edgeRound);
  ctx.notes.push(`Sphere radius ${Rs.toFixed(1)} mm`);

  // cavity lip fillet
  let rc = a;
  let lipArc: Vec2[] = [[a, 0]];
  let thetaLip = Math.asin(Math.min(1, a / Rs));
  if (e > 0) {
    rc = Math.sqrt((Rs + e) ** 2 - (C + e) ** 2);
    const k = Rs / (Rs + e);
    const P: Vec2 = [rc * k, C + (-e - C) * k];
    const alpha0 = Math.atan2(P[1] + e, P[0] - rc);
    lipArc = [];
    for (let i = 0; i <= 10; i++) {
      const al = Math.PI / 2 + ((alpha0 - Math.PI / 2) * i) / 10;
      lipArc.push([rc + e * Math.cos(al), -e + e * Math.sin(al)]);
    }
    thetaLip = Math.asin(Math.min(1, P[0] / Rs));
  }

  const blankR = a + s.flangeWidth;
  const ringInner = rc + 1;
  const pinOrbit = (ringInner + blankR) / 2;
  const pocketR = blankR + 0.4;
  const blockR = pocketR + s.moldWall;
  if (blankR - ringInner < s.pinDiameter + 3) ctx.warnings.push(`Rim is too narrow for ${s.pinDiameter} mm pins. Widen it to at least ${Math.ceil(ringInner - a + s.pinDiameter + 3)} mm.`);
  const pinXY: Vec2[] = [];
  for (let i = 0; i < s.pinCount; i++) {
    const ang = (i / s.pinCount) * Math.PI * 2 + Math.PI / 4;
    pinXY.push([pinOrbit * Math.cos(ang), pinOrbit * Math.sin(ang)]);
  }
  const holes = pinHoles(ctx, pinXY);

  const region = ctx.keep(CS.circle(a, SEG));
  const mat = materialIn(ctx, d, region, mode);
  const flange = ctx.keep(ctx.keep(CS.circle(blankR, SEG)).subtract(region));
  const blank2D = ctx.keep(ctx.keep(flange.add(mat)).subtract(holes));
  const thin = checkStrands(ctx, mat);
  checkIslands(ctx, blank2D, 'the rim');

  const blank = ctx.keep(blank2D.extrude(t));
  out.blank = blank;
  out.formed = ctx.keep(
    ctx.keep(blank.refineToLength(Math.max(1.2, a / 35))).warp((v) => {
      const r = Math.hypot(v[0], v[1]);
      if (r < a) v[2] += Math.sqrt(Rs * Rs - r * r) - C;
    }),
  );
  if (!thin.isEmpty()) out.thin = ctx.keep(thin.extrude(t + 0.3));

  // cavity
  const zb = -(h + s.moldFloor);
  const ventR = 1;
  const prof: Vec2[] = [[ventR, zb], [blockR, zb], [blockR, t], [pocketR, t], [pocketR, 0], ...lipArc];
  const thetaVent = Math.asin(ventR / Rs);
  for (let i = 1; i <= 72; i++) {
    const th = thetaLip + ((thetaVent - thetaLip) * i) / 72;
    prof.push([Rs * Math.sin(th), C - Rs * Math.cos(th)]);
  }
  const cavity = ctx.keep(M.union([ctx.keep(new CS([dedupe(prof)]).revolve(SEG)), ...pinPosts(ctx, pinXY)]));
  out.cavity = onBed(ctx, cavity);

  // plug
  const Rp = Rs - t - c;
  if (Rp <= C) throw new Error('Dome is too small for this mesh thickness and clearance.');
  const r0 = Math.sqrt(Rp * Rp - C * C);
  const zH = t + s.ringThickness + 3;
  const pprof: Vec2[] = [];
  const thTop = Math.asin(r0 / Rp);
  for (let i = 0; i <= 72; i++) {
    const th = (thTop * i) / 72;
    pprof.push([Rp * Math.sin(th), C - Rp * Math.cos(th)]);
  }
  pprof.push([r0, zH], [r0 + 12, zH], [r0 + 12, zH + 8], [0, zH + 8]);
  out.plug = onBed(ctx, ctx.keep(ctx.keep(new CS([dedupe(pprof)]).revolve(SEG)).rotate(180, 0, 0)));

  // clamp ring
  out.ring = ctx.keep(ctx.keep(ctx.keep(ctx.circle(blockR, SEG).subtract(ctx.circle(ringInner, SEG))).subtract(holes)).extrude(s.ringThickness));
  return openStats(ctx, region, mat);
}

// ---------------------------------------------------------------- gift box

const HINGE_HOLE_R = 1.6;
const LIP_W = 16; // thumb lip width along the edge
const LIP_OUT = 9; // how far the lip sticks out past the rim
const CATCH_OUT = 3.5; // how far the bottom half's catch tab sticks out past the rim (the lip overhangs it for the thumb)
const CATCH_W = 12; // catch tab width
const SNAP_W = 10; // snap flange width
const SNAP_T = 1.2; // snap flange thickness
const BARB = 0.5; // how far the wedge reaches under the catch tab
const BARB_H = 1.2; // height of the wedge's ramp

interface Tabs {
  hinges: Vec2[]; // hole centres
  hingeShape: CrossSection;
  lip: CrossSection; // top half only: overhangs the bottom half where the box opens
  catchTab: CrossSection; // bottom half only: a shorter tab under the lip
  flange: CrossSection; // top half only: hangs from the lip just past the catch tab's edge
  barb: CrossSection; // top half only: footprint of the wedge on the flange that clicks under the catch tab
  dir: Vec2; // outward direction of the hinge side
}

/**
 * Hinge tab(s) on the chosen side and a thumb lip straight across.
 * A wide, flat side gets two hinges; a pointed or rounded one (a heart's tip) gets one.
 */
function placeTabs(ctx: Ctx, polys: Vec2[][], field: PuffField, side: Settings['hingeSide'], F: number, fit: number): Tabs {
  const dir: Vec2 = side === 'bottom' ? [0, -1] : side === 'top' ? [0, 1] : side === 'left' ? [-1, 0] : [1, 0];
  const perp: Vec2 = [-dir[1], dir[0]];
  const U = (p: Vec2) => p[0] * perp[0] + p[1] * perp[1];
  const V = (p: Vec2) => p[0] * dir[0] + p[1] * dir[1];
  const XY = (u: number, v: number): Vec2 => [perp[0] * u + dir[0] * v, perp[1] * u + dir[1] * v];
  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity, best: Vec2 = [0, 0];
  for (const poly of polys) for (const p of poly) {
    const u = U(p), v = V(p);
    uMin = Math.min(uMin, u); uMax = Math.max(uMax, u); vMin = Math.min(vMin, v);
    if (v > vMax) { vMax = v; best = [u, v]; }
  }
  const crossings = (u0: number) => {
    const vs: number[] = [];
    for (const poly of polys) for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      const ua = U(a), ub = U(b);
      if (ua === ub || (ua - u0) * (ub - u0) > 0) continue;
      vs.push(V(a) + ((u0 - ua) / (ub - ua)) * (V(b) - V(a)));
    }
    return vs;
  };
  const cu = (uMin + uMax) / 2, span = uMax - uMin;
  let hingeUV: Vec2[] = [best];
  if (span > 50) {
    const pair = [cu - 0.28 * span, cu + 0.28 * span].map((u) => [u, Math.max(...crossings(u))] as Vec2);
    if (pair.every(([, v]) => Number.isFinite(v) && v > vMax - 0.12 * (vMax - vMin))) hingeUV = pair;
  }
  const uc = hingeUV.length === 1 ? hingeUV[0][0] : cu;
  const claspUV: Vec2 = [uc, Math.min(...crossings(uc))];

  /** Step `q` outward along `n` until it is clear of the outline and its rim (deep notches, like a heart's top). */
  const clear = (q: Vec2, n: Vec2, margin: number): Vec2 => {
    for (let k = 0; k < 80 && (field.inside(q[0], q[1]) || field.distance(q[0], q[1]) < margin); k++) q = [q[0] + n[0] * 0.5, q[1] + n[1] * 0.5];
    return q;
  };
  const hinges = hingeUV.map((uv) => {
    const P = XY(uv[0], uv[1]);
    const q = clear([P[0] + dir[0] * (F + 3.5), P[1] + dir[1] * (F + 3.5)], dir, F + 3);
    return { q, shape: ctx.keep(ctx.CS.hull([ctx.circle(4.5, 32, P[0] - dir[0], P[1] - dir[1]), ctx.circle(4, 32, q[0], q[1])])) };
  });

  // Thumb lip: a rounded tab LIP_W wide whose end stands LIP_OUT past the rim
  const n: Vec2 = [-dir[0], -dir[1]];
  const P = XY(claspUV[0], claspUV[1]);
  const r = 3, hw = LIP_W / 2 - r;
  const end = clear([P[0] + n[0] * (F + LIP_OUT - r), P[1] + n[1] * (F + LIP_OUT - r)], n, F + LIP_OUT - r);
  const at = (c: Vec2, k: number) => ctx.circle(r, 24, c[0] + perp[0] * k, c[1] + perp[1] * k);
  const base: Vec2 = [P[0] - n[0] * 1.5, P[1] - n[1] * 1.5];
  const lip = ctx.keep(ctx.CS.hull([at(base, hw), at(base, -hw), at(end, hw), at(end, -hw)]));
  // Snap: the bottom half has a shorter catch tab under the lip. A flange hangs from the lip just past the
  // tab's edge, and a small wedge on it clicks under the tab when the box is pressed shut.
  // The lip reaches past the flange, leaving room for a thumb to push it open.
  const tip: Vec2 = [end[0] + n[0] * r, end[1] + n[1] * r];
  const catchEnd: Vec2 = [tip[0] - n[0] * (LIP_OUT - CATCH_OUT), tip[1] - n[1] * (LIP_OUT - CATCH_OUT)];
  const rc = 2, chw = CATCH_W / 2 - rc;
  const atc = (c: Vec2, k: number) => ctx.circle(rc, 24, c[0] + perp[0] * k, c[1] + perp[1] * k);
  const catchC: Vec2 = [catchEnd[0] - n[0] * rc, catchEnd[1] - n[1] * rc];
  const catchTab = ctx.keep(ctx.CS.hull([atc(base, chw), atc(base, -chw), atc(catchC, chw), atc(catchC, -chw)]));
  // rectangles along n from `from` (distance back from catchEnd) to `to`, `w` wide
  const box = (w: number, from: number, to: number) => {
    const a: Vec2 = [catchEnd[0] - n[0] * from, catchEnd[1] - n[1] * from], b: Vec2 = [catchEnd[0] - n[0] * to, catchEnd[1] - n[1] * to];
    const h = w / 2;
    return ctx.keep(new ctx.CS([[
      [a[0] + perp[0] * h, a[1] + perp[1] * h], [b[0] + perp[0] * h, b[1] + perp[1] * h],
      [b[0] - perp[0] * h, b[1] - perp[1] * h], [a[0] - perp[0] * h, a[1] - perp[1] * h],
    ]], 'NonZero'));
  };
  const flange = box(SNAP_W, -fit, -(fit + SNAP_T));
  const barb = box(SNAP_W, BARB, -(fit + SNAP_T));
  return { hinges: hinges.map((h) => h.q), hingeShape: ctx.keep(ctx.CS.union(hinges.map((h) => h.shape))), lip, catchTab, flange, barb, dir };
}

/** Split rings that join the hinge holes of the two halves. */
function hingeRings(ctx: Ctx, n: number): Manifold {
  const { CS } = ctx;
  const ring = ctx.keep(ctx.keep(ctx.circle(4.7, 48).subtract(ctx.circle(2.9, 48))).subtract(ctx.keep(ctx.keep(CS.square([3, 1.4], true)).translate(3.8, 0))));
  const rings = Array.from({ length: n }, (_, i) => ctx.keep(ring.translate(i * 12, 0)));
  return ctx.keep(ctx.keep(CS.union(rings)).extrude(1.8));
}

/** True when the silhouette is mirror-symmetric, so one mold set can form both halves. */
function isSymmetric(ctx: Ctx, S: CrossSection): boolean {
  const b = S.bounds();
  const S0 = ctx.keep(S.translate(-(b.min[0] + b.max[0]) / 2, -(b.min[1] + b.max[1]) / 2));
  const xor = (a: CrossSection) => ctx.keep(a.subtract(S0)).area() + ctx.keep(S0.subtract(a)).area();
  const tol = 0.004 * S0.area();
  return xor(ctx.keep(S0.mirror([0, 1]))) < tol || xor(ctx.keep(S0.mirror([1, 0]))) < tol;
}

/** A prism of `cs` refined and bent so its bottom follows `bottom(x, y)` and its top sits at `top`. */
/**
 * A solid over `cs` whose underside follows `bottom(x, y)` and whose top is flat at `top`.
 * The curved face is built on an even grid (sampling the height at every grid point, and splitting each
 * cell along the diagonal that best follows the surface), then trimmed to the outline. Bending the flat
 * outline's own triangles instead gives long slivers that zig-zag across creases.
 */
function heightPrism(ctx: Ctx, cs: CrossSection, _L: number, bottom: (x: number, y: number) => number, top: number): Manifold {
  const b = cs.bounds();
  const span = Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1]);
  const g = Math.max(0.35, Math.min(1, span / 260)); // grid spacing, mm
  const x0 = b.min[0] - 1.5 * g, y0 = b.min[1] - 1.5 * g;
  const nx = Math.ceil((b.max[0] + 1.5 * g - x0) / g) + 1, ny = Math.ceil((b.max[1] + 1.5 * g - y0) / g) + 1;
  const n = nx * ny;
  const vp = new Float32Array(2 * n * 3);
  const h = new Float64Array(n);
  let lo = top;
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i, x = x0 + i * g, y = y0 + j * g;
    const z = Math.min(top - 0.01, bottom(x, y));
    h[k] = z; lo = Math.min(lo, z);
    vp.set([x, y, z], 3 * k);
    vp.set([x, y, top], 3 * (n + k));
  }
  const tris: number[] = [];
  for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
    const a = j * nx + i, bb = a + 1, c = a + nx + 1, d = a + nx;
    const hc = bottom(x0 + (i + 0.5) * g, y0 + (j + 0.5) * g);
    const ac = Math.abs((h[a] + h[c]) / 2 - hc) <= Math.abs((h[bb] + h[d]) / 2 - hc);
    // underside faces down (-z); the top faces up
    if (ac) tris.push(a, c, bb, a, d, c, n + a, n + bb, n + c, n + a, n + c, n + d);
    else tris.push(a, d, bb, bb, d, c, n + a, n + bb, n + d, n + bb, n + c, n + d);
  }
  // walls round the grid's edge
  const ring: number[] = [];
  for (let i = 0; i < nx - 1; i++) ring.push(i);
  for (let j = 0; j < ny - 1; j++) ring.push(j * nx + nx - 1);
  for (let i = nx - 1; i > 0; i--) ring.push((ny - 1) * nx + i);
  for (let j = ny - 1; j > 0; j--) ring.push(j * nx);
  for (let r = 0; r < ring.length; r++) {
    const p = ring[r], q = ring[(r + 1) % ring.length];
    tris.push(p, q, n + q, p, n + q, n + p);
  }
  const sheet = ctx.keep(new ctx.M(new ctx.Mesh({ numProp: 3, vertProperties: vp, triVerts: new Uint32Array(tris) })));
  const prism = ctx.keep(ctx.keep(cs.extrude(top - lo + 2)).translate(0, 0, lo - 1));
  return ctx.keep(sheet.intersect(prism));
}

const RIDGE_W = 1;
const RIDGE_H = 0.8;
const SNAP_GAP = 0.1; // vertical play between the wedge's catch face and the bottom half's outside face

function buildBox(ctx: Ctx, d: Design, mode: Pattern['mode'], out: Partial<Record<PartId, Manifold>>): Stats {
  const { s, M } = ctx;
  const t = s.meshThickness, c = s.clearance, F = Math.max(2, s.boxRim);
  const tR = Math.max(t, s.rimThickness);
  const O = d.outline;
  const polys = O.toPolygons() as Vec2[][];
  const two = s.boxHalves === 2;

  // Height field that follows the outline. A narrow shape can't rise as far before the sides meet.
  let H = Math.max(1, s.boxDepth);
  let reach = 1.25 * H;
  let field = new PuffField(polys, H, reach);
  if (field.maxInset < reach * 0.999) {
    const cap = Math.max(1, field.maxInset * 1.3);
    if (H > cap + 1e-9) {
      ctx.warnings.push(`Depth capped at ${cap.toFixed(1)} mm: deeper would make the sides too steep to form for a shape this narrow.`);
      H = cap;
    }
    reach = Math.max(0.5, field.maxInset);
    field = new PuffField(polys, H, reach);
  }
  ctx.notes.push(two ? `Each half ${H.toFixed(1)} mm deep; closed box about ${(2 * H + 2 * tR).toFixed(0)} mm thick` : `${H.toFixed(1)} mm deep`);

  // 2D, in the closed box's coordinates (as seen from the front): outline + thin rim (+ hinge and clasp tabs)
  const gw = RIDGE_W + 2 * Math.max(0.15, c);
  const tabs = two ? placeTabs(ctx, polys, field, s.hingeSide, F, Math.max(0.15, c)) : null;
  const rimOuter = ctx.keep(O.offset(F, 'Round'));
  const withHinges = tabs ? ctx.keep(rimOuter.add(tabs.hingeShape)) : rimOuter;
  const S = tabs ? ctx.keep(withHinges.add(tabs.lip)) : rimOuter; // largest silhouette: sets the mold recess
  const inner = ctx.keep(O.offset(-0.05, 'Miter', 2));
  const rim = ctx.keep(S.subtract(inner));
  const mat = materialIn(ctx, d, O, mode);
  const thin = checkStrands(ctx, mat);
  checkIslands(ctx, ctx.keep(rim.add(mat)), 'the rim');
  const circles = (pts: Vec2[], r: number) => (pts.length ? ctx.keep(ctx.CS.union(pts.map(([x, y]) => ctx.circle(r, 32, x, y)))) : ctx.empty());
  const band = (w: number) => ctx.keep(ctx.keep(O.offset(F / 2 + w / 2, 'Round')).subtract(ctx.keep(O.offset(F / 2 - w / 2, 'Round'))));
  const hingeHoles = circles(tabs?.hinges ?? [], HINGE_HOLE_R);
  const rimFront = tabs ? ctx.keep(rim.subtract(hingeHoles)) : rim;
  const rimBack = tabs ? ctx.keep(ctx.keep(ctx.keep(ctx.keep(withHinges.add(tabs.catchTab)).subtract(inner)).subtract(hingeHoles))) : null;

  // Each blank is modelled as it prints and as it sits in its mold: outside face on the bed (z = 0),
  // mesh z ∈ [0, t], rim z ∈ [0, tR], inside face up. The back half's mold coordinates match the closed
  // box; the front half's are mirrored in Y (it is the back half turned over).
  const my = (cs: CrossSection) => ctx.keep(cs.mirror([0, 1]));
  const slab = (cs: CrossSection, h: number, z = 0) => ctx.keep(ctx.keep(cs.extrude(h)).translate(0, 0, z));
  const L = Math.max(0.8, Math.min(2.5, Math.min(d.w, d.h) / 45));
  const hBack = (x: number, y: number) => field.height(x, y);
  const hFront = (x: number, y: number) => field.height(x, -y);
  const form = (m: Manifold, h: (x: number, y: number) => number) =>
    ctx.keep(ctx.keep(m.refineToLength(L)).warp((v) => {
      v[2] -= h(v[0], v[1]);
    }));

  const frontParts = [slab(my(mat), t), slab(my(rimFront), tR)];
  if (tabs) {
    frontParts.push(slab(my(band(RIDGE_W)), RIDGE_H, tR)); // tongue on the front's rim
    // snap flange under the lip, reaching just past the bottom half's rim; the wedge's flat top catches
    // under the catch tab and its ramp pushes the flange aside as the box closes
    const zc = 2 * tR + SNAP_GAP; // (print coords) just beyond the bottom half's outside face
    frontParts.push(slab(my(tabs.flange), zc + BARB_H - tR, tR));
    frontParts.push(ctx.keep(M.hull([slab(my(tabs.barb), 0.02, zc), slab(my(tabs.flange), 0.02, zc + BARB_H - 0.02)])));
  }
  out.blank = ctx.keep(M.union(frontParts));
  if (!thin.isEmpty()) out.thin = slab(my(thin), t + 0.3);
  const formedFrontMold = form(out.blank, hFront);
  // closed position: turn over so it bulges up, inside face (and tongue) at z = 0
  out.formed = ctx.keep(ctx.keep(formedFrontMold.rotate(180, 0, 0)).translate(0, 0, tR));

  if (tabs && rimBack) {
    const gd = Math.min(RIDGE_H + 0.2, tR - 0.5);
    if (gd < RIDGE_H) ctx.warnings.push(`The rim is too thin for a full-depth groove; make it at least ${(RIDGE_H + 0.7).toFixed(1)} mm thick.`);
    const groove = slab(band(gw), gd + 1, tR - gd);
    out.blankBack = ctx.keep(M.union([slab(mat, t), ctx.keep(slab(rimBack, tR).subtract(groove))]));
    out.formedBack = ctx.keep(form(out.blankBack, hBack).translate(0, 0, -tR));
    // swing the front open on the hinge rings, which loop round the tips of the tabs
    const n = tabs.hinges.length;
    const q: Vec2 = [tabs.hinges.reduce((a, h) => a + h[0], 0) / n + tabs.dir[0] * 4.9, tabs.hinges.reduce((a, h) => a + h[1], 0) / n + tabs.dir[1] * 4.9];
    const a = 120;
    const rot: [number, number, number] = tabs.dir[1] < 0 ? [a, 0, 0] : tabs.dir[1] > 0 ? [-a, 0, 0] : tabs.dir[0] < 0 ? [0, -a, 0] : [0, a, 0];
    out.open = ctx.keep(ctx.keep(ctx.keep(out.formed.translate(-q[0], -q[1], 0)).rotate(rot)).translate(q[0], q[1], 0));
    out.hinge = hingeRings(ctx, n);
  }

  // ---- Mold, in the back half's coordinates (bulging down, inside face up), blank on z = 0.
  const Tr = s.ringThickness;
  const pinR = s.pinDiameter / 2;
  const recess = ctx.keep(S.offset(c + 0.15, 'Round'));
  const blockOutline = ctx.keep(S.offset(c + 0.15 + Math.max(s.moldWall, 2 * pinR + 4), 'Round'));
  const pinXY = pinsAround(ctx, S, c + 0.15 + 1.5 + pinR, s.pinCount);
  const holes = pinHoles(ctx, pinXY);

  const Op = ctx.keep(O.offset(t + c, 'Round'));
  const fieldP = new PuffField(Op.toPolygons() as Vec2[][], H + c, reach + t + c, field.smooth); // same rounding as the part
  const zb = -(H + c + s.moldFloor);
  const block = ctx.keep(ctx.keep(blockOutline.extrude(tR - 0.1 - zb)).translate(0, 0, zb));
  const recessCut = slab(recess, tR + 1);
  const pocket = heightPrism(ctx, Op, L, (x, y) => -fieldP.height(x, y), Math.min(0.5, t / 2));
  let cavity = ctx.keep(M.union([ctx.keep(ctx.keep(block.subtract(recessCut)).subtract(pocket)), ...pinPosts(ctx, pinXY, tR)]));

  const body = heightPrism(ctx, ctx.keep(O.offset(-0.1, 'Round')), L, (x, y) => t - hBack(x, y), tR + Tr);
  const plate = slab(ctx.keep(O.offset(t + c + 4.6, 'Round')), 4, tR + Tr);
  let plug = ctx.keep(M.union([body, plate]));

  let ring = slab(ctx.keep(ctx.keep(blockOutline.subtract(ctx.keep(O.offset(t + c + 0.6, 'Round')))).subtract(holes)), Tr);
  if (tabs) {
    ring = ctx.keep(ring.subtract(slab(band(RIDGE_W + 0.6), RIDGE_H + 0.3, -1))); // channel underneath for the tongue
    ring = ctx.keep(ring.subtract(slab(ctx.keep(tabs.barb.offset(0.6, 'Miter')), Tr + 2, -1))); // hole for the lip's snap flange
  }

  const mirror = (m: Manifold) => ctx.keep(m.mirror([0, 1, 0]));
  const printPlug = (m: Manifold) => onBed(ctx, ctx.keep(m.rotate(180, 0, 0)));
  if (two) {
    out.inMold = out.blankBack;
    out.cavity = onBed(ctx, cavity);
    out.plug = printPlug(plug);
    out.ring = ring;
    if (isSymmetric(ctx, S)) {
      ctx.notes.push('Outline is symmetric: one mold set forms both halves');
    } else {
      out.cavity2 = onBed(ctx, mirror(cavity));
      out.plug2 = printPlug(mirror(plug));
      out.ring2 = mirror(ring);
      ctx.notes.push('Outline is not symmetric: the front half has its own (mirrored) mold set');
    }
  } else {
    // a single piece is the front half: its mold is the mirrored one
    cavity = mirror(cavity);
    plug = mirror(plug);
    ring = mirror(ring);
    out.inMold = out.blank;
    out.cavity = onBed(ctx, cavity);
    out.plug = printPlug(plug);
    out.ring = ring;
  }
  return openStats(ctx, O, mat);
}

/** `n` pin centres on a contour around the silhouette, spread by angle from its centre. */
function pinsAround(ctx: Ctx, S: CrossSection, dist: number, n: number): Vec2[] {
  if (n <= 0) return [];
  const loop = ctx.keep(S.offset(dist, 'Round')).toPolygons() as Vec2[][];
  const pts = loop.reduce((a, p) => (p.length > a.length ? p : a), [] as Vec2[]);
  const b = S.bounds();
  const cx = (b.min[0] + b.max[0]) / 2, cy = (b.min[1] + b.max[1]) / 2;
  const res: Vec2[] = [];
  for (let k = 0; k < n; k++) {
    const ang = Math.PI / 4 + (k / n) * Math.PI * 2;
    let bestP = pts[0], bestD = Infinity;
    for (const p of pts) {
      let da = Math.abs(Math.atan2(p[1] - cy, p[0] - cx) - ang) % (2 * Math.PI);
      if (da > Math.PI) da = 2 * Math.PI - da;
      if (da < bestD) { bestD = da; bestP = p; }
    }
    res.push(bestP);
  }
  return res;
}

// ---------------------------------------------------------------- curved panel (bend)

function buildBend(ctx: Ctx, d: Design, mode: Pattern['mode'], out: Partial<Record<PartId, Manifold>>): Stats {
  const { s, CS } = ctx;
  const t = s.meshThickness, c = s.clearance;
  const W = d.w, H = d.h;
  const theta = (Math.max(10, Math.min(180, s.bendAngle)) * Math.PI) / 180;
  const Rm = W / theta; // mid-surface radius
  const Ri = Rm - t / 2;
  ctx.notes.push(`Bend radius ${Ri.toFixed(1)} mm inside, ${(theta * 180 / Math.PI).toFixed(0)}° of arc`);

  const mat = materialIn(ctx, d, d.outline, mode);
  const thin = checkStrands(ctx, mat);
  checkIslands(ctx, mat, 'the rest of the panel');

  const blank = ctx.keep(mat.extrude(t));
  out.blank = blank;
  const L = Math.max(1, Math.min(Rm * theta / 120, 3));
  out.formed = onBed(ctx, ctx.keep(ctx.keep(blank.refineToLength(L)).warp((v) => {
    const phi = v[0] / Rm;
    const rho = Ri + v[2];
    v[0] = rho * Math.sin(phi);
    v[2] = rho * Math.cos(phi) - Ri;
  })));
  if (!thin.isEmpty()) out.thin = ctx.keep(thin.extrude(t + 0.3));

  // Molds: the blank is pressed into a cylindrical groove (convex side down), axis along Y.
  const Ro = Rm + t / 2; // outer surface touches the cavity
  const ag = Math.min(theta / 2 + 4 / Ro, Math.PI / 2);
  const zA = Ro * Math.cos(ag); // axis height above the block top
  const depth = Ro - zA;
  const halfW = Ro * Math.sin(ag) + s.moldWall;
  const len = H + 2 * s.moldWall;
  const blockProfile = ctx.keep(ctx.keep(CS.square([2 * halfW, depth + s.moldFloor])).translate(-halfW, -(depth + s.moldFloor)));
  const groove = ctx.circle(Ro, 360, 0, zA);
  const cavProfile = ctx.keep(blockProfile.subtract(groove));
  const alongY = (m: Manifold, l: number) => ctx.keep(ctx.keep(m.rotate(90, 0, 0)).translate(0, l / 2, 0));
  out.cavity = onBed(ctx, alongY(ctx.keep(cavProfile.extrude(len)), len));

  const Rp = Ro - t - c;
  const zTop = t + 3;
  const big = 4 * Ro + 100;
  const below = ctx.keep(ctx.keep(CS.square([big, big])).translate(-big / 2, zTop - big));
  const plugArc = ctx.keep(ctx.circle(Rp, 360, 0, zA).intersect(below));
  const plate = ctx.keep(ctx.keep(CS.square([2 * halfW, 8])).translate(-halfW, zTop));
  const plugProfile = ctx.keep(plugArc.add(plate));
  const plugLen = H + 4;
  out.plug = onBed(ctx, ctx.keep(alongY(ctx.keep(plugProfile.extrude(plugLen)), plugLen).rotate(180, 0, 0)));
  return openStats(ctx, d.outline, mat);
}

// ---------------------------------------------------------------- full wrap (ring / lantern)

function buildWrap(ctx: Ctx, d: Design, mode: Pattern['mode'], out: Partial<Record<PartId, Manifold>>): Stats {
  const { s, CS, M } = ctx;
  const t = s.meshThickness, c = s.clearance;
  const W = d.w, H = d.h;
  const Rm = W / (2 * Math.PI);
  const Ri = Rm - t / 2;
  ctx.notes.push(`Ring ${(2 * (Rm + t / 2)).toFixed(1)} mm across, ${H.toFixed(0)} mm tall`);

  let mat = materialIn(ctx, d, d.outline, mode);
  const ov = Math.max(0, s.wrapOverlap);
  if (ov > 0) {
    const tab = ctx.keep(ctx.keep(CS.square([ov + 0.2, H])).translate(W / 2 - 0.2, -H / 2));
    mat = ctx.keep(mat.add(tab));
  }
  const thin = checkStrands(ctx, ctx.keep(mat.intersect(d.outline)));
  checkIslands(ctx, mat, 'the rest of the band');

  const blank = ctx.keep(mat.extrude(t));
  out.blank = blank;
  const L = Math.max(1, Math.min((2 * Math.PI * Rm) / 200, 3));
  out.formed = onBed(ctx, ctx.keep(ctx.keep(blank.refineToLength(L)).warp((v) => {
    const x = v[0];
    const phi = x / Rm;
    const rho = Ri + v[2] + (x > W / 2 ? t : 0); // glue tab sits over the other end
    const y = v[1];
    v[0] = rho * Math.sin(phi);
    v[1] = -rho * Math.cos(phi);
    v[2] = y;
  })));
  if (!thin.isEmpty()) out.thin = ctx.keep(thin.extrude(t + 0.3));

  // Mandrel the heated blank wraps around, with a base the bottom edge stands on
  const rM = Ri - c;
  const base = ctx.keep(M.cylinder(4, Rm + t / 2 + 10, Rm + t / 2 + 10, SEG));
  const post = ctx.keep(ctx.keep(M.cylinder(H + 6, rM, rM, SEG)).translate(0, 0, 4));
  out.mandrel = ctx.keep(M.union([base, post]));

  // Clamp shell: half ring that holds the band on the mandrel while it cools (print 2).
  // Split lines sit at the seam (back, +Y) and the front (-Y).
  const rIn = Rm + t / 2 + c, rOut = rIn + 4;
  const gap = 2 * Math.PI / 180;
  const arc: Vec2[] = [];
  const n = 96;
  const a0 = Math.PI / 2 + gap, a1 = (3 * Math.PI) / 2 - gap; // left half
  for (let i = 0; i <= n; i++) {
    const a = a0 + ((a1 - a0) * i) / n;
    arc.push([rOut * Math.cos(a), rOut * Math.sin(a)]);
  }
  for (let i = n; i >= 0; i--) {
    const a = a0 + ((a1 - a0) * i) / n;
    arc.push([rIn * Math.cos(a), rIn * Math.sin(a)]);
  }
  let shell = ctx.keep(new CS([arc]));
  for (const a of [a0, a1]) {
    // ear with a hole for an M3 screw or a zip tie
    const ear = ctx.keep(ctx.keep(ctx.keep(CS.square([11, 5], true)).translate(rOut + 4.5, 0)).rotate((a * 180) / Math.PI));
    const hole = ctx.keep(ctx.circle(1.7, 24, rOut + 5, 0).rotate((a * 180) / Math.PI));
    // shift ears so they sit flush with the split line
    const dir: Vec2 = [Math.cos(a), Math.sin(a)];
    const side = a === a0 ? 1 : -1;
    const nrm: Vec2 = [-dir[1] * side * 2.5, dir[0] * side * 2.5];
    shell = ctx.keep(shell.add(ctx.keep(ear.translate(nrm[0], nrm[1]))).subtract(ctx.keep(hole.translate(nrm[0], nrm[1]))));
  }
  out.shell = ctx.keep(shell.extrude(Math.max(5, H - 1)));
  return openStats(ctx, d.outline, ctx.keep(mat.intersect(d.outline)));
}

// ---------------------------------------------------------------- flat

function buildFlat(ctx: Ctx, d: Design, mode: Pattern['mode'], out: Partial<Record<PartId, Manifold>>): Stats {
  const t = ctx.s.meshThickness;
  const mat = materialIn(ctx, d, d.outline, mode);
  const thin = checkStrands(ctx, mat);
  checkIslands(ctx, mat, 'the rest of the panel');
  const blank = ctx.keep(mat.extrude(t));
  out.blank = blank;
  out.formed = blank;
  if (!thin.isEmpty()) out.thin = ctx.keep(thin.extrude(t + 0.3));
  ctx.notes.push(`Flat panel ${d.w.toFixed(0)} × ${d.h.toFixed(0)} mm`);
  return openStats(ctx, d.outline, mat);
}

// ---------------------------------------------------------------- utils

function toPart(id: PartId, m: Manifold): PartMesh {
  const mesh = m.getMesh();
  const np = mesh.numProp;
  const nv = mesh.vertProperties.length / np;
  const positions = new Float32Array(nv * 3);
  for (let i = 0; i < nv; i++) {
    positions[i * 3] = mesh.vertProperties[i * np];
    positions[i * 3 + 1] = mesh.vertProperties[i * np + 1];
    positions[i * 3 + 2] = mesh.vertProperties[i * np + 2];
  }
  return { id, positions, indices: new Uint32Array(mesh.triVerts) };
}

function signedArea(poly: Vec2[]): number {
  let a = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) a += (poly[j][0] - poly[i][0]) * (poly[j][1] + poly[i][1]);
  return a / 2;
}

function segmentQuad(p: Vec2, q: Vec2, hw: number): Vec2[] | null {
  const dx = q[0] - p[0], dy = q[1] - p[1];
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return null;
  const nx = (-dy / len) * hw, ny = (dx / len) * hw;
  return [[p[0] + nx, p[1] + ny], [p[0] - nx, p[1] - ny], [q[0] - nx, q[1] - ny], [q[0] + nx, q[1] + ny]];
}

function dedupe(pts: Vec2[]): Vec2[] {
  const out: Vec2[] = [];
  for (const p of pts) {
    const l = out[out.length - 1];
    if (!l || Math.hypot(l[0] - p[0], l[1] - p[1]) > 1e-6) out.push(p);
  }
  return out;
}
