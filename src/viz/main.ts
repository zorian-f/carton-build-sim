/* ============================================================
   VIZ ENTRY — controls, playback loop, readouts
   ============================================================ */

import { CARTONS, capacity } from '../model/geometry.ts';
import { buildPlan, defaultConfig, volumeOf, doublesOf, type VizConfig, type VizPlan } from './plan.ts';
import { fitView, render, type View } from './render.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

let cfg: VizConfig = defaultConfig();
let plan: VizPlan | null = null;
let view: View = { scale: 1, offsetX: 20, offsetY: 10 };
let tau = 0;
let playing = false;
let speed = 4; // pitches per second
let last = 0;
const armed: boolean[] = Array.from({ length: 6 }, () => true);

const canvas = $<HTMLCanvasElement>('stage');
const ctx = canvas.getContext('2d')!;

/* ---------- recipe editing ---------- */

function renderRecipe(): void {
  const wrap = $('variants');
  wrap.innerHTML = '';
  cfg.variants.forEach((v, i) => {
    const row = document.createElement('div');
    row.className = 'variant';
    row.innerHTML = `
      <input type="text" value="${v.name}" data-i="${i}" data-f="name" size="3">
      <input type="number" min="0" step="1" value="${v.count}" data-i="${i}" data-f="count">
      <select data-i="${i}" data-f="height">
        <option value="1"${v.height === 1 ? ' selected' : ''}>single</option>
        <option value="2"${v.height === 2 ? ' selected' : ''}>double-high</option>
      </select>
      <button class="tiny" data-del="${i}" title="remove">✕</button>`;
    wrap.appendChild(row);
  });

  wrap.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input,select').forEach((el) =>
    el.addEventListener('input', () => {
      const i = Number(el.dataset['i']);
      const f = el.dataset['f'];
      const variant = cfg.variants[i];
      if (!variant) return;
      // VariantSpec is readonly by design, so edit by replacement.
      cfg.variants[i] =
        f === 'count'
          ? { ...variant, count: Math.max(0, Number(el.value)) }
          : f === 'height'
            ? { ...variant, height: Number(el.value) === 2 ? 2 : 1 }
            : { ...variant, name: el.value };
      recompute();
    }),
  );
  wrap.querySelectorAll<HTMLButtonElement>('[data-del]').forEach((b) =>
    b.addEventListener('click', () => {
      if (cfg.variants.length <= 1) return;
      cfg.variants.splice(Number(b.dataset['del']), 1);
      renderRecipe();
      recompute();
    }),
  );
}

/* ---------- readouts ---------- */

function renderPanels(): void {
  const cart = CARTONS[cfg.cartonKey]!;
  const volume = volumeOf(cfg.variants);
  const cap = capacity(cart);
  const sum = $('volume');
  sum.className = 'sum ' + (volume === cap ? 'ok' : 'bad');
  sum.textContent = `Σ volume = ${volume} / ${cap} slot-units ${volume === cap ? '✓' : '✗ a double-high SKU counts twice'}`;

  const warn = $('warnings');
  const cards = $('cards');
  const alloc = $('alloc');

  if (!plan) {
    cards.innerHTML = '';
    alloc.innerHTML = '';
    return;
  }

  const { layout, table, alloc: a, refireGap } = plan;
  cards.innerHTML = [
    card('pieces / carton', String(layout.pieces), `${layout.doubles} double-high`),
    card('robot transfers', String(layout.transfers), `picks ${layout.picks.join(',')}`),
    card('sections / carton', String(table.sectionsPerCarton), `cycle period ${table.period}`),
    card('priming', `${table.dischargeLatency} pitches`, `posPitch ${table.posPitch} × ${a.pairs} positions`),
    card('min re-fire gap', `${refireGap} takt`, refireGap <= 1 ? 'needs magRefire = 1' : 'has slack'),
    card('peak refill load', a.peakLoad.toFixed(2), 'pieces per magazine per carton'),
  ].join('');

  alloc.innerHTML =
    '<table><thead><tr><th>variant</th><th>mags</th><th>lanes A/B</th><th>both</th><th>self-stack</th><th>load</th></tr></thead><tbody>' +
    a.variants
      .map((v) => {
        const c = plan!.colors.get(v.name) ?? '#888';
        return `<tr><td><span class="swatch" style="background:${c}"></span>${v.name}</td>
        <td>${v.magazines}</td><td>${v.laneCounts[0]}/${v.laneCounts[1]}</td>
        <td>${v.capabilities.bothLanes ? '✓' : '—'}</td>
        <td>${v.capabilities.selfStack[0] || v.capabilities.selfStack[1] ? '✓' : '—'}</td>
        <td>${v.load.toFixed(2)}</td></tr>`;
      })
      .join('') +
    '</tbody></table>';

  warn.innerHTML = plan.warnings.length
    ? plan.warnings.map((w) => `<li>${w}</li>`).join('')
    : '<li class="ok">No warnings — the plan is executable as configured.</li>';
}

function card(label: string, value: string, sub: string): string {
  return `<div class="card"><div class="k">${label}</div><div class="v">${value}</div><div class="s">${sub}</div></div>`;
}

/* ---------- recompute + draw ---------- */

function recompute(): void {
  const result = buildPlan(cfg);
  const err = $('error');
  if (result.ok) {
    plan = result;
    err.style.display = 'none';
    view = fitView(canvas, plan);
    $('scrub').setAttribute('max', String(plan.table.period + plan.table.dischargeLatency));
  } else {
    plan = null;
    err.style.display = 'block';
    err.innerHTML = `<strong>${result.message}</strong><br><span>${result.remedy}</span>`;
  }
  renderPanels();
  draw();
}

function draw(): void {
  if (!plan) {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    return;
  }
  render(ctx, canvas, { tau, plan, view, suppressed: new Set(), armed });
  $('tau').textContent = `pitch ${Math.floor(tau)} / ${plan.table.period}`;
  ($('scrub') as HTMLInputElement).value = String(Math.floor(tau));
}

function loop(ts: number): void {
  if (playing && plan) {
    if (last) tau += ((ts - last) / 1000) * speed;
    last = ts;
    const span = plan.table.period + plan.table.dischargeLatency;
    if (tau > span) tau = 0;
    draw();
  } else {
    last = ts;
  }
  requestAnimationFrame(loop);
}

/* ---------- wiring ---------- */

function init(): void {
  const sel = $<HTMLSelectElement>('carton');
  sel.innerHTML = Object.keys(CARTONS)
    .map((k) => `<option value="${k}"${k === cfg.cartonKey ? ' selected' : ''}>${k}</option>`)
    .join('');
  sel.addEventListener('change', () => {
    cfg.cartonKey = sel.value;
    recompute();
  });

  $('add').addEventListener('click', () => {
    cfg.variants.push({ name: String.fromCharCode(65 + cfg.variants.length), count: 0, height: 1 });
    renderRecipe();
    recompute();
  });

  for (const [id, key] of [
    ['robots', 'robots'],
    ['posPitch', 'posPitch'],
    ['gapMin', 'gapMin'],
    ['pairs', 'pairs'],
  ] as const) {
    const el = $<HTMLInputElement>(id);
    el.value = String(cfg[key]);
    el.addEventListener('input', () => {
      (cfg[key] as number) = Number(el.value);
      recompute();
    });
  }

  $('play').addEventListener('click', () => {
    playing = !playing;
    $('play').textContent = playing ? '⏸ pause' : '▶ play';
  });
  $('reset').addEventListener('click', () => {
    tau = 0;
    draw();
  });
  const sp = $<HTMLInputElement>('speed');
  sp.addEventListener('input', () => {
    speed = Number(sp.value);
    $('speedv').textContent = `${speed}×`;
  });
  const scrub = $<HTMLInputElement>('scrub');
  scrub.addEventListener('input', () => {
    tau = Number(scrub.value);
    playing = false;
    $('play').textContent = '▶ play';
    draw();
  });

  const robotWrap = $('robots-arm');
  robotWrap.innerHTML = armed.map((_, i) => `<button class="armbtn on" data-r="${i}">R${i + 1}</button>`).join('');
  robotWrap.querySelectorAll<HTMLButtonElement>('[data-r]').forEach((b) =>
    b.addEventListener('click', () => {
      const r = Number(b.dataset['r']);
      armed[r] = !armed[r];
      b.className = 'armbtn ' + (armed[r] ? 'on' : 'off');
      draw();
    }),
  );

  // pan / zoom
  let dragging = false;
  let lx = 0;
  let ly = 0;
  canvas.addEventListener('mousedown', (e) => {
    dragging = true;
    lx = e.clientX;
    ly = e.clientY;
  });
  window.addEventListener('mouseup', () => (dragging = false));
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    view.offsetX += e.clientX - lx;
    view.offsetY += e.clientY - ly;
    lx = e.clientX;
    ly = e.clientY;
    draw();
  });
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    view.scale = Math.max(0.12, Math.min(3, view.scale * (e.deltaY < 0 ? 1.1 : 0.9)));
    draw();
  });
  $('fit').addEventListener('click', () => {
    if (plan) view = fitView(canvas, plan);
    draw();
  });

  const resize = (): void => {
    canvas.width = canvas.clientWidth * devicePixelRatio;
    canvas.height = canvas.clientHeight * devicePixelRatio;
    ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
    // Re-fit after the canvas has its real size. Fitting earlier measures the
    // element's default 300px width and clamps to the minimum scale.
    if (plan) view = fitView(canvas, plan);
    draw();
  };
  window.addEventListener('resize', resize);

  renderRecipe();
  recompute();
  resize();
  requestAnimationFrame(loop);
}

init();
