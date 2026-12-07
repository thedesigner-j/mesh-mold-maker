import { Canvas, useThree } from '@react-three/fiber';
import { OrbitControls } from '@react-three/drei';
import { useEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import type { PartId, PartMesh } from './types';

export type ViewId = 'formed' | 'open' | 'blank' | 'assembly' | 'cavity' | 'plug' | 'ring' | 'hinge' | 'mandrel' | 'shell';

const VIEW_LABELS: [ViewId, string][] = [
  ['formed', 'Formed'],
  ['open', 'Open'],
  ['blank', 'Flat blank'],
  ['assembly', 'Mold set'],
  ['cavity', 'Cavity'],
  ['plug', 'Plug'],
  ['ring', 'Clamp ring'],
  ['hinge', 'Hinge rings'],
  ['mandrel', 'Mandrel'],
  ['shell', 'Clamp shell'],
];

/** The views that make sense for the parts this shape produced. */
export function viewsFor(parts: PartMesh[] | null): [ViewId, string][] {
  if (!parts) return VIEW_LABELS.filter(([id]) => id === 'formed' || id === 'blank');
  const has = new Set(parts.map((p) => p.id));
  const molds = has.has('cavity') || has.has('mandrel');
  return VIEW_LABELS.filter(([id]) => id === 'formed' || id === 'blank' || (id === 'assembly' ? molds : has.has(id)));
}

const COLORS: Record<PartId, string> = {
  formed: '#d9a441',
  formedBack: '#c99436',
  open: '#d9a441',
  blank: '#d9a441',
  blankBack: '#d9a441',
  inMold: '#d9a441',
  cavity2: '#8fa3b8',
  plug2: '#a7b89a',
  ring2: '#b39ddb',
  hinge: '#b39ddb',
  thin: '#e5484d',
  cavity: '#8fa3b8',
  plug: '#a7b89a',
  ring: '#b39ddb',
  mandrel: '#8fa3b8',
  shell: '#b39ddb',
};

interface Placed {
  part: PartMesh;
  position?: [number, number, number];
  rotation?: [number, number, number];
}

function zRange(p: PartMesh): [number, number] {
  let lo = Infinity, hi = -Infinity;
  for (let i = 2; i < p.positions.length; i += 3) {
    const z = p.positions[i];
    if (z < lo) lo = z;
    if (z > hi) hi = z;
  }
  return [lo, hi];
}

function xRange(p: PartMesh): [number, number] {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < p.positions.length; i += 3) {
    const x = p.positions[i];
    if (x < lo) lo = x;
    if (x > hi) hi = x;
  }
  return [lo, hi];
}

function arrange(parts: PartMesh[], view: ViewId): Placed[] {
  const get = (id: PartId) => parts.find((p) => p.id === id);
  const one = (id: PartId): Placed[] => (get(id) ? [{ part: get(id)! }] : []);
  /** Two parts side by side (e.g. front and back), `extra` riding along with the first. */
  const pair = (a: PartId, b: PartId, extra: PartId[] = []): Placed[] => {
    const A = get(a), B = get(b);
    if (!A || !B) return [...one(a), ...extra.flatMap(one)];
    const dx = xRange(A)[1] + 6, bx = -xRange(B)[0] + 6;
    return [{ part: A, position: [-dx, 0, 0] }, ...extra.flatMap((id) => (get(id) ? [{ part: get(id)!, position: [-dx, 0, 0] as [number, number, number] }] : [])), { part: B, position: [bx, 0, 0] }];
  };
  switch (view) {
    case 'formed':
      return [...one('formed'), ...one('formedBack')];
    case 'open':
      return [...one('open'), ...one('formedBack')];
    case 'blank':
      return pair('blank', 'blankBack', ['thin']);
    case 'cavity':
      return pair('cavity', 'cavity2');
    case 'plug':
      return pair('plug', 'plug2');
    case 'ring':
      return pair('ring', 'ring2');
    case 'hinge':
    case 'mandrel':
    case 'shell':
      return one(view);
    case 'assembly': {
      const mandrel = get('mandrel'), shell = get('shell'), formed = get('formed');
      if (mandrel && shell && formed) {
        // full wrap: band on the mandrel, the two half shells pulled apart either side
        const gap = 18;
        return [
          { part: mandrel },
          { part: formed, position: [0, 0, 4] },
          { part: shell, position: [-gap, 0, 4] },
          { part: shell, position: [gap, 0, 4], rotation: [0, 0, Math.PI] },
        ];
      }
      const cavity = get('cavity'), blank = get('inMold') ?? get('blank'), ring = get('ring'), plug = get('plug');
      if (!cavity || !blank || !plug) return [];
      const H = zRange(cavity)[1];
      const gap = Math.max(15, H * 0.4);
      const P = zRange(plug)[1];
      const out: Placed[] = [{ part: cavity }, { part: blank, position: [0, 0, H + gap] }];
      let level = H + gap * 2;
      if (ring) {
        out.push({ part: ring, position: [0, 0, level] });
        level += gap;
      }
      // plug is stored upside down for printing; flip it back to pressing orientation
      out.push({ part: plug, position: [0, 0, level + P], rotation: [Math.PI, 0, 0] });
      return out;
    }
  }
}

function PartView({ placed }: { placed: Placed }) {
  const { part } = placed;
  const geom = useMemo(() => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(part.positions, 3));
    g.setIndex(new THREE.BufferAttribute(part.indices, 1));
    g.computeBoundingSphere();
    return g;
  }, [part]);
  useEffect(() => () => geom.dispose(), [geom]);
  return (
    <mesh geometry={geom} position={placed.position} rotation={placed.rotation} castShadow receiveShadow>
      <meshStandardMaterial
        color={COLORS[part.id]}
        flatShading
        roughness={0.55}
        metalness={0.05}
        side={THREE.DoubleSide}
        polygonOffset={part.id === 'thin'}
        polygonOffsetFactor={-2}
      />
    </mesh>
  );
}

/** Frames the camera on the parts when the view changes (not on every rebuild). */
function Fit({ placed, view }: { placed: Placed[]; view: ViewId }) {
  const { camera, controls } = useThree();
  const lastKey = useRef('');
  useEffect(() => {
    if (!placed.length || !controls) return;
    const box = new THREE.Box3();
    const v = new THREE.Vector3();
    for (const p of placed) {
      const m = new THREE.Matrix4().compose(
        new THREE.Vector3(...(p.position ?? [0, 0, 0])),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(...(p.rotation ?? [0, 0, 0]))),
        new THREE.Vector3(1, 1, 1),
      );
      const pos = p.part.positions;
      for (let i = 0; i < pos.length; i += 3) box.expandByPoint(v.set(pos[i], pos[i + 1], pos[i + 2]).applyMatrix4(m));
    }
    // Z-up model → Y-up scene
    const c = box.getCenter(new THREE.Vector3());
    const center = new THREE.Vector3(c.x, c.z, -c.y);
    const radius = box.getSize(new THREE.Vector3()).length() / 2;
    // Re-frame when the view changes or the model's size changes a lot (new shape, new scale),
    // but not on every small tweak, so the user's camera angle is kept while fine-tuning.
    const key = `${view}|${Math.round(Math.log2(radius) * 3)}`;
    if (lastKey.current === key) return;
    lastKey.current = key;
    const cam = camera as THREE.PerspectiveCamera;
    const dist = radius / Math.sin(THREE.MathUtils.degToRad(cam.fov / 2)) * 1.05;
    const dir = new THREE.Vector3(0.55, 0.62, 0.95).normalize();
    cam.position.copy(center).addScaledVector(dir, dist);
    cam.near = Math.max(0.1, dist / 100);
    cam.far = dist * 20;
    cam.updateProjectionMatrix();
    const oc = controls as unknown as { target: THREE.Vector3; update: () => void };
    oc.target.copy(center);
    oc.update();
  }, [placed, view, camera, controls]);
  return null;
}

export function Preview({ parts, view }: { parts: PartMesh[] | null; view: ViewId }) {
  const placed = useMemo(() => (parts ? arrange(parts, view) : []), [parts, view]);
  return (
    <Canvas camera={{ position: [140, 160, 200], fov: 35, near: 1, far: 5000 }} shadows dpr={[1, 2]}>
      <color attach="background" args={['#f4f2ee']} />
      <hemisphereLight args={['#ffffff', '#b9b2a6', 1.1]} />
      <directionalLight position={[150, 300, 120]} intensity={1.6} castShadow />
      <directionalLight position={[-200, 80, -150]} intensity={0.5} />
      <group rotation={[-Math.PI / 2, 0, 0]}>
        {placed.map((p, i) => (
          <PartView key={`${p.part.id}-${i}`} placed={p} />
        ))}
      </group>
      <Fit placed={placed} view={view} />
      <gridHelper args={[400, 40, '#cfc9bf', '#e3ded6']} position={[0, -0.01, 0]} />
      <OrbitControls makeDefault enableDamping />
    </Canvas>
  );
}
