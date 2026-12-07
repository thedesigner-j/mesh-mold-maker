// Shared types between the UI and the geometry worker.

export type Vec2 = [number, number];
export type Polygon = Vec2[];

/** A stroked line from the SVG, already in mm. Used in "strokes are strands" mode. */
export interface Polyline {
  pts: Vec2[];
  width: number; // mm
  closed: boolean;
}

/** The pattern in mm, centred on the dome axis, Y up. */
export interface Pattern {
  holes: Polygon[][]; // "holes" mode: each filled shape (one or more contours, even-odd) is an opening
  strands: Polyline[]; // "strokes" mode: stroked lines are the solid strands
  mode: 'holes' | 'strokes';
}

export type MoldMaterial = 'PLA' | 'TPU';

export interface Settings {
  // Dome (spherical cap)
  baseDiameter: number; // mm, the opening of the formed dome
  domeHeight: number; // mm, must be <= baseDiameter / 2 (hemisphere max)

  // Print and fit
  meshThickness: number; // mm
  minStrand: number; // mm, thinnest strand allowed in the flat blank
  clearance: number; // mm, between plug, mesh and cavity
  flangeWidth: number; // mm, solid rim outside the forming area
  ringThickness: number; // mm, clamp ring
  moldFloor: number; // mm, material under the deepest point of the cavity
  moldWall: number; // mm, material around the clamp pocket
  pinDiameter: number; // mm
  pinCount: number;
  edgeRound: number; // mm, radius that rounds the cavity lip so strands don't tear
  bedSize: number; // mm, square bed
  material: MoldMaterial;
}

export const DEFAULT_SETTINGS: Settings = {
  baseDiameter: 100,
  domeHeight: 30,
  meshThickness: 1.2,
  minStrand: 1.2,
  clearance: 0.2,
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

export type PartId = 'formed' | 'blank' | 'thin' | 'cavity' | 'plug' | 'ring';

export interface PartMesh {
  id: PartId;
  positions: Float32Array; // xyz, Z up, mm
  indices: Uint32Array;
}

export interface BuildInfo {
  sphereRadius: number;
  blankDiameter: number;
  moldDiameter: number;
  moldHeight: number;
  plugHeight: number;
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
  | {
      type: 'result';
      id: number;
      parts: PartMesh[];
      info: BuildInfo;
      warnings: string[];
    }
  | { type: 'error'; id: number; message: string };
