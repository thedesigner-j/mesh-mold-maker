// Node smoke test: builds every shape from synthetic designs and checks the meshes are watertight.
// Run with `npm test`.
import Module from 'manifold-3d';
import { buildAll } from '../src/geometry/build.ts';
import { DEFAULT_SETTINGS, type Pattern, type Settings, type ShapeId, type Vec2 } from '../src/types.ts';

const wasm = await Module();
wasm.setup();
let failures = 0;
const fail = (msg: string) => { failures++; console.log('  FAIL', msg); };

// --- A design like a holiday grille: rounded-rect border ring, diagonal lattice, two solid bands. (solid mode)
function roundedRect(w: number, h: number, r: number, n = 12): Vec2[] {
  const pts: Vec2[] = [];
  const cs: [number, number, number][] = [[w / 2 - r, h / 2 - r, 0], [-w / 2 + r, h / 2 - r, 90], [-w / 2 + r, -h / 2 + r, 180], [w / 2 - r, -h / 2 + r, 270]];
  for (const [cx, cy, a0] of cs) for (let i = 0; i <= n; i++) { const a = ((a0 + (90 * i) / n) * Math.PI) / 180; pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
  return pts;
}
function bar(x0: number, y0: number, x1: number, y1: number, hw: number): Vec2[] {
  const dx = x1 - x0, dy = y1 - y0, l = Math.hypot(dx, dy), nx = (-dy / l) * hw, ny = (dx / l) * hw;
  return [[x0 + nx, y0 + ny], [x0 - nx, y0 - ny], [x1 - nx, y1 - ny], [x1 + nx, y1 + ny]];
}
const W = 160, H = 80;
const solid: Vec2[][][] = [[roundedRect(W, H, 12), roundedRect(W - 4, H - 4, 10).reverse()]];
const inner = roundedRect(W - 3, H - 3, 10.5);
{
  // lattice bars clipped to the inside of the border, as an outlined Illustrator file would be
  const bars: Vec2[][] = [];
  for (let k = -W; k <= W; k += 6) {
    bars.push(bar(k - H / 2, -H / 2, k + H / 2, H / 2, 0.7));
    bars.push(bar(k + H / 2, -H / 2, k - H / 2, H / 2, 0.7));
  }
  const clipped = new wasm.CrossSection(bars, 'NonZero').intersect(new wasm.CrossSection([inner]));
  solid.push(clipped.toPolygons() as Vec2[][]); // one shape: outer contours + its diamond openings
}
solid.push([[[-W / 2 + 1, 8], [W / 2 - 1, 8], [W / 2 - 1, 12], [-W / 2 + 1, 12]]]);
solid.push([[[-W / 2 + 1, -12], [W / 2 - 1, -12], [W / 2 - 1, -8], [-W / 2 + 1, -8]]]);
const grille: Pattern = { mode: 'solid', shapes: solid, strands: [], frame: { w: W, h: H } };

// --- Hex holes (holes mode), like the built-in sample
const holes: Vec2[][][] = [];
for (let j = -12; j <= 12; j++) for (let i = -12; i <= 12; i++) {
  const cx = i * 8 + (j & 1 ? 4 : 0), cy = j * 6.93, c: Vec2[] = [];
  for (let q = 0; q < 24; q++) c.push([cx + 2.9 * Math.cos((q / 24) * 2 * Math.PI), cy + 2.9 * Math.sin((q / 24) * 2 * Math.PI)]);
  holes.push([c]);
}
const hex: Pattern = { mode: 'holes', shapes: holes, strands: [], frame: { w: 100, h: 100 } };

// --- A heart with round holes (solid mode), upright and tilted (tilted = not mirror-symmetric)
function heart(scale: number, tilt: number): Pattern {
  const pts: Vec2[] = [];
  for (let i = 0; i < 160; i++) {
    const a = (i / 160) * 2 * Math.PI;
    const x = 16 * Math.sin(a) ** 3, y = 13 * Math.cos(a) - 5 * Math.cos(2 * a) - 2 * Math.cos(3 * a) - Math.cos(4 * a);
    const r = (tilt * Math.PI) / 180;
    pts.push([scale * (x * Math.cos(r) - y * Math.sin(r)), scale * (x * Math.sin(r) + y * Math.cos(r))]);
  }
  const holes = [];
  for (let j = -20; j <= 20; j++) for (let i = -20; i <= 20; i++) holes.push(wasm.CrossSection.circle(2.2, 16).translate(i * 6 + (j & 1 ? 3 : 0), j * 5.2));
  const inner = new wasm.CrossSection([pts], 'NonZero').offset(-1.5, 'Round');
  const cs = new wasm.CrossSection([pts], 'NonZero').subtract(wasm.CrossSection.union(holes).intersect(inner));
  const b = cs.bounds();
  return { mode: 'solid', shapes: [cs.translate(-(b.min[0] + b.max[0]) / 2, -(b.min[1] + b.max[1]) / 2).toPolygons() as Vec2[][]], strands: [], frame: { w: b.max[0] - b.min[0], h: b.max[1] - b.min[1] } };
}

const EXPECT: Record<ShapeId, string[]> = {
  dome: ['formed', 'blank', 'cavity', 'plug', 'ring'],
  box: ['formed', 'formedBack', 'open', 'blank', 'blankBack', 'cavity', 'plug', 'ring', 'hinge'],
  bend: ['formed', 'blank', 'cavity', 'plug'],
  wrap: ['formed', 'blank', 'mandrel', 'shell'],
  flat: ['formed', 'blank'],
};

const cases: [string, Pattern, Partial<Settings>][] = [
  ['dome / hex holes', hex, { shape: 'dome' }],
  ['dome / grille', grille, { shape: 'dome', baseDiameter: 140, domeHeight: 25 }],
  ['box / heart', heart(3, 0), { shape: 'box' }],
  ['box / tilted heart (2 mold sets)', heart(3, 20), { shape: 'box', boxDepth: 20 }],
  ['box / grille, hinge left', grille, { shape: 'box', boxDepth: 20, hingeSide: 'left' }],
  ['box / grille, one piece', grille, { shape: 'box', boxDepth: 15, boxHalves: 1 }],
  ['bend 90° / grille', grille, { shape: 'bend', bendAngle: 90 }],
  ['bend 180° along height', grille, { shape: 'bend', bendAngle: 180, bendAlong: 'height' }],
  ['wrap / grille', grille, { shape: 'wrap' }],
  ['flat / grille', grille, { shape: 'flat' }],
  ['flat / thicken 1.4→2 mm', grille, { shape: 'flat', minStrand: 2 }],
  ['flat / no thicken', grille, { shape: 'flat', minStrand: 2, autoThicken: false }],
];

for (const [name, pattern, over] of cases) {
  const s = { ...DEFAULT_SETTINGS, minStrand: 1, ...over } as Settings;
  const t0 = performance.now();
  let res;
  try { res = buildAll(wasm, s, pattern); } catch (e) { fail(`${name}: threw ${(e as Error).message}`); continue; }
  console.log(`${name}: ${(performance.now() - t0).toFixed(0)} ms  notes=${JSON.stringify(res.info.notes)}  holes=${res.info.holeCount}`);
  const expect = s.shape === 'box' && s.boxHalves === 1 ? ['formed', 'blank', 'cavity', 'plug', 'ring'] : EXPECT[s.shape];
  for (const id of expect) if (!res.parts.find((p) => p.id === id)) fail(`${name}: missing ${id}`);
  for (const p of res.parts) {
    const m = new wasm.Manifold(new wasm.Mesh({ numProp: 3, vertProperties: p.positions, triVerts: p.indices }));
    let zmin = Infinity; for (let i = 2; i < p.positions.length; i += 3) zmin = Math.min(zmin, p.positions[i]);
    const ok = m.status() === 'NoError' && m.volume() > 0;
    const d = res.info.dims[p.id];
    console.log(`  ${p.id.padEnd(8)} ${ok ? 'ok ' : 'BAD'} tris=${String(p.indices.length / 3).padStart(6)} size=${d?.map((x) => x.toFixed(0)).join('×')} zmin=${zmin.toFixed(2)}`);
    if (!ok) fail(`${name}: ${p.id} not a valid solid`);
    if (!['formed', 'formedBack', 'open', 'inMold', 'thin'].includes(p.id) && Math.abs(zmin) > 0.01) fail(`${name}: ${p.id} not on the bed (zmin ${zmin})`);
    m.delete();
  }
  // gift box molds: the curved surfaces should be made of well-shaped triangles, not long slivers
  // (slivers can't follow the curve and show up as zig-zag ridges)
  if (s.shape === 'box') for (const id of ['cavity', 'plug']) {
    const p = res.parts.find((q) => q.id === id);
    if (!p) continue;
    const P = p.positions, I = p.indices;
    let curved = 0, slivers = 0;
    for (let t = 0; t < I.length; t += 3) {
      const a = [0, 1, 2].map((k) => [P[3 * I[t + k]], P[3 * I[t + k] + 1], P[3 * I[t + k] + 2]]);
      const u = a[1].map((v, i) => v - a[0][i]), v = a[2].map((x, i) => x - a[0][i]);
      const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const nz = Math.abs(n[2]) / (Math.hypot(...n) || 1);
      if (nz < 0.05 || nz > 0.995) continue; // flat or upright faces
      curved++;
      const L = [0, 1, 2].map((k) => Math.hypot(...a[(k + 1) % 3].map((x, i) => x - a[k][i])));
      const minAng = Math.min(...[0, 1, 2].map((k) => { const A = L[k], B = L[(k + 1) % 3], C = L[(k + 2) % 3]; return Math.acos(Math.max(-1, Math.min(1, (B * B + C * C - A * A) / (2 * B * C)))); }));
      if (minAng < (8 * Math.PI) / 180) slivers++;
    }
    const pct = (100 * slivers) / Math.max(1, curved);
    console.log(`  ${id} curved surface: ${pct.toFixed(1)}% sliver triangles`);
    if (pct > 3) fail(`${name}: ${id} curved surface is ${pct.toFixed(1)}% slivers`);
  }
  // gift box: the halves must not run into each other, closed or open
  const solid = (id: string) => {
    const p = res.parts.find((q) => q.id === id);
    return p && new wasm.Manifold(new wasm.Mesh({ numProp: 3, vertProperties: p.positions, triVerts: p.indices }));
  };
  for (const [a, b] of [['formed', 'formedBack'], ['open', 'formedBack']]) {
    const A = solid(a), B = solid(b);
    if (!A || !B) continue;
    const v = A.intersect(B).volume();
    console.log(`  ${a} ∩ ${b}: ${v.toFixed(2)} mm³`);
    if (v > 0.5) fail(`${name}: ${a} overlaps ${b} by ${v.toFixed(1)} mm³`);
  }
  // gift box: nothing on the bottom blank above its rim; the top half's lip overhangs the bottom's catch tab,
  // and closed, the snap wedge on the lip's flange tucks under the catch tab without touching it
  const bb = res.info.dims.blankBack;
  if (bb && bb[2] > s.rimThickness + 0.01) fail(`${name}: bottom blank is ${bb[2].toFixed(2)} mm tall, more than its rim`);
  const TF = solid('blank'), TB = solid('blankBack');
  if (TF && TB) {
    const tR = s.rimThickness;
    const z = 0.3; // below the groove: the blanks differ only by the lip vs the catch tab
    const extra = TF.slice(z).area() - TB.slice(z).area();
    console.log(`  lip − catch tab area: ${extra.toFixed(0)} mm²`);
    if (extra < 40) fail(`${name}: the lip doesn't overhang the catch tab (${extra.toFixed(0)} mm²)`);
    if (TF.boundingBox().max[2] < 2 * tR + 1) fail(`${name}: no snap flange on the lip (front blank ${TF.boundingBox().max[2].toFixed(2)} mm tall)`);
    const FF = solid('formed'), FB = solid('formedBack');
    if (FF && FB) {
      // closed: just below the bottom half's outside face, the wedge sits under the catch tab's footprint
      const under = FF.slice(-tR - 0.2).intersect(FB.slice(-tR + 0.2)).area();
      console.log(`  closed: wedge under the catch tab ${under.toFixed(1)} mm²`);
      if (under < 2) fail(`${name}: the snap wedge doesn't reach under the catch tab (${under.toFixed(1)} mm²)`);
    }
  }
  if (res.warnings.length) console.log('  warnings:', res.warnings);
}

// Puffy surface smoothness: no sharp creases where two sides meet (the gift box walls and molds).
// Measures the biggest change in slope between neighbouring 0.25 mm steps, away from the very bottom of the wall.
{
  const { PuffField } = await import('../src/geometry/field.ts');
  const heartPts: Vec2[] = [];
  for (let i = 159; i >= 0; i--) { const a = (i / 160) * 2 * Math.PI; heartPts.push([64 * Math.sin(a) ** 3, 4 * (13 * Math.cos(a) - 5 * Math.cos(2 * a) - 2 * Math.cos(3 * a) - Math.cos(4 * a))]); }
  const star: Vec2[] = [];
  for (let i = 0; i < 10; i++) { const r = i % 2 ? 18 : 45, a = (i * Math.PI) / 5; star.push([r * Math.cos(a), r * Math.sin(a)]); }
  const outlines: [string, Vec2[]][] = [['heart', heartPts], ['square', [[-30, -30], [30, -30], [30, 30], [-30, 30]]], ['triangle', [[-40, -20], [40, -20], [0, 40]]], ['star', star]];
  for (const [name, pts] of outlines) {
    let Hd = 25, reach = 1.25 * Hd, f = new PuffField([pts], Hd, reach);
    if (f.maxInset < reach * 0.999) { Hd = Math.min(Hd, f.maxInset * 1.3); reach = f.maxInset; f = new PuffField([pts], Hd, reach); }
    const h = 0.25, ok = (v: number) => v > 4;
    let worst = 0, edge = 0;
    for (let a = -70; a <= 70; a += 0.7) for (let b = -70; b <= 70; b += h) {
      for (const [x, y, dx, dy] of [[b, a, h, 0], [a, b, 0, h]]) {
        const p = f.height(x - dx, y - dy), c = f.height(x, y), n = f.height(x + dx, y + dy);
        if (ok(p) && ok(c) && ok(n)) worst = Math.max(worst, Math.abs(n - 2 * c + p) / h);
      }
    }
    for (let i = 0; i < pts.length; i++) { const A = pts[i], B = pts[(i + 1) % pts.length]; for (let t = 0; t < 1; t += 0.05) edge = Math.max(edge, f.height(A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t)); }
    console.log(`puff surface ${name}: worst crease ${worst.toFixed(2)}, height at outline ${edge.toFixed(2)} mm`);
    if (worst > 0.8) fail(`puff surface ${name} has a sharp crease (${worst.toFixed(2)})`);
    if (edge > 0.05) fail(`puff surface ${name} lifts off its outline (${edge.toFixed(2)} mm)`);
  }
}

// STL + zip round trip
{
  const { toBinaryStl } = await import('../src/export/stl.ts');
  const { default: JSZip } = await import('jszip');
  const res = buildAll(wasm, DEFAULT_SETTINGS, hex);
  const blank = res.parts.find((p) => p.id === 'blank')!;
  const stl = toBinaryStl(blank);
  if (stl.byteLength !== 84 + (50 * blank.indices.length) / 3) fail('STL size');
  const zip = new JSZip(); zip.file('a.stl', stl);
  const back = await (await JSZip.loadAsync(await zip.generateAsync({ type: 'uint8array' }))).file('a.stl')!.async('uint8array');
  if (back.byteLength !== stl.byteLength) fail('zip round trip');
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nall shapes OK');
process.exit(failures ? 1 : 0);
