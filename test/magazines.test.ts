/* ============================================================
   Magazine bank tests.

   The capability closed form is the load-bearing result here: it is what
   makes "the sequencer cannot plan something unexecutable" a structural
   property rather than a check performed after the fact.
   ============================================================ */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_PAIRS,
  bankSize,
  walkSlots,
  laneCountsOf,
  capabilitiesOf,
  minRunLength,
  allocate,
  apportion,
  AllocationError,
  ALLOC_ERRORS,
  NO_DEMAND,
  type DemandProfile,
  type VariantRequest,
} from '../src/model/magazines.ts';

const both: DemandProfile = { ...NO_DEMAND, needsBothLanes: true };
const selfStack: DemandProfile = { ...NO_DEMAND, needsSelfStack: true };
const selfStackBoth: DemandProfile = { ...NO_DEMAND, needsSelfStack: true, needsSelfStackBoth: true };

describe('the refill walk', () => {
  test('DOC-CONTRACT: 7 pairs = 14 magazines, order A1 B1 A2 B2 ... A7 B7', () => {
    const w = walkSlots();
    assert.equal(bankSize(), 14);
    assert.equal(w.length, 14);
    const label = (i: number) => `${w[i]!.lane === 0 ? 'A' : 'B'}${w[i]!.position}`;
    assert.deepEqual(
      w.map((_, i) => label(i)),
      ['A1', 'B1', 'A2', 'B2', 'A3', 'B3', 'A4', 'B4', 'A5', 'B5', 'A6', 'B6', 'A7', 'B7'],
    );
  });

  test('walk index decomposes as k = 2*(p-1) + lane', () => {
    for (const s of walkSlots()) {
      assert.equal(s.walkIndex, 2 * (s.position - 1) + s.lane);
      assert.equal(s.lane, s.walkIndex % 2);
      assert.equal(s.position, Math.floor(s.walkIndex / 2) + 1);
    }
  });

  test('consecutive walk slots always alternate lanes', () => {
    const w = walkSlots();
    for (let i = 1; i < w.length; i++) assert.notEqual(w[i]!.lane, w[i - 1]!.lane);
  });
});

describe('capability closed form', () => {
  test('a run splits ceil/floor between lanes, depending only on start parity', () => {
    for (let start = 0; start < 14; start++)
      for (let m = 0; m <= 14 - start; m++) {
        const [n0, n1] = laneCountsOf(start, m);
        assert.equal(n0 + n1, m, `start=${start} m=${m}`);
        assert.equal(Math.max(n0, n1), Math.ceil(m / 2));
        assert.equal(Math.min(n0, n1), Math.floor(m / 2));
      }
  });

  test('DOC-CONTRACT: bothLanes <=> m>=2, selfStack <=> m>=3, selfStackBoth <=> m>=4 (gapMin=1)', () => {
    // Independent of where the run starts -- assert over every placement.
    for (let m = 1; m <= 6; m++)
      for (let start = 0; start + m <= 14; start++) {
        const c = capabilitiesOf(start, m, 1);
        assert.equal(c.bothLanes, m >= 2, `m=${m} start=${start} bothLanes`);
        assert.equal(c.selfStack[0] || c.selfStack[1], m >= 3, `m=${m} start=${start} selfStack`);
        assert.equal(c.selfStackBoth, m >= 4, `m=${m} start=${start} selfStackBoth`);
      }
  });

  test('a run of 2 covers both lanes but can NEVER self-stack', () => {
    // The trap: two magazines look like enough to stack a variant on itself.
    // Adjacent walk slots are always one per lane, so they are not.
    for (let start = 0; start + 2 <= 14; start++) {
      const c = capabilitiesOf(start, 2, 1);
      assert.equal(c.bothLanes, true);
      assert.deepEqual(c.selfStack, [false, false], `start=${start}`);
    }
  });

  test('m=3 self-stacks in exactly one lane -- the one its start parity favours', () => {
    assert.deepEqual(capabilitiesOf(0, 3, 1).selfStack, [true, false]);
    assert.deepEqual(capabilitiesOf(1, 3, 1).selfStack, [false, true]);
  });

  test('raising gapMin makes stacking strictly more expensive', () => {
    assert.equal(minRunLength(selfStack, 1), 3);
    assert.equal(minRunLength(selfStack, 2), 5);
    assert.equal(minRunLength(selfStackBoth, 1), 4);
    assert.equal(minRunLength(selfStackBoth, 2), 6);
  });

  test('minRunLength agrees with capabilitiesOf at every placement', () => {
    for (const gapMin of [1, 2, 3])
      for (const profile of [NO_DEMAND, both, selfStack, selfStackBoth]) {
        const m = minRunLength(profile, gapMin);
        for (let start = 0; start + m <= 14; start++) {
          const c = capabilitiesOf(start, m, gapMin);
          if (profile.needsBothLanes) assert.ok(c.bothLanes);
          if (profile.needsSelfStack) assert.ok(c.selfStack[0] || c.selfStack[1]);
          if (profile.needsSelfStackBoth) assert.ok(c.selfStackBoth);
        }
        // and m-1 is genuinely not enough
        if (m > 1) {
          const c = capabilitiesOf(0, m - 1, gapMin);
          const satisfied =
            (!profile.needsBothLanes || c.bothLanes) &&
            (!profile.needsSelfStack || c.selfStack[0] || c.selfStack[1]) &&
            (!profile.needsSelfStackBoth || c.selfStackBoth);
          assert.equal(satisfied, false, `m=${m - 1} should not satisfy ${JSON.stringify(profile)}`);
        }
      }
  });
});

describe('apportionment', () => {
  test('seats are fully distributed and floors always respected', () => {
    const counts = [8, 6, 5, 4, 3, 2, 2];
    const floors = [1, 1, 1, 1, 1, 1, 1];
    const out = apportion(counts, 14, floors);
    assert.equal(
      out.reduce((a, b) => a + b, 0),
      14,
    );
    out.forEach((m, i) => assert.ok(m >= floors[i]!));
  });

  test('DOC-CONTRACT: the default recipe apportions 4,3,2,2,1,1,1', () => {
    const out = apportion([8, 6, 5, 4, 3, 2, 2], 14, [1, 1, 1, 1, 1, 1, 1]);
    assert.deepEqual(out, [4, 3, 2, 2, 1, 1, 1]);
  });

  test('a dominant variant gets proportionally more magazines', () => {
    const out = apportion([15, 5, 5, 5], 14, [1, 1, 1, 1]);
    assert.equal(out[0]! > out[1]!, true);
    assert.equal(
      out.reduce((a, b) => a + b, 0),
      14,
    );
  });

  test('floors override proportionality when they conflict', () => {
    // B is tiny by share but needs 4 magazines to self-stack in both lanes.
    const out = apportion([26, 4], 14, [1, 4]);
    assert.ok(out[1]! >= 4, 'floor must win');
    assert.equal(
      out.reduce((a, b) => a + b, 0),
      14,
    );
  });
});

describe('allocation', () => {
  const req = (name: string, count: number, demand: DemandProfile = NO_DEMAND): VariantRequest => ({ name, count, demand });
  const DEFAULT = [
    req('A', 8),
    req('B', 6),
    req('C', 5),
    req('D', 4),
    req('E', 3),
    req('F', 2),
    req('G', 2),
  ];

  test('every magazine is assigned and each variant occupies a CONTIGUOUS run', () => {
    const a = allocate(DEFAULT);
    assert.equal(a.slots.length, 14);
    assert.ok(a.slots.every((s) => s !== ''), 'no magazine left unassigned');
    for (const v of a.variants) {
      const idx = a.slots.flatMap((s, i) => (s === v.name ? [i] : []));
      assert.equal(idx.length, v.magazines, `${v.name} slot count`);
      assert.equal(idx[idx.length - 1]! - idx[0]!, idx.length - 1, `${v.name} run is not contiguous`);
      assert.equal(idx[0], v.runStart);
    }
  });

  test('adjacency is structural -- no allocation can produce a split run', () => {
    // Sweep a range of recipes rather than trusting one case.
    for (let dominant = 2; dominant <= 20; dominant++) {
      const a = allocate([req('A', dominant), req('B', 5), req('C', 3), req('D', 2)]);
      for (const v of a.variants) {
        const idx = a.slots.flatMap((s, i) => (s === v.name ? [i] : []));
        assert.equal(idx[idx.length - 1]! - idx[0]!, idx.length - 1, `A=${dominant}, ${v.name} split`);
      }
    }
  });

  test('reported lane counts and capabilities match the actual run placement', () => {
    const a = allocate(DEFAULT);
    for (const v of a.variants) {
      assert.deepEqual(v.laneCounts, laneCountsOf(v.runStart, v.magazines), v.name);
      assert.deepEqual(v.capabilities, capabilitiesOf(v.runStart, v.magazines, a.gapMin), v.name);
    }
  });

  test('demand-profile minimums are always met', () => {
    const a = allocate([req('A', 20, selfStackBoth), req('B', 6, both), req('C', 4)]);
    for (const v of a.variants) assert.ok(v.magazines >= v.minRequired, `${v.name}: ${v.magazines} < ${v.minRequired}`);
    const A = a.variants.find((v) => v.name === 'A')!;
    assert.ok(A.capabilities.selfStackBoth, 'A must be able to self-stack in both lanes');
    const B = a.variants.find((v) => v.name === 'B')!;
    assert.ok(B.capabilities.bothLanes);
  });

  test('DOC-CONTRACT: proportional allocation alone leaves the tail unable to stack', () => {
    // The reason a capability-blind allocator is not enough: on the default
    // recipe E, F and G land on one magazine each and can do neither.
    const a = allocate(DEFAULT);
    const tail = ['E', 'F', 'G'].map((n) => a.variants.find((v) => v.name === n)!);
    for (const v of tail) {
      assert.equal(v.magazines, 1, `${v.name} should get 1 magazine on a pure share split`);
      assert.equal(v.capabilities.bothLanes, false);
      assert.equal(v.capabilities.selfStack[0] || v.capabilities.selfStack[1], false);
    }
  });

  test('declaring the demand fixes it -- the same recipe becomes executable', () => {
    const a = allocate([
      req('A', 8, both),
      req('B', 6, both),
      req('C', 5, both),
      req('D', 4, both),
      req('E', 3, both),
      req('F', 2, both),
      req('G', 2, both),
    ]);
    for (const v of a.variants) assert.ok(v.capabilities.bothLanes, `${v.name} cannot reach both lanes`);
    assert.equal(a.variants.reduce((n, v) => n + v.magazines, 0), 14);
  });

  test('peak refill load is reported and is finite', () => {
    const a = allocate(DEFAULT);
    assert.ok(Number.isFinite(a.peakLoad));
    assert.equal(a.peakLoad, Math.max(...a.variants.map((v) => v.load)));
  });
});

describe('allocation rejects rather than emitting an unexecutable plan', () => {
  const req = (name: string, count: number, demand: DemandProfile = NO_DEMAND): VariantRequest => ({ name, count, demand });

  test('more variants than magazines', () => {
    const many = Array.from({ length: 15 }, (_, i) => req(`V${i}`, 2));
    assert.throws(
      () => allocate(many),
      (e: unknown) => e instanceof AllocationError && e.code === ALLOC_ERRORS.TOO_MANY_VARIANTS,
    );
  });

  test('demand minimums exceeding the bank, with a named remedy', () => {
    // Five variants each needing to self-stack in both lanes = 20 > 14.
    const heavy = Array.from({ length: 5 }, (_, i) => req(`V${i}`, 6, selfStackBoth));
    assert.throws(
      () => allocate(heavy),
      (e: unknown) => {
        assert.ok(e instanceof AllocationError);
        assert.equal(e.code, ALLOC_ERRORS.DEMAND_EXCEEDS_BANK);
        assert.match(e.message, /20/);
        assert.ok(e.remedy.length > 0, 'must name what to change');
        return true;
      },
    );
  });

  test('a capability no run length can provide', () => {
    assert.throws(
      () => allocate([req('A', 30, selfStackBoth)], { gapMin: 20 }),
      (e: unknown) => e instanceof AllocationError && e.code === ALLOC_ERRORS.UNSATISFIABLE_DEMAND,
    );
  });

  test('an empty or zero-count recipe', () => {
    assert.throws(() => allocate([]), AllocationError);
    assert.throws(() => allocate([req('A', 0), req('B', 0)]), AllocationError);
  });

  test('a raised gapMin can turn a feasible recipe infeasible -- and says so', () => {
    const rs = [req('A', 10, selfStack), req('B', 10, selfStack), req('C', 10, selfStack)];
    assert.doesNotThrow(() => allocate(rs, { gapMin: 1 })); // 3+3+3 = 9 <= 14
    assert.throws(
      () => allocate(rs, { gapMin: 3 }), // 7+7+7 = 21 > 14
      (e: unknown) => e instanceof AllocationError && e.code === ALLOC_ERRORS.DEMAND_EXCEEDS_BANK,
    );
  });
});

describe('bank sizing', () => {
  test('the bank scales with pairs and stays fully partitioned', () => {
    for (const pairs of [4, 7, 10]) {
      const a = allocate([{ name: 'A', count: 5, demand: NO_DEMAND }, { name: 'B', count: 3, demand: NO_DEMAND }], { pairs });
      assert.equal(a.slots.length, bankSize(pairs));
      assert.equal(a.variants.reduce((n, v) => n + v.magazines, 0), bankSize(pairs));
    }
  });

  test('DEFAULT_PAIRS is the 7 the cell is being built with', () => {
    assert.equal(DEFAULT_PAIRS, 7);
  });
});
