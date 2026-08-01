/* ============================================================
   Magazine binding — Lemmas 1 and 2.

   The point of these tests is that executability is a STRUCTURAL property.
   Several assert the lemmas over every allocation reachable from a swept
   range of recipes, rather than over a chosen example, because the claim
   being made is "this can never happen", not "this did not happen here".
   ============================================================ */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  allocate,
  NO_DEMAND,
  type VariantRequest,
  type DemandProfile,
  type Allocation,
} from '../src/model/magazines.ts';
import {
  laneViews,
  laneOrderIsTotal,
  stackable,
  stackablePairs,
  bindStack,
  bindSingle,
  orderStack,
  BindingError,
  BIND_ERRORS,
} from '../src/model/binding.ts';

const req = (name: string, count: number, demand: DemandProfile = NO_DEMAND): VariantRequest => ({ name, count, demand });
const both: DemandProfile = { ...NO_DEMAND, needsBothLanes: true };
const selfStack: DemandProfile = { ...NO_DEMAND, needsSelfStack: true };
const selfStackBoth: DemandProfile = { ...NO_DEMAND, needsSelfStack: true, needsSelfStackBoth: true };

const DEFAULT = [req('A', 8), req('B', 6), req('C', 5), req('D', 4), req('E', 3), req('F', 2), req('G', 2)];

/** A spread of allocations to assert structural claims against. */
function sweepAllocations(): Allocation[] {
  const out: Allocation[] = [allocate(DEFAULT)];
  for (let dominant = 2; dominant <= 24; dominant += 2)
    out.push(allocate([req('A', dominant, both), req('B', 6), req('C', 4), req('D', 2)]));
  out.push(allocate([req('A', 20, selfStackBoth), req('B', 6, both), req('C', 4)]));
  out.push(allocate([req('A', 10, selfStack), req('B', 10, selfStack), req('C', 10)]));
  for (const gapMin of [1, 2]) out.push(allocate([req('A', 12, selfStack), req('B', 9, both), req('C', 9)], { gapMin }));
  return out;
}

describe('Lemma 1 — lane total order', () => {
  test('within a lane, variant position sets are disjoint and totally ordered', () => {
    for (const alloc of sweepAllocations())
      for (const view of laneViews(alloc)) assert.ok(laneOrderIsTotal(view), `lane ${view.lane} order is not total`);
  });

  test('rank is contiguous from 0 and follows position order', () => {
    for (const alloc of sweepAllocations())
      for (const view of laneViews(alloc)) {
        view.variants.forEach((v, i) => assert.equal(v.rank, i));
        for (let i = 1; i < view.variants.length; i++)
          assert.ok(view.variants[i]!.positions[0]! > view.variants[i - 1]!.positions[0]!);
      }
  });

  test('a variant appears in a lane exactly when it has a magazine there', () => {
    for (const alloc of sweepAllocations()) {
      const views = laneViews(alloc);
      for (const v of alloc.variants)
        for (const lane of [0, 1]) {
          const present = views[lane]!.byName.has(v.name);
          assert.equal(present, v.laneCounts[lane]! > 0, `${v.name} lane ${lane}`);
          if (present) assert.equal(views[lane]!.byName.get(v.name)!.positions.length, v.laneCounts[lane]);
        }
    }
  });

  test('positions are ascending and within the bank', () => {
    for (const alloc of sweepAllocations())
      for (const view of laneViews(alloc))
        for (const v of view.variants) {
          const ps = v.positions;
          for (let i = 1; i < ps.length; i++) assert.ok(ps[i]! > ps[i - 1]!);
          for (const p of ps) assert.ok(p >= 1 && p <= alloc.pairs);
        }
  });
});

describe('Lemma 2 — pairwise stackability', () => {
  test('a stackable pair always binds, and binds legally', () => {
    for (const alloc of sweepAllocations())
      for (const view of laneViews(alloc))
        for (const [u, w] of stackablePairs(view, alloc.gapMin)) {
          const b = bindStack(view, u, w, alloc.gapMin);
          assert.ok(b.bottomPosition < b.topPosition, `${u}->${w}: bottom must be upstream of top`);
          assert.ok(b.settle >= alloc.gapMin, `${u}->${w}: settle ${b.settle} < gapMin ${alloc.gapMin}`);
        }
  });

  test('an unstackable pair always throws — never silently binds', () => {
    for (const alloc of sweepAllocations())
      for (const view of laneViews(alloc)) {
        const names = view.variants.map((v) => v.name);
        for (const u of names)
          for (const w of names)
            if (!stackable(view, u, w, alloc.gapMin))
              assert.throws(() => bindStack(view, u, w, alloc.gapMin), BindingError, `${u}->${w} should not bind`);
      }
  });

  test('cross-variant stacking is exactly rank order', () => {
    for (const alloc of sweepAllocations())
      for (const view of laneViews(alloc))
        for (const u of view.variants)
          for (const w of view.variants)
            if (u.name !== w.name)
              assert.equal(stackable(view, u.name, w.name, alloc.gapMin), u.rank < w.rank, `${u.name}->${w.name}`);
  });

  test('X-on-X needs gapMin+1 magazines in that lane — and that is sufficient', () => {
    for (const alloc of sweepAllocations())
      for (const view of laneViews(alloc))
        for (const v of view.variants) {
          const expected = v.positions.length >= alloc.gapMin + 1;
          assert.equal(stackable(view, v.name, v.name, alloc.gapMin), expected, `${v.name} lane ${view.lane}`);
          if (expected) assert.doesNotThrow(() => bindStack(view, v.name, v.name, alloc.gapMin));
        }
  });

  test('the corollaries: the last-ranked cannot be a bottom, the first cannot be a top', () => {
    for (const alloc of sweepAllocations())
      for (const view of laneViews(alloc)) {
        if (view.variants.length < 2) continue;
        const first = view.variants[0]!;
        const last = view.variants[view.variants.length - 1]!;
        for (const other of view.variants) {
          if (other.name !== last.name) assert.equal(stackable(view, last.name, other.name, alloc.gapMin), false);
          if (other.name !== first.name) assert.equal(stackable(view, other.name, first.name, alloc.gapMin), false);
        }
      }
  });

  test('a run of two can never self-stack, in either lane', () => {
    // The same trap as in the allocator, now at the binding layer.
    const alloc = allocate([req('A', 5, both), req('B', 5, both), req('C', 5, both), req('D', 5, both), req('E', 5, both), req('F', 5, both), req('G', 5, both)]);
    for (const v of alloc.variants) assert.equal(v.magazines, 2);
    for (const view of laneViews(alloc))
      for (const v of view.variants)
        assert.equal(stackable(view, v.name, v.name, alloc.gapMin), false, `${v.name} lane ${view.lane}`);
  });
});

describe('Repair A — free reordering within a slot', () => {
  test('a pair of distinct variants present in a lane is always orderable', () => {
    for (const alloc of sweepAllocations())
      for (const view of laneViews(alloc))
        for (const u of view.variants)
          for (const w of view.variants) {
            if (u.name === w.name) continue;
            const ordered = orderStack(view, u.name, w.name, alloc.gapMin);
            assert.ok(ordered, `${u.name}/${w.name} should be orderable one way round`);
            assert.ok(stackable(view, ordered.bottom, ordered.top, alloc.gapMin));
          }
  });

  test('ordering is symmetric in its arguments', () => {
    for (const alloc of sweepAllocations())
      for (const view of laneViews(alloc))
        for (const u of view.variants)
          for (const w of view.variants) {
            if (u.name === w.name) continue;
            assert.deepEqual(orderStack(view, u.name, w.name, alloc.gapMin), orderStack(view, w.name, u.name, alloc.gapMin));
          }
  });

  test('X-on-X is the only case Repair A cannot fix', () => {
    const alloc = allocate([req('A', 5, both), req('B', 5, both), req('C', 5, both), req('D', 5, both), req('E', 5, both), req('F', 5, both), req('G', 5, both)]);
    for (const view of laneViews(alloc))
      for (const v of view.variants) assert.equal(orderStack(view, v.name, v.name, alloc.gapMin), null);
  });
});

describe('binding errors name what must change', () => {
  test('a variant absent from a lane', () => {
    const alloc = allocate([req('A', 20), req('B', 5), req('C', 3), req('D', 2)]);
    const views = laneViews(alloc);
    const missing = alloc.variants.find((v) => v.laneCounts[0] === 0 || v.laneCounts[1] === 0);
    assert.ok(missing, 'sweep should include a lane-locked variant');
    const emptyLane = missing.laneCounts[0] === 0 ? 0 : 1;
    assert.throws(
      () => bindSingle(views[emptyLane]!, missing.name),
      (e: unknown) => {
        assert.ok(e instanceof BindingError);
        assert.equal(e.code, BIND_ERRORS.ABSENT);
        assert.match(e.remedy, /magazines/);
        return true;
      },
    );
  });

  test('a rank-order violation suggests the swap before the reallocation', () => {
    const alloc = allocate(DEFAULT);
    const view = laneViews(alloc)[0]!;
    assert.ok(view.variants.length >= 2);
    const first = view.variants[0]!;
    const second = view.variants[1]!;
    assert.throws(
      () => bindStack(view, second.name, first.name, alloc.gapMin),
      (e: unknown) => {
        assert.ok(e instanceof BindingError);
        assert.equal(e.code, BIND_ERRORS.RANK_ORDER);
        assert.match(e.remedy, /Swap/);
        return true;
      },
    );
  });

  test('a self-stack shortfall states the deficit exactly', () => {
    const alloc = allocate([req('A', 5, both), req('B', 5, both), req('C', 5, both), req('D', 5, both), req('E', 5, both), req('F', 5, both), req('G', 5, both)]);
    const view = laneViews(alloc)[0]!;
    const v = view.variants[0]!;
    assert.throws(
      () => bindStack(view, v.name, v.name, alloc.gapMin),
      (e: unknown) => {
        assert.ok(e instanceof BindingError);
        assert.equal(e.code, BIND_ERRORS.SELF_STACK);
        assert.match(e.message, /needs 2 magazines there but has 1/);
        return true;
      },
    );
  });
});

describe('settle window', () => {
  test('the witness binding maximises the settling window', () => {
    for (const alloc of sweepAllocations())
      for (const view of laneViews(alloc))
        for (const [u, w] of stackablePairs(view, alloc.gapMin)) {
          const b = bindStack(view, u, w, alloc.gapMin);
          const uv = view.byName.get(u)!;
          const wv = view.byName.get(w)!;
          const widest = wv.positions[wv.positions.length - 1]! - uv.positions[0]!;
          assert.equal(b.settle, widest, `${u}->${w}`);
        }
  });

  test('raising gapMin shrinks the set of stackable pairs, never grows it', () => {
    const alloc = allocate([req('A', 12, selfStack), req('B', 9, both), req('C', 9)]);
    for (const view of laneViews(alloc)) {
      const at1 = new Set(stackablePairs(view, 1).map((p) => p.join('>')));
      const at2 = new Set(stackablePairs(view, 2).map((p) => p.join('>')));
      for (const pair of at2) assert.ok(at1.has(pair), `${pair} stackable at gapMin=2 but not at 1`);
    }
  });
});
