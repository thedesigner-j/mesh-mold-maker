// A "puffy" height field that follows an outline: zero on the outline, rising with distance inside it,
// and flat on top once far enough from every edge. Used for the gift box halves and their molds.

import type { Vec2 } from '../types';

export class PuffField {
  readonly depth: number;
  readonly reach: number;
  /** Deepest distance from the edge anywhere inside (capped at `reach`). */
  readonly maxInset: number;
  private ax: Float64Array;
  private ay: Float64Array;
  private bx: Float64Array;
  private by: Float64Array;
  // distance grid
  private x0: number;
  private y0: number;
  private g: number;
  private nx: number;
  private ny: number;
  private dist: Float32Array;
  /** Signed distance (inside +, outside −, capped at ±reach), Gaussian-blurred so ridges are rounded. */
  private soft: Float32Array;
  /** Blur radius (mm): how much the creases where two sides meet get rounded off. */
  readonly smooth: number;
  /** Width (mm) of the soft minimum between the exact and blurred distances. */
  private blendK: number;
  // edge buckets for exact distance near the outline
  private B: number;
  private bnx: number;
  private bny: number;
  private buckets: number[][];
  // horizontal bands for inside tests
  private bandH: number;
  private bands: number[][];

  /**
   * @param polys closed outline contours (outer contours; holes are not expected)
   * @param depth peak height
   * @param reach distance from the edge over which the surface rises to full height
   * @param smooth blur radius in mm for rounding creases (defaults from `reach`); pass the same value
   *   to fields that must match each other (a part and its mold)
   */
  constructor(polys: Vec2[][], depth: number, reach: number, smooth = PuffField.smoothFor(reach)) {
    this.depth = depth;
    this.reach = reach;
    this.smooth = smooth;
    const ex: number[][] = [];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of polys) {
      for (let i = 0; i < p.length; i++) {
        const a = p[i], b = p[(i + 1) % p.length];
        if (a[0] === b[0] && a[1] === b[1]) continue;
        ex.push([a[0], a[1], b[0], b[1]]);
        minX = Math.min(minX, a[0]); maxX = Math.max(maxX, a[0]);
        minY = Math.min(minY, a[1]); maxY = Math.max(maxY, a[1]);
      }
    }
    const n = ex.length;
    this.ax = new Float64Array(n); this.ay = new Float64Array(n); this.bx = new Float64Array(n); this.by = new Float64Array(n);
    ex.forEach((e, i) => { this.ax[i] = e[0]; this.ay[i] = e[1]; this.bx[i] = e[2]; this.by[i] = e[3]; });

    const span = Math.min(maxX - minX, maxY - minY);
    const g = (this.g = Math.max(0.3, Math.min(1, span / 160)));
    // pad the grid so the blur sees real values (not the grid's edge) all round the outline
    const pad = 2 + Math.ceil((3 * smooth) / g);
    this.x0 = minX - pad * g; this.y0 = minY - pad * g;
    this.nx = Math.ceil((maxX - minX) / g) + 2 * pad + 1; this.ny = Math.ceil((maxY - minY) / g) + 2 * pad + 1;
    this.dist = new Float32Array(this.nx * this.ny).fill(reach);
    const R = reach + g;
    for (let e = 0; e < n; e++) {
      const ax = this.ax[e], ay = this.ay[e], bx = this.bx[e], by = this.by[e];
      const i0 = Math.max(0, Math.floor((Math.min(ax, bx) - R - this.x0) / g));
      const i1 = Math.min(this.nx - 1, Math.ceil((Math.max(ax, bx) + R - this.x0) / g));
      const j0 = Math.max(0, Math.floor((Math.min(ay, by) - R - this.y0) / g));
      const j1 = Math.min(this.ny - 1, Math.ceil((Math.max(ay, by) + R - this.y0) / g));
      for (let j = j0; j <= j1; j++) {
        const y = this.y0 + j * g;
        for (let i = i0; i <= i1; i++) {
          const k = j * this.nx + i;
          const d = segDist(this.x0 + i * g, y, ax, ay, bx, by);
          if (d < this.dist[k]) this.dist[k] = d;
        }
      }
    }

    // buckets: each edge goes in every bucket its box (grown by the exact-search margin) touches
    const B = (this.B = 4 * g);
    this.bnx = Math.ceil((this.nx * g) / B) + 1; this.bny = Math.ceil((this.ny * g) / B) + 1;
    this.buckets = Array.from({ length: this.bnx * this.bny }, () => []);
    this.blendK = Math.max(g, 0.3 * smooth);
    const m = 4 * g;
    for (let e = 0; e < n; e++) {
      const i0 = Math.max(0, Math.floor((Math.min(this.ax[e], this.bx[e]) - m - this.x0) / B));
      const i1 = Math.min(this.bnx - 1, Math.floor((Math.max(this.ax[e], this.bx[e]) + m - this.x0) / B));
      const j0 = Math.max(0, Math.floor((Math.min(this.ay[e], this.by[e]) - m - this.y0) / B));
      const j1 = Math.min(this.bny - 1, Math.floor((Math.max(this.ay[e], this.by[e]) + m - this.y0) / B));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) this.buckets[j * this.bnx + i].push(e);
    }

    // bands for even-odd inside tests along +X rays
    this.bandH = Math.max(0.5, (maxY - minY) / 400);
    const nb = Math.ceil((maxY - minY) / this.bandH) + 3;
    this.bands = Array.from({ length: nb }, () => []);
    for (let e = 0; e < n; e++) {
      const b0 = this.band(Math.min(this.ay[e], this.by[e])), b1 = this.band(Math.max(this.ay[e], this.by[e]));
      for (let b = b0; b <= b1; b++) this.bands[b].push(e);
    }

    // inside/outside per grid node by scanlines, then the signed distance
    const nx = this.nx, ny = this.ny;
    const soft = (this.soft = new Float32Array(nx * ny));
    let mx = 0;
    for (let j = 0; j < ny; j++) {
      const y = this.y0 + j * g;
      const xs: number[] = [];
      for (const e of this.bands[this.band(y)]) {
        const ay = this.ay[e], by = this.by[e];
        if (ay > y !== by > y) xs.push(this.ax[e] + ((y - ay) / (by - ay)) * (this.bx[e] - this.ax[e]));
      }
      xs.sort((a, b) => a - b);
      let c = 0;
      for (let i = 0; i < nx; i++) {
        const x = this.x0 + i * g;
        while (c < xs.length && xs[c] <= x) c++;
        const k = j * nx + i, d = this.dist[k];
        // inside when an odd number of crossings lie to the right (matches inside())
        const isIn = (xs.length - c) % 2 === 1;
        soft[k] = isIn ? d : -d;
        if (isIn && d > mx) mx = d;
      }
    }
    this.maxInset = Math.min(mx, reach);
    blur(soft, nx, ny, smooth / g);
  }

  /** Default crease rounding for a given reach: enough to hide the mesh's triangles, not enough to change the shape. */
  static smoothFor(reach: number): number {
    return Math.max(1.2, Math.min(4, 0.15 * reach));
  }

  private band(y: number) {
    return Math.max(0, Math.min(this.bands.length - 1, Math.floor((y - this.y0) / this.bandH)));
  }

  inside(x: number, y: number): boolean {
    let c = false;
    for (const e of this.bands[this.band(y)]) {
      const ay = this.ay[e], by = this.by[e];
      if (ay > y !== by > y) {
        const xc = this.ax[e] + ((y - ay) / (by - ay)) * (this.bx[e] - this.ax[e]);
        if (xc > x) c = !c;
      }
    }
    return c;
  }

  /** Distance to the outline, capped at `reach`. Exact near the outline, interpolated elsewhere. */
  distance(x: number, y: number): number {
    const g = this.g;
    const fx = (x - this.x0) / g, fy = (y - this.y0) / g;
    const i = Math.floor(fx), j = Math.floor(fy);
    if (i < 0 || j < 0 || i >= this.nx - 1 || j >= this.ny - 1) return this.exact(x, y);
    const u = fx - i, v = fy - j, k = j * this.nx + i, D = this.dist;
    const d = (D[k] * (1 - u) + D[k + 1] * u) * (1 - v) + (D[k + this.nx] * (1 - u) + D[k + this.nx + 1] * u) * v;
    return d < 3 * g ? this.exact(x, y) : d;
  }

  private exact(x: number, y: number): number {
    const bi = Math.floor((x - this.x0) / this.B), bj = Math.floor((y - this.y0) / this.B);
    let best = this.reach;
    if (bi >= 0 && bj >= 0 && bi < this.bnx && bj < this.bny) {
      for (const e of this.buckets[bj * this.bnx + bi]) {
        const d = segDist(x, y, this.ax[e], this.ay[e], this.bx[e], this.by[e]);
        if (d < best) best = d;
      }
    }
    return best;
  }

  /** The unblurred distance at (x, y), interpolated from the grid. */
  private rawAt(x: number, y: number): number {
    const g = this.g;
    const fx = Math.max(0, Math.min(this.nx - 1.001, (x - this.x0) / g)), fy = Math.max(0, Math.min(this.ny - 1.001, (y - this.y0) / g));
    const i = Math.floor(fx), j = Math.floor(fy);
    const u = fx - i, v = fy - j, k = j * this.nx + i, D = this.dist;
    return (D[k] * (1 - u) + D[k + 1] * u) * (1 - v) + (D[k + this.nx] * (1 - u) + D[k + this.nx + 1] * u) * v;
  }

  /** The blurred signed distance at (x, y), interpolated from the grid. */
  private softAt(x: number, y: number): number {
    const g = this.g;
    const fx = Math.max(0, Math.min(this.nx - 1.001, (x - this.x0) / g)), fy = Math.max(0, Math.min(this.ny - 1.001, (y - this.y0) / g));
    const i = Math.floor(fx), j = Math.floor(fy);
    const u = fx - i, v = fy - j, k = j * this.nx + i, D = this.soft;
    return (D[k] * (1 - u) + D[k + 1] * u) * (1 - v) + (D[k + this.nx] * (1 - u) + D[k + this.nx + 1] * u) * v;
  }

  /**
   * Smooth distance used for the height: a soft minimum of the exact distance and the blurred one.
   * Where two sides meet in a sharp crease the blurred field is lower and wins, rounding the crease off;
   * at the outline and in inward notches the exact one wins, so the edge stays put at height 0.
   */
  smoothDistance(x: number, y: number): number {
    const s = this.softAt(x, y), k = this.blendK;
    const raw = this.rawAt(x, y); // within about a grid cell of the exact distance
    if (raw - 2 * this.g > s + k) return Math.max(0, s); // clearly the blurred one
    // exact right at the edge, the stored grid further in, eased between so there's no step
    const g = this.g;
    let e = raw;
    if (raw < 3 * g) {
      const ex = this.exact(x, y), t = Math.max(0, (raw - 2 * g) / g), w = t * t * (3 - 2 * t);
      e = ex + w * (raw - ex);
    }
    const h = Math.max(0, Math.min(1, 0.5 + (0.5 * (s - e)) / k));
    const soft = s + (e - s) * h - k * h * (1 - h);
    // well inside, use the blurred field alone: the stored grid is only piecewise flat, and mixing it in
    // there leaves faceted spots (a little diamond on top of the bulge)
    const A = 2 * this.smooth, t = Math.max(0, Math.min(1, (e - A) / A)), w = t * t * (3 - 2 * t);
    return Math.max(0, soft + w * (s - soft));
  }

  /** Height of the puffy surface at (x, y): 0 outside and on the outline, `depth` on the flat top. */
  height(x: number, y: number): number {
    if (!this.inside(x, y)) return 0;
    const u = Math.min(1, this.smoothDistance(x, y) / this.reach);
    return this.depth * (1 - Math.pow(1 - u, PUFF_POWER));
  }
}

/** Shape of the rise from the edge: 2 is a gentle shoulder, higher is fuller and steeper at the edge. */
export const PUFF_POWER = 2.5;

/** Separable Gaussian blur in place (sigma in grid cells), clamping at the grid's edges. */
function blur(a: Float32Array, nx: number, ny: number, sigma: number) {
  if (sigma < 0.3) return;
  const r = Math.ceil(3 * sigma), w = new Float32Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) sum += w[i + r] = Math.exp(-(i * i) / (2 * sigma * sigma));
  for (let i = 0; i < w.length; i++) w[i] /= sum;
  const tmp = new Float32Array(Math.max(nx, ny));
  for (let j = 0; j < ny; j++) {
    const o = j * nx;
    for (let i = 0; i < nx; i++) {
      let v = 0;
      for (let q = -r; q <= r; q++) v += w[q + r] * a[o + Math.max(0, Math.min(nx - 1, i + q))];
      tmp[i] = v;
    }
    for (let i = 0; i < nx; i++) a[o + i] = tmp[i];
  }
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < ny; j++) {
      let v = 0;
      for (let q = -r; q <= r; q++) v += w[q + r] * a[Math.max(0, Math.min(ny - 1, j + q)) * nx + i];
      tmp[j] = v;
    }
    for (let j = 0; j < ny; j++) a[j * nx + i] = tmp[j];
  }
}

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const qx = ax + t * dx - px, qy = ay + t * dy - py;
  return Math.sqrt(qx * qx + qy * qy);
}
