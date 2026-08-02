/* ============================================================
   PER-ROBOT ARMING — the gate every physical action passes through

   Every firing record carries its target robot and a cartonSeq. The gate is
   a half-open WINDOW on the absolute carton identity, not a boolean:

       permitted(r, cartonAbs) <=> hardArmed[r]
                               AND cartonAbs >= rearmFrom[r]
                               AND cartonAbs <  stopBefore[r]

   A boolean flag flipped at one takt is structurally incapable of being
   right. dropTakt is a permutation of the section order, so consecutive
   cartons INTERLEAVE in tau by up to (nPos-1)*posPitch pitches: at the
   moment of a flip, pieces of the NEW carton dropped from upstream
   magazines would still be suppressed (the fresh carton is born with holes,
   the exact failure the boundary rule exists to prevent) while pieces of the
   ABANDONED carton from downstream magazines would be un-suppressed.

   The asymmetry is a correctness requirement, not a convenience:

     DISARM  immediate, mid-carton, per drop. It only ever SUBTRACTS from
             what was already planned, so nothing renumbers and the surviving
             robots keep their exact timing.
     RE-ARM  latched to a carton boundary. A carton must be built bottom-up
             contiguously and the schedule primes ahead, so a robot rejoining
             mid-carton would receive a carton missing its lower layers.

   STACK GATE. Under 2-high stacking a slot's bottom and top are two
   separately gated drops. If the bottom is not on the belt when the top
   fires, the top falls to belt level and the section arrives as a
   well-formed 1-high stack holding the WRONG variant at the WRONG level --
   a mis-build no sensor in this design can see. So a top drop additionally
   requires its bottom to have been committed.
   ============================================================ */

import type { FiringRecord, FiringTable } from './firing.ts';

/** No planned stop scheduled. */
export const NEVER = Number.POSITIVE_INFINITY;

export interface ArmingState {
  /** Cleared immediately on fault. */
  readonly hardArmed: boolean[];
  /** Earliest carton this robot may receive. */
  readonly rearmFrom: number[];
  /** First carton this robot may NOT receive (planned stop). */
  readonly stopBefore: number[];
  /** Re-arm requested, awaiting the next carton boundary. */
  readonly rearmPending: boolean[];
}

export function initialArming(robots: number, armed = true): ArmingState {
  return {
    hardArmed: Array.from({ length: robots }, () => armed),
    rearmFrom: Array.from({ length: robots }, () => 0),
    stopBefore: Array.from({ length: robots }, () => NEVER),
    rearmPending: Array.from({ length: robots }, () => false),
  };
}

/** Absolute carton identity of a record being played in cycle `cycleNow`. */
export function cartonAbsOf(record: FiringRecord, cycleNow: number): number {
  return cycleNow + record.cartonSeq;
}

/** The gate. One expression, evaluated identically at drop and at push-off. */
export function permitted(state: ArmingState, robot: number, cartonAbs: number): boolean {
  return (
    (state.hardArmed[robot] ?? false) &&
    cartonAbs >= (state.rearmFrom[robot] ?? 0) &&
    cartonAbs < (state.stopBefore[robot] ?? NEVER)
  );
}

/** Robot faulted: takes effect on the very next drop, mid-carton. */
export function disarm(state: ArmingState, robot: number): void {
  state.hardArmed[robot] = false;
  state.rearmPending[robot] = false;
}

/** Robot cleared and armed: latched, applied at the next carton boundary. */
export function requestRearm(state: ArmingState, robot: number): void {
  state.rearmPending[robot] = true;
}

/**
 * Planned stop (pallet full): finish the carton in progress, then stop.
 * Distinct from a fault, which takes effect immediately.
 */
export function plannedStop(state: ArmingState, robot: number, currentCarton: number): void {
  state.stopBefore[robot] = currentCarton + 1;
}

/**
 * Apply latched re-arms. Called at a carton boundary -- the start of cycle
 * `cycle` -- which is the only place a robot may rejoin.
 */
export function applyBoundary(state: ArmingState, cycle: number): number[] {
  const rejoined: number[] = [];
  state.rearmPending.forEach((pending, robot) => {
    if (!pending) return;
    state.hardArmed[robot] = true;
    state.rearmFrom[robot] = cycle;
    state.stopBefore[robot] = NEVER;
    state.rearmPending[robot] = false;
    rejoined.push(robot);
  });
  return rejoined;
}

/* ------------------------------------------------------------
   Playback with fault injection
   ------------------------------------------------------------ */

export interface ArmingEvent {
  readonly cycle: number;
  /** Bucket within the cycle at which the event lands. */
  readonly bucket: number;
  readonly robot: number;
  readonly kind: 'disarm' | 'rearm' | 'plannedStop';
}

export interface FiredRecord {
  readonly record: FiringRecord;
  readonly cycle: number;
  readonly cartonAbs: number;
  readonly fired: boolean;
  /** Why it was suppressed. */
  readonly reason?: 'gate' | 'orphanTop';
}

export interface SimulationResult {
  readonly events: readonly FiredRecord[];
  readonly fired: number;
  readonly suppressed: number;
  /** Tops suppressed because their bottom was. Must never be dropped blind. */
  readonly orphanTopsPrevented: number;
  readonly finalState: ArmingState;
}

/**
 * Play the firing table over `cycles` cycles, applying arming events.
 *
 * Buckets are visited in order within each cycle; a record's carton identity
 * is `cycleNow + cartonSeq`, so a bucket may serve two different cartons and
 * each record is judged on its own.
 */
export function simulate(
  table: FiringTable,
  cycles: number,
  events: readonly ArmingEvent[] = [],
  state: ArmingState = initialArming(table.robots),
): SimulationResult {
  const byBucketIdx = new Map<number, FiringRecord[]>();
  for (const r of table.records) {
    const list = byBucketIdx.get(r.bucket);
    if (list) list.push(r);
    else byBucketIdx.set(r.bucket, [r]);
  }

  const out: FiredRecord[] = [];
  /** Slots whose bottom is committed, keyed per carton so it cannot leak. */
  const bottomCommitted = new Set<string>();
  let orphanTopsPrevented = 0;

  for (let cycle = 0; cycle < cycles; cycle++) {
    applyBoundary(state, cycle);

    for (let bucket = 0; bucket < table.period; bucket++) {
      for (const e of events) if (e.cycle === cycle && e.bucket === bucket) applyEvent(state, e, cycle);

      for (const record of byBucketIdx.get(bucket) ?? []) {
        const cartonAbs = cartonAbsOf(record, cycle);
        const slotKey = `${cartonAbs}/${record.robot}/${record.block}/${record.col}/${record.lane}`;

        let fired = permitted(state, record.robot, cartonAbs);
        let reason: FiredRecord['reason'] | undefined = fired ? undefined : 'gate';

        // Stack gate: a top may only fire onto a committed bottom.
        if (fired && record.level === 1 && !record.isDouble && !bottomCommitted.has(slotKey)) {
          fired = false;
          reason = 'orphanTop';
          orphanTopsPrevented++;
        }

        if (fired && record.level === 0 && !record.isDouble) bottomCommitted.add(slotKey);

        out.push({ record, cycle, cartonAbs, fired, ...(reason ? { reason } : {}) });
      }
    }
  }

  return {
    events: out,
    fired: out.filter((e) => e.fired).length,
    suppressed: out.filter((e) => !e.fired).length,
    orphanTopsPrevented,
    finalState: state,
  };
}

function applyEvent(state: ArmingState, e: ArmingEvent, cycle: number): void {
  if (e.kind === 'disarm') disarm(state, e.robot);
  else if (e.kind === 'rearm') requestRearm(state, e.robot);
  else plannedStop(state, e.robot, cycle);
}
