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

function magX(position: number, posPitch: number): number {
  return (position - 1) * posPitch * CELL;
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

  // Pieces already dropped: a record has landed once tau passed its takt, and
  // its section has travelled (tau - takt) pitches downstream since.
  for (const r of table.records) {
    const age = tau - r.takt;
    if (age < 0) continue;
    const x = (magX(r.position, table.posPitch) / CELL + age) * CELL;
    if (x > beltW) continue;
    drawPiece(ctx, state, r, x);
  }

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

function drawStation(ctx: CanvasRenderingContext2D, state: RenderState): void {
  const { plan } = state;
  const w = plan.carton.cols * CELL;

  ctx.fillStyle = MUTED;
  ctx.font = '11px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('transfer station — all 6 blocks pushed together, one synchronised push', 0, STATION_Y - 12);

  for (let robot = 0; robot < plan.table.robots; robot++) {
    const x = robot * (w + 18);
    ctx.strokeStyle = (state.armed[robot] ?? true) ? FRAME : '#c0392b';
    ctx.lineWidth = (state.armed[robot] ?? true) ? 1 : 2;
    ctx.strokeRect(x, STATION_Y, w, CELL * 2);

    ctx.fillStyle = (state.armed[robot] ?? true) ? MUTED : '#c0392b';
    ctx.font = '10px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText((state.armed[robot] ?? true) ? `R${robot + 1}` : `R${robot + 1} disarmed`, x + w / 2, STATION_Y - 2);
  }
}

/* ---------- cartons ---------- */

function drawCartons(ctx: CanvasRenderingContext2D, state: RenderState): void {
  const { plan } = state;
  const { layout, carton } = plan;
  const w = carton.cols * CELL;
  const layerH = 15;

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
    for (let i = 0; i < carton.layers; i++) {
      const layer = carton.layers - 1 - i; // draw top layer first
      const y = CARTON_Y + i * layerH;
      const pick = layout.picks[layer] ?? 0;
      const full = carton.cols * 2;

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
      } else {
        ctx.fillStyle = pick < full ? '#f6c66b' : '#b9d5f2';
        ctx.fillRect(x + 1, y + 1, ((w - 2) * pick) / full, layerH - 4);
        if (pick < full) {
          ctx.fillStyle = '#8a6d1f';
          ctx.font = 'bold 9px system-ui, sans-serif';
          ctx.textAlign = 'right';
          ctx.fillText(`L-pick ${pick}`, x + w - 3, y + layerH - 6);
        }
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
