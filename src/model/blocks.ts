/* ============================================================
   BLOCKS AND SLOTS — what the conveyor actually builds

   The conveyor builds 2-HIGH BLOCKS. A block spans `cols` sections; each
   section holds 2 SKUs side by side (the lanes). One lane-slot of a 2-high
   block holds EITHER one double-high SKU (occupying both levels) OR two
   single-high SKUs stacked.

   Block decomposition is CONSTRAINED by the layout but not determined by it:

     - a layer i with d[i] > 0 MUST pair with layer i+1, because the doubles
       based in i protrude into i+1 and a block cannot be left open-topped
     - everywhere else the decomposition is free, and 2-high is preferred
       because stacking is the throughput win

   For a 30er this always yields three blocks -- [2,2,1] when the remainder
   is zero, [2,1,2] when it is not, since a remainder at layer L-1 forces
   layers L-1 and L to pair. That is exactly the band-order lever: reaching
   layers 4-5 with a double requires the 1-high block to move off the top.

   Slot levels are numbered from the block floor: level 0 is the lower.
   Note the transfer INVERSION -- the robot takes a block's upper level first
   (it cannot pull the lower SKU out from under it) and places it as the
   carton's lower layer -- so block level 1 becomes the earlier carton layer.
   ============================================================ */

import { LANES, cellsPerLayer, type Layout } from './geometry.ts';

export interface Block {
  /** 1 or 2 layer-heights. */
  readonly height: number;
  /** Lowest carton layer this block delivers, 1-based. */
  readonly firstLayer: number;
  /** Doubles based in this block's lower layer. */
  readonly doubles: number;
}

/**
 * Decompose a layout into the blocks the conveyor builds, bottom-up.
 *
 * Greedy and deterministic: pair a layer with the next whenever the layout
 * permits, which both honours the protrusion constraint and maximises
 * stacking. A layer already consumed as the upper half of a block is
 * skipped.
 */
export function blocksFor(layout: Layout): Block[] {
  const { carton, d } = layout;
  const out: Block[] = [];
  let layer = 1;
  while (layer <= carton.layers) {
    const doubles = d[layer] ?? 0;
    const canPair = layer + 1 <= carton.layers;
    // A layer whose successor already hosts doubles must not swallow it:
    // that successor has to be the FLOOR of its own block, not a ceiling.
    const successorHostsDoubles = (d[layer + 1] ?? 0) > 0;
    if (canPair && (doubles > 0 || !successorHostsDoubles)) {
      out.push({ height: 2, firstLayer: layer, doubles });
      layer += 2;
    } else {
      out.push({ height: 1, firstLayer: layer, doubles: 0 });
      layer += 1;
    }
  }
  return out;
}

export const SLOT_KINDS = ['double', 'stack', 'flat'] as const;
export type SlotKind = (typeof SLOT_KINDS)[number];

export interface Slot {
  readonly block: number;
  /** Section within the block, 0..cols-1. */
  readonly col: number;
  readonly lane: number;
  readonly kind: SlotKind;
  /** Pieces this slot receives: 1 for double/flat, 2 for stack. */
  readonly pieces: number;
}

/** Doubles allotted to a lane: split as evenly as the count permits. */
function doublesInLane(blockDoubles: number, lane: number): number {
  return lane === 0 ? Math.ceil(blockDoubles / 2) : Math.floor(blockDoubles / 2);
}

/**
 * Is column `col` of a lane holding `dl` doubles across `cols` columns one of
 * them? Bresenham-style even distribution, selecting exactly `dl` columns and
 * spacing them as widely as the arithmetic allows (dl=2 over 3 columns picks
 * 0 and 2, never 0 and 1).
 */
function isDoubleColumn(col: number, dl: number, cols: number): boolean {
  if (dl <= 0) return false;
  if (dl >= cols) return true;
  return ((col * dl) % cols) < dl;
}

/**
 * Every lane-slot of a carton, in block -> col -> lane order.
 *
 * Doubles are split BETWEEN the lanes first and spread across columns second.
 * Doing it in one pass over the slot sequence looks equivalent and is not:
 * with two lanes, an even interleave over `lanes x cols` slots resonates with
 * the lane alternation, so at D=3 all three doubles land in lane 0. Splitting
 * per lane first bounds the imbalance at one slot by construction.
 */
export function slotsFor(layout: Layout): Slot[] {
  const { carton } = layout;
  const out: Slot[] = [];

  blocksFor(layout).forEach((block, b) => {
    for (let col = 0; col < carton.cols; col++) {
      for (let lane = 0; lane < LANES; lane++) {
        let kind: SlotKind;
        if (block.height === 1) {
          kind = 'flat';
        } else {
          kind = isDoubleColumn(col, doublesInLane(block.doubles, lane), carton.cols) ? 'double' : 'stack';
        }
        out.push({ block: b, col, lane, kind, pieces: kind === 'stack' ? 2 : 1 });
      }
    }
  });

  return out;
}

/* ------------------------------------------------------------
   Slot inventory and demand derivation
   ------------------------------------------------------------ */

export interface LaneInventory {
  /** Slots taking exactly one double-high piece. */
  readonly doubleSlots: number;
  /** Slots taking two stacked single-high pieces. */
  readonly stackSlots: number;
  /** Slots taking one single-high piece (a 1-high block). */
  readonly flatSlots: number;
  /**
   * Single-high pieces this lane can take WITHOUT any variant being stacked
   * on itself -- one per slot. Exceeding it forces a self-stack somewhere.
   */
  readonly singlesWithoutSelfStack: number;
  /** Single-high pieces this lane must take in total. */
  readonly singleCapacity: number;
}

export function laneInventory(layout: Layout, lane: number): LaneInventory {
  const slots = slotsFor(layout).filter((s) => s.lane === lane);
  const doubleSlots = slots.filter((s) => s.kind === 'double').length;
  const stackSlots = slots.filter((s) => s.kind === 'stack').length;
  const flatSlots = slots.filter((s) => s.kind === 'flat').length;
  return {
    doubleSlots,
    stackSlots,
    flatSlots,
    singlesWithoutSelfStack: stackSlots + flatSlots,
    singleCapacity: 2 * stackSlots + flatSlots,
  };
}

export interface VariantSpec {
  readonly name: string;
  readonly count: number;
  /** 1 = single-high, 2 = double-high. */
  readonly height: 1 | 2;
}

export interface DerivedDemand {
  readonly name: string;
  readonly needsBothLanes: boolean;
  readonly needsSelfStack: boolean;
  readonly needsSelfStackBoth: boolean;
  /** Why, in operator-readable terms. Empty when nothing is forced. */
  readonly reasons: readonly string[];
}

export class DemandError extends Error {}

/**
 * Derive what each variant must be capable of, from the recipe and the slot
 * inventory alone.
 *
 * Deliberately CONSERVATIVE: it may demand a capability a cleverer
 * assignment could avoid, but it never misses one that is genuinely forced.
 * Over-provisioning costs magazines; under-provisioning emits a plan the
 * line cannot run, so the asymmetry is intentional.
 *
 * Pigeonhole, per height class:
 *   - a variant whose count exceeds one lane's capacity must use both lanes
 *   - single-high pieces beyond `singlesWithoutSelfStack` in a lane must
 *     stack on themselves, since every slot already holds one
 */
export function deriveDemand(layout: Layout, variants: readonly VariantSpec[]): DerivedDemand[] {
  const doublesDemanded = variants.filter((v) => v.height === 2).reduce((a, v) => a + v.count, 0);
  if (doublesDemanded !== layout.doubles)
    throw new DemandError(
      `Recipe declares ${doublesDemanded} double-high pieces but the layout was built for ${layout.doubles}.`,
    );

  const totalUnits = variants.reduce((a, v) => a + v.height * v.count, 0);
  const capacityUnits = layout.carton.layers * cellsPerLayer(layout.carton);
  if (totalUnits !== capacityUnits)
    throw new DemandError(
      `Recipe fills ${totalUnits} slot-units but the ${layout.carton.key} holds ${capacityUnits}. ` +
        `Recipe validity is a VOLUME check (sum of height x count), not a piece count.`,
    );

  const inv = [laneInventory(layout, 0), laneInventory(layout, 1)];

  return variants.map((v) => {
    const reasons: string[] = [];

    const perLaneCap = v.height === 2 ? inv.map((i) => i.doubleSlots) : inv.map((i) => i.singleCapacity);
    // Compare against the SMALLER lane, not the larger. A variant on a single
    // magazine lands in whichever lane its run happens to occupy, and nothing
    // downstream steers it, so it is only safely placeable when EITHER lane
    // could take it. Using the larger capacity here silently emits plans that
    // fail whenever the split is asymmetric -- which it is at every odd D.
    const worstLane = Math.min(...perLaneCap);
    const needsBothLanes = v.count > worstLane;
    if (needsBothLanes)
      reasons.push(
        `${v.count} pieces exceed the ${worstLane} the smaller lane can hold, so it must reach both lanes`,
      );

    // Only single-high pieces can stack; a double occupies its slot alone.
    let needsSelfStack = false;
    let needsSelfStackBoth = false;
    if (v.height === 1) {
      const bestSingleLane = Math.max(...inv.map((i) => i.singlesWithoutSelfStack));
      needsSelfStack = v.count > bestSingleLane;
      if (needsSelfStack)
        reasons.push(
          `${v.count} single-high pieces exceed the ${bestSingleLane} placeable one-per-slot, so some must stack on each other`,
        );

      // Both lanes must self-stack when neither lane alone can absorb the
      // overflow -- i.e. the excess still does not fit after filling one lane.
      const totalWithoutSelfStack = inv.reduce((a, i) => a + i.singlesWithoutSelfStack, 0);
      const overflow = v.count - totalWithoutSelfStack;
      const worstLaneStacks = Math.min(...inv.map((i) => i.stackSlots));
      needsSelfStackBoth = overflow > 0 && overflow > worstLaneStacks;
      if (needsSelfStackBoth) reasons.push(`the overflow of ${overflow} cannot be absorbed by one lane's stack slots alone`);
    }

    return { name: v.name, needsBothLanes, needsSelfStack, needsSelfStackBoth, reasons };
  });
}
