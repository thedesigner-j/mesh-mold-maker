// SVG import, run on the main thread because it needs the browser's SVG engine for
// curves, transforms and computed styles. Output is in SVG user units (viewBox space).
import { SVGPathData } from 'svg-pathdata';
import type { Polygon, Vec2 } from '../types';

export interface ParsedSvg {
  fills: Polygon[][]; // each filled element: its closed contours
  strokes: { pts: Vec2[]; width: number; closed: boolean }[];
  viewBox: { x: number; y: number; w: number; h: number };
  mmPerUnit: number | null; // from width/height units, null if unitless
  ignoredBackground: number;
}

const SHAPES = 'path, rect, circle, ellipse, polygon, polyline, line';
const UNIT_MM: Record<string, number> = { mm: 1, cm: 10, in: 25.4, pt: 25.4 / 72, pc: 25.4 / 6, px: 25.4 / 96, '': 25.4 / 96 };

export function parseSvg(text: string): ParsedSvg {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
  const src = doc.documentElement;
  if (src.nodeName.toLowerCase() !== 'svg' || doc.querySelector('parsererror')) throw new Error('That file is not a valid SVG.');

  // Render offscreen so getScreenCTM, getComputedStyle and getPointAtLength work.
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-10000px;top:0;width:1000px;height:1000px;opacity:0;pointer-events:none;';
  const svg = document.importNode(src, true) as unknown as SVGSVGElement;
  svg.querySelectorAll('script, foreignObject').forEach((n) => n.remove());
  host.appendChild(svg);
  document.body.appendChild(host);

  try {
    const vbAttr = svg.getAttribute('viewBox');
    const wAttr = svg.getAttribute('width') ?? '';
    const hAttr = svg.getAttribute('height') ?? '';
    let vb = { x: 0, y: 0, w: 0, h: 0 };
    if (vbAttr) {
      const n = vbAttr.split(/[\s,]+/).map(Number);
      vb = { x: n[0], y: n[1], w: n[2], h: n[3] };
    } else {
      vb = { x: 0, y: 0, w: parseFloat(wAttr) || 100, h: parseFloat(hAttr) || 100 };
    }
    svg.setAttribute('width', '1000');
    svg.setAttribute('height', String((1000 * vb.h) / vb.w || 1000));

    let mmPerUnit: number | null = null;
    const m = wAttr.match(/^\s*([\d.]+)\s*([a-z]*)\s*$/i);
    if (m && vb.w > 0) {
      const unit = m[2].toLowerCase();
      if (unit in UNIT_MM && unit !== '' && unit !== 'px') mmPerUnit = (parseFloat(m[1]) * UNIT_MM[unit]) / vb.w;
    }
    // Unitless Illustrator exports use 72 units per inch (its points), so a 360-wide artboard is 127 mm.
    if (mmPerUnit === null && /Adobe Illustrator/i.test(text)) mmPerUnit = 25.4 / 72;

    const rootInv = svg.getScreenCTM()?.inverse();
    const fills: Polygon[][] = [];
    const strokes: ParsedSvg['strokes'] = [];
    let ignoredBackground = 0;
    const step = Math.max(vb.w, vb.h) / 800; // curve sampling distance in user units

    const els = Array.from(svg.querySelectorAll<SVGGeometryElement>(SHAPES));
    for (const el of els) {
      if (el.closest('defs, clipPath, mask, pattern, symbol, marker')) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const ctm = el.getScreenCTM();
      if (!ctm || !rootInv) continue;
      const toRoot = rootInv.multiply(ctm);
      const map = (x: number, y: number): Vec2 => {
        const p = new DOMPoint(x, y).matrixTransform(toRoot);
        return [p.x, p.y];
      };
      const scale = Math.sqrt(Math.abs(toRoot.a * toRoot.d - toRoot.b * toRoot.c));

      const contours = elementContours(el, step / Math.max(scale, 1e-9), map);
      if (!contours.length) continue;

      // White / very light fills are "paper", not ink: ignore them.
      const filled = cs.fill !== 'none' && !isLight(cs.fill) && parseFloat(cs.fillOpacity || '1') > 0 && !['line', 'polyline'].includes(el.tagName);
      const stroked = cs.stroke !== 'none' && parseFloat(cs.strokeWidth || '0') > 0;

      if (filled) {
        const closed = contours.filter((c) => c.pts.length >= 3).map((c) => c.pts);
        if (closed.length) {
          // A plain filled rectangle covering the artboard is a background, not part of the design.
          // (A border ring has an inner contour too, so it is kept.)
          const b = bbox(closed.flat());
          const boxArea = (b.maxX - b.minX) * (b.maxY - b.minY);
          if (closed.length === 1 && boxArea > 0.9 * vb.w * vb.h && Math.abs(polyArea(closed[0])) > 0.8 * boxArea) {
            ignoredBackground++;
          } else {
            fills.push(closed);
          }
        }
      }
      if (stroked) {
        const w = parseFloat(cs.strokeWidth) * scale;
        for (const c of contours) strokes.push({ pts: c.pts, width: w, closed: c.closed });
      }
    }
    return { fills, strokes, viewBox: vb, mmPerUnit, ignoredBackground };
  } finally {
    host.remove();
  }
}

interface Contour {
  pts: Vec2[];
  closed: boolean;
}

function elementContours(el: SVGGeometryElement, step: number, map: (x: number, y: number) => Vec2): Contour[] {
  const tag = el.tagName.toLowerCase();
  if (tag === 'polygon' || tag === 'polyline') {
    const pts = Array.from((el as SVGPolygonElement).points).map((p) => map(p.x, p.y));
    return [{ pts, closed: tag === 'polygon' }];
  }
  if (tag === 'line') {
    const l = el as SVGLineElement;
    return [{ pts: [map(l.x1.baseVal.value, l.y1.baseVal.value), map(l.x2.baseVal.value, l.y2.baseVal.value)], closed: false }];
  }
  if (tag === 'rect') {
    const r = el as SVGRectElement;
    const x = r.x.baseVal.value, y = r.y.baseVal.value, w = r.width.baseVal.value, h = r.height.baseVal.value;
    if (!(r.rx.baseVal.value > 0 || r.ry.baseVal.value > 0)) {
      return [{ pts: [map(x, y), map(x + w, y), map(x + w, y + h), map(x, y + h)], closed: true }];
    }
    return [{ pts: sampleElement(el, step, map), closed: true }];
  }
  if (tag === 'circle' || tag === 'ellipse') return [{ pts: sampleElement(el, step, map), closed: true }];

  // path: split into subpaths; straight-line subpaths keep their exact corners
  const d = el.getAttribute('d') ?? '';
  let cmds;
  try {
    cmds = new SVGPathData(d).toAbs().normalizeHVZ(false, true, true).commands;
  } catch {
    return [];
  }
  const subs: (typeof cmds)[] = [];
  for (const c of cmds) {
    if (c.type === SVGPathData.MOVE_TO || !subs.length) subs.push([]);
    subs[subs.length - 1].push(c);
  }
  const out: Contour[] = [];
  const ns = 'http://www.w3.org/2000/svg';
  for (const sub of subs) {
    const closed = sub.some((c) => c.type === SVGPathData.CLOSE_PATH);
    const linesOnly = sub.every((c) => c.type === SVGPathData.MOVE_TO || c.type === SVGPathData.LINE_TO || c.type === SVGPathData.CLOSE_PATH);
    if (linesOnly) {
      const pts = sub.filter((c) => 'x' in c).map((c) => map((c as { x: number }).x, (c as { y: number }).y));
      if (pts.length >= 2) out.push({ pts: dropClosingDup(pts), closed });
      continue;
    }
    const tmp = document.createElementNS(ns, 'path');
    tmp.setAttribute('d', SVGPathData.encode(sub));
    el.parentNode!.insertBefore(tmp, el);
    if (el.getAttribute('transform')) tmp.setAttribute('transform', el.getAttribute('transform')!);
    try {
      const pts = sampleElement(tmp, step, map);
      if (pts.length >= 2) out.push({ pts: dropClosingDup(pts), closed });
    } finally {
      tmp.remove();
    }
  }
  return out;
}

function sampleElement(el: SVGGeometryElement, step: number, map: (x: number, y: number) => Vec2): Vec2[] {
  const len = el.getTotalLength();
  if (!(len > 0)) return [];
  const n = Math.min(2000, Math.max(16, Math.ceil(len / step)));
  const pts: Vec2[] = [];
  for (let i = 0; i < n; i++) {
    const p = el.getPointAtLength((len * i) / n);
    pts.push(map(p.x, p.y));
  }
  return pts;
}

function dropClosingDup(pts: Vec2[]): Vec2[] {
  const a = pts[0], b = pts[pts.length - 1];
  if (pts.length > 2 && Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-9) return pts.slice(0, -1);
  return pts;
}

function isLight(fill: string): boolean {
  const m = fill.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
  if (!m) return false;
  const [r, g, b] = [m[1], m[2], m[3]].map(Number);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.85 * 255;
}

function polyArea(p: Vec2[]): number {
  let a = 0;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += (p[j][0] - p[i][0]) * (p[j][1] + p[i][1]);
  return a / 2;
}

export function bbox(pts: Vec2[]) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}
