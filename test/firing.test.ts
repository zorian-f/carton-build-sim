/* ============================================================
   Firing table.

   This is the golden artifact: the SCL planner is validated by producing the
   same table for the same inputs. So the tests care about exact structure,
   determinism, and the two properties the design leans on -- Lemma 3 (no
   magazine commanded twice in one takt) and the legality of folding.
   ============================================================ */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { CARTONS, layoutFor, feasibleDoubles } from '../src/model/geometry.ts';
import { deriveDemand, blocksFor, type VariantSpec } from '../src/model/blocks.ts';
import { allocate, DEFAULT_GAP_MIN, type VariantRequest } from '../src/model/magazines.ts';
import { assign } from '../src/model/assign.ts';
import { firingTable, byBucket, magazineConflicts, minRefireGap, FiringError } from '../src/model/firing.ts';

const C30 = CARTONS['30er']!;
const C20 = CARTONS['20er']!;
const V = (name: string, count: number, height: 1 | 2 = 1): VariantSpec => ({ name, count, height });

function build(carton = C30, D = 0, variants: VariantSpec[] = [V('S', 30)], opts: { robots?: number; posPitch?: number } = {}) {
  const layout = layoutFor(carton, D);
  const demand = deriveDemand(layout, variants);
  const requests: VariantRequest[] = variants.map((v) => {
    const d = demand.find((x) => x.name === v.name)!;
    return {
      name: v.name,
      count: v.count,
      demand: { needsBothLanes: d.needsBothLanes, needsSelfStack: d.needsSelfStack, needsSelfStackBoth: d.needsSelfStackBoth },
    };
  });
  const alloc = allocate(requests);
  const assignment = assign(layout, variants, alloc, DEFAULT_GAP_MIN);
  return { layout, alloc, assignment, table: firingTable(assignment, alloc, opts) };
}

const DEFAULT_RECIPE = [V('A', 8), V('B', 6), V('C', 5), V('D', 4), V('E', 3), V('F', 2), V('G', 2)];

describe('table shape', () => {
  test('DOC-CONTRACT: 30er with 6 robots gives 9 sections per carton and a period of 54', () => {
    const { table } = build(C30, 0, DEFAULT_RECIPE);
    assert.equal(table.sectionsPerCarton, 9);
    assert.equal(table.period, 54);
    assert.equal(table.robots, 6);
  });

  test('one record per piece per robot', () => {
    const { layout, table } = build(C30, 0, DEFAULT_RECIPE);
    assert.equal(table.records.length, layout.pieces * 6);
  });

  test('DOC-CONTRACT: discharge latency is posPitch*nPos, not the variant count', () => {
    const { table } = build(C30, 0, DEFAULT_RECIPE, { posPitch: 1 });
    assert.equal(table.dischargeLatency, 7); // 7 magazine pairs
    const wide = build(C30, 0, DEFAULT_RECIPE, { posPitch: 3 });
    assert.equal(wide.table.dischargeLatency, 21);
    // and it does NOT depend on how many variants the recipe has
    const twoVariants = build(C30, 0, [V('A', 15), V('B', 15)], { posPitch: 1 });
    assert.equal(twoVariants.table.dischargeLatency, 7);
  });

  test('sections are band-major, then robot, then column', () => {
    const { assignment, table } = build(C30, 0, DEFAULT_RECIPE);
    const cols = C30.cols;
    for (const r of table.records) {
      const expected = r.block * (table.robots * cols) + r.robot * cols + r.col;
      assert.equal(r.section, expected);
    }
    // every section in the cycle is used exactly once per lane-slot layout
    const sections = new Set(table.records.map((r) => r.section));
    assert.equal(sections.size, table.period);
    assert.ok(assignment.placements.length > 0);
  });

  test('every robot gets an equal share of the records', () => {
    const { table } = build(C30, 0, DEFAULT_RECIPE);
    const perRobot = new Map<number, number>();
    for (const r of table.records) perRobot.set(r.robot, (perRobot.get(r.robot) ?? 0) + 1);
    assert.equal(perRobot.size, 6);
    assert.equal(new Set(perRobot.values()).size, 1, 'robots must receive equal work');
  });
});

describe('drop takt arithmetic', () => {
  test('takt = section + posPitch * position, for every record', () => {
    for (const posPitch of [1, 2, 3]) {
      const { table } = build(C30, 0, DEFAULT_RECIPE, { posPitch });
      for (const r of table.records) assert.equal(r.takt, r.section + posPitch * r.position);
    }
  });

  test('upstream magazines fire earlier for the same section', () => {
    const { table } = build(C30, 0, DEFAULT_RECIPE);
    const bySection = new Map<number, typeof table.records[number][]>();
    for (const r of table.records) {
      const list = bySection.get(r.section) ?? [];
      list.push(r);
      bySection.set(r.section, list);
    }
    for (const list of bySection.values()) {
      const sorted = [...list].sort((a, b) => a.position - b.position);
      for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i]!.takt >= sorted[i - 1]!.takt);
    }
  });

  test('a stack bottom always fires strictly before its top', () => {
    for (const D of [0, 2, 6]) {
      const layout = layoutFor(C30, D);
      const { table } = build(C30, D, D > 0 ? [V('DBL', D, 2), V('S', layout.pieces - D)] : [V('S', 30)]);
      const slots = new Map<string, { bot?: number; top?: number }>();
      for (const r of table.records) {
        if (r.isDouble) continue;
        const key = `${r.robot}/${r.block}/${r.col}/${r.lane}`;
        const e = slots.get(key) ?? {};
        if (r.level === 0) e.bot = r.takt;
        else e.top = r.takt;
        slots.set(key, e);
      }
      for (const [key, { bot, top }] of slots)
        if (bot !== undefined && top !== undefined) assert.ok(bot < top, `D=${D} ${key}: bottom ${bot} !< top ${top}`);
    }
  });

  test('takts are always positive — the first drop cannot precede the belt', () => {
    for (const posPitch of [1, 2]) {
      const { table } = build(C30, 0, DEFAULT_RECIPE, { posPitch });
      for (const r of table.records) assert.ok(r.takt >= posPitch);
    }
  });
});

describe('Lemma 3 — no magazine is commanded twice in one takt', () => {
  test('holds for every recipe shape and posPitch', () => {
    const cases = [
      () => build(C30, 0, DEFAULT_RECIPE),
      () => build(C30, 0, [V('S', 30)]),
      () => build(C30, 6, [V('DBL', 6, 2), V('S', 18)]),
      () => build(C30, 12, [V('DBL', 12, 2), V('S', 6)]),
      () => build(C20, 4, [V('DBL', 4, 2), V('S', 12)]),
      () => build(C30, 0, DEFAULT_RECIPE, { posPitch: 2 }),
      () => build(C30, 0, DEFAULT_RECIPE, { posPitch: 3 }),
      () => build(C30, 0, DEFAULT_RECIPE, { robots: 1 }),
      () => build(C30, 0, DEFAULT_RECIPE, { robots: 3 }),
    ];
    for (const c of cases) {
      const { table } = c();
      assert.deepEqual(magazineConflicts(table), [], 'a magazine was commanded twice in one takt');
    }
  });

  test('holds across every feasible D', () => {
    for (const carton of [C30, C20])
      for (const D of feasibleDoubles(carton)) {
        const layout = layoutFor(carton, D);
        const variants = D > 0 ? [V('DBL', D, 2), V('S', layout.pieces - D)] : [V('S', layout.pieces)];
        const { table } = build(carton, D, variants);
        assert.deepEqual(magazineConflicts(table), [], `${carton.key} D=${D}`);
      }
  });

  test('maxPerTakt never exceeds the magazine count', () => {
    const { table, alloc } = build(C30, 0, DEFAULT_RECIPE);
    assert.ok(table.maxPerTakt <= alloc.pairs * 2);
  });
});

describe('folding', () => {
  test('bucket is takt mod period, and cartonSeq records the wrap', () => {
    const { table } = build(C30, 0, DEFAULT_RECIPE);
    for (const r of table.records) {
      assert.equal(r.bucket, r.takt % table.period);
      assert.equal(r.cartonSeq, -Math.floor(r.takt / table.period));
      assert.ok(r.bucket >= 0 && r.bucket < table.period);
    }
  });

  test('DOC-CONTRACT: cartonSeq is 0 or -1 while the fold is valid', () => {
    const { table } = build(C30, 0, DEFAULT_RECIPE);
    for (const r of table.records) assert.ok(r.cartonSeq === 0 || r.cartonSeq === -1, `cartonSeq ${r.cartonSeq}`);
  });

  test('a bucket can hold records from DIFFERENT cartons — tau mod P is not a carton identity', () => {
    // This is precisely why the arming gate keys on cartonSeq rather than tau.
    const { table } = build(C30, 0, DEFAULT_RECIPE);
    const buckets = byBucket(table);
    const mixed = [...buckets.values()].filter((rs) => new Set(rs.map((r) => r.cartonSeq)).size > 1);
    assert.ok(mixed.length > 0, 'expected at least one bucket spanning two cartons');
  });

  test('an invalid fold is refused rather than silently wrapping twice', () => {
    // posPitch*nPos must not exceed the period.
    assert.throws(
      () => build(C30, 0, DEFAULT_RECIPE, { robots: 1, posPitch: 3 }),
      (e: unknown) => e instanceof FiringError && /Fold invalid/.test(e.message),
    );
  });

  test('every record is reachable from its bucket', () => {
    const { table } = build(C30, 0, DEFAULT_RECIPE);
    const buckets = byBucket(table);
    assert.equal([...buckets.values()].reduce((a, rs) => a + rs.length, 0), table.records.length);
  });
});

describe('posPitch validation', () => {
  test('a fractional posPitch is refused — Lemma 3 depends on it being whole', () => {
    assert.throws(
      () => build(C30, 0, DEFAULT_RECIPE, { posPitch: 1.5 }),
      (e: unknown) => e instanceof FiringError && /whole number/.test(e.message),
    );
  });

  test('zero and negative are refused', () => {
    assert.throws(() => build(C30, 0, DEFAULT_RECIPE, { posPitch: 0 }), FiringError);
    assert.throws(() => build(C30, 0, DEFAULT_RECIPE, { posPitch: -1 }), FiringError);
  });

  test('raising posPitch leaves the period untouched but stretches priming', () => {
    const a = build(C30, 0, DEFAULT_RECIPE, { posPitch: 1 }).table;
    const b = build(C30, 0, DEFAULT_RECIPE, { posPitch: 2 }).table;
    assert.equal(a.period, b.period, 'steady-state throughput must not depend on posPitch');
    assert.equal(b.dischargeLatency, 2 * a.dischargeLatency);
  });
});

describe('magazine re-fire gap (the magRefire question)', () => {
  test('is computed cyclically, including the wrap', () => {
    const { table } = build(C30, 0, DEFAULT_RECIPE);
    const gap = minRefireGap(table);
    assert.ok(gap >= 1, `gap ${gap}`);
    assert.ok(Number.isFinite(gap));
  });

  test('DOC-CONTRACT: the default all-singles 30er plan needs a magazine able to fire back-to-back', () => {
    // magRefire = 1 was confirmed by the customer. If a dispenser needed two
    // takts, this plan would be rejected -- so the number is load-bearing and
    // pinned here.
    const { table } = build(C30, 0, DEFAULT_RECIPE);
    assert.equal(minRefireGap(table), 1);
  });

  test('a wider posPitch does not by itself relieve the re-fire gap', () => {
    // The gap is in sections, and posPitch shifts every firing equally.
    const a = minRefireGap(build(C30, 0, DEFAULT_RECIPE, { posPitch: 1 }).table);
    const b = minRefireGap(build(C30, 0, DEFAULT_RECIPE, { posPitch: 2 }).table);
    assert.equal(a, b);
  });
});

describe('determinism — the table is a pure function of its inputs', () => {
  test('the same inputs produce a byte-identical table', () => {
    const a = build(C30, 0, DEFAULT_RECIPE).table;
    const b = build(C30, 0, DEFAULT_RECIPE).table;
    assert.deepEqual(a.records, b.records);
  });

  test('records are sorted by takt, then position, then lane', () => {
    const { table } = build(C30, 0, DEFAULT_RECIPE);
    for (let i = 1; i < table.records.length; i++) {
      const p = table.records[i - 1]!;
      const c = table.records[i]!;
      const before = p.takt < c.takt || (p.takt === c.takt && (p.position < c.position || (p.position === c.position && p.lane <= c.lane)));
      assert.ok(before, `records out of order at ${i}`);
    }
  });

  test('block count and period agree with the geometry', () => {
    for (const D of feasibleDoubles(C30)) {
      const layout = layoutFor(C30, D);
      const variants = D > 0 ? [V('DBL', D, 2), V('S', layout.pieces - D)] : [V('S', 30)];
      const { table } = build(C30, D, variants);
      assert.equal(table.sectionsPerCarton, blocksFor(layout).length * C30.cols);
      assert.equal(table.period, table.robots * table.sectionsPerCarton);
    }
  });
});
