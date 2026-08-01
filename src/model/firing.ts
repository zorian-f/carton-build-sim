/* ============================================================
   FIRING TABLE — the belt-position-indexed schedule

   The planner's output and the artifact the SCL is validated against: for
   each belt pitch, which magazines fire, for which robot, and at which level
   of which slot.

   Section indexing runs BAND-major, then ROBOT, then COLUMN, so the sections
   for all robots' band b are built consecutively and the synchronised
   push-off of all R blocks stays intact:

       sec = block*cols + col                     within one carton, 0..TS-1
       s   = block*(R*cols) + robot*cols + col    within the cycle,  0..P-1
       TS  = blocks*cols        P = R*TS          30er: TS = 9, P = 54

   A section passes magazine position p posPitch*p pitches after entering, so

       dropTakt(s, p) = s + posPitch*p
       dischLatency   = posPitch*nPos      <- belt geometry, NOT the variant count

   The table is PERIODIC with period P. Because the stagger reaches forward,
   a record's takt can exceed P; it then plays in the next cycle's bucket and
   carries cartonSeq = -1, meaning "this belongs to the previous cycle's
   carton". Folding is only valid while posPitch*nPos <= P, which is checked.

   `tau mod P` is a legal TABLE INDEX and an illegal CARTON IDENTITY: records
   sharing a bucket may belong to different cartons, which is exactly why the
   arming gate keys on cartonSeq rather than on tau.
   ============================================================ */

import { blocksFor } from './blocks.ts';
import type { Assignment } from './assign.ts';
import type { Allocation } from './magazines.ts';

export const DEFAULT_POS_PITCH = 1;

export interface FiringRecord {
  /** Absolute pitch at which this magazine fires, before folding. */
  readonly takt: number;
  /** Table index the executor looks up: takt mod period. */
  readonly bucket: number;
  /** 0 for this cycle's carton, -1 for the previous cycle's. */
  readonly cartonSeq: number;
  /** Section within the cycle, 0..period-1. */
  readonly section: number;
  /** Belt position of the firing magazine, 1..pairs. */
  readonly position: number;
  readonly lane: number;
  readonly variant: string;
  /** Which robot's carton this piece is destined for. The dedication tag. */
  readonly robot: number;
  readonly block: number;
  readonly col: number;
  /** 0 = lower piece of a stack, or the lone piece. 1 = upper. */
  readonly level: 0 | 1;
  readonly isDouble: boolean;
}

export interface FiringTable {
  readonly records: readonly FiringRecord[];
  /** Sections per carton. */
  readonly sectionsPerCarton: number;
  /** Cycle period in sections = robots * sectionsPerCarton. */
  readonly period: number;
  readonly robots: number;
  readonly posPitch: number;
  /** Pitches from a section's first drop to its discharge. */
  readonly dischargeLatency: number;
  /** Buckets that fire nothing at all. */
  readonly idleBuckets: number;
  /** Most magazines firing in any single takt. */
  readonly maxPerTakt: number;
}

export class FiringError extends Error {}

export interface FiringOptions {
  readonly robots?: number;
  readonly posPitch?: number;
}

/**
 * Build the firing table for one full cycle: every robot's carton, once.
 *
 * `posPitch` must be a WHOLE number of sections. Lemma 3 -- a magazine faces
 * exactly one section per takt, so magazine exclusion collapses into
 * stack-disjointness -- depends on it. A fractional offset makes a magazine
 * straddle two sections and the incidence stops being a function, which
 * silently reintroduces the cross-section scheduling problem the design
 * exists to avoid.
 */
export function firingTable(assignment: Assignment, alloc: Allocation, opts: FiringOptions = {}): FiringTable {
  const robots = opts.robots ?? 6;
  const posPitch = opts.posPitch ?? DEFAULT_POS_PITCH;

  if (!Number.isInteger(posPitch) || posPitch < 1)
    throw new FiringError(`posPitch must be a whole number of sections >= 1, got ${posPitch}. Lemma 3 depends on it.`);
  if (!Number.isInteger(robots) || robots < 1) throw new FiringError(`robots must be a positive integer, got ${robots}`);

  const { layout } = assignment;
  const cols = layout.carton.cols;
  const blocks = blocksFor(layout).length;
  const sectionsPerCarton = blocks * cols;
  const period = robots * sectionsPerCarton;
  const dischargeLatency = posPitch * alloc.pairs;

  if (posPitch * alloc.pairs > period)
    throw new FiringError(
      `Fold invalid: posPitch*nPos = ${posPitch * alloc.pairs} exceeds the period ${period}. ` +
        `A single fold cannot represent the schedule — raise the robot count or lower posPitch.`,
    );

  const records: FiringRecord[] = [];
  for (let robot = 0; robot < robots; robot++) {
    for (const p of assignment.placements) {
      const section = p.block * (robots * cols) + robot * cols + p.col;
      const takt = section + posPitch * p.magazine;
      records.push({
        takt,
        bucket: ((takt % period) + period) % period,
        cartonSeq: -Math.floor(takt / period),
        section,
        position: p.magazine,
        lane: p.lane,
        variant: p.variant,
        robot,
        block: p.block,
        col: p.col,
        level: p.level,
        isDouble: p.kind === 'double',
      });
    }
  }

  records.sort((a, b) => a.takt - b.takt || a.position - b.position || a.lane - b.lane);

  const perTakt = new Map<number, number>();
  for (const r of records) perTakt.set(r.takt, (perTakt.get(r.takt) ?? 0) + 1);
  const firedBuckets = new Set(records.map((r) => r.bucket));

  return {
    records,
    sectionsPerCarton,
    period,
    robots,
    posPitch,
    dischargeLatency,
    idleBuckets: period - firedBuckets.size,
    maxPerTakt: Math.max(0, ...perTakt.values()),
  };
}

/** Records grouped by the bucket the executor looks up. */
export function byBucket(table: FiringTable): Map<number, FiringRecord[]> {
  const out = new Map<number, FiringRecord[]>();
  for (const r of table.records) {
    const list = out.get(r.bucket);
    if (list) list.push(r);
    else out.set(r.bucket, [r]);
  }
  return out;
}

/**
 * Verify Lemma 3 against a built table: no magazine is commanded twice in
 * one takt. A violation means two drops were scheduled onto one dispenser in
 * the same pitch -- physically impossible, and the one failure mode the
 * lemma promises cannot occur.
 */
export function magazineConflicts(table: FiringTable): FiringRecord[][] {
  const seen = new Map<string, FiringRecord[]>();
  for (const r of table.records) {
    const key = `${r.takt}/${r.position}/${r.lane}`;
    const list = seen.get(key);
    if (list) list.push(r);
    else seen.set(key, [r]);
  }
  return [...seen.values()].filter((g) => g.length > 1);
}

/**
 * Minimum pitches between two consecutive firings of the same magazine,
 * measured cyclically over the folded table.
 *
 * This is the `magRefire` question: "one SKU per takt" does not say a
 * dispenser can fire on EVERY takt. Returns Infinity when no magazine fires
 * more than once.
 */
export function minRefireGap(table: FiringTable): number {
  const byMagazine = new Map<string, number[]>();
  for (const r of table.records) {
    const key = `${r.position}/${r.lane}`;
    const list = byMagazine.get(key);
    if (list) list.push(r.bucket);
    else byMagazine.set(key, [r.bucket]);
  }

  let min = Infinity;
  for (const buckets of byMagazine.values()) {
    if (buckets.length < 2) continue;
    const sorted = [...buckets].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i++) min = Math.min(min, sorted[i]! - sorted[i - 1]!);
    // wrap-around: the table is cyclic, so the last firing precedes the first
    min = Math.min(min, table.period - sorted[sorted.length - 1]! + sorted[0]!);
  }
  return min;
}
