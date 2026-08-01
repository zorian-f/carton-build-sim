/* ============================================================
   CARTON GEOMETRY — double-high SKUs, protrusion, and the L-piece

   One conveyor divided into SECTIONS; each section holds 2 SKUs side by
   side across the belt width (the two LANES). A 2x3 layer = 3 sections.

   A double-high SKU is ONE physical piece (one magazine drop, one belt
   lane-slot) occupying TWO layer-heights. It is placed IN a layer and
   PROTRUDES UP into the layer above, so the layer placed on top of it is
   picked WITH A HOLE — for one double on a 2x3 that is a 5-piece "L".

   Customer constraints that make the layout unique (see docs/DESIGN.md):
     C1  the L-piece (any layer picked with holes) must be the TOP layer
     C2  the doubles stick together as one contiguous group
     C3  no checkerboard — holes are contiguous and orthogonally convex

   Together these force, for D doubles:
       k = D div CELLS   full double-layers packed bottom-up
       r = D mod CELLS   remainder doubles based in layer L-1
   which collapses 658 count-valid configurations (30er) to exactly one
   per D. `dVector` is therefore a closed form, not a search.
   ============================================================ */

/** The two across-belt positions in a section. Lane 0 and lane 1. */
export const LANES = 2;

export interface CartonType {
  readonly key: string;
  /** Layers per carton, numbered 1..layers from the bottom. */
  readonly layers: number;
  /** Cells per lane per layer (sections spanned by one layer). */
  readonly cols: number;
  /**
   * Largest double count the CONTRACT allows, which is not the same as the
   * largest the geometry permits. The 24er is single-only by contract even
   * though its geometry would allow 12.
   */
  readonly maxDoublesAllowed: number;
}

export const CARTONS: Readonly<Record<string, CartonType>> = {
  '30er': { key: '30er', layers: 5, cols: 3, maxDoublesAllowed: 12 },
  '24er': { key: '24er', layers: 4, cols: 3, maxDoublesAllowed: 0 },
  '20er': { key: '20er', layers: 5, cols: 2, maxDoublesAllowed: 8 },
};

/** Slot-units in one layer = lanes x cols. 6 for a 2x3, 4 for a 2x2. */
export function cellsPerLayer(c: CartonType): number {
  return LANES * c.cols;
}

/** Total slot-units in the carton. A carton always fills completely. */
export function capacity(c: CartonType): number {
  return c.layers * cellsPerLayer(c);
}

/**
 * Largest double count the GEOMETRY permits: floor(L/2) full double-layers.
 * Equivalent to the one-line test `2*D <= (L - L mod 2) * CELLS`.
 */
export function maxDoublesGeometric(c: CartonType): number {
  return Math.floor(c.layers / 2) * cellsPerLayer(c);
}

/* ------------------------------------------------------------
   Fill order — which cells the remainder doubles occupy.

   C3 selects "corner-first" but does NOT select which corner or which
   traversal. Both orders below are contiguous and orthogonally convex at
   every prefix; they differ in how the remainder splits between lanes from
   r >= 2 up, which changes a variant's magazine lower bound. OPEN: settled
   only by a photo of a real carton with 2 <= r <= cols. Carry it as a named
   constant and transmit it — the robot cannot infer it.
   ------------------------------------------------------------ */

export const FILL_ORDERS = ['columnPairMajor', 'laneMajor'] as const;
export type FillOrder = (typeof FILL_ORDERS)[number];

export interface Cell {
  readonly lane: number;
  readonly col: number;
}

/** The cell traversal for a layer, as a flat list of length CELLS. */
export function fillOrderCells(c: CartonType, order: FillOrder): Cell[] {
  const out: Cell[] = [];
  if (order === 'columnPairMajor') {
    // (0,0) (1,0) (0,1) (1,1) (0,2) (1,2) — grows column-pair by column-pair
    for (let col = 0; col < c.cols; col++)
      for (let lane = 0; lane < LANES; lane++) out.push({ lane, col });
  } else {
    // (0,0) (0,1) (0,2) (1,0) (1,1) (1,2) — fills one lane, then the other
    for (let lane = 0; lane < LANES; lane++)
      for (let col = 0; col < c.cols; col++) out.push({ lane, col });
  }
  return out;
}

/* ------------------------------------------------------------
   The layout
   ------------------------------------------------------------ */

export interface Layout {
  readonly carton: CartonType;
  readonly doubles: number;
  /** Full double-layers, packed bottom-up. */
  readonly k: number;
  /** Remainder doubles, based in layer `layers - 1`. */
  readonly r: number;
  /**
   * `d[i]` = doubles BASED in layer i, for i in 1..layers. `d[0]` is the
   * carton floor and is always 0; `d[layers]` is always 0 because nothing
   * may protrude above the carton top.
   */
  readonly d: readonly number[];
  /**
   * `picks[i-1]` = pieces the robot places with base in layer i, i.e. ONE
   * robot transfer, sized `CELLS - d[i-1]`. A zero means the layer below
   * was fully double and the transfer is SKIPPED entirely.
   */
  readonly picks: readonly number[];
  /** Physical pieces per carton = capacity - doubles. */
  readonly pieces: number;
  /** Transfers actually performed (picks of size 0 are not transfers). */
  readonly transfers: number;
}

export class GeometryError extends Error {}

/**
 * The forced layout for `doubles` double-high SKUs.
 *
 * Throws GeometryError rather than returning a partial layout: an invalid
 * double count is a recipe fault that must surface at validation time, never
 * as a silently truncated plan.
 */
export function layoutFor(carton: CartonType, doubles: number): Layout {
  if (!Number.isInteger(doubles)) throw new GeometryError(`doubles must be an integer, got ${doubles}`);
  // Guard the domain BEFORE any div/mod. In SCL, MOD takes the sign of the
  // dividend, so a negative D would yield r < 0 and a pick wider than the
  // layer — a mask overflow rather than a rejected recipe.
  if (doubles < 0) throw new GeometryError(`doubles must be >= 0, got ${doubles}`);

  const cells = cellsPerLayer(carton);
  const geoMax = maxDoublesGeometric(carton);
  if (doubles > geoMax)
    throw new GeometryError(
      `${carton.key}: ${doubles} doubles exceeds the geometric maximum ${geoMax} ` +
        `(only floor(${carton.layers}/2) layers can host doubles)`,
    );

  const k = Math.floor(doubles / cells);
  const r = doubles - k * cells;

  // A full remainder is promoted to a bottom double-layer by the div/mod
  // above, so r < cells always. Without that promotion the layouts are not
  // unique -- d = [0,0,0,6,0] would duplicate D=6 and the 30er would admit
  // 15 layouts rather than 13.
  const d = new Array<number>(carton.layers + 1).fill(0);
  for (let j = 0; j < k; j++) d[2 * j + 1] = cells;
  if (r > 0) {
    const base = carton.layers - 1;
    if (d[base - 1] !== 0)
      throw new GeometryError(
        `${carton.key}: ${doubles} doubles cannot be placed — the remainder layer ${base} ` +
          `sits directly above a full double-layer`,
      );
    d[base] = r;
  }

  const picks: number[] = [];
  for (let i = 1; i <= carton.layers; i++) picks.push(cells - (d[i - 1] ?? 0));

  const pieces = picks.reduce((a, b) => a + b, 0);
  return {
    carton,
    doubles,
    k,
    r,
    d,
    picks,
    pieces,
    transfers: picks.filter((p) => p > 0).length,
  };
}

/** Cells of the top pick that are holes, i.e. occupied by a protrusion. */
export function holeCells(layout: Layout, order: FillOrder): Cell[] {
  return fillOrderCells(layout.carton, order).slice(0, layout.r);
}

/* ------------------------------------------------------------
   Structural families — the flow key

   Two double counts belong to the same family when the robot executes the
   same SHAPE of pick sequence: the same transfers skipped, and the top pick
   partial or not. `r` is a runtime parameter within a family, setting the
   top pick size to CELLS - r.

   This yields 5 families for each band carton, hence
       30er 5 + 20er 5 + 24er 1 + 15er 1 + 25er 1 = 13
   matching the plant's flow count. Confirm with two lookups: 30er D=1 and
   D=5 should SHARE a UUID; D=0 and D=6 should NOT.
   ------------------------------------------------------------ */

export interface Family {
  /** Full double-layers. */
  readonly k: number;
  /** Whether the top pick is partial (r > 0). */
  readonly partial: boolean;
  readonly id: string;
}

export function familyOf(layout: Layout): Family {
  const partial = layout.r > 0;
  return { k: layout.k, partial, id: `k${layout.k}${partial ? 'p' : 'f'}` };
}

/** Every double count the geometry admits, ascending and contiguous. */
export function feasibleDoubles(carton: CartonType): number[] {
  const out: number[] = [];
  for (let d = 0; d <= maxDoublesGeometric(carton); d++) out.push(d);
  return out;
}

/** Distinct structural families of a carton type, in ascending D order. */
export function familiesOf(carton: CartonType): Map<string, number[]> {
  const fams = new Map<string, number[]>();
  for (const d of feasibleDoubles(carton)) {
    const id = familyOf(layoutFor(carton, d)).id;
    const bucket = fams.get(id);
    if (bucket) bucket.push(d);
    else fams.set(id, [d]);
  }
  return fams;
}

/* ------------------------------------------------------------
   Conveyor cost

   Sections are takt-neutral in D: a 2-high column costs ONE section whether
   it holds one double or two stacked singles. Stacking is the throughput
   win; doubles are not.
   ------------------------------------------------------------ */

/** Sections the conveyor must build for one carton. */
export function sectionsPerCarton(carton: CartonType): number {
  return Math.ceil(carton.layers / 2) * carton.cols;
}
