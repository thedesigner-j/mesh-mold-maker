// Builds every part for the chosen shape from the settings and the pattern.
// Pure function of the manifold module, so it runs in the web worker and in Node tests.
//
// Coordinates: millimetres, Z up. The design lies in XY (X = width, Y = height) centred on the origin.
// Molds are modelled with the forming plane (where the flat blank sits) at z = 0.

import type { CrossSection, Manifold, ManifoldToplevel } from 'manifold-3d';
import type { BuildInfo, PartId, PartMesh, Pattern, Settings, Vec2 } from '../types';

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
  readonly s: Settings;
  /** Last thin-strand result, so the check doesn't redo the expensive opening. */
  thinCache: { mat: CrossSection; thin: CrossSection } | null = null;
  constructor(wasm: ManifoldToplevel, s: Settings) {
    this.s = s;
    this.CS = wasm.CrossSection;
    this.M = wasm.Manifold;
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

function pinPosts(ctx: Ctx, xy: Vec2[]): Manifold[] {
  const r = ctx.s.pinDiameter / 2;
  const h = ctx.s.meshThickness + ctx.s.ringThickness - 0.5;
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
      case 'pillow':
        stats = buildPillow(ctx, design, pattern.mode, out);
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
    for (const id of ['blank', 'cavity', 'plug', 'ring', 'mandrel', 'shell'] as PartId[]) {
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
  blank: 'flat blank',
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

// ---------------------------------------------------------------- pillow

function buildPillow(ctx: Ctx, d: Design, mode: Pattern['mode'], out: Partial<Record<PartId, Manifold>>): Stats {
  const { s, M } = ctx;
  const t = s.meshThickness, c = s.clearance;
  const A = d.w / 2, B = d.h / 2;
  const hp = Math.max(0.5, Math.min(s.pillowHeight, Math.min(A, B) * 0.8));
  if (s.pillowHeight > hp + 1e-9) ctx.warnings.push(`Pillow height capped at ${hp.toFixed(1)} mm for this size.`);
  const f = (u: number) => (Math.abs(u) >= 1 ? 0 : Math.cos((Math.PI * u) / 2) ** 2);
  const bump = (x: number, y: number) => hp * f(x / A) * f(y / B);
  ctx.notes.push(`Pillow ${(2 * A).toFixed(0)} × ${(2 * B).toFixed(0)} mm, ${hp.toFixed(1)} mm deep`);

  const F = s.flangeWidth;
  const region = ctx.rect(2 * A, 2 * B);
  const pinXY: Vec2[] = [];
  const px = A + F / 2, py = B + F / 2;
  pinXY.push([px, py], [-px, py], [-px, -py], [px, -py]);
  if (s.pinCount >= 6) pinXY.push([0, py], [0, -py]);
  if (s.pinCount >= 8) pinXY.push([px, 0], [-px, 0]);
  const holes = pinHoles(ctx, pinXY);

  const mat = materialIn(ctx, d, region, mode);
  const blankOuter = ctx.keep(region.offset(F, 'Round'));
  const blank2D = ctx.keep(ctx.keep(ctx.keep(blankOuter.subtract(region)).add(mat)).subtract(holes));
  const thin = checkStrands(ctx, mat);
  checkIslands(ctx, blank2D, 'the rim');

  const blank = ctx.keep(blank2D.extrude(t));
  out.blank = blank;
  const L = Math.max(1.2, Math.min(A, B) / 30);
  out.formed = ctx.keep(ctx.keep(blank.refineToLength(L)).warp((v) => {
    v[2] += bump(v[0], v[1]);
  }));
  if (!thin.isEmpty()) out.thin = ctx.keep(thin.extrude(t + 0.3));

  // cavity: block with a pocket for the blank, pocket floor pushed down into the bump
  const pocket = ctx.keep(blankOuter.offset(0.4, 'Round'));
  const blockOutline = ctx.keep(pocket.offset(s.moldWall, 'Round'));
  const floor = hp + s.moldFloor;
  const block = ctx.keep(ctx.keep(blockOutline.extrude(floor + t)).translate(0, 0, -floor));
  const cut = ctx.keep(ctx.keep(pocket.extrude(t + 1)).translate(0, 0, 0));
  let cavity = ctx.keep(block.subtract(cut));
  cavity = ctx.keep(ctx.keep(cavity.refineToLength(L * 1.2)).warp((v) => {
    if (Math.abs(v[2]) < 1e-6) v[2] = -bump(v[0], v[1]);
  }));
  cavity = ctx.keep(M.union([cavity, ...pinPosts(ctx, pinXY)]));
  out.cavity = onBed(ctx, cavity);

  // plug: footprint inside the forming area, bottom follows the bump raised by thickness + clearance
  const inset = t + c + 0.5;
  const zTop = t + s.ringThickness + 3;
  const foot = ctx.rect(2 * (A - inset), 2 * (B - inset));
  let body = ctx.keep(ctx.keep(foot.extrude(zTop - (t + c))).translate(0, 0, t + c));
  body = ctx.keep(ctx.keep(body.refineToLength(L * 1.2)).warp((v) => {
    if (Math.abs(v[2] - (t + c)) < 1e-6) v[2] = t + c - bump(v[0], v[1]);
  }));
  const plate = ctx.keep(ctx.keep(ctx.rect(2 * (A - inset) + 20, 2 * (B - inset) + 20).extrude(8)).translate(0, 0, zTop));
  out.plug = onBed(ctx, ctx.keep(ctx.keep(M.union([body, plate])).rotate(180, 0, 0)));

  // clamp ring: frame around the forming area
  const ringIn = ctx.keep(region.offset(1, 'Round'));
  out.ring = ctx.keep(ctx.keep(ctx.keep(blockOutline.subtract(ringIn)).subtract(holes)).extrude(s.ringThickness));
  return openStats(ctx, region, mat);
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
