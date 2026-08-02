/* ============================================================
   Per-robot arming.

   The containment property is the one that matters: disarming one robot must
   not change a single firing for any other. That is what "no replan, no
   resync" actually means, and it is asserted by diffing full playbacks.
   ============================================================ */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { CARTONS, layoutFor } from '../src/model/geometry.ts';
import { deriveDemand, type VariantSpec } from '../src/model/blocks.ts';
import { allocate, DEFAULT_GAP_MIN, type VariantRequest } from '../src/model/magazines.ts';
import { assign } from '../src/model/assign.ts';
import { firingTable, type FiringTable } from '../src/model/firing.ts';
import {
  initialArming,
  permitted,
  disarm,
  requestRearm,
  plannedStop,
  applyBoundary,
  simulate,
  cartonAbsOf,
  NEVER,
  type ArmingEvent,
} from '../src/model/arming.ts';

const C30 = CARTONS['30er']!;
const V = (name: string, count: number, height: 1 | 2 = 1): VariantSpec => ({ name, count, height });
const RECIPE = [V('A', 8), V('B', 6), V('C', 5), V('D', 4), V('E', 3), V('F', 2), V('G', 2)];

function table(D = 0, variants: VariantSpec[] = RECIPE): FiringTable {
  const layout = layoutFor(C30, D);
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
  return firingTable(assign(layout, variants, alloc, DEFAULT_GAP_MIN), alloc);
}

describe('the gate is a window, not a flag', () => {
  test('all three terms are required', () => {
    const s = initialArming(6);
    assert.equal(permitted(s, 0, 0), true);
    disarm(s, 0);
    assert.equal(permitted(s, 0, 0), false, 'hardArmed');

    const t = initialArming(6);
    t.rearmFrom[1] = 3;
    assert.equal(permitted(t, 1, 2), false, 'before rearmFrom');
    assert.equal(permitted(t, 1, 3), true, 'at rearmFrom');

    const u = initialArming(6);
    u.stopBefore[2] = 4;
    assert.equal(permitted(u, 2, 3), true, 'before stopBefore');
    assert.equal(permitted(u, 2, 4), false, 'at stopBefore — half-open');
  });

  test('carton identity is cycle + cartonSeq, not the bucket', () => {
    const t = table();
    const wrapped = t.records.find((r) => r.cartonSeq === -1);
    assert.ok(wrapped, 'expected a record wrapping into the previous carton');
    assert.equal(cartonAbsOf(wrapped, 5), 4);
    const current = t.records.find((r) => r.cartonSeq === 0)!;
    assert.equal(cartonAbsOf(current, 5), 5);
  });
});

describe('disarm is immediate and contained', () => {
  test('DOC-CONTRACT: disarming one robot changes no firing for any other', () => {
    // The whole "no replan, no resync" claim, asserted by diffing playbacks.
    const t = table();
    const clean = simulate(t, 4);
    const faulted = simulate(t, 4, [{ cycle: 1, bucket: 10, robot: 2, kind: 'disarm' }]);

    assert.equal(clean.events.length, faulted.events.length);
    for (let i = 0; i < clean.events.length; i++) {
      const a = clean.events[i]!;
      const b = faulted.events[i]!;
      assert.equal(a.record.takt, b.record.takt, `record ${i} moved`);
      assert.equal(a.record.robot, b.record.robot);
      if (a.record.robot !== 2) assert.equal(a.fired, b.fired, `robot ${a.record.robot} affected by robot 2's fault`);
    }
  });

  test('it suppresses from the next drop, mid-carton', () => {
    const t = table();
    const result = simulate(t, 3, [{ cycle: 1, bucket: 0, robot: 2, kind: 'disarm' }]);
    const r2 = result.events.filter((e) => e.record.robot === 2);
    assert.ok(r2.some((e) => e.cycle === 0 && e.fired), 'should fire before the fault');
    assert.ok(
      r2.filter((e) => e.cycle >= 1 && e.cartonAbs >= 1).every((e) => !e.fired),
      'nothing for robot 2 after the fault',
    );
  });

  test('a disarmed robot receives nothing at all until re-armed', () => {
    const t = table();
    const result = simulate(t, 5, [{ cycle: 0, bucket: 0, robot: 3, kind: 'disarm' }]);
    assert.equal(result.events.filter((e) => e.record.robot === 3 && e.fired).length, 0);
  });
});

describe('re-arm is latched to a carton boundary', () => {
  test('a request mid-carton does not take effect until the next cycle', () => {
    const t = table();
    const result = simulate(t, 4, [
      { cycle: 0, bucket: 0, robot: 1, kind: 'disarm' },
      { cycle: 1, bucket: 20, robot: 1, kind: 'rearm' },
    ]);
    const r1 = result.events.filter((e) => e.record.robot === 1);
    assert.equal(r1.filter((e) => e.cycle === 1 && e.fired).length, 0, 're-armed mid-carton');
    assert.ok(r1.some((e) => e.cycle === 2 && e.fired), 'must resume at the next boundary');
  });

  test('a rejoining robot starts a FRESH carton — never a partial one', () => {
    const t = table();
    const result = simulate(t, 4, [
      { cycle: 0, bucket: 0, robot: 1, kind: 'disarm' },
      { cycle: 1, bucket: 5, robot: 1, kind: 'rearm' },
    ]);
    const fired = result.events.filter((e) => e.record.robot === 1 && e.fired);
    assert.ok(fired.length > 0);
    const firstCarton = Math.min(...fired.map((e) => e.cartonAbs));
    // Every record of that carton must have fired: no holes from the stagger.
    const ofFirst = result.events.filter((e) => e.record.robot === 1 && e.cartonAbs === firstCarton);
    assert.ok(
      ofFirst.every((e) => e.fired),
      'the fresh carton was born with holes — the boundary latch failed',
    );
  });

  test('applyBoundary reports who rejoined and clears the latch', () => {
    const s = initialArming(6);
    disarm(s, 4);
    requestRearm(s, 4);
    assert.deepEqual(applyBoundary(s, 7), [4]);
    assert.equal(s.rearmFrom[4], 7);
    assert.equal(s.hardArmed[4], true);
    assert.deepEqual(applyBoundary(s, 8), [], 'latch must be consumed');
  });

  test('a fault after a re-arm request cancels it', () => {
    const s = initialArming(6);
    requestRearm(s, 2);
    disarm(s, 2);
    assert.deepEqual(applyBoundary(s, 3), [], 'a pending re-arm must not survive a fault');
  });
});

describe('planned stop differs from a fault', () => {
  test('it finishes the carton in progress, then stops', () => {
    const t = table();
    const result = simulate(t, 4, [{ cycle: 1, bucket: 0, robot: 5, kind: 'plannedStop' }]);
    const r5 = result.events.filter((e) => e.record.robot === 5);
    assert.ok(r5.some((e) => e.cartonAbs === 1 && e.fired), 'carton 1 must still complete');
    assert.ok(
      r5.filter((e) => e.cartonAbs >= 2).every((e) => !e.fired),
      'nothing after the current carton',
    );
  });

  test('a fault in the same position stops it immediately instead', () => {
    const t = table();
    const stopped = simulate(t, 3, [{ cycle: 1, bucket: 0, robot: 5, kind: 'plannedStop' }]);
    const faulted = simulate(t, 3, [{ cycle: 1, bucket: 0, robot: 5, kind: 'disarm' }]);
    const firedIn = (r: typeof stopped, carton: number) =>
      r.events.filter((e) => e.record.robot === 5 && e.cartonAbs === carton && e.fired).length;
    assert.ok(firedIn(stopped, 1) > 0, 'planned stop completes carton 1');
    assert.equal(firedIn(faulted, 1), 0, 'a fault abandons carton 1');
  });

  test('re-arming after a planned stop clears the stop', () => {
    const s = initialArming(6);
    plannedStop(s, 0, 3);
    assert.equal(s.stopBefore[0], 4);
    requestRearm(s, 0);
    applyBoundary(s, 9);
    assert.equal(s.stopBefore[0], NEVER);
    assert.equal(permitted(s, 0, 9), true);
  });
});

describe('the stack gate — no top without its bottom', () => {
  test('DOC-CONTRACT: a suppressed bottom always suppresses its top', () => {
    // Otherwise the top falls to belt level and the carton is mis-built
    // undetectably. Asserted directly: no fired top lacks a fired bottom.
    const t = table();
    const result = simulate(t, 4, [
      { cycle: 1, bucket: 12, robot: 2, kind: 'disarm' },
      { cycle: 2, bucket: 30, robot: 4, kind: 'disarm' },
    ]);

    const firedBottoms = new Set(
      result.events
        .filter((e) => e.fired && e.record.level === 0 && !e.record.isDouble)
        .map((e) => `${e.cartonAbs}/${e.record.robot}/${e.record.block}/${e.record.col}/${e.record.lane}`),
    );
    for (const e of result.events) {
      if (!e.fired || e.record.level !== 1 || e.record.isDouble) continue;
      const key = `${e.cartonAbs}/${e.record.robot}/${e.record.block}/${e.record.col}/${e.record.lane}`;
      assert.ok(firedBottoms.has(key), `orphan top fired at takt ${e.record.takt}`);
    }
  });

  test('orphan tops are counted, so the shortfall is visible', () => {
    const t = table();
    const clean = simulate(t, 3);
    assert.equal(clean.orphanTopsPrevented, 0, 'a clean run must produce no orphans');
  });

  test('a double never needs a bottom — it occupies its slot alone', () => {
    const layout = layoutFor(C30, 6);
    const t = table(6, [V('DBL', 6, 2), V('S', 18)]);
    const result = simulate(t, 2);
    const doubles = result.events.filter((e) => e.record.isDouble);
    assert.ok(doubles.length > 0);
    assert.ok(
      doubles.every((e) => e.fired),
      'doubles must not be blocked by a missing bottom',
    );
    assert.equal(layout.doubles, 6);
  });
});

describe('a clean run fires everything after priming', () => {
  test('no suppression once the batch is under way', () => {
    for (const D of [0, 6, 12]) {
      const layout = layoutFor(C30, D);
      const variants = D > 0 ? [V('DBL', D, 2), V('S', layout.pieces - D)] : RECIPE;
      const t = table(D, variants);
      const result = simulate(t, 3);
      const afterPriming = result.events.filter((e) => e.cartonAbs >= 0);
      assert.ok(
        afterPriming.every((e) => e.fired),
        `D=${D}: a record was suppressed with nothing faulted`,
      );
    }
  });

  test('DOC-CONTRACT: the startup edge suppresses exactly the pre-batch records', () => {
    // The table is periodic and the stagger reaches BACKWARDS: records with
    // cartonSeq = -1 played in cycle 0 belong to carton -1, which does not
    // exist. Suppressing them IS the priming phase -- the belt is still
    // filling and those drops have no carton to go to. The count equals the
    // number of wrapped records, and it happens once per batch, not per cycle.
    const t = table();
    const wrapped = t.records.filter((r) => r.cartonSeq === -1).length;
    assert.ok(wrapped > 0, 'expected the stagger to wrap');

    const result = simulate(t, 3);
    const preBatch = result.events.filter((e) => e.cartonAbs < 0);
    assert.equal(preBatch.length, wrapped, 'only cycle 0 can reference carton -1');
    assert.ok(
      preBatch.every((e) => !e.fired && e.reason === 'gate'),
      'pre-batch records must be gated off',
    );
    assert.equal(result.suppressed, wrapped, 'nothing else may be suppressed in a clean run');
    assert.equal(result.fired, t.records.length * 3 - wrapped);
  });

  test('starting fully disarmed fires nothing — a power cycle must not resume', () => {
    const t = table();
    const result = simulate(t, 2, [], initialArming(t.robots, false));
    assert.equal(result.fired, 0);
  });
});
