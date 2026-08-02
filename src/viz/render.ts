/* ============================================================
   CANVAS RENDERING — the cell, top-down and in section-time

   Layout, upstream to downstream (left to right):

     magazine bank      7 pairs, lane A above the belt and lane B below,
                        position 1 leftmost. A firing magazine flashes.
     conveyor           sections travelling right. Each section shows its two
                        lane slots; a slot shows its stacked pieces, so a
                        double reads as one tall block and two singles as two.
     transfer station   6 positions, one per robot, filled by the sync push
     robots / cartons   layer fill per robot

   Time is measured in PITCHES, not seconds: the schedule is position-locked,
   so a pitch is the natural unit and playback speed only scales how fast
   pitches elapse.
   ============================================================ */

import type { VizPlan } from './plan.ts';
import type { FiringRecord } from '../model/firing.ts';

export interface View {
  scale: number;
  offsetX: number;
  offsetY: number;
}

export interface RenderState {
  /** Absolute pitch, fractional between takts. */
  readonly tau: number;
  readonly plan: VizPlan;
  readonly view: View;
  /** Records suppressed by the arming gate, keyed `${cartonAbs}/${takt}/${pos}/${lane}`. */
  readonly suppressed: ReadonlySet<string>;
  readonly armed: readonly boolean[];
}

const CELL = 34;
const LANE_GAP = 4;
const BELT_Y = 190;
const MAG_H = 46;
const STATION_Y = 330;
const CARTON_Y = 430;

const INK = '#1b2430';
const MUTED = '#8a97a8';
const BELT = '#d7dde5';
const FRAME = '#aab4c2';

export function fitView(canvas: HTMLCanvasElement, plan: VizPlan): View {
  const spanX = (plan.table.period + plan.alloc.pairs * plan.table.posPitch + 4) * CELL;
  // Measure in CSS pixels: the context already carries the devicePixelRatio
  // transform, so using the backing-store size would double-count it.
  const w = canvas.clientWidth || canvas.width;
  const h = canvas.clientHeight || canvas.height;
  const scale = Math.min(w / spanX, h / 560, 1);
  return { scale: Math.max(0.18, scale), offsetX: 20, offsetY: 10 };
}

export function render(ctx: CanvasRenderingContext2D, canvas: HTMLCanvasElement, state: RenderState): void {
  const { plan, view } = state;
  ctx.save();
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.translate(view.offsetX, view.offsetY);
  ctx.scale(view.scale, view.scale);

  drawMagazines(ctx, state);
  drawBelt(ctx, state);
  drawStation(ctx, state);
  drawCartons(ctx, state);

  ctx.restore();
}

/* ---------- magazine bank ---------- */

/**
 * Belt x of magazine `position`. A section entering at belt 0 reaches this
 * magazine after posPitch*position pitches, which is exactly dropTakt, so the
 * drawing and the schedule agree. Using (position-1) would offset every piece
 * by one posPitch against its own drop takt.
 */
function magX(position: number, posPitch: number): number {
  return position * posPitch * CELL;
}

/** Belt x at which a section leaves the conveyor into the push-off. */
function dischargeX(plan: VizPlan): number {
  return (plan.table.posPitch * plan.alloc.pairs + 1) * CELL;
}

export interface PushEvent {
  readonly band: number;
  /** Pitch at which this band's set of R blocks is pushed down. */
  readonly takt: number;
}

/**
 * The synchronised push-off. Sections run band-major then robot, so band b
 * occupies sections [b*R*cols, (b+1)*R*cols). The set is complete once its
 * LAST section reaches the discharge — one push moves all R blocks together,
 * which is why the place-side gate cannot be per-robot.
 */
export function pushSchedule(plan: VizPlan): PushEvent[] {
  const { table, carton } = plan;
  const perBand = table.robots * carton.cols;
  const out: PushEvent[] = [];
  for (let band = 0; band < plan.blocks.length; band++) {
    const lastSection = (band + 1) * perBand - 1;
    out.push({ band, takt: lastSection + dischargeX(plan) / CELL });
  }
  return out;
}

/** Band currently sitting on the transfer station, or -1 before the first push. */
function stagedBand(plan: VizPlan, tau: number): { band: number; sincePush: number } {
  const pushes = pushSchedule(plan);
  let staged = -1;
  let at = 0;
  for (const p of pushes)
    if (tau >= p.takt) {
      staged = p.band;
      at = p.takt;
    }
  return { band: staged, sincePush: staged < 0 ? 0 : tau - at };
}

function drawMagazines(ctx: CanvasRenderingContext2D, state: RenderState): void {
  const { plan, tau } = state;
  const { alloc, colors, table } = plan;

  // Which magazines fire at this pitch — used for the flash.
  const firingNow = new Set<string>();
  for (const r of table.records) if (Math.floor(tau) === r.takt % (table.period || 1)) firingNow.add(`${r.position}/${r.lane}`);

  for (const v of alloc.variants) {
    for (let i = 0; i < v.magazines; i++) {
      const walk = v.runStart + i;
      const position = Math.floor(walk / 2) + 1;
      const lane = walk % 2;
      const x = magX(position, table.posPitch);
      const y = lane === 0 ? BELT_Y - MAG_H - 26 : BELT_Y + CELL * 2 + LANE_GAP + 26;
      const hot = firingNow.has(`${position}/${lane}`);

      ctx.fillStyle = colors.get(v.name) ?? MUTED;
      ctx.globalAlpha = hot ? 1 : 0.72;
      roundRect(ctx, x, y, CELL - 3, MAG_H, 5);
      ctx.fill();
      ctx.globalAlpha = 1;

      if (hot) {
        ctx.strokeStyle = INK;
        ctx.lineWidth = 2.5;
        roundRect(ctx, x, y, CELL - 3, MAG_H, 5);
        ctx.stroke();
      }

      ctx.fillStyle = '#fff';
      ctx.font = 'bold 13px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(v.name, x + (CELL - 3) / 2, y + MAG_H / 2 + 5);

      ctx.fillStyle = MUTED;
      ctx.font = '10px system-ui, sans-serif';
      const label = `${lane === 0 ? 'A' : 'B'}${position}`;
      ctx.fillText(label, x + (CELL - 3) / 2, lane === 0 ? y - 5 : y + MAG_H + 12);
    }
  }
}

/* ---------- conveyor ---------- */

function drawBelt(ctx: CanvasRenderingContext2D, state: RenderState): void {
  const { plan, tau } = state;
  const { table } = plan;
  const beltW = (table.period + 2) * CELL;

  ctx.fillStyle = BELT;
  ctx.fillRect(-CELL, BELT_Y - 6, beltW + CELL * 2, CELL * 2 + LANE_GAP + 12);

  ctx.strokeStyle = FRAME;
  ctx.lineWidth = 1;
  for (let s = 0; s <= table.period; s++) {
    const x = s * CELL;
    ctx.beginPath();
    ctx.moveTo(x, BELT_Y - 6);
    ctx.lineTo(x, BELT_Y + CELL * 2 + LANE_GAP + 6);
    ctx.stroke();
  }

  // A section is at belt x = (tau - section) once it has entered, and leaves
  // the belt at the discharge, where the push-off takes it.
  const dx = dischargeX(plan);
  for (const r of table.records) {
    if (tau < r.takt) continue; // not dropped yet
    const x = (tau - r.section) * CELL;
    if (x < 0 || x > dx) continue; // entered but not yet, or already pushed off
    drawPiece(ctx, state, r, x);
  }

  // Discharge line — where the synchronised push takes the set off the belt.
  ctx.strokeStyle = '#5b6cff';
  ctx.setLineDash([4, 3]);
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(dx, BELT_Y - 14);
  ctx.lineTo(dx, BELT_Y + CELL * 2 + LANE_GAP + 14);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = '#5b6cff';
  ctx.font = '10px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('discharge', dx, BELT_Y - 18);

  ctx.fillStyle = MUTED;
  ctx.font = '11px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('conveyor — sections travel right, one per pitch', 0, BELT_Y + CELL * 2 + LANE_GAP + 34);
}

function drawPiece(ctx: CanvasRenderingContext2D, state: RenderState, r: FiringRecord, x: number): void {
  const { plan } = state;
  const laneY = r.lane === 0 ? BELT_Y : BELT_Y + CELL + LANE_GAP;
  const color = plan.colors.get(r.variant) ?? MUTED;

  // A double fills the slot's full height; a stacked single takes half, with
  // level 1 sitting on top of level 0.
  let y = laneY;
  let h = CELL - 3;
  if (!r.isDouble) {
    h = (CELL - 3) / 2 - 1;
    y = r.level === 1 ? laneY : laneY + h + 2;
  }

  const key = `${r.takt}/${r.position}/${r.lane}`;
  const isSuppressed = state.suppressed.has(key) || !(state.armed[r.robot] ?? true);

  if (isSuppressed) {
    ctx.strokeStyle = '#c0392b';
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1.5;
    ctx.strokeRect(x + 1, y, CELL - 5, h);
    ctx.setLineDash([]);
    return;
  }

  ctx.fillStyle = color;
  roundRect(ctx, x + 1, y, CELL - 5, h, 3);
  ctx.fill();

  if (r.isDouble) {
    ctx.strokeStyle = 'rgba(255,255,255,0.85)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(x + 4, y + h / 2);
    ctx.lineTo(x + CELL - 8, y + h / 2);
    ctx.stroke();
  }

  ctx.fillStyle = 'rgba(255,255,255,0.95)';
  ctx.font = `bold ${r.isDouble ? 12 : 9}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.fillText(r.variant, x + (CELL - 3) / 2, y + h / 2 + (r.isDouble ? 4 : 3));
}

/* ---------- transfer station ---------- */

/** How long the blocks are drawn in motion after a push, in pitches. */
const PUSH_ANIM = 0.6;

function drawStation(ctx: CanvasRenderingContext2D, state: RenderState): void {
  const { plan, tau } = state;
  const w = plan.carton.cols * CELL;
  const { band, sincePush } = stagedBand(plan, tau);
  const pushing = band >= 0 && sincePush < PUSH_ANIM;

  ctx.fillStyle = pushing ? '#5b6cff' : MUTED;
  ctx.font = pushing ? 'bold 11px system-ui, sans-serif' : '11px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(
    band < 0
      ? `transfer station — waiting for the first push (all ${plan.table.robots} blocks move together)`
      : pushing
        ? `▼ SYNCHRONISED PUSH — band ${band + 1} of ${plan.blocks.length}, all ${plan.table.robots} blocks at once`
        : `transfer station — band ${band + 1} of ${plan.blocks.length} staged, robots taking layers`,
    0,
    STATION_Y - 14,
  );

  // Blocks slide down from the belt into the station over PUSH_ANIM pitches.
  const slide = pushing ? (1 - sincePush / PUSH_ANIM) * (STATION_Y - BELT_Y - CELL * 2) : 0;

  for (let robot = 0; robot < plan.table.robots; robot++) {
    const x = robot * (w + 18);
    const isArmed = state.armed[robot] ?? true;

    ctx.strokeStyle = isArmed ? FRAME : '#c0392b';
    ctx.lineWidth = isArmed ? 1 : 2;
    ctx.strokeRect(x, STATION_Y, w, CELL * 2);

    if (band >= 0) {
      if (!isArmed) {
        // The push is synchronised, so a disarmed robot's block still lands
        // here — it cannot be skipped. It has to be cleared from the station
        // instead, which is why the place-side gate moved off the push.
        ctx.fillStyle = 'rgba(192,57,43,0.10)';
        ctx.fillRect(x + 1, STATION_Y + 1, w - 2, CELL * 2 - 2);
        ctx.fillStyle = '#c0392b';
        ctx.font = 'bold 10px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('orphaned — clear', x + w / 2, STATION_Y + CELL);
      } else {
        drawBlockPieces(ctx, state, robot, band, x, STATION_Y - slide, w);
      }
    }

    ctx.fillStyle = isArmed ? MUTED : '#c0392b';
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(isArmed ? `R${robot + 1}` : `R${robot + 1} disarmed`, x + w / 2, STATION_Y + CELL * 2 + 12);
  }
}

/** The pieces of one robot's block for a band, drawn in slot layout. */
function drawBlockPieces(
  ctx: CanvasRenderingContext2D,
  state: RenderState,
  robot: number,
  band: number,
  x: number,
  y: number,
  w: number,
): void {
  const { plan } = state;
  const cols = plan.carton.cols;
  const cw = w / cols;

  for (const p of plan.assignment.placements) {
    if (p.block !== band) continue;
    const px = x + p.col * cw;
    const laneY = y + p.lane * CELL;
    let py = laneY;
    let h = CELL - 3;
    if (p.kind !== 'double') {
      h = (CELL - 3) / 2 - 1;
      py = p.level === 1 ? laneY : laneY + h + 2;
    }
    ctx.fillStyle = plan.colors.get(p.variant) ?? MUTED;
    roundRect(ctx, px + 2, py + 1, cw - 4, h, 3);
    ctx.fill();
    if (p.kind === 'double') {
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px + 5, py + h / 2);
      ctx.lineTo(px + cw - 7, py + h / 2);
      ctx.stroke();
    }
  }
  void robot;
}

/* ---------- cartons ---------- */

function drawCartons(ctx: CanvasRenderingContext2D, state: RenderState): void {
  const { plan, tau } = state;
  const { layout, carton, blocks } = plan;
  const w = carton.cols * CELL;
  const layerH = 15;
  const { band: staged } = stagedBand(plan, tau);

  // A block's layers are placed once its band has been pushed; the band a
  // layer belongs to is the block whose span contains it.
  const bandOfLayer = (layer: number): number => {
    for (let b = 0; b < blocks.length; b++) {
      const first = blocks[b]!.firstLayer;
      if (layer + 1 >= first && layer + 1 < first + blocks[b]!.height) return b;
    }
    return blocks.length - 1;
  };

  ctx.fillStyle = MUTED;
  ctx.font = '11px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(
    `cartons — picks ${layout.picks.join(',')} · ${layout.pieces} pieces · ${layout.transfers} transfers`,
    0,
    CARTON_Y - 12,
  );

  for (let robot = 0; robot < plan.table.robots; robot++) {
    const x = robot * (w + 18);
    const isArmed = state.armed[robot] ?? true;

    for (let i = 0; i < carton.layers; i++) {
      const layer = carton.layers - 1 - i; // draw top layer first
      const y = CARTON_Y + i * layerH;
      const pick = layout.picks[layer] ?? 0;
      const full = carton.cols * 2;
      const placed = isArmed && staged >= bandOfLayer(layer);

      ctx.strokeStyle = FRAME;
      ctx.lineWidth = 1;
      ctx.strokeRect(x, y, w, layerH - 2);

      if (pick === 0) {
        // A skipped transfer: the layer below was fully double, so nothing is
        // placed here at all.
        ctx.fillStyle = '#eef1f5';
        ctx.fillRect(x + 1, y + 1, w - 2, layerH - 4);
        ctx.fillStyle = MUTED;
        ctx.font = '9px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('skipped', x + w / 2, y + layerH - 6);
        continue;
      }

      if (placed) {
        ctx.fillStyle = pick < full ? '#f6c66b' : '#b9d5f2';
        ctx.fillRect(x + 1, y + 1, ((w - 2) * pick) / full, layerH - 4);
      }
      if (pick < full) {
        ctx.fillStyle = placed ? '#8a6d1f' : '#c3cad4';
        ctx.font = 'bold 9px system-ui, sans-serif';
        ctx.textAlign = 'right';
        ctx.fillText(`L-pick ${pick}`, x + w - 3, y + layerH - 6);
      }
    }
  }
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
