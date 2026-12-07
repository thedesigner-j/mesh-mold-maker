// Shared types between the UI and the geometry worker.

export type Vec2 = [number, number];
export type Polygon = Vec2[];

/** A stroked line from the SVG, already in mm. Used in "strokes are strands" mode. */
export interface Polyline {
  pts: Vec2[];
  width: number; // mm
  closed: boolean;
}

/**
 * How the SVG is read:
 *  - solid:   filled shapes are the material (black = plastic). The design's own outline is the part's shape.
 *  - holes:   filled shapes are the openings; the artboard is the part's shape.
 *  - strokes: stroked lines are the strands; the artboard is the part's shape.
 */
export type ReadMode = 'solid' | 'holes' | 'strokes';

/** The pattern in mm, centred on the origin, Y up. */
export interface Pattern {
  mode: ReadMode;
  shapes: Polygon[][]; // solid / holes modes: each filled shape (one or more contours, even-odd)
  strands: Polyline[]; // strokes mode
  frame: { w: number; h: number }; // design size in mm (outline bounds or artboard), centred on origin
}

export type ShapeId = 'dome' | 'pillow' | 'bend' | 'wrap' | 'flat';
export type MoldMaterial = 'PLA' | 'TPU';

export interface Settings {
  shape: ShapeId;

  // Dome (spherical cap): the design is clipped to a circle
  baseDiameter: number; // mm
  domeHeight: number; // mm, <= baseDiameter / 2

  // Pillow: the design's bounding rectangle is pressed into a soft bump
  pillowHeight: number; // mm

  // Curved panel: bends like part of a cylinder
  bendAngle: number; // degrees of arc the design wraps through (10–180)
  bendAlong: 'width' | 'height';

  // Full wrap: rolls into a ring
  wrapAlong: 'width' | 'height';
  wrapOverlap: number; // mm of solid glue tab added at the seam

  // Print and fit
  meshThickness: number;
  minStrand: number;
  autoThicken: boolean; // widen strands thinner than minStrand up to it
  clearance: number;
  edgeBorder: number; // mm of solid border added just inside the outline
  flangeWidth: number; // mm, clamp rim outside the forming area (dome, pillow)
  ringThickness: number;
  moldFloor: number;
  moldWall: number;
  pinDiameter: number;
  pinCount: number;
  edgeRound: number;
  bedSize: number;
  material: MoldMaterial;
}

export const DEFAULT_SETTINGS: Settings = {
  shape: 'dome',
  baseDiameter: 100,
  domeHeight: 30,
  pillowHeight: 15,
  bendAngle: 90,
  bendAlong: 'width',
  wrapAlong: 'width',
  wrapOverlap: 6,
  meshThickness: 1.2,
  minStrand: 1.2,
  autoThicken: true,
  clearance: 0.2,
  edgeBorder: 0,
  flangeWidth: 16,
  ringThickness: 5,
  moldFloor: 5,
  moldWall: 8,
  pinDiameter: 5,
  pinCount: 4,
  edgeRound: 1.5,
  bedSize: 220,
  material: 'PLA',
};

export type PartId = 'formed' | 'blank' | 'thin' | 'cavity' | 'plug' | 'ring' | 'mandrel' | 'shell';

export interface PartMesh {
  id: PartId;
  positions: Float32Array; // xyz, Z up, mm
  indices: Uint32Array;
}

export interface BuildInfo {
  shape: ShapeId;
  dims: Partial<Record<PartId, [number, number, number]>>; // bounding box of each part as printed, mm
  notes: string[]; // e.g. "Bend radius 57 mm"
  holeCount: number;
  openArea: number; // fraction of the forming area that is open
}

export type WorkerRequest = {
  type: 'build';
  id: number;
  settings: Settings;
  pattern: Pattern;
};

export type WorkerResponse =
  | { type: 'result'; id: number; parts: PartMesh[]; info: BuildInfo; warnings: string[] }
  | { type: 'error'; id: number; message: string };
