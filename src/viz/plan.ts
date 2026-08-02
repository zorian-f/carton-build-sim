/* ============================================================
   VIZ PLAN — run the model pipeline for a UI configuration

   One place where the whole chain is invoked, so the canvas never reaches
   into individual model modules and a failure anywhere surfaces as a single
   readable message rather than an exception in a render loop.
   ============================================================ */

import { CARTONS, layoutFor, capacity, type CartonType, type Layout } from '../model/geometry.ts';
import { blocksFor, slotsFor, deriveDemand, type Slot, type VariantSpec } from '../model/blocks.ts';
import { allocate, DEFAULT_GAP_MIN, type Allocation, type VariantRequest } from '../model/magazines.ts';
import { assign, type Assignment } from '../model/assign.ts';
import { firingTable, minRefireGap, magazineConflicts, type FiringTable } from '../model/firing.ts';

export interface VizConfig {
  cartonKey: string;
  /** Per variant: name, count, height. Counts are pieces, not slot-units. */
  variants: VariantSpec[];
  robots: number;
  posPitch: number;
  gapMin: number;
  pairs: number;
}

export interface VizPlan {
  readonly ok: true;
  readonly carton: CartonType;
  readonly layout: Layout;
  readonly slots: readonly Slot[];
  readonly blocks: ReturnType<typeof blocksFor>;
  readonly alloc: Allocation;
  readonly assignment: Assignment;
  readonly table: FiringTable;
  readonly refireGap: number;
  readonly warnings: readonly string[];
  /** Stable colour per variant name. */
  readonly colors: ReadonlyMap<string, string>;
}

export interface VizFailure {
  readonly ok: false;
  readonly message: string;
  readonly remedy: string;
}

export const PALETTE = [
  '#e74c3c', '#3498db', '#2ecc71', '#f39c12', '#9b59b6',
  '#1abc9c', '#e67e22', '#e84393', '#7f8c8d', '#27ae60',
];

export function defaultConfig(): VizConfig {
  return {
    cartonKey: '30er',
    variants: [
      { name: 'A', count: 8, height: 1 },
      { name: 'B', count: 6, height: 1 },
      { name: 'C', count: 5, height: 1 },
      { name: 'D', count: 4, height: 1 },
      { name: 'E', count: 3, height: 1 },
      { name: 'F', count: 2, height: 1 },
      { name: 'G', count: 2, height: 1 },
    ],
    robots: 6,
    posPitch: 1,
    gapMin: DEFAULT_GAP_MIN,
    pairs: 7,
  };
}

/** Slot-units a recipe fills: the validity rule is volume, not piece count. */
export function volumeOf(variants: readonly VariantSpec[]): number {
  return variants.reduce((a, v) => a + v.height * v.count, 0);
}

export function doublesOf(variants: readonly VariantSpec[]): number {
  return variants.filter((v) => v.height === 2).reduce((a, v) => a + v.count, 0);
}

export function buildPlan(cfg: VizConfig): VizPlan | VizFailure {
  const carton = CARTONS[cfg.cartonKey];
  if (!carton) return { ok: false, message: `Unknown carton "${cfg.cartonKey}".`, remedy: 'Pick a carton type.' };

  const volume = volumeOf(cfg.variants);
  const cap = capacity(carton);
  if (volume !== cap)
    return {
      ok: false,
      message: `Recipe fills ${volume} slot-units but the ${carton.key} holds ${cap}.`,
      remedy: 'Validity is a VOLUME check: a double-high SKU counts twice. Adjust counts or heights.',
    };

  const doubles = doublesOf(cfg.variants);

  try {
    const layout = layoutFor(carton, doubles);
    const demand = deriveDemand(layout, cfg.variants);
    const requests: VariantRequest[] = cfg.variants.map((v) => {
      const d = demand.find((x) => x.name === v.name)!;
      return {
        name: v.name,
        count: v.count,
        demand: {
          needsBothLanes: d.needsBothLanes,
          needsSelfStack: d.needsSelfStack,
          needsSelfStackBoth: d.needsSelfStackBoth,
        },
      };
    });

    const alloc = allocate(requests, { pairs: cfg.pairs, gapMin: cfg.gapMin });
    const assignment = assign(layout, cfg.variants, alloc, cfg.gapMin);
    const table = firingTable(assignment, alloc, { robots: cfg.robots, posPitch: cfg.posPitch });

    const warnings: string[] = [];
    const refireGap = minRefireGap(table);
    if (refireGap <= 1)
      warnings.push(
        `A magazine is commanded on consecutive takts (gap ${refireGap}). This plan needs magRefire = 1.`,
      );
    const conflicts = magazineConflicts(table);
    if (conflicts.length > 0) warnings.push(`${conflicts.length} magazine conflict(s) — Lemma 3 violated, this is a bug.`);
    for (const d of demand) for (const r of d.reasons) warnings.push(`${d.name}: ${r}`);
    if (doubles > carton.maxDoublesAllowed)
      warnings.push(
        `${doubles} doubles exceeds what the ${carton.key} allows by contract (${carton.maxDoublesAllowed}), though the geometry permits it.`,
      );

    const colors = new Map(cfg.variants.map((v, i) => [v.name, PALETTE[i % PALETTE.length]!]));

    return {
      ok: true,
      carton,
      layout,
      slots: slotsFor(layout),
      blocks: blocksFor(layout),
      alloc,
      assignment,
      table,
      refireGap,
      warnings,
      colors,
    };
  } catch (e) {
    const err = e as { message?: string; remedy?: string };
    return {
      ok: false,
      message: err.message ?? String(e),
      remedy: err.remedy ?? 'Adjust the recipe or the magazine bank.',
    };
  }
}
