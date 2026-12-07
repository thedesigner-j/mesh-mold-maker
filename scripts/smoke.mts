// Node smoke test: builds every part with a sample hex pattern and checks the meshes.
import Module from 'manifold-3d';
import { buildAll } from '../src/geometry/build.ts';
import { DEFAULT_SETTINGS } from '../src/types.ts';

const wasm = await Module();
wasm.setup();
const holes: [number, number][][][] = [];
const w = 8, rowH = 6.93, r = 2.9;
for (let j = -12; j <= 12; j++) for (let i = -12; i <= 12; i++) {
  const cx = i * w + (j & 1 ? w / 2 : 0), cy = j * rowH;
  const c: [number, number][] = [];
  for (let k = 0; k < 24; k++) c.push([cx + r * Math.cos(k / 24 * 2 * Math.PI), cy + r * Math.sin(k / 24 * 2 * Math.PI)]);
  holes.push([c]);
}
for (const s of [DEFAULT_SETTINGS, { ...DEFAULT_SETTINGS, domeHeight: 50 }, { ...DEFAULT_SETTINGS, edgeRound: 0, baseDiameter: 60, domeHeight: 10 }]) {
  const t0 = performance.now();
  const res = buildAll(wasm, s, { mode: 'holes', holes, strands: [] });
  console.log(`D=${s.baseDiameter} h=${s.domeHeight}: ${(performance.now() - t0).toFixed(0)} ms`);
  for (const p of res.parts) {
    const z = p.positions.filter((_, i) => i % 3 === 2);
    const m = new wasm.Manifold(new wasm.Mesh({ numProp: 3, vertProperties: p.positions, triVerts: p.indices }));
    console.log(`  ${p.id.padEnd(7)} tris=${p.indices.length / 3} z=[${Math.min(...z).toFixed(2)}, ${Math.max(...z).toFixed(2)}] vol=${m.volume().toFixed(0)} genus=${m.genus()} status=${m.status()}`);
  }
  console.log('  info', JSON.stringify(res.info, (k, v) => typeof v === 'number' ? +v.toFixed(2) : v));
  console.log('  warnings', res.warnings);
}

// Island check + zip/STL round trip
{
  const ring: [number, number][] = [], inner: [number, number][] = [];
  for (let k = 0; k < 64; k++) { const a = k / 64 * 2 * Math.PI; ring.push([30 * Math.cos(a), 30 * Math.sin(a)]); inner.push([26 * Math.cos(a), 26 * Math.sin(a)]); }
  const res = buildAll(wasm, DEFAULT_SETTINGS, { mode: 'holes', holes: [[ring, inner]], strands: [] });
  console.log('island warning:', res.warnings.find((w) => w.includes('not connected')) ?? 'MISSING');

  const strokes = buildAll(wasm, DEFAULT_SETTINGS, { mode: 'strokes', holes: [], strands: [
    { pts: [[-60, 0], [60, 0]], width: 2, closed: false }, { pts: [[0, -60], [0, 60]], width: 2, closed: false },
    { pts: Array.from({ length: 48 }, (_, k) => [25 * Math.cos(k / 48 * 2 * Math.PI), 25 * Math.sin(k / 48 * 2 * Math.PI)] as [number, number]), width: 2, closed: true },
  ] });
  console.log('strokes mode: holes', strokes.info.holeCount, 'warnings', strokes.warnings);

  const { toBinaryStl } = await import('../src/export/stl.ts');
  const { default: JSZip } = await import('jszip');
  const blank = res.parts.find((p) => p.id === 'blank')!;
  const stl = toBinaryStl(blank);
  const dv = new DataView(stl);
  console.log('STL bytes', stl.byteLength, 'tris in header', dv.getUint32(80, true), 'expected', blank.indices.length / 3, 'size ok', stl.byteLength === 84 + 50 * blank.indices.length / 3);
  const zip = new JSZip(); zip.file('a.stl', stl);
  const back = await (await JSZip.loadAsync(await zip.generateAsync({ type: 'uint8array' }))).file('a.stl')!.async('uint8array');
  console.log('zip round trip', back.byteLength === stl.byteLength);
}
