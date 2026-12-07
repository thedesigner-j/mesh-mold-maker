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

export type ShapeId = 'dome' | 'box' | 'bend' | 'wrap' | 'flat';
export type HingeSide = 'bottom' | 'top' | 'left' | 'right';
export type MoldMaterial = 'PLA' | 'TPU';

export interface Settings {
  shape: ShapeId;

  // Dome (spherical cap): the design is clipped to a circle
  baseDiameter: number; // mm
  domeHeight: number; // mm, <= baseDiameter / 2

  // Gift box: puffy halves that follow the design's outline, with a thin rim, hinge and clasp
  boxDepth: number; // mm, depth of each half
  boxHalves: 1 | 2; // 2 = a box that opens; 1 = a single puffy piece
  hingeSide: HingeSide;
  boxRim: number; // mm, flat rim around each half (clamped in the mold)
  rimThickness: number; // mm, rim is thicker than the mesh so it can carry the tongue and groove

  // Curved panel: bends like part of a cylinder
  bendAngle: number; // degrees of arc the design wraps through (10–180)
  bendAlong: 'width' | 'height';

  // Full wrap: rolls into a ring
  wrapAlong: 'width' | 'height';
  wrapOverlap: number; // mm of solid glue tab added at the seam

  // Print and fit
  meshThickness: number;
  minStrand: number;
  strandAdjust: number; // mm added to (or, negative, taken from) every strand's width
  autoThicken: boolean; // widen strands thinner than minStrand up to it
  clearance: number;
  edgeBorder: number; // mm of solid border added just inside the outline
  flangeWidth: number; // mm, clamp rim outside the forming area (dome)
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
  boxDepth: 25,
  boxHalves: 2,
  hingeSide: 'bottom',
  boxRim: 4,
  rimThickness: 1.6,
  bendAngle: 90,
  bendAlong: 'width',
  wrapAlong: 'width',
  wrapOverlap: 6,
  meshThickness: 0.8,
  minStrand: 0.5,
  strandAdjust: 0,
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

export type PartId =
  | 'formed' // formed piece (gift box: front half, closed position)
  | 'formedBack' // gift box: back half, closed position
  | 'open' // gift box: front half swung open on its hinge
  | 'blank'
  | 'blankBack'
  | 'inMold' // the blank as it sits in the mold (preview only)
  | 'thin'
  | 'cavity'
  | 'plug'
  | 'ring'
  | 'cavity2' // gift box with an uneven outline: the front half's own mold set
  | 'plug2'
  | 'ring2'
  | 'hinge'
  | 'mandrel'
  | 'shell';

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
