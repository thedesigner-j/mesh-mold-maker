// Places the parsed SVG in mm: scale, flip Y, centre, and repeat tiles.
import type { Pattern, Polygon, Polyline, ReadMode, Vec2 } from '../types';
import { bbox, type ParsedSvg } from './svg';

export interface PatternOptions {
  mode: ReadMode;
  layout: 'full' | 'tile';
  grid: 'square' | 'staggered';
  /** Full layout: width of the design in mm (height follows its proportions). Tile: width of one tile. */
  widthMm: number;
  /** Tile layout only: size of the area the tiles fill, mm. */
  areaW: number;
  areaH: number;
}

/** The design's own box in SVG units: its filled shapes (solid mode) or the artboard. */
export function designBox(svg: ParsedSvg, mode: ReadMode) {
  if (mode === 'solid' && svg.fills.length) {
    const b = bbox(svg.fills.flat(2));
    return { x: b.minX, y: b.minY, w: b.maxX - b.minX, h: b.maxY - b.minY };
  }
  return { ...svg.viewBox };
}

/** Height ÷ width of the design as it will be placed. */
export function designAspect(svg: ParsedSvg, mode: ReadMode): number {
  const b = designBox(svg, mode);
  return b.w > 0 ? b.h / b.w : 1;
}

export function layoutPattern(svg: ParsedSvg, opt: PatternOptions, coverRadius: number): { pattern: Pattern; truncated: boolean } {
  const box = opt.layout === 'full' ? designBox(svg, opt.mode) : { ...svg.viewBox };
  const k = opt.widthMm / box.w;
  const tw = box.w * k;
  const th = box.h * k;
  const local = (p: Vec2): Vec2 => [(p[0] - box.x - box.w / 2) * k, -(p[1] - box.y - box.h / 2) * k];

  const offsets: Vec2[] = [];
  let frame = { w: tw, h: th };
  if (opt.layout === 'full') {
    offsets.push([0, 0]);
  } else {
    frame = { w: opt.areaW, h: opt.areaH };
    const reach = Math.max(coverRadius, Math.hypot(opt.areaW, opt.areaH) / 2) + Math.hypot(tw, th);
    const nx = Math.ceil(reach / tw) + 1;
    const ny = Math.ceil(reach / th) + 1;
    for (let j = -ny; j <= ny; j++) {
      for (let i = -nx; i <= nx; i++) {
        const ox = i * tw + (opt.grid === 'staggered' && j & 1 ? tw / 2 : 0);
        const oy = j * th;
        if (Math.hypot(ox, oy) <= reach) offsets.push([ox, oy]);
      }
    }
  }

  const MAX_SHAPES = 20000;
  let truncated = false;
  const shapes: Polygon[][] = [];
  const strands: Polyline[] = [];
  const TOL = Math.min(0.03, opt.widthMm / 4000); // mm: outlines are simplified to this before geometry
  const baseFills = svg.fills
    .map((shape) => shape.map((c) => simplify(c.map(local), TOL, true)).filter((c) => c.length >= 3))
    .filter((sh) => sh.length);
  const baseStrokes = svg.strokes.map((s) => ({ pts: simplify(s.pts.map(local), TOL, s.closed), width: s.width * k, closed: s.closed }));

  for (const [ox, oy] of offsets) {
    if (opt.mode === 'strokes') {
      for (const s of baseStrokes) {
        if (strands.length >= MAX_SHAPES) { truncated = true; break; }
        strands.push({ ...s, pts: s.pts.map(([x, y]) => [x + ox, y + oy] as Vec2) });
      }
    } else {
      for (const shape of baseFills) {
        if (shapes.length >= MAX_SHAPES) { truncated = true; break; }
        shapes.push(ox || oy ? shape.map((c) => c.map(([x, y]) => [x + ox, y + oy] as Vec2)) : shape);
      }
    }
  }
  return { pattern: { mode: opt.mode, shapes, strands, frame }, truncated };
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
