// Places the parsed SVG in mm on the blank: scale, flip Y, centre, and repeat tiles.
import type { Pattern, Polygon, Polyline, Vec2 } from '../types';
import type { ParsedSvg } from './svg';

export interface PatternOptions {
  mode: 'holes' | 'strokes';
  layout: 'full' | 'tile';
  grid: 'square' | 'staggered';
  widthMm: number; // width of the whole layout, or of one tile
}

export function layoutPattern(svg: ParsedSvg, opt: PatternOptions, coverRadius: number): { pattern: Pattern; truncated: boolean } {
  const { viewBox: vb } = svg;
  const k = opt.widthMm / vb.w;
  const tw = vb.w * k;
  const th = vb.h * k;
  const local = (p: Vec2): Vec2 => [(p[0] - vb.x - vb.w / 2) * k, -(p[1] - vb.y - vb.h / 2) * k];

  const offsets: Vec2[] = [];
  if (opt.layout === 'full') {
    offsets.push([0, 0]);
  } else {
    const nx = Math.ceil(coverRadius / tw) + 1;
    const ny = Math.ceil(coverRadius / th) + 1;
    const reach = coverRadius + Math.hypot(tw, th);
    for (let j = -ny; j <= ny; j++) {
      for (let i = -nx; i <= nx; i++) {
        const ox = i * tw + (opt.grid === 'staggered' && j & 1 ? tw / 2 : 0);
        const oy = j * th;
        if (Math.hypot(ox, oy) <= reach) offsets.push([ox, oy]);
      }
    }
  }

  const MAX_SHAPES = 8000;
  let truncated = false;
  const holes: Polygon[][] = [];
  const strands: Polyline[] = [];
  const TOL = 0.03; // mm: outlines are simplified to this tolerance before geometry
  const baseFills = svg.fills.map((shape) => shape.map((c) => simplify(c.map(local), TOL, true)).filter((c) => c.length >= 3)).filter((sh) => sh.length);
  const baseStrokes = svg.strokes.map((s) => ({ pts: simplify(s.pts.map(local), TOL, s.closed), width: s.width * k, closed: s.closed }));

  for (const [ox, oy] of offsets) {
    if (opt.mode === 'holes') {
      for (const shape of baseFills) {
        if (holes.length >= MAX_SHAPES) { truncated = true; break; }
        holes.push(shape.map((c) => c.map(([x, y]) => [x + ox, y + oy] as Vec2)));
      }
    } else {
      for (const s of baseStrokes) {
        if (strands.length >= MAX_SHAPES) { truncated = true; break; }
        strands.push({ ...s, pts: s.pts.map(([x, y]) => [x + ox, y + oy] as Vec2) });
      }
    }
  }
  return { pattern: { mode: opt.mode, holes, strands }, truncated };
}

/** Ramer–Douglas–Peucker. Closed rings are split at the point farthest from the first one. */
export function simplify(pts: Vec2[], tol: number, closed: boolean): Vec2[] {
  if (pts.length < 4) return pts;
  if (closed) {
    let far = 0, best = -1;
    for (let i = 1; i < pts.length; i++) {
      const d = (pts[i][0] - pts[0][0]) ** 2 + (pts[i][1] - pts[0][1]) ** 2;
      if (d > best) { best = d; far = i; }
    }
    const a = rdp(pts.slice(0, far + 1), tol);
    const b = rdp([...pts.slice(far), pts[0]], tol);
    return [...a.slice(0, -1), ...b.slice(0, -1)];
  }
  return rdp(pts, tol);
}

function rdp(pts: Vec2[], tol: number): Vec2[] {
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [i0, i1] = stack.pop()!;
    const [ax, ay] = pts[i0], [bx, by] = pts[i1];
    const dx = bx - ax, dy = by - ay;
    const len = Math.hypot(dx, dy) || 1e-12;
    let maxD = -1, idx = -1;
    for (let i = i0 + 1; i < i1; i++) {
      const d = Math.abs((pts[i][0] - ax) * dy - (pts[i][1] - ay) * dx) / len;
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tol) {
      keep[idx] = 1;
      stack.push([i0, idx], [idx, i1]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Built-in sample: one round opening per tile; tiled in staggered rows it makes a hex grid. */
export const SAMPLE_TILE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="8mm" height="6.928mm" viewBox="0 0 8 6.928">
  <circle cx="4" cy="3.464" r="2.9" fill="black"/>
</svg>`;
