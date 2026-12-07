import JSZip from 'jszip';
import type { BuildInfo, PartId, PartMesh, Settings } from '../types';
import { toBinaryStl } from './stl';

const FILES: { id: PartId; name: string; qty: number }[] = [
  { id: 'blank', name: 'piece-A_mesh-blank.stl', qty: 1 },
  { id: 'cavity', name: 'piece-A_mold-cavity.stl', qty: 1 },
  { id: 'plug', name: 'piece-A_mold-plug.stl', qty: 1 },
  { id: 'ring', name: 'clamp-ring.stl', qty: 1 },
  { id: 'mandrel', name: 'mandrel.stl', qty: 1 },
  { id: 'shell', name: 'clamp-shell_print-2.stl', qty: 2 },
];

/** The files this build will export, in order. */
export function exportFiles(parts: PartMesh[], s: Settings) {
  const has = (id: PartId) => parts.some((p) => p.id === id);
  if (s.shape === 'box') {
    const two = has('blankBack');
    const own = has('cavity2'); // front half has its own mold set
    const mold = two && own ? 'back_mold' : 'mold';
    const list: { id: PartId; name: string; qty: number }[] = [
      { id: 'blank', name: two ? 'front_mesh-blank.stl' : 'mesh-blank.stl', qty: 1 },
      { id: 'blankBack', name: 'back_mesh-blank.stl', qty: 1 },
      { id: 'cavity', name: `${mold}-cavity.stl`, qty: 1 },
      { id: 'plug', name: `${mold}-plug.stl`, qty: 1 },
      { id: 'ring', name: `${mold}-clamp-ring.stl`, qty: 1 },
      { id: 'cavity2', name: 'front_mold-cavity.stl', qty: 1 },
      { id: 'plug2', name: 'front_mold-plug.stl', qty: 1 },
      { id: 'ring2', name: 'front_mold-clamp-ring.stl', qty: 1 },
      { id: 'hinge', name: 'hinge-rings.stl', qty: 1 },
    ];
    return list.filter((f) => has(f.id));
  }
  return FILES.filter((f) => has(f.id));
}

export async function buildZip(parts: PartMesh[], s: Settings, info: BuildInfo, projectName: string): Promise<Blob> {
  const zip = new JSZip();
  for (const f of exportFiles(parts, s)) {
    const p = parts.find((x) => x.id === f.id)!;
    zip.file(f.name, toBinaryStl(p, `${projectName} ${f.name}`));
  }
  zip.file('forming-guide.txt', formingGuide(s, info, projectName, parts));
  zip.file('settings.json', JSON.stringify({ app: 'Mesh Mold Maker', version: 2, settings: s }, null, 2));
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

const SHAPE_NAME = { dome: 'Dome', box: 'Gift box', bend: 'Curved panel', wrap: 'Full wrap', flat: 'Flat panel' };

function formingGuide(s: Settings, info: BuildInfo, name: string, parts: PartMesh[]): string {
  const has = (id: PartId) => parts.some((p) => p.id === id);
  const dim = (id: PartId) => {
    const d = info.dims[id];
    return d ? `${d[0].toFixed(0)} × ${d[1].toFixed(0)} × ${d[2].toFixed(0)} mm` : '';
  };
  const files = exportFiles(parts, s)
    .map((f) => `  ${f.qty} x ${f.name.padEnd(28)} ${dim(f.id)}`)
    .join('\n');
  const heat = `Heat the blank evenly with a heat gun until it goes soft (PLA: about 70–90 °C). Keep the gun moving${s.material === 'TPU' ? '' : ' and off the mold — PLA molds soften too'}.`;

  const steps: Record<Settings['shape'], string> = {
    dome: `  1. Set the blank in the cavity's pocket, over the pins.
  2. Drop the clamp ring on top, over the pins, and hold it down (clamps or weights).
  3. ${heat}
  4. Press the plug straight down until it bottoms out. Hold 30–60 s while it cools.
  5. Lift the plug and ring, pop out the piece, and trim the rim if you don't need it.`,
    box: has('blankBack')
      ? `  BOTTOM HALF (back_mesh-blank: groove, catch tab)
  1. Set the blank in the cavity's recess, groove side up (as it printed); the hinge tabs drop into their notches.
  2. Put the clamp ring on over the pins and hold it down.
  3. ${heat}
  4. Press the plug straight down until its plate sits on the ring. Hold 30–60 s while it cools.
  5. Lift the plug and ring and pop the half out.

  TOP HALF (front_mesh-blank: tongue, thumb lip with a snap wedge)
  6. Form it the same way, tongue side up (as it printed)${has('cavity2') ? ', in the front mold set' : ' in the same mold (turn it around if it doesn\'t drop in)'}.
     The clamp ring's underside has a channel for the tongue and a slot the lip's snap wedge pokes through.

  PUT THE BOX TOGETHER
  7. Fill it, close the halves rim to rim and press the tongue into the groove all the way round.
     Press the lip down until the wedge under it clicks under the catch tab.
  8. Thread a hinge ring through each pair of hinge holes (twist the split open a little). A jump ring, small zip tie or ribbon works too.
  9. To open, put your thumb under the end of the lip and push up: the wedge slides off the catch tab.
     Tight or loose? Reprint with a little more or less Clearance.`
      : `  1. Set the blank in the cavity's recess, the way it printed (bed side down).
  2. Put the clamp ring on over the pins and hold it down.
  3. ${heat}
  4. Press the plug straight down until its plate sits on the ring. Hold 30–60 s while it cools.
  5. Lift the plug and ring and pop the piece out.`,
    bend: `  1. Lay the blank centred across the cavity's groove.
  2. ${heat}
  3. Press the plug down into the groove until it bottoms out. Hold 30–60 s while it cools.
  4. Lift the plug and take out the curved panel.`,
    wrap: `  1. Stand the mandrel on its base. Heat the blank until it goes soft (PLA: about 70–90 °C).
  2. Wrap it around the mandrel with its bottom edge on the base; the glue tab goes over the other end.
  3. Close the two clamp shells around it with the split lines at the seam, and fasten the ears
     (M3 screws, zip ties or rubber bands). Let it cool 1–2 minutes.
  4. Open the shells, slide the ring off, and glue the tab (CA glue or plastic cement).`,
    flat: `  Print the blank flat. No forming needed.`,
  };

  return `MESH MOLD MAKER — FORMING GUIDE
Project: ${name}
Shape: ${SHAPE_NAME[s.shape]}${info.notes.length ? ` — ${info.notes.join('; ')}` : ''}

PARTS TO PRINT (all already oriented for the bed)
${files}
  Mesh blank: ${s.meshThickness} mm thick${s.shape === 'box' ? `, rim ${s.rimThickness} mm` : ''}, in the material you will form (PLA is easiest).
${s.shape === 'flat' ? '' : `  Molds: 3–4 walls and 25%+ infill so they hold their shape under heat.${s.material === 'TPU' ? ' Cavity in TPU.' : ''}
  Clearance between plug, mesh and mold: ${s.clearance} mm.
`}
STEPS
${steps[s.shape]}

NOTES
  ${s.shape === 'dome' || s.shape === 'box' ? 'This shape stretches the mesh; the pattern is not pre-distorted yet, so openings stretch most where the surface is steepest.' : 'This shape bends without stretching, so the pattern keeps its drawn proportions.'}
`;
}
