/* ============================================================
   MAGAZINE BANK — the walk, contiguous runs, and allocation

   7 magazine PAIRS = 14 independently assignable magazines. A magazine sits
   at a belt POSITION p (1..pairs, p=1 furthest UPSTREAM) on one of the two
   LANES. The operator refills from one side along a single walk that
   ALTERNATES lanes at each position:

       A1  B1  A2  B2  A3  B3  A4  B4  A5  B5  A6  B6  A7  B7
       k = 2*(p-1) + lane      lane = k mod 2      p = k div 2 + 1

   HARD CONSTRAINT (refill ergonomics): all magazines holding one variant
   must be ADJACENT -- a CONTIGUOUS RUN of this walk -- so the operator never
   walks the line to top up a single variant. Allocation is therefore a
   PARTITION of the walk into contiguous runs, which is why run packing can
   never fail: any allocation summing to the bank size lays out left to right.

   Because consecutive walk slots always alternate lanes, a run of length m
   holds ceil(m/2) magazines of one lane and floor(m/2) of the other,
   independent of where it starts. That gives the capability closed form in
   `capabilitiesOf` -- and it is why a run of 2 can NEVER self-stack: two
   adjacent slots are always one per lane.
   ============================================================ */

/** Belt positions carrying a magazine pair. */
export const DEFAULT_PAIRS = 7;

/**
 * Minimum position gap between the magazine dropping a stack's BOTTOM and
 * the one dropping its TOP, in belt positions. 1 means adjacent positions
 * suffice -- i.e. a dropped SKU settles within one position pitch. Raising
 * it makes every stacking capability more expensive; it is a mechanical
 * input to be measured, not a comfort parameter.
 */
export const DEFAULT_GAP_MIN = 1;

export interface MagazineSlot {
  /** Index along the refill walk, 0-based. Authoritative. */
  readonly walkIndex: number;
  /** Belt position, 1-based, 1 = furthest upstream. Derived. */
  readonly position: number;
  /** 0 or 1. Derived as walkIndex mod 2. */
  readonly lane: number;
}

export function bankSize(pairs: number = DEFAULT_PAIRS): number {
  return pairs * 2;
}

/** The refill walk, in order. */
export function walkSlots(pairs: number = DEFAULT_PAIRS): MagazineSlot[] {
  const out: MagazineSlot[] = [];
  for (let k = 0; k < bankSize(pairs); k++) {
    out.push({ walkIndex: k, position: Math.floor(k / 2) + 1, lane: k % 2 });
  }
  return out;
}

/* ------------------------------------------------------------
   Capability of a run
   ------------------------------------------------------------ */

/**
 * Magazines per lane for a run of `length` starting at walk index `start`.
 * Returns [lane0, lane1]. The split depends only on the start's parity.
 */
export function laneCountsOf(start: number, length: number): [number, number] {
  if (length <= 0) return [0, 0];
  const startsOnLane0 = start % 2 === 0;
  const hi = Math.ceil(length / 2);
  const lo = Math.floor(length / 2);
  return startsOnLane0 ? [hi, lo] : [lo, hi];
}

export interface Capabilities {
  /** At least one magazine in each lane, so the variant can fill a whole layer. */
  readonly bothLanes: boolean;
  /** Per lane: can this variant be stacked on ITSELF in that lane? */
  readonly selfStack: readonly [boolean, boolean];
  /** Self-stackable in BOTH lanes. */
  readonly selfStackBoth: boolean;
}

/**
 * Self-stacking X on X needs two X magazines in the SAME lane, separated by
 * at least `gapMin` positions. Within a run, same-lane magazines sit at
 * consecutive positions, so n magazines in a lane span n-1 position steps.
 */
export function capabilitiesOf(start: number, length: number, gapMin: number = DEFAULT_GAP_MIN): Capabilities {
  const [n0, n1] = laneCountsOf(start, length);
  const canStack = (n: number) => n >= gapMin + 1;
  return {
    bothLanes: n0 >= 1 && n1 >= 1,
    selfStack: [canStack(n0), canStack(n1)],
    selfStackBoth: canStack(n0) && canStack(n1),
  };
}

/** What a variant must be able to do, derived from the slot demand. */
export interface DemandProfile {
  readonly needsBothLanes: boolean;
  readonly needsSelfStack: boolean;
  /** Self-stackable in both lanes, not just one. */
  readonly needsSelfStackBoth: boolean;
}

export const NO_DEMAND: DemandProfile = {
  needsBothLanes: false,
  needsSelfStack: false,
  needsSelfStackBoth: false,
};

/**
 * Smallest run length satisfying a demand profile, independent of where the
 * run starts. At gapMin = 1 this is the table
 *
 *     needs nothing .................. 1
 *     both lanes ..................... 2
 *     self-stack (one lane) .......... 3
 *     self-stack in both lanes ....... 4
 *
 * Note a run of 2 satisfies bothLanes but NOT self-stack: adjacent walk
 * slots are always one per lane.
 */
export function minRunLength(profile: DemandProfile, gapMin: number = DEFAULT_GAP_MIN): number {
  if (profile.needsSelfStackBoth) return 2 * gapMin + 2;
  if (profile.needsSelfStack) return 2 * gapMin + 1;
  if (profile.needsBothLanes) return 2;
  return 1;
}

/* ------------------------------------------------------------
   Allocation
   ------------------------------------------------------------ */

export interface VariantRequest {
  readonly name: string;
  /** Pieces of this variant per carton. Drives the proportional share. */
  readonly count: number;
  readonly demand: DemandProfile;
}

export interface VariantAllocation {
  readonly name: string;
  readonly count: number;
  /** Magazines allocated. */
  readonly magazines: number;
  /** Walk index where this variant's run begins. */
  readonly runStart: number;
  readonly laneCounts: readonly [number, number];
  readonly capabilities: Capabilities;
  /** Lower bound its demand profile forced. */
  readonly minRequired: number;
  /** Pieces per magazine per carton -- the refill load. Lower is better. */
  readonly load: number;
}

export interface Allocation {
  readonly pairs: number;
  readonly gapMin: number;
  readonly variants: readonly VariantAllocation[];
  /** Walk slot -> variant name. Length = bankSize. */
  readonly slots: readonly string[];
  /** Worst refill load across variants -- the objective being minimised. */
  readonly peakLoad: number;
}

export const ALLOC_ERRORS = {
  /** More variants than magazines. */
  TOO_MANY_VARIANTS: 'TOO_MANY_VARIANTS',
  /** Demand-profile lower bounds exceed the bank. */
  DEMAND_EXCEEDS_BANK: 'DEMAND_EXCEEDS_BANK',
  /** A variant asked for a capability no run length can provide. */
  UNSATISFIABLE_DEMAND: 'UNSATISFIABLE_DEMAND',
  EMPTY_RECIPE: 'EMPTY_RECIPE',
} as const;
export type AllocErrorCode = (typeof ALLOC_ERRORS)[keyof typeof ALLOC_ERRORS];

export class AllocationError extends Error {
  readonly code: AllocErrorCode;
  /** What the operator must change. Named, not implied. */
  readonly remedy: string;

  constructor(code: AllocErrorCode, message: string, remedy: string) {
    super(message);
    this.name = 'AllocationError';
    this.code = code;
    this.remedy = remedy;
  }
}

export interface AllocateOptions {
  readonly pairs?: number;
  readonly gapMin?: number;
}

/**
 * Allocate the bank across variants: utilisation proportional to each
 * variant's share of the carton, subject to the demand-profile lower bounds
 * and the adjacency constraint.
 *
 * Order of operations matters. Lower bounds are satisfied FIRST and the
 * surplus apportioned afterwards -- a capability-blind proportional split
 * produces allocations that cannot be executed, and also rejects recipes
 * that are feasible.
 */
export function allocate(requests: readonly VariantRequest[], opts: AllocateOptions = {}): Allocation {
  const pairs = opts.pairs ?? DEFAULT_PAIRS;
  const gapMin = opts.gapMin ?? DEFAULT_GAP_MIN;
  const seats = bankSize(pairs);

  if (requests.length === 0)
    throw new AllocationError(ALLOC_ERRORS.EMPTY_RECIPE, 'No variants to allocate.', 'Add at least one variant.');

  const total = requests.reduce((a, v) => a + v.count, 0);
  if (total <= 0)
    throw new AllocationError(ALLOC_ERRORS.EMPTY_RECIPE, 'Recipe counts sum to zero.', 'Give at least one variant a non-zero count.');

  if (requests.length > seats)
    throw new AllocationError(
      ALLOC_ERRORS.TOO_MANY_VARIANTS,
      `${requests.length} variants cannot fit ${seats} magazines — every variant needs at least one.`,
      `Reduce the recipe to at most ${seats} variants, or add magazine pairs.`,
    );

  // A capability must be reachable at all before it can be budgeted for.
  const maxRun = seats;
  const lower = requests.map((v) => {
    const need = minRunLength(v.demand, gapMin);
    if (need > maxRun)
      throw new AllocationError(
        ALLOC_ERRORS.UNSATISFIABLE_DEMAND,
        `Variant ${v.name} needs a run of ${need} magazines but the bank holds only ${maxRun}.`,
        `Lower gapMin (currently ${gapMin}) or add magazine pairs.`,
      );
    return need;
  });

  const lbSum = lower.reduce((a, b) => a + b, 0);
  if (lbSum > seats) {
    const detail = requests
      .map((v, i) => `${v.name}:${lower[i]}`)
      .filter((_, i) => (lower[i] ?? 0) > 1)
      .join(' ');
    throw new AllocationError(
      ALLOC_ERRORS.DEMAND_EXCEEDS_BANK,
      `Demand-profile minimums sum to ${lbSum}, exceeding the ${seats}-magazine bank (${detail}).`,
      'Reduce the number of variants needing stacking, lower gapMin, or add magazine pairs.',
    );
  }

  const magazines = apportion(
    requests.map((v) => v.count),
    seats,
    lower,
  );

  // Lay the runs out along the walk. Packing always succeeds; the ORDER is
  // what matters downstream, because a stack's bottom must be dropped
  // upstream of its top. Largest run first is a neutral default -- a variant
  // that must be a stack bottom needs an explicit ordering constraint, which
  // belongs to the slot-assignment stage.
  const order = requests
    .map((v, i) => ({ i, mags: magazines[i] ?? 0, count: v.count, name: v.name }))
    .sort((a, b) => b.mags - a.mags || b.count - a.count || a.name.localeCompare(b.name));

  const slots = new Array<string>(seats).fill('');
  const variants: VariantAllocation[] = [];
  let cursor = 0;
  for (const { i } of order) {
    const req = requests[i]!;
    const m = magazines[i] ?? 0;
    for (let j = 0; j < m; j++) slots[cursor + j] = req.name;
    const laneCounts = laneCountsOf(cursor, m);
    variants.push({
      name: req.name,
      count: req.count,
      magazines: m,
      runStart: cursor,
      laneCounts,
      capabilities: capabilitiesOf(cursor, m, gapMin),
      minRequired: lower[i] ?? 1,
      load: m > 0 ? req.count / m : Infinity,
    });
    cursor += m;
  }

  return {
    pairs,
    gapMin,
    variants,
    slots,
    peakLoad: variants.reduce((a, v) => Math.max(a, v.load), 0),
  };
}

/**
 * Largest-remainder apportionment of `seats` in proportion to `counts`, with
 * per-item floors. Floors win over proportionality; the surplus is
 * distributed by largest remainder, and any overshoot is trimmed from the
 * items furthest above their ideal share.
 *
 * Caller guarantees sum(floors) <= seats.
 */
export function apportion(counts: readonly number[], seats: number, floors: readonly number[]): number[] {
  const total = counts.reduce((a, b) => a + b, 0);
  const ideal = counts.map((c) => (c * seats) / total);
  const out = floors.map((f, i) => Math.max(f, Math.floor(ideal[i] ?? 0)));

  let used = out.reduce((a, b) => a + b, 0);

  // Overshoot: take back from whoever is furthest above their ideal, never
  // below its floor.
  while (used > seats) {
    let best = -1;
    let bestSurplus = -Infinity;
    for (let i = 0; i < out.length; i++) {
      if ((out[i] ?? 0) <= (floors[i] ?? 0)) continue;
      const surplus = (out[i] ?? 0) - (ideal[i] ?? 0);
      if (surplus > bestSurplus) {
        bestSurplus = surplus;
        best = i;
      }
    }
    if (best < 0) break; // everyone is at their floor
    out[best] = (out[best] ?? 0) - 1;
    used--;
  }

  // Surplus: give to the largest remainder.
  while (used < seats) {
    let best = 0;
    let bestRemainder = -Infinity;
    for (let i = 0; i < out.length; i++) {
      const remainder = (ideal[i] ?? 0) - (out[i] ?? 0);
      if (remainder > bestRemainder) {
        bestRemainder = remainder;
        best = i;
      }
    }
    out[best] = (out[best] ?? 0) + 1;
    used++;
  }

  return out;
}
