// Builds every part for one dome from the settings and the pattern.
// Pure function of the manifold module, so it runs in the web worker and in Node tests.
//
// Coordinates: millimetres, Z up. The forming plane (top of the cavity's pocket floor,
// where the flat blank sits) is z = 0. The dome is cut downward into the cavity.

import type { CrossSection, Manifold, ManifoldToplevel } from 'manifold-3d';
import type { BuildInfo, PartMesh, Pattern, Settings, Vec2 } from '../types';

const SEG = 128; // segments around full circles

export interface DomeMath {
  a: number; // base radius
  h: number; // height
  Rs: number; // sphere radius
  C: number; // sphere centre z (>= 0 because h <= a)
}

export function domeMath(s: Settings): DomeMath {
  const a = s.baseDiameter / 2;
  const h = Math.max(0.5, Math.min(s.domeHeight, a));
  const Rs = (a * a + h * h) / (2 * h);
  return { a, h, Rs, C: Rs - h };
}

export interface BuildResult {
  parts: PartMesh[];
  info: BuildInfo;
  warnings: string[];
}

export function buildAll(wasm: ManifoldToplevel, s: Settings, pattern: Pattern): BuildResult {
  const { CrossSection: CS, Manifold: M } = wasm;
  const garbage: { delete(): void }[] = [];
  const keep = <T extends { delete(): void }>(x: T): T => {
    garbage.push(x);
    return x;
  };
  const warnings: string[] = [];

  try {
    const { a, h, Rs, C } = domeMath(s);
    if (s.domeHeight > a) warnings.push(`Dome height capped at ${a.toFixed(1)} mm (a hemisphere). Taller shapes need the sphere/split presets.`);

    const t = s.meshThickness;
    const c = s.clearance;
    const e = Math.max(0, s.edgeRound);

    // --- Cavity lip fillet: a circle of radius e tangent to the forming plane and the sphere.
    let rc = a; // where the flat pocket floor starts
    let lipArc: Vec2[] = [];
    let thetaLip = Math.asin(Math.min(1, a / Rs)); // polar angle on the sphere where the cut starts
    if (e > 0) {
      rc = Math.sqrt((Rs + e) ** 2 - (C + e) ** 2);
      const k = Rs / (Rs + e);
      const P: Vec2 = [rc * k, C + (-e - C) * k];
      const alpha0 = Math.atan2(P[1] - -e, P[0] - rc);
      const n = 10;
      for (let i = 0; i <= n; i++) {
        const al = Math.PI / 2 + ((alpha0 - Math.PI / 2) * i) / n;
        lipArc.push([rc + e * Math.cos(al), -e + e * Math.sin(al)]);
      }
      thetaLip = Math.asin(Math.min(1, P[0] / Rs));
    } else {
      lipArc = [[a, 0]];
    }

    // --- Radii in the clamp zone
    const blankR = a + s.flangeWidth;
    const ringInner = rc + 1;
    const pinOrbit = (ringInner + blankR) / 2;
    const pocketR = blankR + 0.4;
    const blockR = pocketR + s.moldWall;
    const pinR = s.pinDiameter / 2;
    const pinHoleR = pinR + c + 0.1;
    if (blankR - ringInner < s.pinDiameter + 3) {
      warnings.push(`Flange is too narrow for ${s.pinDiameter} mm pins. Use a flange of at least ${Math.ceil(ringInner - a + s.pinDiameter + 3)} mm.`);
    }
    if (blankR - a < 4) warnings.push('Rim is narrower than 4 mm; connectors will need at least 4 mm.');

    const pinXY: Vec2[] = [];
    for (let i = 0; i < s.pinCount; i++) {
      const ang = (i / s.pinCount) * Math.PI * 2 + Math.PI / 4;
      pinXY.push([pinOrbit * Math.cos(ang), pinOrbit * Math.sin(ang)]);
    }
    const pinHoles2D = keep(CS.union(pinXY.map(([x, y]) => keep(CS.circle(pinHoleR, 32).translate(x, y)))));

    // --- Pattern → hole region inside the forming area
    const holeLimit = keep(CS.circle(Math.max(1, a - s.minStrand), SEG));
    let holeRegion: CrossSection;
    if (pattern.mode === 'strokes') {
      const pieces: CrossSection[] = [];
      for (const pl of pattern.strands) {
        const w = Math.max(pl.width, 0.05);
        const pts = pl.closed ? [...pl.pts, pl.pts[0]] : pl.pts;
        for (let i = 0; i + 1 < pts.length; i++) {
          const q = segmentQuad(pts[i], pts[i + 1], w / 2);
          if (q) pieces.push(keep(new CS([q])));
        }
        for (const p of pl.pts) pieces.push(keep(CS.circle(w / 2, 12).translate(p[0], p[1])));
      }
      const strands = keep(CS.union(pieces));
      holeRegion = keep(holeLimit.subtract(strands));
    } else {
      const shapes = pattern.holes
        .filter((sh) => sh.length > 0)
        .map((sh) => keep(new CS(sh, 'EvenOdd')));
      const all = keep(shapes.length ? CS.union(shapes) : holeLimit.subtract(holeLimit));
      holeRegion = keep(all.intersect(holeLimit));
    }

    // --- Flat blank
    const disc = keep(CS.circle(blankR, SEG));
    const blank2D = keep(disc.subtract(holeRegion).subtract(pinHoles2D));

    // Thin-strand check (forming area only): morphological opening removes anything thinner than minStrand.
    const forming = keep(blank2D.intersect(keep(CS.circle(a, SEG))));
    const m = s.minStrand;
    const opened = keep(keep(forming.offset(-m / 2 + 0.01, 'Round')).offset(m / 2 - 0.01, 'Round'));
    let thin = keep(forming.subtract(opened));
    thin = keep(keep(thin.offset(-m * 0.08, 'Round')).offset(m * 0.08, 'Round'));
    const thinArea = thin.area();
    if (thinArea > m * m) {
      warnings.push(`Some strands are thinner than ${m} mm (red on the blank, about ${thinArea.toFixed(0)} mm²). Thicken them in the SVG or lower the minimum.`);
    }

    const islands = blank2D.decompose().map(keep).length - 1;
    if (islands > 0) {
      warnings.push(`${islands} piece${islands > 1 ? 's are' : ' is'} not connected to the rim and would fall out. Bridge them with strands in the SVG.`);
    }

    const blank = keep(blank2D.extrude(t));
    if (blank.isEmpty()) throw new Error('The blank came out empty. Check the pattern scale.');
    const holeCount = Math.max(0, holeRegion.decompose().map(keep).length);
    const openArea = holeRegion.area() / (Math.PI * a * a);

    // Formed preview: radial-stretch model (each ring keeps its circumference, i.e. points move
    // straight up onto the dome). Convex side up, as the finished piece is used.
    const refineLen = Math.max(1.2, a / 35);
    const formed = keep(
      keep(blank.refineToLength(refineLen)).warp((v) => {
        const r = Math.hypot(v[0], v[1]);
        if (r < a) v[2] += Math.sqrt(Rs * Rs - r * r) - C;
      }),
    );

    // --- Cavity (female), open side up
    const zb = -(h + s.moldFloor);
    const ventR = 1;
    const prof: Vec2[] = [
      [ventR, zb],
      [blockR, zb],
      [blockR, t],
      [pocketR, t],
      [pocketR, 0],
      ...lipArc,
    ];
    const thetaVent = Math.asin(ventR / Rs);
    const nSph = 72;
    for (let i = 1; i <= nSph; i++) {
      const th = thetaLip + ((thetaVent - thetaLip) * i) / nSph;
      prof.push([Rs * Math.sin(th), C - Rs * Math.cos(th)]);
    }
    let cavity = keep(new CS([dedupe(prof)]).revolve(SEG));
    const pinH = t + s.ringThickness - 0.5;
    const pins = pinXY.map(([x, y]) => keep(M.cylinder(pinH, pinR, pinR, 32).translate(x, y, 0)));
    cavity = keep(M.union([cavity, ...pins]));
    const cavityPrint = keep(cavity.translate(0, 0, -zb));

    // --- Plug (male): sphere offset inward by thickness + clearance
    const Rp = Rs - t - c;
    if (Rp <= C) throw new Error('Dome is too small for this mesh thickness and clearance.');
    const r0 = Math.sqrt(Rp * Rp - C * C);
    const zH = t + s.ringThickness + 3;
    const plateR = r0 + 12;
    const plateT = 8;
    const pprof: Vec2[] = [];
    const thTop = Math.asin(r0 / Rp);
    for (let i = 0; i <= nSph; i++) {
      const th = (thTop * i) / nSph;
      pprof.push([Rp * Math.sin(th), C - Rp * Math.cos(th)]);
    }
    pprof.push([r0, zH], [plateR, zH], [plateR, zH + plateT], [0, zH + plateT]);
    const plugWork = keep(new CS([dedupe(pprof)]).revolve(SEG));
    const plugPrint = keep(keep(plugWork.rotate(180, 0, 0)).translate(0, 0, zH + plateT));

    // --- Clamp ring
    const ring2D = keep(keep(CS.circle(blockR, SEG)).subtract(keep(CS.circle(ringInner, SEG))).subtract(pinHoles2D));
    const ring = keep(ring2D.extrude(s.ringThickness));

    // --- Checks
    const moldDia = blockR * 2;
    if (moldDia > s.bedSize) warnings.push(`The cavity and clamp ring are ${moldDia.toFixed(0)} mm wide, bigger than your ${s.bedSize} mm bed.`);
    else if (blankR * 2 > s.bedSize) warnings.push(`The blank is ${(blankR * 2).toFixed(0)} mm wide, bigger than your ${s.bedSize} mm bed.`);
    if (holeCount === 0 && pattern.mode === 'holes') warnings.push('No openings landed inside the forming area. Check the scale, or switch to "strokes are strands".');

    const parts: PartMesh[] = [
      toPart('formed', formed),
      toPart('blank', blank),
      toPart('cavity', cavityPrint),
      toPart('plug', plugPrint),
      toPart('ring', ring),
    ];
    if (!thin.isEmpty()) parts.push(toPart('thin', keep(thin.extrude(t + 0.3))));

    const info: BuildInfo = {
      sphereRadius: Rs,
      blankDiameter: blankR * 2,
      moldDiameter: moldDia,
      moldHeight: t - zb,
      plugHeight: zH + plateT - (C - Rp),
      holeCount,
      openArea,
    };
    return { parts, info, warnings };
  } finally {
    for (const g of garbage) {
      try {
        g.delete();
      } catch {
        /* already freed */
      }
    }
  }
}

function toPart(id: PartMesh['id'], m: Manifold): PartMesh {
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

function segmentQuad(p: Vec2, q: Vec2, hw: number): Vec2[] | null {
  const dx = q[0] - p[0];
  const dy = q[1] - p[1];
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return null;
  const nx = (-dy / len) * hw;
  const ny = (dx / len) * hw;
  return [
    [p[0] + nx, p[1] + ny],
    [p[0] - nx, p[1] - ny],
    [q[0] - nx, q[1] - ny],
    [q[0] + nx, q[1] + ny],
  ];
}

function dedupe(pts: Vec2[]): Vec2[] {
  const out: Vec2[] = [];
  for (const p of pts) {
    const l = out[out.length - 1];
    if (!l || Math.hypot(l[0] - p[0], l[1] - p[1]) > 1e-6) out.push(p);
  }
  return out;
}
