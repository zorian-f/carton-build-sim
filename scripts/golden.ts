/* ============================================================
   Generate golden firing tables.

   These are the diff target for the SCL planner: feed the same recipe to
   PLCSIM and the tables must match record for record. The planner is a pure
   function of (carton, recipe, allocation, posPitch), so any difference is a
   real divergence rather than noise.

   Run:  node scripts/golden.ts          write to golden/
         node scripts/golden.ts --check  verify nothing drifted
   ============================================================ */

import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

import { CARTONS, layoutFor } from '../src/model/geometry.ts';
import { deriveDemand, type VariantSpec } from '../src/model/blocks.ts';
import { allocate, DEFAULT_GAP_MIN, type VariantRequest } from '../src/model/magazines.ts';
import { assign } from '../src/model/assign.ts';
import { firingTable, minRefireGap } from '../src/model/firing.ts';

interface Scenario {
  readonly id: string;
  readonly carton: string;
  readonly doubles: number;
  readonly variants: readonly VariantSpec[];
  readonly robots?: number;
  readonly posPitch?: number;
}

const V = (name: string, count: number, height: 1 | 2 = 1): VariantSpec => ({ name, count, height });

const SCENARIOS: Scenario[] = [
  {
    id: '30er-default-7product',
    carton: '30er',
    doubles: 0,
    variants: [V('A', 8), V('B', 6), V('C', 5), V('D', 4), V('E', 3), V('F', 2), V('G', 2)],
  },
  { id: '30er-single-variant', carton: '30er', doubles: 0, variants: [V('S', 30)] },
  { id: '30er-d1-one-L-pick', carton: '30er', doubles: 1, variants: [V('DBL', 1, 2), V('S', 28)] },
  { id: '30er-d6-full-double-layer', carton: '30er', doubles: 6, variants: [V('DBL', 6, 2), V('S', 18)] },
  { id: '30er-d7-L-and-skip', carton: '30er', doubles: 7, variants: [V('DBL', 7, 2), V('S', 16)] },
  { id: '30er-d12-max-doubles', carton: '30er', doubles: 12, variants: [V('DBL', 12, 2), V('S', 6)] },
  { id: '20er-d4', carton: '20er', doubles: 4, variants: [V('DBL', 4, 2), V('S', 12)] },
  { id: '24er-singles', carton: '24er', doubles: 0, variants: [V('A', 12), V('B', 12)] },
  { id: '30er-wide-pitch', carton: '30er', doubles: 0, variants: [V('A', 15), V('B', 15)], posPitch: 3 },
];

function generate(s: Scenario) {
  const carton = CARTONS[s.carton]!;
  const layout = layoutFor(carton, s.doubles);
  const demand = deriveDemand(layout, s.variants);
  const requests: VariantRequest[] = s.variants.map((v) => {
    const d = demand.find((x) => x.name === v.name)!;
    return {
      name: v.name,
      count: v.count,
      demand: { needsBothLanes: d.needsBothLanes, needsSelfStack: d.needsSelfStack, needsSelfStackBoth: d.needsSelfStackBoth },
    };
  });
  const alloc = allocate(requests);
  const assignment = assign(layout, s.variants, alloc, DEFAULT_GAP_MIN);
  const table = firingTable(assignment, alloc, {
    ...(s.robots === undefined ? {} : { robots: s.robots }),
    ...(s.posPitch === undefined ? {} : { posPitch: s.posPitch }),
  });

  return {
    scenario: s.id,
    input: { carton: s.carton, doubles: s.doubles, variants: s.variants, robots: s.robots ?? 6, posPitch: s.posPitch ?? 1 },
    layout: { picks: layout.picks, pieces: layout.pieces, transfers: layout.transfers, k: layout.k, r: layout.r },
    allocation: alloc.variants.map((v) => ({ name: v.name, magazines: v.magazines, runStart: v.runStart, laneCounts: v.laneCounts })),
    table: {
      sectionsPerCarton: table.sectionsPerCarton,
      period: table.period,
      dischargeLatency: table.dischargeLatency,
      maxPerTakt: table.maxPerTakt,
      idleBuckets: table.idleBuckets,
      minRefireGap: minRefireGap(table),
      recordCount: table.records.length,
    },
    records: table.records,
  };
}

const dir = join(import.meta.dirname, '..', 'golden');
const check = process.argv.includes('--check');
if (!check && !existsSync(dir)) mkdirSync(dir, { recursive: true });

let drift = 0;
for (const s of SCENARIOS) {
  const path = join(dir, `${s.id}.json`);
  const json = JSON.stringify(generate(s), null, 2) + '\n';
  if (check) {
    const existing = existsSync(path) ? readFileSync(path, 'utf8') : '';
    if (existing !== json) {
      console.error(`DRIFT: ${s.id}`);
      drift++;
    }
  } else {
    writeFileSync(path, json);
    const t = generate(s).table;
    console.log(`${s.id.padEnd(30)} ${String(t.recordCount).padStart(4)} records  period ${t.period}  refire ${t.minRefireGap}`);
  }
}

if (check) {
  console.log(drift === 0 ? `golden: ${SCENARIOS.length} scenarios match` : `golden: ${drift} scenario(s) drifted`);
  process.exit(drift === 0 ? 0 : 1);
}
