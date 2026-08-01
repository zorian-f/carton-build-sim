/* ============================================================
   Geometry tests.

   These encode the facts established during the design of the corrected
   model. They are the executable half of the design document: several
   assert exact numbers that are also quoted in Notion, so a model change
   that invalidates the documentation fails here first. Those cases are
   tagged DOC-CONTRACT and name the section they back.
   ============================================================ */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  CARTONS,
  LANES,
  FILL_ORDERS,
  type FillOrder,
  type CartonType,
  cellsPerLayer,
  capacity,
  maxDoublesGeometric,
  layoutFor,
  holeCells,
  familyOf,
  familiesOf,
  feasibleDoubles,
  fillOrderCells,
  sectionsPerCarton,
  GeometryError,
} from '../src/model/geometry.ts';

const C30 = CARTONS['30er']!;
const C24 = CARTONS['24er']!;
const C20 = CARTONS['20er']!;
const ALL: CartonType[] = [C30, C24, C20];

describe('carton dimensions', () => {
  test('capacity is layers x lanes x cols', () => {
    assert.equal(capacity(C30), 30);
    assert.equal(capacity(C24), 24);
    assert.equal(capacity(C20), 20);
  });

  test('DOC-CONTRACT: geometric Dmax per carton (design page, section 2A.2)', () => {
    assert.equal(maxDoublesGeometric(C30), 12);
    assert.equal(maxDoublesGeometric(C24), 12);
    assert.equal(maxDoublesGeometric(C20), 8);
  });

  test('the 24er is single-only by contract, though its geometry allows 12', () => {
    assert.equal(C24.maxDoublesAllowed, 0);
    assert.equal(maxDoublesGeometric(C24), 12);
  });

  test('sections per carton is takt-neutral in D', () => {
    assert.equal(sectionsPerCarton(C30), 9);
    assert.equal(sectionsPerCarton(C24), 6);
    assert.equal(sectionsPerCarton(C20), 6);
  });
});

describe('the pieces identity', () => {
  test('DOC-CONTRACT: pieces = capacity - doubles, for every feasible D on every carton', () => {
    for (const c of ALL)
      for (const d of feasibleDoubles(c)) {
        const l = layoutFor(c, d);
        assert.equal(l.pieces, capacity(c) - d, `${c.key} D=${d}`);
      }
  });

  test('slot-units always fill the carton completely', () => {
    for (const c of ALL)
      for (const d of feasibleDoubles(c)) {
        const l = layoutFor(c, d);
        // each double covers 2 layer-heights, each single covers 1
        const singles = l.pieces - d;
        assert.equal(d * 2 + singles, capacity(c), `${c.key} D=${d}`);
      }
  });
});

describe('the forced d-vector', () => {
  test('d is the k/r decomposition: full double-layers bottom-up, remainder at layer L-1', () => {
    for (const c of ALL) {
      const cells = cellsPerLayer(c);
      for (const D of feasibleDoubles(c)) {
        const l = layoutFor(c, D);
        assert.equal(l.k, Math.floor(D / cells), `${c.key} D=${D} k`);
        assert.equal(l.r, D % cells, `${c.key} D=${D} r`);
        assert.ok(l.r < cells, 'a full remainder must promote to a double-layer');
        assert.equal(
          l.d.reduce((a, b) => a + b, 0),
          D,
          `${c.key} D=${D}: d must sum to D`,
        );
      }
    }
  });

  test('nothing protrudes above the carton top, and the floor is flat', () => {
    for (const c of ALL)
      for (const D of feasibleDoubles(c)) {
        const l = layoutFor(c, D);
        assert.equal(l.d[0], 0, 'carton floor');
        assert.equal(l.d[c.layers], 0, 'carton top');
      }
  });

  test('doubles are never based in two consecutive layers (corner-first lemma)', () => {
    // Strictly stronger than the count condition d[i] <= pick(i); it is what
    // rules out a double sitting on the protrusion of the one below it.
    for (const c of ALL)
      for (const D of feasibleDoubles(c)) {
        const l = layoutFor(c, D);
        for (let i = 1; i <= c.layers; i++)
          if ((l.d[i] ?? 0) > 0) assert.equal(l.d[i - 1], 0, `${c.key} D=${D}: d[${i}] and d[${i - 1}] both > 0`);
      }
  });

  test('a double must be among the pieces placed in its layer', () => {
    for (const c of ALL)
      for (const D of feasibleDoubles(c)) {
        const l = layoutFor(c, D);
        for (let i = 1; i <= c.layers; i++) assert.ok((l.d[i] ?? 0) <= (l.picks[i - 1] ?? 0), `${c.key} D=${D} layer ${i}`);
      }
    });
});

describe('pick sequences', () => {
  test('DOC-CONTRACT: the 30er golden table, D = 0..12 (design page, section 2A.6)', () => {
    const golden: Record<number, number[]> = {
      0: [6, 6, 6, 6, 6],
      1: [6, 6, 6, 6, 5],
      2: [6, 6, 6, 6, 4],
      3: [6, 6, 6, 6, 3],
      4: [6, 6, 6, 6, 2],
      5: [6, 6, 6, 6, 1],
      6: [6, 0, 6, 6, 6],
      7: [6, 0, 6, 6, 5],
      8: [6, 0, 6, 6, 4],
      9: [6, 0, 6, 6, 3],
      10: [6, 0, 6, 6, 2],
      11: [6, 0, 6, 6, 1],
      12: [6, 0, 6, 0, 6],
    };
    for (const [d, expected] of Object.entries(golden))
      assert.deepEqual(layoutFor(C30, Number(d)).picks, expected, `30er D=${d}`);
  });

  test('DOC-CONTRACT: D=7 gives 23 pieces with one L-pick and one skipped transfer', () => {
    const l = layoutFor(C30, 7);
    assert.equal(l.pieces, 23);
    assert.equal(l.transfers, 4, 'the fully-double layer 1 leaves layer 2 with nothing to place');
    assert.ok(l.picks.includes(0), 'skipped transfer');
    assert.ok(l.picks.includes(5), 'the L-pick');
  });

  test('transfers per carton fall from 5 to 3 as D rises (30er)', () => {
    assert.equal(layoutFor(C30, 0).transfers, 5);
    assert.equal(layoutFor(C30, 6).transfers, 4);
    assert.equal(layoutFor(C30, 12).transfers, 3);
  });

  test('a pick is never wider than a layer and never negative', () => {
    for (const c of ALL)
      for (const D of feasibleDoubles(c))
        for (const p of layoutFor(c, D).picks) {
          assert.ok(p >= 0 && p <= cellsPerLayer(c), `${c.key} D=${D}: pick ${p}`);
        }
  });

  test('only the top layer may be partial (constraint C1)', () => {
    for (const c of ALL)
      for (const D of feasibleDoubles(c)) {
        const { picks } = layoutFor(c, D);
        const cells = cellsPerLayer(c);
        picks.forEach((p, idx) => {
          const isTop = idx === c.layers - 1;
          if (!isTop) assert.ok(p === cells || p === 0, `${c.key} D=${D}: layer ${idx + 1} is partial (${p})`);
        });
      }
  });
});

describe('structural families and the flow count', () => {
  test('DOC-CONTRACT: five families per band carton (design page, section 10A.1)', () => {
    assert.equal(familiesOf(C30).size, 5);
    assert.equal(familiesOf(C24).size, 5);
    assert.equal(familiesOf(C20).size, 5);
  });

  test('DOC-CONTRACT: the 30er family partition', () => {
    const fams = familiesOf(C30);
    assert.deepEqual(fams.get('k0f'), [0]);
    assert.deepEqual(fams.get('k0p'), [1, 2, 3, 4, 5]);
    assert.deepEqual(fams.get('k1f'), [6]);
    assert.deepEqual(fams.get('k1p'), [7, 8, 9, 10, 11]);
    assert.deepEqual(fams.get('k2f'), [12]);
  });

  test('DOC-CONTRACT: 5 + 5 + 1 + 1 + 1 = 13 flows', () => {
    // Cartons that admit doubles contribute one flow per family; the 24er is
    // single-only by contract, and the 15er/25er are a different cell.
    const banded = [C30, C20].reduce((n, c) => n + familiesOf(c).size, 0);
    const singleOnly = 1 /* 24er */ + 1 /* 15er */ + 1 /* 25er */;
    assert.equal(banded + singleOnly, 13);
  });

  test('within a family the pick STRUCTURE matches and only r differs', () => {
    for (const [, ds] of familiesOf(C30)) {
      const shapes = ds.map((d) => layoutFor(C30, d).picks.map((p, i) => (i === C30.layers - 1 ? 'top' : p === 0 ? 'skip' : 'full')));
      for (const s of shapes) assert.deepEqual(s, shapes[0]);
    }
  });

  test('the confirming test the customer must run: D=1 vs D=5 share, D=0 vs D=6 differ', () => {
    assert.equal(familyOf(layoutFor(C30, 1)).id, familyOf(layoutFor(C30, 5)).id);
    assert.notEqual(familyOf(layoutFor(C30, 0)).id, familyOf(layoutFor(C30, 6)).id);
  });

  test('the two 13s are unrelated: 13 feasible D values is a coincidence, not the flow count', () => {
    assert.equal(feasibleDoubles(C30).length, 13);
    assert.equal(familiesOf(C30).size, 5);
  });
});

describe('the constraint collapse', () => {
  /** Every d-vector satisfying only the COUNT rules, ignoring C1/C2/C3. */
  function countValidVectors(c: CartonType): number[][] {
    const cells = cellsPerLayer(c);
    const out: number[][] = [];
    const d = new Array<number>(c.layers + 1).fill(0);
    (function rec(i: number) {
      if (i > c.layers) {
        if (d[c.layers] === 0) out.push(d.slice());
        return;
      }
      const pick = cells - (d[i - 1] ?? 0);
      for (let x = 0; x <= pick; x++) {
        d[i] = x;
        rec(i + 1);
      }
      d[i] = 0;
    })(1);
    return out;
  }

  test('DOC-CONTRACT: 658 count-valid 30er configurations collapse to 13 (section 2A.3)', () => {
    assert.equal(countValidVectors(C30).length, 658);
    const forced = feasibleDoubles(C30).map((d) => layoutFor(C30, d).d.join(','));
    assert.equal(new Set(forced).size, 13, 'exactly one layout per feasible D');
  });

  test('every forced layout is itself count-valid', () => {
    for (const c of ALL) {
      const valid = new Set(countValidVectors(c).map((v) => v.join(',')));
      for (const D of feasibleDoubles(c))
        assert.ok(valid.has(layoutFor(c, D).d.join(',')), `${c.key} D=${D} is not count-valid`);
    }
  });
});

describe('fill order and the hole shape', () => {
  test('both orders traverse every cell exactly once', () => {
    for (const c of ALL)
      for (const order of FILL_ORDERS) {
        const cells = fillOrderCells(c, order);
        assert.equal(cells.length, cellsPerLayer(c));
        assert.equal(new Set(cells.map((x) => `${x.lane},${x.col}`)).size, cellsPerLayer(c));
      }
  });

  test('the hole count equals r', () => {
    for (const order of FILL_ORDERS)
      for (const D of feasibleDoubles(C30)) {
        const l = layoutFor(C30, D);
        assert.equal(holeCells(l, order).length, l.r, `D=${D} ${order}`);
      }
  });

  test('DOC-CONTRACT: r=1 is the L — 2x3 minus one corner, 5 pieces', () => {
    const l = layoutFor(C30, 1);
    assert.equal(l.r, 1);
    assert.equal(l.picks[C30.layers - 1], 5);
    for (const order of FILL_ORDERS) {
      const holes = holeCells(l, order);
      assert.deepEqual(holes, [{ lane: 0, col: 0 }], `${order}: r=1 must be the same corner under both orders`);
    }
  });

  test('no checkerboard: holes are contiguous and orthogonally convex (C3)', () => {
    // Orthogonal convexity: in every row and every column, the occupied cells
    // form one unbroken run. This is what rules out a scattered hole pattern.
    const runsAreUnbroken = (occupied: boolean[]): boolean => {
      const idx = occupied.flatMap((v, i) => (v ? [i] : []));
      return idx.length === 0 || idx[idx.length - 1]! - idx[0]! === idx.length - 1;
    };
    for (const order of FILL_ORDERS)
      for (const D of feasibleDoubles(C30)) {
        const holes = holeCells(layoutFor(C30, D), order);
        const isHole = (lane: number, col: number) => holes.some((h) => h.lane === lane && h.col === col);
        for (let lane = 0; lane < LANES; lane++) {
          const row = Array.from({ length: C30.cols }, (_, col) => isHole(lane, col));
          assert.ok(runsAreUnbroken(row), `D=${D} ${order}: lane ${lane} holes are broken`);
          assert.ok(runsAreUnbroken(row.map((v) => !v)), `D=${D} ${order}: lane ${lane} kept cells are broken`);
        }
        for (let col = 0; col < C30.cols; col++) {
          const column = Array.from({ length: LANES }, (_, lane) => isHole(lane, col));
          assert.ok(runsAreUnbroken(column), `D=${D} ${order}: col ${col} holes are broken`);
        }
      }
  });

  test('OPEN QUESTION: the two orders split the remainder differently from r=2 up', () => {
    // Documents, rather than asserts, the open point: r=1 cannot discriminate
    // between the orders, so the customer's D=1 example does not settle it.
    // A carton with 2 <= r <= cols does. See design page open point on fill order.
    const laneSplit = (order: FillOrder, r: number) => {
      const holes = fillOrderCells(C30, order).slice(0, r);
      return [0, 1].map((lane) => holes.filter((h) => h.lane === lane).length);
    };
    assert.deepEqual(laneSplit('columnPairMajor', 1), laneSplit('laneMajor', 1), 'r=1 discriminates nothing');
    assert.deepEqual(laneSplit('columnPairMajor', 2), [1, 1]);
    assert.deepEqual(laneSplit('laneMajor', 2), [2, 0]);
    assert.notDeepEqual(laneSplit('columnPairMajor', 2), laneSplit('laneMajor', 2));
  });
});

describe('validation rejects rather than truncates', () => {
  test('a negative double count is refused before any div/mod', () => {
    // In SCL, MOD takes the sign of the dividend: D=-1 would give r=-1 and a
    // pick of CELLS+1 -- a mask overflow rather than a rejected recipe.
    assert.throws(() => layoutFor(C30, -1), GeometryError);
  });

  test('a double count above the geometric maximum is refused', () => {
    assert.throws(() => layoutFor(C30, 13), GeometryError);
    assert.throws(() => layoutFor(C20, 9), GeometryError);
  });

  test('volume-legal but structurally infeasible counts are still refused', () => {
    // 15 doubles is perfect volume on a 30er (15 x 2 = 30) and completely
    // unbuildable: with an odd layer count the stack cannot be tiled by
    // height-2 pieces.
    assert.throws(() => layoutFor(C30, 15), GeometryError);
  });

  test('a non-integer double count is refused', () => {
    assert.throws(() => layoutFor(C30, 2.5), GeometryError);
  });
});
