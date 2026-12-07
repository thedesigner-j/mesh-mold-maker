import JSZip from 'jszip';
import type { BuildInfo, PartMesh, Settings } from '../types';
import { toBinaryStl } from './stl';

const FILES: { id: PartMesh['id']; name: string }[] = [
  { id: 'blank', name: 'piece-A_mesh-blank.stl' },
  { id: 'cavity', name: 'piece-A_mold-cavity.stl' },
  { id: 'plug', name: 'piece-A_mold-plug.stl' },
  { id: 'ring', name: 'clamp-ring.stl' },
];

export async function buildZip(parts: PartMesh[], s: Settings, info: BuildInfo, projectName: string): Promise<Blob> {
  const zip = new JSZip();
  for (const f of FILES) {
    const p = parts.find((x) => x.id === f.id);
    if (p) zip.file(f.name, toBinaryStl(p, `${projectName} ${f.name}`));
  }
  zip.file('forming-guide.txt', formingGuide(s, info, projectName));
  zip.file('settings.json', JSON.stringify({ app: 'Mesh Mold Maker', version: 1, settings: s }, null, 2));
  return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function formingGuide(s: Settings, info: BuildInfo, name: string): string {
  const mm = (n: number) => `${n.toFixed(1)} mm`;
  const tpu = s.material === 'TPU';
  return `MESH MOLD MAKER — FORMING GUIDE
Project: ${name}
Shape: dome, ${mm(s.baseDiameter)} across, ${mm(s.domeHeight)} tall (sphere radius ${mm(info.sphereRadius)})

PARTS TO PRINT (all already oriented for the bed)
  1 x piece-A_mesh-blank.stl   flat, ${mm(s.meshThickness)} thick, ${mm(info.blankDiameter)} across. Print in the material you will form (PLA is easiest).
  1 x piece-A_mold-cavity.stl  open side up, ${mm(info.moldDiameter)} across, ${mm(info.moldHeight)} tall.${tpu ? ' Print in TPU for a flexible cavity.' : ''}
  1 x piece-A_mold-plug.stl    flat back down, ${mm(info.plugHeight)} tall.
  1 x clamp-ring.stl           flat, ${mm(s.ringThickness)} thick.
  Molds: 3–4 walls and 25%+ infill so they hold their shape under heat.

FIT
  Clearance between plug, mesh and cavity: ${s.clearance} mm.
  The ${s.pinCount} pins on the cavity line up the blank and the clamp ring.

FORMING STEPS
  1. Set the blank in the cavity's pocket, over the pins.
  2. Drop the clamp ring on top, over the pins, and hold it down (clamps or weights).
  3. Heat the centre of the blank evenly with a heat gun until it goes soft
     (PLA: about 70–90 °C). Keep moving the gun; don't aim at the mold for long${tpu ? '' : ' — PLA molds soften too'}.
  4. Press the plug straight down until it bottoms out. Hold 30–60 s while it cools.
  5. Lift the plug, remove the ring, and pop out the formed piece.
  6. Trim the rim if you don't need it for connectors.

NOTES
  This MVP forms the pattern without pre-distortion: openings near the rim of the dome
  will look stretched compared to the drawing. Pre-warp comes in phase 2.
`;
}
