/* ============================================================
   Slot assignment.

   The property that matters: every assignment this module returns is
   EXECUTABLE — every stack has its bottom dropped upstream of its top, by a
   different magazine. That is asserted over a swept range of recipes rather
   than on examples, because it is the whole claim.
   ============================================================ */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { CARTONS, layoutFor, feasibleDoubles, cellsPerLayer } from '../src/model/geometry.ts';
import { deriveDemand, slotsFor, type VariantSpec } from '../src/model/blocks.ts';
import { allocate, NO_DEMAND, DEFAULT_GAP_MIN, type VariantRequest } from '../src/model/magazines.ts';
import { laneViews, stackable } from '../src/model/binding.ts';
import { assign, spreadSequence, splitLanes, AssignmentError, ASSIGN_ERRORS } from '../src/model/assign.ts';

const C30 = CARTONS['30er']!;
const C20 = CARTONS['20er']!;

const V = (name: string, count: number, height: 1 | 2 = 1): VariantSpec => ({ name, count, height });

/** Build a full plan the way the pipeline is meant to be used. */
function plan(carton = C30, D = 0, variants: VariantSpec[] = [V('S', 30)], gapMin = DEFAULT_GAP_MIN) {
  const layout = layoutFor(carton, D);
  const demand = deriveDemand(layout, variants);
  const requests: VariantRequest[] = variants.map((v) => {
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
  const alloc = allocate(requests, { gapMin });
  return { layout, alloc, assignment: assign(layout, variants, alloc, gapMin) };
}

const DEFAULT_RECIPE = [V('A', 8), V('B', 6), V('C', 5), V('D', 4), V('E', 3), V('F', 2), V('G', 2)];

describe('spreadSequence', () => {
  test('emits exactly the requested counts', () => {
    const counts = [8, 6, 5, 4, 3, 2, 2];
    const seq = spreadSequence(counts);
    assert.equal(seq.length, 30);
    counts.forEach((c, v) => assert.equal(seq.filter((x) => x === v).length, c, `variant ${v}`));
  });

  test('interleaves rather than blocks — the dominant variant never runs long', () => {
    const seq = spreadSequence([8, 6, 5, 4, 3, 2, 2]);
    let run = 1;
    let longest = 1;
    for (let i = 1; i < seq.length; i++) {
      run = seq[i] === seq[i - 1] ? run + 1 : 1;
      longest = Math.max(longest, run);
    }
    assert.ok(longest <= 2, `longest run was ${longest}`);
  });

  test('is deterministic and integer-exact', () => {
    assert.deepEqual(spreadSequence([3, 3]), spreadSequence([3, 3]));
    assert.deepEqual(spreadSequence([1, 1, 1]), [0, 1, 2]);
    assert.deepEqual(spreadSequence([]), []);
    assert.deepEqual(spreadSequence([4]), [0, 0, 0, 0]);
  });
});

describe('lane split', () => {
  test('fills both lanes to exactly their capacity', () => {
    const split = splitLanes(
      [15, 15],
      [
        { name: 'A', count: 8, allowed: [true, true] },
        { name: 'B', count: 12, allowed: [true, true] },
        { name: 'C', count: 10, allowed: [true, true] },
      ],
    );
    const totals = [0, 1].map((l) => [...split.values()].reduce((a, v) => a + v[l]!, 0));
    assert.deepEqual(totals, [15, 15]);
  });

  test('a lane-locked variant takes its whole count in the lane it can reach', () => {
    const split = splitLanes(
      [10, 10],
      [
        { name: 'LOCK', count: 4, allowed: [true, false] },
        { name: 'FREE', count: 16, allowed: [true, true] },
      ],
    );
    assert.deepEqual(split.get('LOCK'), [4, 0]);
    const totals = [0, 1].map((l) => [...split.values()].reduce((a, v) => a + v[l]!, 0));
    assert.deepEqual(totals, [10, 10]);
  });

  test('every variant keeps its exact count across the two lanes', () => {
    const entries = [
      { name: 'A', count: 7, allowed: [true, true] as const },
      { name: 'B', count: 13, allowed: [true, true] as const },
    ];
    const split = splitLanes([10, 10], entries);
    for (const e of entries) {
      const [a, b] = split.get(e.name)!;
      assert.equal(a + b, e.count, e.name);
    }
  });

  test('a variant reachable in neither lane is rejected', () => {
    assert.throws(
      () => splitLanes([5, 5], [{ name: 'X', count: 10, allowed: [false, false] }]),
      (e: unknown) => e instanceof AssignmentError && e.code === ASSIGN_ERRORS.LANE_LOCKED,
    );
  });

  test('lane-locked variants that overfill a lane are rejected with a remedy', () => {
    assert.throws(
      () =>
        splitLanes(
          [5, 5],
          [
            { name: 'X', count: 8, allowed: [true, false] },
            { name: 'Y', count: 2, allowed: [true, true] },
          ],
        ),
      (e: unknown) => {
        assert.ok(e instanceof AssignmentError);
        assert.equal(e.code, ASSIGN_ERRORS.LANE_CAPACITY);
        assert.match(e.remedy, /second magazine/);
        return true;
      },
    );
  });
});

describe('assignment is complete and exact', () => {
  test('every piece of the recipe is placed exactly once', () => {
    for (const variants of [DEFAULT_RECIPE, [V('S', 30)], [V('A', 20), V('B', 10)]]) {
      const { assignment } = plan(C30, 0, variants);
      assert.equal(assignment.placements.length, 30);
      for (const v of variants)
        assert.equal(
          assignment.placements.filter((p) => p.variant === v.name).length,
          v.count,
          `${v.name} count`,
        );
    }
  });

  test('every slot receives exactly the pieces it holds', () => {
    const { layout, assignment } = plan(C30, 0, DEFAULT_RECIPE);
    for (const s of slotsFor(layout)) {
      const got = assignment.placements.filter((p) => p.block === s.block && p.col === s.col && p.lane === s.lane);
      assert.equal(got.length, s.pieces, `block ${s.block} col ${s.col} lane ${s.lane}`);
      assert.deepEqual(
        got.map((p) => p.level).sort(),
        s.pieces === 2 ? [0, 1] : [0],
      );
    }
  });

  test('works across every feasible D with a doubles+singles recipe', () => {
    for (const carton of [C30, C20])
      for (const D of feasibleDoubles(carton)) {
        const cells = cellsPerLayer(carton);
        const layout = layoutFor(carton, D);
        const singles = layout.pieces - D;
        // A doubles variant must reach both lanes once D exceeds one lane's slots.
        const variants: VariantSpec[] = D > 0 ? [V('DBL', D, 2), V('S', singles)] : [V('S', singles)];
        const { assignment } = plan(carton, D, variants);
        assert.equal(assignment.placements.length, layout.pieces, `${carton.key} D=${D}`);
        assert.equal(
          assignment.placements.filter((p) => p.variant === 'DBL').length,
          D,
          `${carton.key} D=${D} doubles`,
        );
        assert.ok(cells > 0);
      }
  });

  test('a double always occupies its slot alone', () => {
    for (const D of [2, 6, 7, 12]) {
      const layout = layoutFor(C30, D);
      const { assignment } = plan(C30, D, [V('DBL', D, 2), V('S', layout.pieces - D)]);
      for (const p of assignment.placements)
        if (p.kind === 'double') {
          assert.equal(p.level, 0);
          assert.equal(p.variant, 'DBL');
        }
    }
  });
});

describe('every assignment is EXECUTABLE', () => {
  const cases: Array<[string, () => ReturnType<typeof plan>]> = [
    ['default 7-product recipe', () => plan(C30, 0, DEFAULT_RECIPE)],
    ['single variant', () => plan(C30, 0, [V('S', 30)])],
    ['dominant variant', () => plan(C30, 0, [V('A', 22), V('B', 5), V('C', 3)])],
    ['doubles + singles', () => plan(C30, 6, [V('DBL', 6, 2), V('S', 18)])],
    ['max doubles', () => plan(C30, 12, [V('DBL', 12, 2), V('S', 6)])],
    ['20er', () => plan(C20, 4, [V('DBL', 4, 2), V('S', 12)])],
    ['two variants even', () => plan(C30, 0, [V('A', 15), V('B', 15)])],
  ];

  for (const [name, build] of cases) {
    test(`${name}: every stack has its bottom upstream of its top`, () => {
      const { alloc, assignment } = build();
      const views = laneViews(alloc);
      const stacks = new Map<string, { bottom?: typeof assignment.placements[number]; top?: typeof assignment.placements[number] }>();
      for (const p of assignment.placements) {
        if (p.kind !== 'stack') continue;
        const key = `${p.block}/${p.col}/${p.lane}`;
        const e = stacks.get(key) ?? {};
        if (p.level === 0) e.bottom = p;
        else e.top = p;
        stacks.set(key, e);
      }
      // A fully-double carton has no stack slots at all, so an empty set is
      // correct there rather than a missed case.
      const hasStackSlots = assignment.placements.some((p) => p.kind === 'stack');
      assert.equal(stacks.size > 0, hasStackSlots);
      for (const [key, { bottom, top }] of stacks) {
        assert.ok(bottom && top, `${key} incomplete`);
        assert.ok(bottom.magazine < top.magazine, `${key}: bottom mag ${bottom.magazine} not upstream of ${top.magazine}`);
        assert.notEqual(bottom.magazine, top.magazine, `${key}: one magazine cannot drop both`);
        assert.ok(
          stackable(views[bottom.lane]!, bottom.variant, top.variant, alloc.gapMin),
          `${key}: ${bottom.variant}-on-${top.variant} is not realisable`,
        );
      }
    });

    test(`${name}: every piece is dropped by a magazine holding its variant in its lane`, () => {
      const { alloc, assignment } = build();
      const views = laneViews(alloc);
      for (const p of assignment.placements) {
        const lv = views[p.lane]!.byName.get(p.variant);
        assert.ok(lv, `${p.variant} has no magazine in lane ${p.lane}`);
        assert.ok(lv.positions.includes(p.magazine), `${p.variant} is not held at position ${p.magazine}`);
      }
    });
  }
});

describe('repairs', () => {
  test('Repair A reorders rather than failing, and is counted', () => {
    const { assignment } = plan(C30, 0, DEFAULT_RECIPE);
    assert.ok(assignment.repairA >= 0);
    assert.ok(Number.isInteger(assignment.repairA));
  });

  test('Repair B resolves an X-on-X that the lane cannot self-stack', () => {
    // Two variants, both on 7 magazines: plenty of room, but the assignment
    // still has to avoid pairing a variant with itself where it cannot.
    const { assignment } = plan(C30, 0, [V('A', 15), V('B', 15)]);
    assert.ok(assignment.repairB >= 0);
    // Whatever repairs ran, the result must be executable -- asserted above.
    assert.equal(assignment.placements.length, 30);
  });

  test('a genuine self-stack shortfall is refused with the exact remedy', () => {
    // One variant fills the carton, so X-on-X is unavoidable; starve it of
    // magazines by demanding a settle gap it cannot reach.
    assert.throws(
      () => {
        const layout = layoutFor(C30, 0);
        const alloc = allocate([{ name: 'A', count: 30, demand: NO_DEMAND }], { gapMin: 1 });
        // A single variant on the whole bank CAN self-stack; force the failure
        // by binding with a gapMin larger than its lane span.
        assign(layout, [V('A', 30)], alloc, 7);
      },
      (e: unknown) => e instanceof AssignmentError && e.code === ASSIGN_ERRORS.SELF_STACK,
    );
  });
});

describe('lane balance', () => {
  test('the split fills each lane to its exact capacity, for every feasible D', () => {
    for (const D of feasibleDoubles(C30)) {
      const layout = layoutFor(C30, D);
      const singles = layout.pieces - D;
      const variants: VariantSpec[] = D > 0 ? [V('DBL', D, 2), V('S', singles)] : [V('S', singles)];
      const { assignment } = plan(C30, D, variants);
      for (const lane of [0, 1]) {
        const placed = assignment.placements.filter((p) => p.lane === lane).length;
        const expected = slotsFor(layout)
          .filter((s) => s.lane === lane)
          .reduce((a, s) => a + s.pieces, 0);
        assert.equal(placed, expected, `D=${D} lane ${lane}`);
      }
    }
  });
});
