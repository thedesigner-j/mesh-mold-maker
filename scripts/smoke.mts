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

const EXPECT: Record<ShapeId, string[]> = {
  dome: ['formed', 'blank', 'cavity', 'plug', 'ring'],
  pillow: ['formed', 'blank', 'cavity', 'plug', 'ring'],
  bend: ['formed', 'blank', 'cavity', 'plug'],
  wrap: ['formed', 'blank', 'mandrel', 'shell'],
  flat: ['formed', 'blank'],
};

const cases: [string, Pattern, Partial<Settings>][] = [
  ['dome / hex holes', hex, { shape: 'dome' }],
  ['dome / grille', grille, { shape: 'dome', baseDiameter: 140, domeHeight: 25 }],
  ['pillow / grille', grille, { shape: 'pillow', pillowHeight: 12 }],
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
  for (const id of EXPECT[s.shape]) if (!res.parts.find((p) => p.id === id)) fail(`${name}: missing ${id}`);
  for (const p of res.parts) {
    const m = new wasm.Manifold(new wasm.Mesh({ numProp: 3, vertProperties: p.positions, triVerts: p.indices }));
    let zmin = Infinity; for (let i = 2; i < p.positions.length; i += 3) zmin = Math.min(zmin, p.positions[i]);
    const ok = m.status() === 'NoError' && m.volume() > 0;
    const d = res.info.dims[p.id];
    console.log(`  ${p.id.padEnd(8)} ${ok ? 'ok ' : 'BAD'} tris=${String(p.indices.length / 3).padStart(6)} size=${d?.map((x) => x.toFixed(0)).join('×')} zmin=${zmin.toFixed(2)}`);
    if (!ok) fail(`${name}: ${p.id} not a valid solid`);
    if (p.id !== 'formed' && p.id !== 'thin' && Math.abs(zmin) > 0.01) fail(`${name}: ${p.id} not on the bed (zmin ${zmin})`);
    m.delete();
  }
  if (res.warnings.length) console.log('  warnings:', res.warnings);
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
