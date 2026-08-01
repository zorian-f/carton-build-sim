/* ============================================================
   MAGAZINE BINDING — which magazine drops each piece

   A stack is built by two drops into the SAME section-lane slot: the bottom
   from an upstream magazine, the top from a downstream one, as the section
   travels. Binding chooses those magazines.

   Three results make this tractable, and together they are why an
   unexecutable plan is impossible by construction rather than by checking.

   LEMMA 1 (lane total order). Allocation partitions the refill walk into
   contiguous runs, and walk index -> belt position is monotone, so within a
   lane the position sets of distinct variants are DISJOINT and TOTALLY
   ORDERED. `rank` is that order.

   LEMMA 2 (pairwise stackability). In lane l, the ordered pair
   (bottom u, top w) is realisable iff

       u != w :  rank(u) < rank(w), both present in lane l
       u == w :  positions(u) >= gapMin + 1

   and this is SUFFICIENT, not merely necessary -- a witness binding is
   (min positions(u), max positions(w)).

   LEMMA 3 (no cross-section conflict). At takt t a magazine faces exactly
   one section, s = t - posPitch*p, so two drops from one magazine collide
   IFF they are the bottom and top of the same slot. Magazine exclusion
   therefore collapses entirely into stack-disjointness: no per-takt resource
   check, no conflict graph across sections. This requires posPitch to be a
   WHOLE number of sections -- a fractional offset makes a magazine straddle
   two sections and the incidence stops being a function.

   Corollaries worth stating: the highest-ranked variant in a lane can never
   be a stack BOTTOM there, and the lowest-ranked can never be a TOP.
   ============================================================ */

import { DEFAULT_GAP_MIN, type Allocation } from './magazines.ts';

export interface LaneVariant {
  readonly name: string;
  /** Belt positions this variant occupies in this lane, ascending. */
  readonly positions: readonly number[];
  /** Index in the lane-local total order (Lemma 1). */
  readonly rank: number;
}

export interface LaneView {
  readonly lane: number;
  /** Ascending by position. Lookup by name via `byName`. */
  readonly variants: readonly LaneVariant[];
  readonly byName: ReadonlyMap<string, LaneVariant>;
}

/** Per-lane total order of variants, derived from an allocation. */
export function laneViews(alloc: Allocation): [LaneView, LaneView] {
  const build = (lane: number): LaneView => {
    const positions = new Map<string, number[]>();
    alloc.slots.forEach((name, walkIndex) => {
      if (!name || walkIndex % 2 !== lane) return;
      const p = Math.floor(walkIndex / 2) + 1;
      const list = positions.get(name);
      if (list) list.push(p);
      else positions.set(name, [p]);
    });

    const variants: LaneVariant[] = [...positions.entries()]
      .map(([name, ps]) => ({ name, positions: ps.slice().sort((a, b) => a - b) }))
      .sort((a, b) => a.positions[0]! - b.positions[0]!)
      .map((v, rank) => ({ ...v, rank }));

    return { lane, variants, byName: new Map(variants.map((v) => [v.name, v])) };
  };
  return [build(0), build(1)];
}

/** Sanity check of Lemma 1 against an actual allocation. */
export function laneOrderIsTotal(view: LaneView): boolean {
  for (let i = 1; i < view.variants.length; i++) {
    const prev = view.variants[i - 1]!;
    const cur = view.variants[i]!;
    if (prev.positions[prev.positions.length - 1]! >= cur.positions[0]!) return false;
  }
  return true;
}

export interface StackBinding {
  readonly bottomVariant: string;
  readonly topVariant: string;
  readonly bottomPosition: number;
  readonly topPosition: number;
  /** Belt positions between the two drops. Always >= gapMin. */
  readonly settle: number;
}

export const BIND_ERRORS = {
  ABSENT: 'ABSENT',
  RANK_ORDER: 'RANK_ORDER',
  SELF_STACK: 'SELF_STACK',
} as const;
export type BindErrorCode = (typeof BIND_ERRORS)[keyof typeof BIND_ERRORS];

export class BindingError extends Error {
  readonly code: BindErrorCode;
  readonly remedy: string;

  constructor(code: BindErrorCode, message: string, remedy: string) {
    super(message);
    this.name = 'BindingError';
    this.code = code;
    this.remedy = remedy;
  }
}

/** Lemma 2, as a predicate. */
export function stackable(view: LaneView, bottom: string, top: string, gapMin: number = DEFAULT_GAP_MIN): boolean {
  const u = view.byName.get(bottom);
  const w = view.byName.get(top);
  if (!u || !w) return false;
  if (bottom === top) return u.positions.length >= gapMin + 1;
  return u.rank < w.rank;
}

/**
 * Bind a stack to two magazines, or throw naming what must change.
 *
 * Uses the witness binding of Lemma 2 -- the most upstream bottom and the
 * most downstream top -- which maximises the settling window. A production
 * planner may prefer a load-balanced choice; feasibility is identical,
 * because the candidate sets are non-empty under exactly the same condition.
 */
export function bindStack(
  view: LaneView,
  bottom: string,
  top: string,
  gapMin: number = DEFAULT_GAP_MIN,
): StackBinding {
  const u = view.byName.get(bottom);
  const w = view.byName.get(top);

  if (!u)
    throw new BindingError(
      BIND_ERRORS.ABSENT,
      `Variant ${bottom} has no magazine in lane ${view.lane}.`,
      `Give ${bottom} at least 2 magazines so it reaches both lanes.`,
    );
  if (!w)
    throw new BindingError(
      BIND_ERRORS.ABSENT,
      `Variant ${top} has no magazine in lane ${view.lane}.`,
      `Give ${top} at least 2 magazines so it reaches both lanes.`,
    );

  if (bottom === top) {
    if (u.positions.length < gapMin + 1)
      throw new BindingError(
        BIND_ERRORS.SELF_STACK,
        `${bottom} on ${bottom} in lane ${view.lane} needs ${gapMin + 1} magazines there but has ${u.positions.length}.`,
        `Raise ${bottom} to ${2 * gapMin + 1} magazines, or place the two pieces in different slots.`,
      );
    return {
      bottomVariant: bottom,
      topVariant: top,
      bottomPosition: u.positions[0]!,
      topPosition: u.positions[u.positions.length - 1]!,
      settle: u.positions[u.positions.length - 1]! - u.positions[0]!,
    };
  }

  if (u.rank >= w.rank)
    throw new BindingError(
      BIND_ERRORS.RANK_ORDER,
      `${bottom} sits downstream of ${top} in lane ${view.lane}, so it cannot be the bottom of that stack.`,
      `Swap the two pieces within the slot, or order ${bottom} before ${top} along the magazine walk.`,
    );

  const bottomPosition = u.positions[0]!;
  const topPosition = w.positions[w.positions.length - 1]!;
  return {
    bottomVariant: bottom,
    topVariant: top,
    bottomPosition,
    topPosition,
    settle: topPosition - bottomPosition,
  };
}

/** Bind a lone piece (a double, or the single of a flat slot). */
export function bindSingle(view: LaneView, variant: string): number {
  const v = view.byName.get(variant);
  if (!v)
    throw new BindingError(
      BIND_ERRORS.ABSENT,
      `Variant ${variant} has no magazine in lane ${view.lane}.`,
      `Give ${variant} at least 2 magazines so it reaches both lanes.`,
    );
  return v.positions[0]!;
}

/**
 * Repair A -- free reordering within a slot.
 *
 * If the intended bottom ranks after the intended top, swapping the two
 * within the slot is always legal by Lemma 2 and costs nothing: no piece
 * moves to a different section, only between levels of the same slot. The
 * only pair this cannot fix is X-on-X, which needs Repair B (an exchange
 * with another slot) at the assignment stage.
 */
export function orderStack(
  view: LaneView,
  a: string,
  b: string,
  gapMin: number = DEFAULT_GAP_MIN,
): { bottom: string; top: string } | null {
  if (stackable(view, a, b, gapMin)) return { bottom: a, top: b };
  if (stackable(view, b, a, gapMin)) return { bottom: b, top: a };
  return null;
}

/** Every ordered pair realisable as a stack in this lane. */
export function stackablePairs(view: LaneView, gapMin: number = DEFAULT_GAP_MIN): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const u of view.variants)
    for (const w of view.variants) if (stackable(view, u.name, w.name, gapMin)) out.push([u.name, w.name]);
  return out;
}
