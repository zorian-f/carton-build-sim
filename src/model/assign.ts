/* ============================================================
   SLOT ASSIGNMENT — which variant goes where

   Placement inside the carton is largely free, so the layout is CHOSEN to be
   feasible rather than fixed and then tested. The pipeline:

     1  lane split      distribute each variant's pieces between the lanes,
                        exactly filling each lane's double and single capacity
     2  even spread     interleave variants within a lane so no variant
                        clusters (integer-exact, same rule as the stream model)
     3  lay into slots  doubles to double slots, singles to stack (2) and flat (1)
     4  Repair A        order each stack by rank -- free, no piece changes section
     5  Repair B        exchange an unstackable X-on-X with a slot holding no X

   Repair B is complete GIVEN a lane split: if a conflict exists then some
   slot holds two X, so at most cX-1 slots contain an X, and a donor exists.
   Each exchange removes one conflict and creates none, so it terminates.
   The pipeline as a whole is not exhaustive -- the lane split is chosen
   heuristically -- so a rejection is not a proof of infeasibility. That
   distinction is deliberate and is why failures name what to change.
   ============================================================ */

import type { Layout } from './geometry.ts';
import { laneInventory, slotsFor, type Slot, type VariantSpec } from './blocks.ts';
import { DEFAULT_GAP_MIN, type Allocation } from './magazines.ts';
import { laneViews, stackable, bindStack, bindSingle, type LaneView } from './binding.ts';

/**
 * Integer-exact even interleave. Picks the variant furthest behind its share
 * at each step, so counts of 8,6,5 come out spread rather than blocked.
 * Multiplying through by `total` keeps it in integers, which is what the SCL
 * implementation must do.
 */
export function spreadSequence(counts: readonly number[]): number[] {
  const total = counts.reduce((a, b) => a + b, 0);
  const placed = counts.map(() => 0);
  const remaining = counts.slice();
  const seq: number[] = [];
  for (let i = 0; i < total; i++) {
    let best = -1;
    let bestScore = -Infinity;
    for (let v = 0; v < counts.length; v++) {
      if ((remaining[v] ?? 0) <= 0) continue;
      const score = (counts[v] ?? 0) * (i + 1) - (placed[v] ?? 0) * total;
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    if (best < 0) break;
    seq.push(best);
    placed[best] = (placed[best] ?? 0) + 1;
    remaining[best] = (remaining[best] ?? 0) - 1;
  }
  return seq;
}

export const ASSIGN_ERRORS = {
  LANE_CAPACITY: 'LANE_CAPACITY',
  LANE_LOCKED: 'LANE_LOCKED',
  SELF_STACK: 'SELF_STACK',
} as const;
export type AssignErrorCode = (typeof ASSIGN_ERRORS)[keyof typeof ASSIGN_ERRORS];

export class AssignmentError extends Error {
  readonly code: AssignErrorCode;
  readonly remedy: string;

  constructor(code: AssignErrorCode, message: string, remedy: string) {
    super(message);
    this.name = 'AssignmentError';
    this.code = code;
    this.remedy = remedy;
  }
}

/** Pieces of one variant placed in each lane. */
export type LaneSplit = ReadonlyMap<string, readonly [number, number]>;

/**
 * Split each variant's pieces between the lanes so that every lane is filled
 * to exactly its capacity.
 *
 * Lane-locked variants (no magazine in one lane) are placed first and take
 * their whole count in the lane they can reach; the rest are apportioned by
 * remaining capacity. Placing the forced ones first is what makes the repair
 * loop converge -- doing it proportionally first can strand a locked variant
 * with nowhere legal to go.
 */
export function splitLanes(
  capacities: readonly [number, number],
  entries: ReadonlyArray<{ name: string; count: number; allowed: readonly [boolean, boolean] }>,
): Map<string, [number, number]> {
  const out = new Map<string, [number, number]>();
  const free: Array<{ name: string; count: number; allowed: readonly [boolean, boolean] }> = [];
  const remaining: [number, number] = [capacities[0], capacities[1]];

  for (const e of entries) {
    const [a0, a1] = e.allowed;
    if (e.count === 0) {
      out.set(e.name, [0, 0]);
    } else if (a0 && !a1) {
      out.set(e.name, [e.count, 0]);
      remaining[0] -= e.count;
    } else if (a1 && !a0) {
      out.set(e.name, [0, e.count]);
      remaining[1] -= e.count;
    } else if (!a0 && !a1) {
      throw new AssignmentError(
        ASSIGN_ERRORS.LANE_LOCKED,
        `Variant ${e.name} has no magazine in either lane.`,
        `Allocate ${e.name} at least one magazine.`,
      );
    } else {
      free.push(e);
    }
  }

  if (remaining[0] < 0 || remaining[1] < 0)
    throw new AssignmentError(
      ASSIGN_ERRORS.LANE_CAPACITY,
      `Lane-locked variants overfill a lane (remaining ${remaining[0]}/${remaining[1]}).`,
      'Give the lane-locked variants a second magazine so they can reach both lanes.',
    );

  // Apportion the free variants by remaining capacity, then correct the
  // rounding so both lanes land exactly on capacity.
  const freeTotal = free.reduce((a, e) => a + e.count, 0);
  const want0 = remaining[0];
  let given0 = 0;
  const provisional = free.map((e) => {
    const share = freeTotal > 0 ? Math.round((e.count * want0) / freeTotal) : 0;
    const n = Math.min(share, e.count);
    given0 += n;
    return { e, lane0: n };
  });

  // Nudge toward the exact lane-0 target, never past a variant's own count.
  let drift = want0 - given0;
  for (const p of provisional) {
    if (drift === 0) break;
    if (drift > 0) {
      const room = p.e.count - p.lane0;
      const take = Math.min(room, drift);
      p.lane0 += take;
      drift -= take;
    } else {
      const take = Math.min(p.lane0, -drift);
      p.lane0 -= take;
      drift += take;
    }
  }

  if (drift !== 0)
    throw new AssignmentError(
      ASSIGN_ERRORS.LANE_CAPACITY,
      `Cannot balance the lanes: ${Math.abs(drift)} piece(s) unplaceable.`,
      'Adjust the recipe, or give a lane-locked variant a second magazine.',
    );

  for (const p of provisional) out.set(p.e.name, [p.lane0, p.e.count - p.lane0]);
  return out;
}

export interface PiecePlacement {
  readonly block: number;
  readonly col: number;
  readonly lane: number;
  readonly kind: Slot['kind'];
  /** 0 = the lower piece of a stack, or the lone piece. 1 = the upper. */
  readonly level: 0 | 1;
  readonly variant: string;
  /** Belt position of the magazine that drops it. */
  readonly magazine: number;
}

export interface Assignment {
  readonly layout: Layout;
  readonly placements: readonly PiecePlacement[];
  readonly laneSplit: LaneSplit;
  /** Stacks reordered by Repair A. */
  readonly repairA: number;
  /** X-on-X conflicts resolved by Repair B. */
  readonly repairB: number;
}

/** Assign every piece of a recipe to a slot, level and magazine. */
export function assign(
  layout: Layout,
  variants: readonly VariantSpec[],
  alloc: Allocation,
  gapMin: number = DEFAULT_GAP_MIN,
): Assignment {
  const views = laneViews(alloc);
  const inv = [laneInventory(layout, 0), laneInventory(layout, 1)];
  const allowedIn = (name: string): [boolean, boolean] => [views[0].byName.has(name), views[1].byName.has(name)];

  const doubles = variants.filter((v) => v.height === 2);
  const singles = variants.filter((v) => v.height === 1);

  const doubleSplit = splitLanes(
    [inv[0]!.doubleSlots, inv[1]!.doubleSlots],
    doubles.map((v) => ({ name: v.name, count: v.count, allowed: allowedIn(v.name) })),
  );
  const singleSplit = splitLanes(
    [inv[0]!.singleCapacity, inv[1]!.singleCapacity],
    singles.map((v) => ({ name: v.name, count: v.count, allowed: allowedIn(v.name) })),
  );

  const slots = slotsFor(layout);
  const placements: PiecePlacement[] = [];
  let repairA = 0;
  let repairB = 0;

  for (const lane of [0, 1] as const) {
    const view = views[lane]!;
    const laneSlots = slots.filter((s) => s.lane === lane);

    // --- doubles: one per double slot, evenly interleaved -----------------
    const dNames = doubles.map((v) => v.name);
    const dCounts = dNames.map((n) => doubleSplit.get(n)?.[lane] ?? 0);
    const dSeq = spreadSequence(dCounts).map((i) => dNames[i]!);
    let dCursor = 0;
    for (const s of laneSlots) {
      if (s.kind !== 'double') continue;
      const variant = dSeq[dCursor++]!;
      placements.push({ ...s, level: 0, variant, magazine: bindSingle(view, variant) });
    }

    // --- singles: fill stack slots (2 pieces) then flat slots (1) ---------
    const sNames = singles.map((v) => v.name);
    const sCounts = sNames.map((n) => singleSplit.get(n)?.[lane] ?? 0);
    const sSeq = spreadSequence(sCounts).map((i) => sNames[i]!);
    let sCursor = 0;

    const stacks: Array<{ slot: Slot; pair: [string, string] }> = [];
    for (const s of laneSlots) {
      if (s.kind !== 'stack') continue;
      stacks.push({ slot: s, pair: [sSeq[sCursor++]!, sSeq[sCursor++]!] });
    }

    // Repair B -- an X-on-X that this lane cannot self-stack is exchanged
    // with any slot holding no X. Runs before Repair A because it changes
    // which pieces share a slot.
    for (const st of stacks) {
      const [a, b] = st.pair;
      if (a !== b || stackable(view, a, a, gapMin)) continue;
      const donor = stacks.find((o) => o !== st && o.pair[0] !== a && o.pair[1] !== a);
      if (!donor)
        throw new AssignmentError(
          ASSIGN_ERRORS.SELF_STACK,
          `Lane ${lane}: ${a} must stack on itself but has only ${view.byName.get(a)?.positions.length ?? 0} ` +
            `magazine(s) there, and no slot is free of ${a} to exchange with.`,
          `Raise ${a} to ${2 * gapMin + 1} magazines so it can stack on itself.`,
        );
      st.pair[1] = donor.pair[0]!;
      donor.pair[0] = a;
      repairB++;
    }

    // Repair A -- order each stack so the bottom ranks before the top.
    for (const st of stacks) {
      const [a, b] = st.pair;
      let bottom = a;
      let top = b;
      if (!stackable(view, bottom, top, gapMin)) {
        if (!stackable(view, top, bottom, gapMin))
          throw new AssignmentError(
            ASSIGN_ERRORS.SELF_STACK,
            `Lane ${lane}: neither ${a}-on-${b} nor ${b}-on-${a} is realisable.`,
            a === b
              ? `Raise ${a} to ${2 * gapMin + 1} magazines.`
              : `Give ${a} and ${b} magazines that overlap in lane ${lane}.`,
          );
        bottom = b;
        top = a;
        repairA++;
      }
      const binding = bindStack(view, bottom, top, gapMin);
      placements.push({ ...st.slot, level: 0, variant: bottom, magazine: binding.bottomPosition });
      placements.push({ ...st.slot, level: 1, variant: top, magazine: binding.topPosition });
    }

    for (const s of laneSlots) {
      if (s.kind !== 'flat') continue;
      const variant = sSeq[sCursor++]!;
      placements.push({ ...s, level: 0, variant, magazine: bindSingle(view, variant) });
    }
  }

  const laneSplit = new Map<string, readonly [number, number]>();
  for (const [k, v] of doubleSplit) laneSplit.set(k, v);
  for (const [k, v] of singleSplit) laneSplit.set(k, v);

  return { layout, placements, laneSplit, repairA, repairB };
}
