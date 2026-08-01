/* ============================================================
   Block decomposition, slot inventory and demand derivation.

   The block structure is where the "band order" lever lives: a remainder at
   layer L-1 forces layers L-1 and L to pair, moving the 1-high block off the
   top. These tests pin that behaviour, because getting it wrong produces a
   block with a double protruding out of its ceiling.
   ============================================================ */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { CARTONS, LANES, capacity, cellsPerLayer, layoutFor, feasibleDoubles } from '../src/model/geometry.ts';
import {
  blocksFor,
  slotsFor,
  laneInventory,
  deriveDemand,
  DemandError,
  type VariantSpec,
} from '../src/model/blocks.ts';
import { minRunLength, DEFAULT_GAP_MIN, bankSize } from '../src/model/magazines.ts';

const C30 = CARTONS['30er']!;
const C24 = CARTONS['24er']!;
const C20 = CARTONS['20er']!;
const ALL = [C30, C24, C20];

describe('block decomposition', () => {
  test('blocks tile the carton exactly, bottom-up, with no gap or overlap', () => {
    for (const c of ALL)
      for (const D of feasibleDoubles(c)) {
        const blocks = blocksFor(layoutFor(c, D));
        let expected = 1;
        for (const b of blocks) {
          assert.equal(b.firstLayer, expected, `${c.key} D=${D}`);
          expected += b.height;
        }
        assert.equal(expected - 1, c.layers, `${c.key} D=${D}: blocks must cover all layers`);
      }
  });

  test('a layer hosting doubles is always the FLOOR of a 2-high block', () => {
    // Otherwise its doubles protrude out of the block's ceiling.
    for (const c of ALL)
      for (const D of feasibleDoubles(c)) {
        const layout = layoutFor(c, D);
        const blocks = blocksFor(layout);
        for (let layer = 1; layer <= c.layers; layer++) {
          if ((layout.d[layer] ?? 0) === 0) continue;
          const host = blocks.find((b) => b.firstLayer === layer);
          assert.ok(host, `${c.key} D=${D}: layer ${layer} hosts doubles but is not a block floor`);
          assert.equal(host.height, 2, `${c.key} D=${D}: layer ${layer} must be a 2-high block floor`);
          assert.equal(host.doubles, layout.d[layer]);
        }
      }
  });

  test('DOC-CONTRACT: the 30er is [2,2,1] with no remainder and [2,1,2] with one', () => {
    // This IS the band-order lever: reaching layers 4-5 with a double moves
    // the 1-high block off the top.
    const heights = (D: number) => blocksFor(layoutFor(C30, D)).map((b) => b.height);
    assert.deepEqual(heights(0), [2, 2, 1]);
    assert.deepEqual(heights(6), [2, 2, 1]);
    assert.deepEqual(heights(12), [2, 2, 1]);
    assert.deepEqual(heights(1), [2, 1, 2]);
    assert.deepEqual(heights(7), [2, 1, 2]);
    assert.deepEqual(heights(11), [2, 1, 2]);
  });

  test('a remainder puts the top two layers in one block', () => {
    for (const c of ALL)
      for (const D of feasibleDoubles(c)) {
        const layout = layoutFor(c, D);
        if (layout.r === 0) continue;
        const top = blocksFor(layout).at(-1)!;
        assert.equal(top.height, 2, `${c.key} D=${D}`);
        assert.equal(top.firstLayer, c.layers - 1);
        assert.equal(top.doubles, layout.r);
      }
  });

  test('block count is constant per carton -- sections per carton do not vary with D', () => {
    for (const c of ALL) {
      const counts = new Set(feasibleDoubles(c).map((D) => blocksFor(layoutFor(c, D)).length));
      assert.equal(counts.size, 1, `${c.key}: block count varies with D`);
      assert.equal([...counts][0], Math.ceil(c.layers / 2));
    }
  });
});

describe('slots', () => {
  test('slot pieces sum to the layout piece count, for every feasible D', () => {
    for (const c of ALL)
      for (const D of feasibleDoubles(c)) {
        const layout = layoutFor(c, D);
        const total = slotsFor(layout).reduce((a, s) => a + s.pieces, 0);
        assert.equal(total, layout.pieces, `${c.key} D=${D}`);
      }
  });

  test('double slots equal the double count, and each takes one piece', () => {
    for (const c of ALL)
      for (const D of feasibleDoubles(c)) {
        const slots = slotsFor(layoutFor(c, D));
        const doubles = slots.filter((s) => s.kind === 'double');
        assert.equal(doubles.length, D, `${c.key} D=${D}`);
        for (const s of doubles) assert.equal(s.pieces, 1);
      }
  });

  test('slot-units always fill the carton completely', () => {
    for (const c of ALL)
      for (const D of feasibleDoubles(c)) {
        const slots = slotsFor(layoutFor(c, D));
        const units = slots.reduce((a, s) => a + (s.kind === 'double' ? 2 : s.kind === 'stack' ? 2 : 1), 0);
        assert.equal(units, capacity(c), `${c.key} D=${D}`);
      }
  });

  test('doubles are spread across a block rather than clustered on one lane', () => {
    // A block with 2 doubles out of 6 slots should put one in each lane.
    const layout = layoutFor(C30, 2);
    const top = blocksFor(layout).length - 1;
    const inTop = slotsFor(layout).filter((s) => s.block === top && s.kind === 'double');
    assert.equal(inTop.length, 2);
    assert.equal(new Set(inTop.map((s) => s.lane)).size, 2, 'both doubles landed in one lane');
  });

  test('lane inventories are balanced to within one slot', () => {
    for (const c of ALL)
      for (const D of feasibleDoubles(c)) {
        const layout = layoutFor(c, D);
        const [a, b] = [laneInventory(layout, 0), laneInventory(layout, 1)];
        assert.ok(Math.abs(a.doubleSlots - b.doubleSlots) <= 1, `${c.key} D=${D} doubles`);
        assert.ok(Math.abs(a.singleCapacity - b.singleCapacity) <= 2, `${c.key} D=${D} singles`);
      }
  });

  test('lane single capacities sum to the single-high piece count', () => {
    for (const c of ALL)
      for (const D of feasibleDoubles(c)) {
        const layout = layoutFor(c, D);
        const singles = layout.pieces - D;
        const total = [0, 1].reduce((a, lane) => a + laneInventory(layout, lane).singleCapacity, 0);
        assert.equal(total, singles, `${c.key} D=${D}`);
      }
  });
});

describe('demand derivation', () => {
  const V = (name: string, count: number, height: 1 | 2 = 1): VariantSpec => ({ name, count, height });

  test('the default all-singles 30er recipe forces nothing exotic', () => {
    const layout = layoutFor(C30, 0);
    const demand = deriveDemand(layout, [V('A', 8), V('B', 6), V('C', 5), V('D', 4), V('E', 3), V('F', 2), V('G', 2)]);
    assert.equal(demand.length, 7);
    // No variant is large enough to be forced into both lanes on its own.
    for (const d of demand) assert.equal(d.needsSelfStackBoth, false, `${d.name}`);
  });

  test('a dominant variant is forced to both lanes, with a stated reason', () => {
    const layout = layoutFor(C30, 0);
    const demand = deriveDemand(layout, [V('A', 24), V('B', 6)]);
    const a = demand.find((d) => d.name === 'A')!;
    assert.equal(a.needsBothLanes, true);
    assert.equal(a.needsSelfStack, true);
    assert.ok(a.reasons.length >= 2, 'must explain what forced each capability');
    assert.match(a.reasons.join(' '), /both lanes/);
  });

  test('DOC-CONTRACT: forced capabilities raise the magazine floor', () => {
    // The link between demand derivation and the allocator: a variant that
    // must self-stack costs 3 magazines, not 1.
    const layout = layoutFor(C30, 0);
    const [a] = deriveDemand(layout, [V('A', 24), V('B', 6)]);
    assert.equal(minRunLength(a!, DEFAULT_GAP_MIN) >= 3, true);
  });

  test('a double-high variant never needs self-stacking -- a double owns its slot', () => {
    const layout = layoutFor(C30, 6);
    const demand = deriveDemand(layout, [V('A', 6, 2), V('B', 18)]);
    const a = demand.find((d) => d.name === 'A')!;
    assert.equal(a.needsSelfStack, false);
    assert.equal(a.needsSelfStackBoth, false);
  });

  test('a full double layer must reach both lanes', () => {
    // 6 doubles fill a whole 2x3 layer, so they cannot sit in one lane.
    const layout = layoutFor(C30, 6);
    const demand = deriveDemand(layout, [V('A', 6, 2), V('B', 18)]);
    assert.equal(demand.find((d) => d.name === 'A')!.needsBothLanes, true);
  });

  test('demand is derivable for every feasible D without throwing', () => {
    for (const c of ALL)
      for (const D of feasibleDoubles(c)) {
        const layout = layoutFor(c, D);
        const singles = layout.pieces - D;
        const variants: VariantSpec[] = D > 0 ? [V('DBL', D, 2), V('S', singles)] : [V('S', singles)];
        assert.doesNotThrow(() => deriveDemand(layout, variants), `${c.key} D=${D}`);
      }
  });

  test('total demand stays within the magazine bank for realistic recipes', () => {
    const layout = layoutFor(C30, 0);
    const demand = deriveDemand(layout, [V('A', 8), V('B', 6), V('C', 5), V('D', 4), V('E', 3), V('F', 2), V('G', 2)]);
    const floor = demand.reduce((a, d) => a + minRunLength(d, DEFAULT_GAP_MIN), 0);
    assert.ok(floor <= bankSize(), `demand floor ${floor} exceeds the ${bankSize()}-magazine bank`);
  });
});

describe('recipe validation is a volume check', () => {
  const V = (name: string, count: number, height: 1 | 2 = 1): VariantSpec => ({ name, count, height });

  test('a recipe whose piece count is 30 but whose VOLUME is wrong is refused', () => {
    // 30 pieces of which 5 are double-high fills 35 slot-units, not 30.
    const layout = layoutFor(C30, 5);
    assert.throws(() => deriveDemand(layout, [V('A', 5, 2), V('B', 25)]), DemandError);
  });

  test('the correct volume for D=5 is accepted', () => {
    const layout = layoutFor(C30, 5);
    // 5 doubles (10 units) + 20 singles (20 units) = 30
    assert.doesNotThrow(() => deriveDemand(layout, [V('A', 5, 2), V('B', 20)]));
  });

  test('a recipe declaring a different double count than the layout is refused', () => {
    const layout = layoutFor(C30, 6);
    assert.throws(() => deriveDemand(layout, [V('A', 3, 2), V('B', 21)]), DemandError);
  });

  test('the error names volume as the rule, so the operator knows what to fix', () => {
    const layout = layoutFor(C30, 0);
    assert.throws(
      () => deriveDemand(layout, [V('A', 29)]),
      (e: unknown) => e instanceof DemandError && /VOLUME/.test(e.message),
    );
  });
});

describe('lanes', () => {
  test('there are exactly two, and every slot is on one of them', () => {
    assert.equal(LANES, 2);
    for (const c of ALL)
      for (const D of feasibleDoubles(c))
        for (const s of slotsFor(layoutFor(c, D))) assert.ok(s.lane === 0 || s.lane === 1);
  });

  test('each block contributes cols x lanes slots', () => {
    for (const c of ALL)
      for (const D of feasibleDoubles(c)) {
        const layout = layoutFor(c, D);
        const slots = slotsFor(layout);
        for (let b = 0; b < blocksFor(layout).length; b++)
          assert.equal(slots.filter((s) => s.block === b).length, cellsPerLayer(c), `${c.key} D=${D} block ${b}`);
      }
  });
});
