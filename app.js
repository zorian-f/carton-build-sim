'use strict';

/* ============================================================
   Magazine Sequencing Simulator — staggered-stream model
   One-way belt per side, magazines in fixed order (A front … back),
   robot/discharge at the front. Boxes are dropped on a staggered
   schedule so any mix converges into a contiguous, correctly-ordered
   chain without ever reversing the belt.
   Pure vanilla, runs from file://.
   ============================================================ */

const PALETTE = ['#e74c3c', '#3498db', '#2ecc71', '#f39c12', '#9b59b6',
                 '#1abc9c', '#e67e22', '#e84393'];


function defaultCfg() {
  return {
    variants: [
      { name: 'A', count: 12, color: PALETTE[0] },
      { name: 'B', count: 8,  color: PALETTE[1] },
      { name: 'C', count: 4,  color: PALETTE[2] },
      { name: 'D', count: 4,  color: PALETTE[3] },
      { name: 'E', count: 2,  color: PALETTE[4] },
    ],
    layers: 5,
    sides: 2,
    cols: 3,
    cartons: 6,           // parallel robots (one carton each per round)
    cartonsPerRobot: 1,   // cartons each robot fills in sequence (after one is full → next)
    tMove: 0.3,        // s for the belt to index one pitch (belt moving)
    tDrop: 0.2,        // s for a SKU to fall from the magazine (belt still)
    tPush: 1.0,        // s to push a layer off the belt at a robot (overlaps drops)
    tLayer: 12,        // s for a robot to place one layer
    order: 'layer',
    handoff: 'continuous', // 'continuous' = nonstop belt + sync push; 'sync' = indexed + sync push; 'independent'
    targetT: 0.5,      // target s / SKU (finished output)
    pitchMm: 185,      // SKU edge along travel
    gapMm: 15,         // gap between consecutive SKUs
    maxBeltSpeed: 1.0, // m/s ceiling for the belt
    capacity: 30,
    tRefill: 15,
    operators: 2,
    refillThreshold: 34,
  };
}

let cfg = defaultCfg();
let sim = null;

let playT = 0;
let playing = false;
let lastTs = 0;
let speed = 1;

/* ============================================================
   MODEL
   ============================================================ */

function spreadSequence(counts) {
  const total = counts.reduce((a, b) => a + b, 0);
  const placed = counts.map(() => 0);
  const remaining = counts.slice();
  const seq = [];
  for (let i = 0; i < total; i++) {
    let best = -1, bestScore = -Infinity;
    for (let v = 0; v < counts.length; v++) {
      if (remaining[v] <= 0) continue;
      const score = counts[v] * (i + 1) / total - placed[v];
      if (score > bestScore) { bestScore = score; best = v; }
    }
    seq.push(best); placed[best]++; remaining[best]--;
  }
  return seq;
}

function runSimulation(c) {
  const nV = c.variants.length;
  const sides = c.sides, cols = c.cols, layers = c.layers, cartons = c.cartons;
  const cartonsPerRobot = Math.max(1, Math.round(c.cartonsPerRobot || 1));  // cartons each robot fills in sequence
  const totalCartons = cartons * cartonsPerRobot;
  const boxesPerLayer = sides * cols;
  const perCarton = layers * boxesPerLayer;
  const counts = c.variants.map(v => Math.max(0, Math.round(v.count)));
  const recipeSum = counts.reduce((a, b) => a + b, 0);
  const totalBoxes = perCarton * totalCartons;

  const res = { valid: false, message: '', recipeSum, perCarton, boxesPerLayer,
                totalBoxes, nV, sides, cols, layers, cartons, cartonsPerRobot, totalCartons };
  if (recipeSum !== perCarton) {
    res.message = `Recipe sums to ${recipeSum} but a carton holds ${perCarton}. Adjust counts or geometry.`;
    return res;
  }
  if (recipeSum === 0) { res.message = 'Empty recipe.'; return res; }

  /* ---- 1. distribute recipe into one carton ---- */
  const seq = spreadSequence(counts);
  const layout = [];
  let k = 0;
  for (let L = 0; L < layers; L++) {
    layout[L] = [];
    for (let s = 0; s < sides; s++) {
      layout[L][s] = [];
      for (let col = 0; col < cols; col++) layout[L][s][col] = seq[k++];
    }
  }

  /* ---- 2. magazine geometry: A=front (dist 1) … back (dist nV) ---- */
  const stationDist = v => v + 1;            // pitches from discharge
  const maxStation = nV;

  /* ---- 3. build order — each robot fills `cartonsPerRobot` cartons in sequence
     (round = which carton in a robot's sequence). A "set" = one layer for each
     robot, so layer-major within a round keeps the synchronized push intact. ---- */
  const builds = [];
  const buildIndexOf = {};
  for (let round = 0; round < cartonsPerRobot; round++) {
    if (c.order === 'layer') {
      for (let L = 0; L < layers; L++)
        for (let cn = 0; cn < cartons; cn++) {
          buildIndexOf[round + '_' + L + '_' + cn] = builds.length;
          builds.push({ layer: L, robot: cn, carton: round * cartons + cn, round });
        }
    } else {
      for (let cn = 0; cn < cartons; cn++)
        for (let L = 0; L < layers; L++) {
          buildIndexOf[round + '_' + L + '_' + cn] = builds.length;
          builds.push({ layer: L, robot: cn, carton: round * cartons + cn, round });
        }
    }
  }

  /* ---- 4. per-side discharge stream (front variant leads each row) ---- */
  const stream = [];
  for (let s = 0; s < sides; s++) {
    stream[s] = [];
    for (const b of builds) {
      const row = layout[b.layer][s].slice().sort((x, y) => stationDist(x) - stationDist(y));
      for (const v of row) stream[s].push(v);
    }
  }
  const boxesPerSide = builds.length * cols;
  const lastDischargeTakt = (boxesPerSide - 1) + maxStation;

  /* discharge / drop takt per stream slot */
  const dischargeTakt = i => i + maxStation;
  const dropTaktOf = (s, i) => i + maxStation - stationDist(stream[s][i]);

  /* ---- 5. belt timeline (two modes) ----
     PASS-BY: one belt past the robots in series; each layer is pushed off into
       its robot's buffer when it reaches the robot, robots place independently.
     SYNC: belt stages a full set of `cartons` layers, then ALL robots are
       pushed-down together (one belt freeze) and place in parallel.
     Both produce the same arrays so the canvas + metrics work. */
  const cont = c.handoff === 'continuous';           // belt runs continuously, only stops to push
  const dropDwell = cont ? 0 : c.tDrop;              // belt-still time per cell (0 ⇒ drop onto a moving belt)
  const taktTime = c.tMove + dropDwell;
  const tPush = Math.max(0, c.tPush);
  const robotSpacing = 2 * cols + 2;                 // belt cells between robots (pass-by)
  const cR = r => -(2 + r * robotSpacing);           // pick cell for robot r (pass-by)
  const setBoxes = cartons * cols;                   // boxes/side per set (sync)

  let startTime = [], advAfter = [], dwellArr = [], moveStartAt = [];
  let robotBusy = Array.from({ length: cartons }, () => []);   // {start,end,layer,tp}
  let pulls = Array.from({ length: cartons }, () => []);        // {layer,tp,placeStart,placeEnd,build}
  const buildPullTime = new Array(builds.length).fill(Infinity);
  let totalWait = 0, pushWait = 0, beltDoneTime = 0;

  if (c.handoff === 'sync' || cont) {
    let advance = 0, time = 0;
    let waitFree = 0, stationFree = 0;                    // when the (synchronized) waiting / station rows clear
    const lastAdv = maxStation + boxesPerSide;
    while (advance < lastAdv) {
      let dwellEnd = time + dropDwell;
      const dischargedAfter = advance - maxStation + 1;
      if (dischargedAfter > 0 && dischargedAfter % setBoxes === 0) {   // a full set is staged under the robots
        const g = dischargedAfter / setBoxes - 1;
        const pushStart = Math.max(time, waitFree);       // push only once the waiting row is clear
        const pushEnd = pushStart + tPush;                // one synchronized push-off (belt frozen) → into WAITING
        totalWait += Math.max(0, pushStart - time);
        pushWait += Math.max(0, tPush - dropDwell);
        dwellEnd = Math.max(dwellEnd, pushEnd);
        const placeStart = Math.max(pushEnd, stationFree);// advance WAITING → STATION once the station is free
        const placeEnd = placeStart + c.tLayer;           // robots place in parallel; belt is free meanwhile
        for (let cn = 0; cn < cartons; cn++) {
          const k = g * cartons + cn;
          if (k >= builds.length) break;
          pulls[cn].push({ layer: builds[k].layer, carton: builds[k].carton, tp: pushStart, waitStart: pushEnd, placeStart, placeEnd, build: k });
          robotBusy[cn].push({ start: placeStart, end: placeEnd, layer: builds[k].layer, carton: builds[k].carton, tp: pushStart });
          buildPullTime[k] = pushStart;
        }
        waitFree = placeStart;                            // waiting clears when the set advances to the station
        stationFree = placeEnd;                           // station clears when placement finishes
      }
      startTime.push(time); advAfter.push(advance); dwellArr.push(dwellEnd - time);
      moveStartAt[advance] = dwellEnd;
      time = dwellEnd + c.tMove;
      advance += 1;
    }
    beltDoneTime = time;
  } else {
    const robotLayers = Array.from({ length: cartons }, () => []);
    for (let k = 0; k < builds.length; k++) {
      const r = builds[k].robot;
      robotLayers[r].push({ build: k, layer: builds[k].layer, carton: builds[k].carton, targetAdv: k * cols + maxStation - cR(r) });
    }
    const bufferFree = new Array(cartons).fill(0);
    const lastPlaceEnd = new Array(cartons).fill(0);
    const nextIdx = new Array(cartons).fill(0);
    let advance = 0, time = 0, pending = builds.length, guard = 0;
    const maxAdvance = builds.length * cols + maxStation + robotSpacing * cartons + 12;
    while (pending > 0 && guard < 500000) {
      guard++;
      let dwellEnd = time + c.tDrop;                      // belt still: drop + any push-off
      for (let r = 0; r < cartons; r++) {
        const nl = robotLayers[r][nextIdx[r]];
        if (!nl || nl.targetAdv !== advance) continue;
        const pushStart = Math.max(time, bufferFree[r]);  // wait for the waiting buffer to free
        const pushEnd = pushStart + tPush;
        if (pushStart > time) totalWait += pushStart - time;
        if (pushEnd - time > c.tDrop) pushWait += (pushEnd - time) - c.tDrop;
        dwellEnd = Math.max(dwellEnd, pushEnd);
        const placeStart = Math.max(pushEnd, lastPlaceEnd[r]);
        const placeEnd = placeStart + c.tLayer;
        pulls[r].push({ layer: nl.layer, carton: nl.carton, tp: pushStart, waitStart: pushStart + tPush, placeStart, placeEnd, build: nl.build });
        robotBusy[r].push({ start: placeStart, end: placeEnd, layer: nl.layer, carton: nl.carton, tp: pushStart });
        buildPullTime[nl.build] = pushStart;
        bufferFree[r] = placeStart;
        lastPlaceEnd[r] = placeEnd;
        nextIdx[r]++; pending--;
      }
      startTime.push(time); advAfter.push(advance); dwellArr.push(dwellEnd - time);
      moveStartAt[advance] = dwellEnd;
      time = dwellEnd + c.tMove;
      advance += 1;
      if (advance > maxAdvance) break;
    }
    beltDoneTime = time;
  }

  let allDoneTime = beltDoneTime;
  for (let r = 0; r < cartons; r++) { const last = robotBusy[r][robotBusy[r].length - 1]; if (last) allDoneTime = Math.max(allDoneTime, last.end); }
  const idealBatchTime = allDoneTime;                     // all cartons placed
  // bottleneck: who is the slower stage (layers per second)?
  const robotGates = totalWait > 0.5;                  // the belt actually waited on robots
  const produceBatchTime = cartons * cols * (c.tMove + Math.max(dropDwell, tPush));
  const robotCycle = Math.max(produceBatchTime, c.tLayer);

  /* ---- steady-state rate (one-time startup amortised away) ----
     a "set" = one layer placed by every robot at once = cartons × boxesPerLayer
     SKUs. The steady set period is the constant inter-set spacing the robots
     settle into; measure it from the last two sets (falls back to the analytic
     max(place, belt-feed) for tiny batches). */
  const skusPerSet = cartons * boxesPerLayer;
  const r0 = robotBusy[0];
  let steadyPeriod = Math.max(c.tLayer, setBoxes * taktTime + tPush);
  if (r0.length >= 2) steadyPeriod = r0[r0.length - 1].start - r0[r0.length - 2].start;
  const steadySBox = skusPerSet > 0 ? steadyPeriod / skusPerSet : 0;
  const steadyCartonsPerHour = steadySBox > 0 ? 3600 / (steadySBox * perCarton) : 0;

  /* ---- 6. magazine fire totals ---- */
  const nMags = sides * nV;
  const firesTotal = new Array(nMags).fill(0);
  for (let s = 0; s < sides; s++)
    for (let i = 0; i < boxesPerSide; i++) firesTotal[s * nV + stream[s][i]]++;

  /* ---- 7. belt + throughput ---- */
  const cellPitchM = (c.pitchMm + c.gapMm) / 1000;
  const beltSpeed = c.tMove > 0 ? cellPitchM / c.tMove : Infinity;   // speed while indexing
  const beltOk = beltSpeed <= c.maxBeltSpeed + 1e-9;
  const sBox = idealBatchTime / totalBoxes;
  const cartonsPerHour = totalCartons / (idealBatchTime / 3600);
  // judge at the displayed precision (2 dp) so an output shown as 0.50 vs a 0.50
  // target counts as met (no float-noise red). steady ≤ batch always, so steadyMet
  // is "reachable with enough cartons/robot" even when this batch is above target.
  const meetsTarget = v => Math.round(v * 100) <= Math.round(c.targetT * 100);
  const targetMet = meetsTarget(sBox);          // this batch (avg, incl. startup)
  const steadyMet = meetsTarget(steadySBox);    // long-run / reachable rate

  /* ---- 8. refill analysis (analytic) ---- */
  const cap = c.capacity;
  const mags = [];
  for (let s = 0; s < sides; s++) for (let v = 0; v < nV; v++) {
    const m = s * nV + v;
    const fires = firesTotal[m];
    const rate = idealBatchTime > 0 ? fires / idealBatchTime : 0;
    const emptyEvery = rate > 0 ? cap / rate : Infinity;
    const margin = c.tRefill > 0 ? emptyEvery / c.tRefill : Infinity;
    const refillsNeeded = Math.max(0, Math.ceil(fires / cap) - 1);
    const singleOpOk = refillsNeeded === 0 || margin >= 1;
    mags.push({ m, side: s, variant: v, name: c.variants[v].name, color: c.variants[v].color,
                fires, rate, emptyEvery, margin, refillsNeeded, singleOpOk });
  }
  const totalRefills = mags.reduce((a, mg) => a + mg.refillsNeeded, 0);
  const opSecNeeded = totalRefills * c.tRefill;
  const opSecAvail = c.operators * idealBatchTime;
  const opUtil = opSecAvail > 0 ? opSecNeeded / opSecAvail : (opSecNeeded > 0 ? Infinity : 0);
  const recommendedOps = idealBatchTime > 0 ? Math.ceil(opSecNeeded / idealBatchTime) : 0;

  Object.assign(res, {
    valid: true, layout, builds, buildIndexOf, stream, stationDist, maxStation,
    boxesPerSide, lastDischargeTakt, dischargeTakt, dropTaktOf, nMags,
    startTime, advAfter, dwellArr, moveStartAt, robotBusy, pulls, buildPullTime, cR, robotSpacing,
    idealBatchTime, allDoneTime, beltDoneTime, totalWait, pushWait, produceBatchTime,
    robotCycle, robotGates, taktTime, continuous: cont, dropDwell,
    steadySBox, steadyCartonsPerHour, steadyPeriod, skusPerSet,
    cellPitchM, beltSpeed, beltOk, sBox, cartonsPerHour,
    targetMet, steadyMet, firesTotal, mags, cap,
    totalRefills, opUtil, recommendedOps,
  });
  return res;
}

/* Belt pitches advanced at time t. Each takt: drop dwell (belt still) → index
   move of one pitch. Hold takts (back-pressure) keep advance fixed. */
function beltState(t) {
  const st = sim.startTime, av = sim.advAfter, dw = sim.dwellArr, n = st.length;
  if (n === 0 || t <= 0) return { advance: 0 };
  const lastEnd = st[n - 1] + dw[n - 1] + cfg.tMove;
  if (t >= lastEnd) return { advance: av[n - 1] + 1 };
  let lo = 0, hi = n - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (st[mid] <= t) lo = mid; else hi = mid - 1; }
  const dwellEnd = st[lo] + dw[lo];                  // belt still during the dwell, then indexes
  if (t < dwellEnd) return { advance: av[lo] };
  return { advance: av[lo] + Math.min(1, (t - dwellEnd) / cfg.tMove) };
}

/* time at which the belt reaches a (possibly fractional) advance value */
function timeAtAdvance(A) {
  const k = Math.floor(A), ms = sim.moveStartAt[k];
  if (ms === undefined) return sim.beltDoneTime;
  return ms + (A - k) * cfg.tMove;                   // ms = end of dwell at k = start of its index move
}

/* ============================================================
   CONTROLS
   ============================================================ */
const $ = id => document.getElementById(id);

function buildVariantRows() {
  const wrap = $('variants');
  wrap.innerHTML = '';
  cfg.variants.forEach((v, i) => {
    const row = document.createElement('div');
    row.className = 'variant';
    row.innerHTML =
      `<input type="color" value="${v.color}" data-i="${i}" data-f="color">
       <input type="text" value="${v.name}" data-i="${i}" data-f="name">
       <input type="number" min="0" step="1" value="${v.count}" data-i="${i}" data-f="count">
       <button class="tiny ghost" data-del="${i}" title="remove">✕</button>`;
    wrap.appendChild(row);
  });
  wrap.querySelectorAll('input').forEach(inp => inp.addEventListener('input', e => {
    const i = +e.target.dataset.i, f = e.target.dataset.f;
    if (f === 'count') cfg.variants[i].count = +e.target.value;
    else cfg.variants[i][f] = e.target.value;
    recompute();
  }));
  wrap.querySelectorAll('[data-del]').forEach(btn => btn.addEventListener('click', e => {
    const i = +e.target.dataset.del;
    if (cfg.variants.length > 1) { cfg.variants.splice(i, 1); buildVariantRows(); recompute(); }
  }));
}

function bindNumber(id, key) {
  const el = $(id); el.value = cfg[key];
  el.addEventListener('input', () => { cfg[key] = +el.value; recompute(); });
}
function setRangeVal(key, val) {
  cfg[key] = val;
  const r = $(key), n = $(key + '-n'), lab = $(key + '-v');
  if (r) r.value = val;
  if (n) n.value = val;
  if (lab) lab.textContent = val.toFixed(2) + ' s';
}
function bindRange(key) {
  setRangeVal(key, cfg[key]);
  $(key).addEventListener('input', () => { setRangeVal(key, +$(key).value); recompute(); });
  $(key + '-n').addEventListener('input', () => { setRangeVal(key, +$(key + '-n').value); recompute(); });
}

function initControls() {
  buildVariantRows();
  $('add-variant').addEventListener('click', () => {
    const i = cfg.variants.length;
    cfg.variants.push({ name: String.fromCharCode(65 + i), count: 0, color: PALETTE[i % PALETTE.length] });
    buildVariantRows(); recompute();
  });

  ['layers', 'sides', 'cols', 'cartons', 'cartonsPerRobot', 'targetT', 'pitchMm', 'gapMm', 'maxBeltSpeed',
   'capacity', 'tRefill', 'operators', 'refillThreshold'].forEach(id => bindNumber(id, id));

  bindRange('tMove');
  bindRange('tDrop');
  bindRange('tPush');
  bindRange('tLayer');

  // belt speed (m/s) ↔ conveyor move time (s): editing one recalculates the other
  $('beltSpeed').addEventListener('input', () => {
    const v = +$('beltSpeed').value;
    if (v > 0 && isFinite(v)) {
      const pitch = (cfg.pitchMm + cfg.gapMm) / 1000;
      setRangeVal('tMove', Math.max(0.02, Math.min(6, Math.round((pitch / v) * 1000) / 1000)));
      recompute();
    }
  });

  $('order').value = cfg.order;
  $('order').addEventListener('change', e => { cfg.order = e.target.value; recompute(); });
  $('handoff').value = cfg.handoff;
  $('handoff').addEventListener('change', e => { cfg.handoff = e.target.value; view.init = false; recompute(); });

  $('apply-takt').addEventListener('click', () => {
    const sg = sim && sim.valid && sim.suggest;
    if (sg && sg.feasible) {
      setRangeVal('tMove', Math.max(0.02, Math.round(sg.tMove * 100) / 100));
      recompute();
    }
  });

  $('play').addEventListener('click', togglePlay);
  $('step').addEventListener('click', stepOnce);
  $('reset').addEventListener('click', () => { playT = 0; setPlaying(false); render(); });
  $('speed').addEventListener('input', e => setSpeed(+e.target.value));
  document.querySelectorAll('.speedbtns button').forEach(b =>
    b.addEventListener('click', () => setSpeed(+b.dataset.speed)));

  $('gantt-svg').addEventListener('click', e => {
    if (!sim || !sim.valid) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const frac = (e.clientX - rect.left) / rect.width;
    playT = Math.max(0, Math.min(sim.idealBatchTime, frac * sim.idealBatchTime));
    setPlaying(false); render();
  });

  $('zoom-in').addEventListener('click', () => zoomBy(1.25));
  $('zoom-out').addEventListener('click', () => zoomBy(0.8));
  $('zoom-fit').addEventListener('click', resetView);
}

/* ============================================================
   RECOMPUTE + RENDER
   ============================================================ */
/* Numerically find the conveyor move time that hits the target s/SKU (batch
   average), re-running the full sim. s/SKU rises monotonically with move time,
   so binary-search the largest move time that still meets the target. */
function backSolveMove(targetT) {
  const sBoxAt = tm => runSimulation(Object.assign({}, cfg, { tMove: tm })).sBox;
  const lo0 = 0.02, hi0 = 6;
  const pitch = (cfg.pitchMm + cfg.gapMm) / 1000;
  const floor = sBoxAt(lo0);                       // fastest belt → best achievable s/SKU
  if (floor > targetT + 1e-6) return { feasible: false, floor };
  if (sBoxAt(hi0) <= targetT) return { feasible: true, tMove: hi0, beltSpeed: pitch / hi0 };
  let lo = lo0, hi = hi0;
  for (let i = 0; i < 22; i++) {
    const mid = (lo + hi) / 2;
    if (sBoxAt(mid) <= targetT) lo = mid; else hi = mid;
  }
  return { feasible: true, tMove: lo, beltSpeed: pitch / lo };
}

function recompute() {
  sim = runSimulation(cfg);
  if (sim.valid) sim.suggest = backSolveMove(cfg.targetT);

  const bpl = cfg.sides * cfg.cols, pc = cfg.layers * bpl;
  $('geo-derived').textContent = `${bpl} SKUs/layer · ${pc} SKUs/carton · ${cfg.sides * cfg.variants.length} magazines (${cfg.variants.length}/side × ${cfg.sides} sides)`;
  const cpr = Math.max(1, Math.round(cfg.cartonsPerRobot || 1)), totC = cfg.cartons * cpr;
  const bd = $('batch-derived');
  if (bd) bd.textContent = `${totC} cartons / batch (${cfg.cartons} robots × ${cpr}) · ${totC * pc} SKUs · ${cfg.layers * cpr} push sets`;

  const recipeSum = cfg.variants.reduce((a, v) => a + Math.max(0, Math.round(v.count)), 0);
  const okSum = recipeSum === pc;
  const sumEl = $('recipe-sum');
  sumEl.className = 'recipe-sum ' + (okSum ? 'ok' : 'bad');
  sumEl.textContent = `Σ recipe = ${recipeSum} / ${pc} ${okSum ? '✓' : '✗ must match carton size'}`;

  const pitch = (cfg.pitchMm + cfg.gapMm) / 1000;
  $('belt-derived').textContent = !sim.valid
    ? `cell pitch ${(pitch * 1000).toFixed(0)} mm`
    : sim.continuous
      ? `cell pitch ${(pitch * 1000).toFixed(0)} mm · continuous belt ${sim.beltSpeed.toFixed(2)} m/s ${sim.beltOk ? '≤' : '>'} max ${cfg.maxBeltSpeed.toFixed(2)} · drop overlaps motion (no belt-still drop)`
      : `cell pitch ${(pitch * 1000).toFixed(0)} mm · takt ${(cfg.tMove + cfg.tDrop).toFixed(2)} s · belt speed ${sim.beltSpeed.toFixed(2)} m/s ${sim.beltOk ? '≤' : '>'} max ${cfg.maxBeltSpeed.toFixed(2)}`;
  // drop time only stops the belt in indexed modes
  const dropOff = cfg.handoff === 'continuous';
  ['tDrop', 'tDrop-n'].forEach(id => { const e = $(id); if (e) e.disabled = dropOff; });
  const dropRow = $('tDrop') && $('tDrop').closest('.row');
  if (dropRow) dropRow.style.opacity = dropOff ? 0.45 : 1;
  // reflect the derived belt speed back into its input (unless the user is editing it)
  const bsEl = $('beltSpeed');
  if (bsEl && sim.valid && isFinite(sim.beltSpeed) && document.activeElement !== bsEl)
    bsEl.value = sim.beltSpeed.toFixed(2);

  if (playT > (sim.idealBatchTime || 0)) playT = 0;
  renderBacksolve();
  render();
}

function renderBacksolve() {
  const el = $('backsolve');
  el.style.whiteSpace = 'pre';
  if (!sim || !sim.valid) { el.className = 'recipe-sum'; el.textContent = '—'; return; }
  const ok = sim.targetMet, reach = sim.steadyMet;
  el.className = 'recipe-sum ' + (ok ? 'ok' : reach ? '' : 'bad');
  const lines = [
    `batch ${sim.sBox.toFixed(3)} · steady ${sim.steadySBox.toFixed(3)} s/SKU  ·  target ${cfg.targetT.toFixed(2)}`,
    ok ? `✓ target met` : reach ? `✓ met at steady — raise cartons/robot` : `✗ below target`,
  ];
  const sg = sim.suggest;
  if (sg && sg.feasible)
    lines.push(sim.continuous
      ? `run belt ≥ ${sg.beltSpeed.toFixed(2)} m/s (continuous)`
      : `set move ≤ ${sg.tMove.toFixed(2)} s → belt ${sg.beltSpeed.toFixed(2)} m/s`);
  else if (sg)
    lines.push(`✗ belt can't reach it — floor ${sg.floor.toFixed(3)} s/SKU (add robots / faster place / less push-off)`);
  el.textContent = lines.join('\n');
}

function fmt(x, d = 1) { return (isFinite(x) ? x : 0).toFixed(d); }
function escapeHtml(s) { return String(s).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch])); }

function renderCards() {
  const c = $('cards');
  if (!sim || !sim.valid) { c.innerHTML = `<div class="card bad"><div class="k">status</div><div class="v" style="font-size:13px">${sim ? escapeHtml(sim.message) : ''}</div></div>`; return; }
  const tgt = sim.targetMet ? '<span class="badge ok">meets target</span>'
    : sim.steadyMet ? '<span class="badge warn">meets at steady</span>'
    : '<span class="badge bad">below target</span>';
  const stgt = sim.steadyMet ? '<span class="badge ok">meets target</span>' : '<span class="badge bad">below target</span>';
  const blt = sim.beltOk ? '<span class="badge ok">ok</span>' : '<span class="badge bad">too fast</span>';
  c.innerHTML = `
    <div class="card ${sim.targetMet ? 'good' : (sim.steadyMet ? '' : 'bad')}"><div class="k">Output (batch avg)</div>
      <div class="v">${fmt(sim.sBox, 2)}<small> s/SKU</small> ${tgt}</div></div>
    <div class="card ${sim.steadyMet ? 'good' : 'bad'}"><div class="k">Output (steady)</div>
      <div class="v">${fmt(sim.steadySBox, 2)}<small> s/SKU</small> ${stgt}</div>
      <div class="k" style="text-transform:none;margin-top:3px">long run · ≈ ${fmt(sim.steadyCartonsPerHour, 0)}/h</div></div>
    <div class="card"><div class="k">Cartons / hour</div>
      <div class="v">${fmt(sim.cartonsPerHour, 0)}<small> /h</small></div></div>
    <div class="card"><div class="k">Batch time (${sim.totalCartons} cartons)</div>
      <div class="v">${fmt(sim.idealBatchTime, 1)}<small> s</small></div>
      <div class="k" style="text-transform:none;margin-top:3px">${sim.cartons} robots × ${sim.cartonsPerRobot}</div></div>
    <div class="card ${sim.beltOk ? '' : 'bad'}"><div class="k">Belt speed</div>
      <div class="v">${fmt(sim.beltSpeed, 2)}<small> m/s</small> ${blt}</div></div>
    ${sim.continuous
      ? `<div class="card"><div class="k">Belt (continuous)</div>
      <div class="v">${fmt(sim.beltSpeed, 2)}<small> m/s</small></div>
      <div class="k" style="text-transform:none;margin-top:3px">nonstop · ${fmt(sim.taktTime, 2)}s / cell · stops ${fmt(cfg.tPush, 1)}s to push</div></div>`
      : `<div class="card"><div class="k">Takt = move + drop</div>
      <div class="v">${fmt(cfg.tMove + cfg.tDrop, 2)}<small> s</small></div>
      <div class="k" style="text-transform:none;margin-top:3px">${fmt(cfg.tMove, 2)}s move + ${fmt(cfg.tDrop, 2)}s drop</div></div>`}
    <div class="card ${isFinite(sim.opUtil) && sim.opUtil > 1 ? 'bad' : ''}"><div class="k">Operator load</div>
      <div class="v">${fmt(sim.opUtil * 100, 0)}<small> %</small></div></div>`;
}

function render() {
  renderCards();
  if (!sim || !sim.valid) { clearCanvas(); $('gantt-svg').innerHTML = ''; renderWarnings(); renderMagTable(); return; }

  const t = playT;
  const advance = beltState(t).advance;
  const dischI = Math.floor(advance - sim.maxStation + 1e-9);
  $('clock').textContent = fmt(t, 1) + ' s';

  let cur = null;
  if (dischI >= 0 && dischI < sim.boxesPerSide) cur = sim.builds[Math.floor(dischI / cfg.cols)];
  if (cur) $('pos-pill').innerHTML = `Layer <b>${cur.layer + 1}/${cfg.layers}</b> · Carton <b>${cur.carton + 1}</b> at discharge`;
  else $('pos-pill').innerHTML = (dischI < 0) ? '<b>priming belt…</b>' : '<b>belt clear</b>';
  let placed = 0;
  for (let r = 0; r < cfg.cartons; r++) for (const iv of sim.robotBusy[r]) if (iv.end <= t + 1e-9) placed++;
  $('rate-pill').innerHTML = `layers placed <b>${placed}/${sim.builds.length}</b>`;

  drawStageCanvas(t);
  drawGantt(t);
  renderWarnings();
  renderMagTable();
}

/* ============================================================
   CANVAS STAGE (pan + zoom)
   ============================================================ */
let cv = null;                                   // { canvas, ctx, dpr, cssW, cssH }
const view = { scale: 1, panX: 0, panY: 0, init: false };

function setupCanvas() {
  const canvas = $('stage-canvas');
  if (!canvas) return;
  cv = { canvas, ctx: canvas.getContext('2d'), dpr: window.devicePixelRatio || 1, cssW: 0, cssH: 0 };
  resizeCanvas();
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('mousedown', onPanStart);
  window.addEventListener('mouseup', onPanEnd);
  window.addEventListener('mousemove', onPanMove);
  window.addEventListener('resize', () => { resizeCanvas(); redrawCanvas(); });
}
function resizeCanvas() {
  if (!cv) return;
  const rect = cv.canvas.getBoundingClientRect();
  cv.cssW = rect.width || 1100; cv.cssH = rect.height || 460;
  cv.dpr = window.devicePixelRatio || 1;
  cv.canvas.width = Math.round(cv.cssW * cv.dpr);
  cv.canvas.height = Math.round(cv.cssH * cv.dpr);
}
function clearCanvas() {
  if (!cv) return;
  cv.ctx.setTransform(cv.dpr, 0, 0, cv.dpr, 0, 0);
  cv.ctx.fillStyle = '#0c1117'; cv.ctx.fillRect(0, 0, cv.cssW, cv.cssH);
}
function redrawCanvas() { if (sim && sim.valid) drawStageCanvas(playT); else clearCanvas(); }
let panning = false, panLast = null;
function onPanStart(e) { panning = true; panLast = { x: e.clientX, y: e.clientY }; cv.canvas.style.cursor = 'grabbing'; }
function onPanEnd() { panning = false; if (cv) cv.canvas.style.cursor = 'grab'; }
function onPanMove(e) {
  if (!panning) return;
  view.panX += e.clientX - panLast.x; view.panY += e.clientY - panLast.y;
  panLast = { x: e.clientX, y: e.clientY }; redrawCanvas();
}
function onWheel(e) {
  e.preventDefault();
  const rect = cv.canvas.getBoundingClientRect();
  const mx = e.clientX - rect.left, my = e.clientY - rect.top;
  const ns = Math.max(0.12, Math.min(8, view.scale * Math.exp(-e.deltaY * 0.0015)));
  const k = ns / view.scale;
  view.panX = mx - (mx - view.panX) * k; view.panY = my - (my - view.panY) * k;
  view.scale = ns; redrawCanvas();
}
function fitView(worldW, worldH) {
  const m = 24;
  const s = Math.min((cv.cssW - 2 * m) / worldW, (cv.cssH - 2 * m) / worldH);
  view.scale = s;
  view.panX = m + (cv.cssW - 2 * m - worldW * s) / 2;
  view.panY = m + (cv.cssH - 2 * m - worldH * s) / 2;
  view.init = true;
}
function resetView() { view.init = false; redrawCanvas(); }
function zoomBy(factor) {
  const ns = Math.max(0.12, Math.min(8, view.scale * factor));
  const k = ns / view.scale, cx = cv.cssW / 2, cy = cv.cssH / 2;
  view.panX = cx - (cx - view.panX) * k; view.panY = cy - (cy - view.panY) * k;
  view.scale = ns; redrawCanvas();
}

/* canvas drawing helpers (world coords; transform already applied) */
function cRectPath(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function cBox(ctx, x, y, w, h, fill, stroke, lw, r) {
  cRectPath(ctx, x, y, w, h, r || 0);
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  if (stroke) { ctx.lineWidth = lw || 1; ctx.strokeStyle = stroke; ctx.stroke(); }
}
function cTxt(ctx, s, x, y, color, size, align, weight) {
  ctx.fillStyle = color; ctx.font = `${weight || ''} ${size}px ui-monospace, Menlo, monospace`;
  ctx.textAlign = align || 'center'; ctx.textBaseline = 'middle'; ctx.fillText(s, x, y);
}

/* dispatch to the renderer for the active handoff mode */
function drawStageCanvas(t) {
  if (!cv) return;
  if (cfg.handoff === 'sync' || cfg.handoff === 'continuous') drawSyncCanvas(t);
  else drawPassbyCanvas(t);
}

/* draw the two magazine belts (left) — magazines, drops, SKUs flowing to the
   discharge. Shared by both modes. Returns nothing; draws in world coords. */
function drawMagazineBelts(ctx, t, P) {
  const { sides, cols, nV, CELL, beltY, worldX, boxW, DISCHARGE_X, advance, curTakt, beltLeftX, beltRightX } = P;
  const colorOf = v => cfg.variants[v].color;
  for (let s = 0; s < sides; s++) {
    const y = beltY(s);
    cBox(ctx, beltLeftX, y - boxW / 2 - 8, beltRightX - beltLeftX, boxW + 16, '#11181f', '#222d3a', 1, 6);
    ctx.setLineDash([4, 4]); ctx.strokeStyle = '#3a4757'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(DISCHARGE_X, y - boxW / 2 - 12); ctx.lineTo(DISCHARGE_X, y + boxW / 2 + 12); ctx.stroke();
    ctx.setLineDash([]);
    cTxt(ctx, `SIDE ${s === 0 ? 'L' : (s === 1 ? 'R' : s + 1)} — one-way belt →`, beltLeftX + 4, y - boxW / 2 - 20, '#8b98a8', 13, 'left');
    if (s === 0) cTxt(ctx, 'discharge →', DISCHARGE_X + 6, y - boxW / 2 - 20, '#54627a', 12, 'left');

    const active = new Set();
    for (let i = 0; i < sim.boxesPerSide; i++) if (sim.dropTaktOf(s, i) === curTakt) active.add(sim.stream[s][i]);
    const magH = CELL * 1.0;
    const magY = (s === sides - 1 && sides > 1) ? y + boxW / 2 + 14 : y - boxW / 2 - 14 - magH;
    const chuteDown = (s === sides - 1 && sides > 1);
    for (let v = 0; v < nV; v++) {
      const x = worldX(sim.stationDist(v)) - boxW / 2;
      let drops = 0;
      for (let i = 0; i < sim.boxesPerSide; i++) if (sim.stream[s][i] === v && sim.dropTaktOf(s, i) <= curTakt) drops++;
      const lvl = sim.cap - (drops % sim.cap || (drops > 0 ? sim.cap : 0));
      const frac = Math.max(0, Math.min(1, lvl / sim.cap)), on = active.has(v);
      cBox(ctx, x, magY, boxW, magH, '#11181f', on ? '#4ea1ff' : '#2f3b4a', on ? 3 : 1.4, 5);
      cBox(ctx, x + 3, magY + magH - frac * (magH - 6) - 3, boxW - 6, frac * (magH - 6), colorOf(v), null, 0, 3);
      cTxt(ctx, cfg.variants[v].name, x + boxW / 2, magY + magH / 2, '#fff', 18, 'center', '700');
      if (on) {
        const cxv = worldX(sim.stationDist(v));
        ctx.setLineDash([4, 4]); ctx.strokeStyle = '#4ea1ff'; ctx.beginPath();
        ctx.moveTo(cxv, chuteDown ? magY : magY + magH); ctx.lineTo(cxv, chuteDown ? y + boxW / 2 + 8 : y - boxW / 2 - 8); ctx.stroke(); ctx.setLineDash([]);
      }
    }
    // SKUs flowing on the belt (dropped, not yet pulled)
    for (let i = 0; i < sim.boxesPerSide; i++) {
      const build = Math.floor(i / cols);
      if (t >= sim.buildPullTime[build]) continue;
      if (curTakt < sim.dropTaktOf(s, i)) continue;
      const x = worldX(sim.dischargeTakt(i) - advance);
      if (x < beltLeftX - CELL || x > beltRightX + CELL) continue;
      const v = sim.stream[s][i];
      cBox(ctx, x - boxW / 2, y - boxW / 2, boxW, boxW, colorOf(v), '#0c1117', 1.5, 5);
      cTxt(ctx, cfg.variants[v].name, x, y, '#04121f', 18, 'center', '700');
    }
  }
}

/* PASS-BY: the whole machine, drawn at full size; pan/zoom navigates it */
function drawPassbyCanvas(t) {
  if (!cv) return;
  const ctx = cv.ctx, dpr = cv.dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#0c1117'; ctx.fillRect(0, 0, cv.cssW, cv.cssH);

  const sides = cfg.sides, cols = cfg.cols, nV = cfg.variants.length, cartons = cfg.cartons;
  const advance = beltState(t).advance, curTakt = Math.floor(advance + 1e-9);

  // ---- world layout ----
  const CELL = 56;
  const beltY = s => 150 + s * 150;
  const lastBeltY = beltY(sides - 1);
  const magLeft = 80;
  const cellMaxW = sim.maxStation + 0.7;
  const DISCHARGE_X = magLeft + cellMaxW * CELL;
  const worldX = c => DISCHARGE_X - c * CELL;
  const boxW = CELL * 0.86;
  const bc = 36, bgap = 3;                                   // robot block cells
  const blockW = cols * bc + (cols - 1) * bgap, blockH = sides * bc + (sides - 1) * bgap;
  const wBlockY = lastBeltY + 96;                             // waiting/station blocks (below belts)
  const stnDX = (cols + 1.6) * CELL;                         // station offset, right of waiting
  const ringR = 38, ringCy = wBlockY + blockH + 78;
  const pullXOf = r => worldX(sim.cR(r));
  const beltLeftX = worldX(cellMaxW) - CELL * 0.4;
  const beltRightX = pullXOf(cartons - 1) + stnDX + blockW / 2 + 50;
  const worldW = beltRightX + 30;
  const worldH = ringCy + ringR + 30;
  const tPush = Math.max(0.02, cfg.tPush);

  if (!view.init) fitView(worldW, worldH);
  ctx.setTransform(dpr * view.scale, 0, 0, dpr * view.scale, dpr * view.panX, dpr * view.panY);

  const colorOf = v => cfg.variants[v].color;

  // ---- belts ----
  for (let s = 0; s < sides; s++) {
    const y = beltY(s);
    cBox(ctx, beltLeftX, y - boxW / 2 - 8, beltRightX - beltLeftX, boxW + 16, '#11181f', '#222d3a', 1, 6);
    ctx.setLineDash([4, 4]); ctx.strokeStyle = '#3a4757'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(DISCHARGE_X, y - boxW / 2 - 12); ctx.lineTo(DISCHARGE_X, y + boxW / 2 + 12); ctx.stroke();
    ctx.setLineDash([]);
    cTxt(ctx, `SIDE ${s === 0 ? 'L' : (s === 1 ? 'R' : s + 1)} — one-way belt →`, beltLeftX + 4, y - boxW / 2 - 20, '#8b98a8', 13, 'left');
    if (s === 0) cTxt(ctx, 'discharge → robots', DISCHARGE_X + 6, y - boxW / 2 - 20, '#54627a', 12, 'left');

    // active magazines this takt
    const active = new Set();
    for (let i = 0; i < sim.boxesPerSide; i++) if (sim.dropTaktOf(s, i) === curTakt) active.add(sim.stream[s][i]);
    // magazines (above L belt, below R belt)
    const magH = CELL * 1.0;
    const magY = (s === sides - 1 && sides > 1) ? y + boxW / 2 + 14 : y - boxW / 2 - 14 - magH;
    const chuteToBelt = (s === sides - 1 && sides > 1);
    for (let v = 0; v < nV; v++) {
      const x = worldX(sim.stationDist(v)) - boxW / 2;
      let drops = 0;
      for (let i = 0; i < sim.boxesPerSide; i++) if (sim.stream[s][i] === v && sim.dropTaktOf(s, i) <= curTakt) drops++;
      const lvl = sim.cap - (drops % sim.cap || (drops > 0 ? sim.cap : 0));
      const frac = Math.max(0, Math.min(1, lvl / sim.cap)), on = active.has(v);
      cBox(ctx, x, magY, boxW, magH, '#11181f', on ? '#4ea1ff' : '#2f3b4a', on ? 3 : 1.4, 5);
      cBox(ctx, x + 3, magY + magH - frac * (magH - 6) - 3, boxW - 6, frac * (magH - 6), colorOf(v), null, 0, 3);
      cTxt(ctx, cfg.variants[v].name, x + boxW / 2, magY + magH / 2, '#fff', 18, 'center', '700');
      if (on) {
        const cxv = worldX(sim.stationDist(v));
        ctx.setLineDash([4, 4]); ctx.strokeStyle = '#4ea1ff'; ctx.beginPath();
        ctx.moveTo(cxv, chuteToBelt ? magY : magY + magH); ctx.lineTo(cxv, chuteToBelt ? y + boxW / 2 + 8 : y - boxW / 2 - 8); ctx.stroke(); ctx.setLineDash([]);
      }
    }

    // SKUs flowing on the belt (dropped, not yet pulled)
    for (let i = 0; i < sim.boxesPerSide; i++) {
      const build = Math.floor(i / cols);
      if (t >= sim.buildPullTime[build]) continue;          // already pulled off
      if (curTakt < sim.dropTaktOf(s, i)) continue;          // not dropped yet
      const x = worldX(sim.dischargeTakt(i) - advance);
      if (x < beltLeftX - CELL || x > beltRightX + CELL) continue;
      const v = sim.stream[s][i];
      cBox(ctx, x - boxW / 2, y - boxW / 2, boxW, boxW, colorOf(v), '#0c1117', 1.5, 5);
      cTxt(ctx, cfg.variants[v].name, x, y, '#04121f', 18, 'center', '700');
    }
  }

  // ---- robots in series (waiting block → station block → robot) ----
  const drawBlock = (cx, topY, L, dim) => {
    const bx = cx - blockW / 2;
    ctx.globalAlpha = dim ? 0.4 : 1;
    for (let sd = 0; sd < sides; sd++) for (let cl = 0; cl < cols; cl++) {
      const vi = sim.layout[L][sd][cl];
      cBox(ctx, bx + cl * (bc + bgap), topY + sd * (bc + bgap), bc, bc, colorOf(vi), '#0c1117', 1, 3);
      if (!dim) cTxt(ctx, cfg.variants[vi].name, bx + cl * (bc + bgap) + bc / 2, topY + sd * (bc + bgap) + bc / 2, '#04121f', bc * 0.5, 'center', '700');
    }
    ctx.globalAlpha = 1;
  };
  const blockOutline = (cx, hot) => {
    if (hot) { cBox(ctx, cx - blockW / 2 - 4, wBlockY - 4, blockW + 8, blockH + 8, '#13202e', '#4ea1ff', 1.5, 4); }
    else { ctx.setLineDash([4, 4]); cBox(ctx, cx - blockW / 2 - 4, wBlockY - 4, blockW + 8, blockH + 8, null, '#26313f', 1.2, 4); ctx.setLineDash([]); }
  };

  for (let r = 0; r < cartons; r++) {
    const pullX = pullXOf(r);
    const waitCx = pullX, stnCx = pullX + stnDX, robotCx = (waitCx + stnCx) / 2;

    // active pulled layers for this robot (in hand-off / waiting / station)
    let placing = null;
    const onWait = [], onStation = [], handing = [];
    for (const pl of sim.pulls[r]) {
      if (t < pl.tp || t >= pl.placeEnd) continue;
      const handoffEnd = pl.tp + tPush;
      const stationStart = Math.max(pl.placeStart, handoffEnd);
      if (t < handoffEnd) handing.push({ pl, f: (t - pl.tp) / tPush });
      else if (t < stationStart) onWait.push(pl);
      else onStation.push(pl);
      if (t >= pl.placeStart && t < pl.placeEnd) placing = pl;
    }

    // pull-off marker line from belt down to waiting block
    if (handing.length) {
      ctx.setLineDash([5, 5]); ctx.strokeStyle = '#4ea1ff'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(pullX, beltY(0) - boxW / 2); ctx.lineTo(pullX, wBlockY); ctx.stroke(); ctx.setLineDash([]);
    }

    // blocks
    cTxt(ctx, 'waiting', waitCx, wBlockY - 16, '#54627a', 13, 'center');
    blockOutline(waitCx, onWait.length > 0);
    for (const pl of onWait) drawBlock(waitCx, wBlockY, pl.layer, false);

    cTxt(ctx, 'station', stnCx, wBlockY - 16, '#54627a', 13, 'center');
    blockOutline(stnCx, onStation.length > 0);
    for (const pl of onStation) drawBlock(stnCx, wBlockY, pl.layer, pl === placing);
    // advancing arrow waiting → station
    if (onStation.length && placing && (t - placing.placeStart) < tPush + 0.05)
      cTxt(ctx, '→', (waitCx + stnCx) / 2, wBlockY + blockH / 2, '#4ea1ff', 30, 'center', '700');

    // hand-off block dropping belt → waiting
    for (const h of handing) {
      const yy = beltY(0) + h.f * (wBlockY - beltY(0));
      drawBlock(waitCx, yy, h.pl.layer, false);
      cTxt(ctx, '▼', waitCx, beltY(sides - 1) + 30, '#4ea1ff', 18, 'center');
    }

    // robot ring (under the station)
    ctx.beginPath(); ctx.arc(robotCx, ringCy, ringR, 0, Math.PI * 2);
    ctx.fillStyle = placing ? 'rgba(255,92,92,.14)' : 'rgba(63,208,122,.14)'; ctx.fill();
    ctx.lineWidth = 7; ctx.strokeStyle = '#11181f'; ctx.stroke();
    if (placing) {
      const prog = Math.max(0, Math.min(1, (t - placing.placeStart) / (placing.placeEnd - placing.placeStart)));
      ctx.beginPath(); ctx.arc(robotCx, ringCy, ringR, -Math.PI / 2, -Math.PI / 2 + prog * Math.PI * 2);
      ctx.lineWidth = 7; ctx.strokeStyle = '#ff5c5c'; ctx.lineCap = 'round'; ctx.stroke(); ctx.lineCap = 'butt';
      cTxt(ctx, (placing.placeEnd - t).toFixed(1) + 's', robotCx, ringCy, '#ff8c8c', 17, 'center', '700');
    } else {
      ctx.beginPath(); ctx.arc(robotCx, ringCy, ringR, 0, Math.PI * 2); ctx.lineWidth = 7; ctx.strokeStyle = '#3fd07a'; ctx.stroke();
      cTxt(ctx, 'ready', robotCx, ringCy, '#3fd07a', 15, 'center', '700');
    }
    cTxt(ctx, `Robot ${r + 1} · Carton ${r + 1}`, robotCx, ringCy + ringR + 18, '#8b98a8', 14, 'center');
  }
}

/* SYNC: same one-belt-past-robots-in-series layout as pass-by, with the whole
   chain of layers flowing along the belt. The robots are packed `cols` cells
   apart so a full set of `cartons` contiguous layers lines up under all robots
   at the same instant; the belt then freezes and ALL robots push their layer
   off together (synchronized) and place in parallel. */
function drawSyncCanvas(t) {
  if (!cv) return;
  const ctx = cv.ctx, dpr = cv.dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#0c1117'; ctx.fillRect(0, 0, cv.cssW, cv.cssH);

  const sides = cfg.sides, cols = cfg.cols, nV = cfg.variants.length, cartons = cfg.cartons;
  const advance = beltState(t).advance, curTakt = Math.floor(advance + 1e-9);

  // ---- world layout (one belt past the robots; robots packed `cols` apart) ----
  const CELL = 56;
  const beltY = s => 150 + s * 150;
  const lastBeltY = beltY(sides - 1);
  const magLeft = 80;
  const cellMaxW = sim.maxStation + 0.7;
  const DISCHARGE_X = magLeft + cellMaxW * CELL;
  const worldX = c => DISCHARGE_X - c * CELL;
  const boxW = CELL * 0.86;
  // robot r owns carton r; at the synchronized freeze its layer's lead box sits
  // at belt cell (r − cartons)·cols, so the contiguous chain lands under every
  // robot at once. Robot 1 (first in each set) ends up furthest downstream.
  const cRsync = r => (r - cartons) * cols;
  const bc = 36, bgap = 3;
  const blockW = cols * bc + (cols - 1) * bgap, blockH = sides * bc + (sides - 1) * bgap;
  // robots packed cols apart → no horizontal room for two blocks; stack the
  // waiting buffer above the station, both directly under the robot's belt cell.
  const waitY = lastBeltY + 56;                       // waiting buffer (just below belt)
  const stnY = waitY + blockH + 42;                   // station (below waiting)
  const ringR = 34, ringCy = stnY + blockH + 64;
  const pullXOf = r => worldX(cRsync(r));
  const beltLeftX = worldX(cellMaxW) - CELL * 0.4;
  const beltRightX = pullXOf(0) + blockW / 2 + 60;    // robot 0 is furthest downstream
  const worldW = beltRightX + 30;
  const worldH = ringCy + ringR + 30;
  const tPush = Math.max(0.02, cfg.tPush);

  if (!view.init) fitView(worldW, worldH);
  ctx.setTransform(dpr * view.scale, 0, 0, dpr * view.scale, dpr * view.panX, dpr * view.panY);

  // magazine belts + the flowing chain (shared layout with pass-by)
  drawMagazineBelts(ctx, t, { sides, cols, nV, CELL, beltY, worldX, boxW, DISCHARGE_X, advance, curTakt, beltLeftX, beltRightX });

  const colorOf = v => cfg.variants[v].color;
  const drawBlock = (cx, topY, L, dim) => {
    const bx = cx - blockW / 2;
    ctx.globalAlpha = dim ? 0.4 : 1;
    for (let sd = 0; sd < sides; sd++) for (let cl = 0; cl < cols; cl++) {
      const vi = sim.layout[L][sd][cl];
      cBox(ctx, bx + cl * (bc + bgap), topY + sd * (bc + bgap), bc, bc, colorOf(vi), '#0c1117', 1, 3);
      if (!dim) cTxt(ctx, cfg.variants[vi].name, bx + cl * (bc + bgap) + bc / 2, topY + sd * (bc + bgap) + bc / 2, '#04121f', bc * 0.5, 'center', '700');
    }
    ctx.globalAlpha = 1;
  };
  const blockOutline = (cx, topY, hot) => {
    if (hot) cBox(ctx, cx - blockW / 2 - 4, topY - 4, blockW + 8, blockH + 8, '#13202e', '#4ea1ff', 1.5, 4);
    else { ctx.setLineDash([4, 4]); cBox(ctx, cx - blockW / 2 - 4, topY - 4, blockW + 8, blockH + 8, null, '#26313f', 1.2, 4); ctx.setLineDash([]); }
  };

  // is a synchronized push-down happening right now?
  const pushTimes = (sim.pulls[0] || []).map(p => p.tp);
  let flash = false;
  for (const pt of pushTimes) if (t >= pt && t < pt + Math.min(0.6, tPush + 0.2)) { flash = true; break; }

  const title = cfg.handoff === 'continuous'
    ? `CONTINUOUS BELT @ ${sim.beltSpeed.toFixed(2)} m/s — runs nonstop, only freezes to push all ${cartons} layers into WAITING`
    : `INDEXED BELT — stages all ${cartons} layers, then one freeze pushes them all into WAITING together`;
  cTxt(ctx, `${title}${flash ? '   ▼ PUSH' : ''}`, beltLeftX + 4, waitY - 30, '#8b98a8', 14, 'left');

  for (let r = 0; r < cartons; r++) {
    const pullX = pullXOf(r);

    // this robot may have one layer being pushed / waiting and another placing
    let handing = null, onWait = null, placing = null;
    for (const pl of sim.pulls[r]) {
      if (t < pl.tp || t >= pl.placeEnd) continue;
      if (t < pl.waitStart) handing = { pl, f: (t - pl.tp) / tPush };  // belt → waiting (push-off)
      else if (t < pl.placeStart) onWait = pl;                          // sitting in the waiting buffer
      else placing = pl;                                                // advanced to station, robot placing
    }

    // pull-off marker from belt down to the waiting buffer while pushing
    if (handing) {
      ctx.setLineDash([5, 5]); ctx.strokeStyle = '#4ea1ff'; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(pullX, beltY(0) - boxW / 2); ctx.lineTo(pullX, waitY); ctx.stroke(); ctx.setLineDash([]);
    }

    // waiting block
    cTxt(ctx, 'waiting', pullX, waitY - 14, '#54627a', 12, 'center');
    blockOutline(pullX, waitY, !!(onWait || handing));
    if (onWait) drawBlock(pullX, waitY, onWait.layer, false);
    if (handing) {
      const yy = beltY(0) + handing.f * (waitY - beltY(0));
      drawBlock(pullX, yy, handing.pl.layer, false);
      cTxt(ctx, '▼', pullX, beltY(sides - 1) + 28, '#4ea1ff', 18, 'center', '700');
    }

    // station block
    cTxt(ctx, 'station', pullX, stnY - 14, '#54627a', 12, 'center');
    blockOutline(pullX, stnY, !!placing);
    if (placing) drawBlock(pullX, stnY, placing.layer, false);
    // advancing waiting → station at the moment placement starts
    if (placing && (t - placing.placeStart) < Math.min(0.5, tPush + 0.15))
      cTxt(ctx, '▼', pullX, (waitY + blockH + stnY) / 2, '#4ea1ff', 18, 'center', '700');

    // robot ring
    ctx.beginPath(); ctx.arc(pullX, ringCy, ringR, 0, Math.PI * 2);
    ctx.fillStyle = placing ? 'rgba(255,92,92,.14)' : 'rgba(63,208,122,.14)'; ctx.fill();
    ctx.lineWidth = 7; ctx.strokeStyle = '#11181f'; ctx.stroke();
    if (placing) {
      const prog = Math.max(0, Math.min(1, (t - placing.placeStart) / (placing.placeEnd - placing.placeStart)));
      ctx.beginPath(); ctx.arc(pullX, ringCy, ringR, -Math.PI / 2, -Math.PI / 2 + prog * Math.PI * 2);
      ctx.lineWidth = 7; ctx.strokeStyle = '#ff5c5c'; ctx.lineCap = 'round'; ctx.stroke(); ctx.lineCap = 'butt';
      cTxt(ctx, (placing.placeEnd - t).toFixed(1) + 's', pullX, ringCy - 4, '#ff8c8c', 15, 'center', '700');
      cTxt(ctx, 'L' + (placing.layer + 1), pullX, ringCy + 12, '#8b98a8', 11, 'center');
    } else {
      ctx.beginPath(); ctx.arc(pullX, ringCy, ringR, 0, Math.PI * 2); ctx.lineWidth = 7; ctx.strokeStyle = '#3fd07a'; ctx.stroke();
      cTxt(ctx, 'ready', pullX, ringCy, '#3fd07a', 14, 'center', '700');
    }
    const act = placing || onWait || (handing && handing.pl);
    const seq = act ? `carton ${Math.floor(act.carton / sim.cartons) + 1}/${sim.cartonsPerRobot}` : `${sim.cartonsPerRobot} carton${sim.cartonsPerRobot > 1 ? 's' : ''}`;
    cTxt(ctx, `Robot ${r + 1} · ${seq}`, pullX, ringCy + ringR + 16, '#8b98a8', 13, 'center');
  }
}

/* ---------------- discharge-stream gantt ---------------- */
function drawGantt(t) {
  const W = 1180, pad = 6;
  const total = sim.idealBatchTime || 1;
  const sx = v => pad + (v / total) * (W - pad * 2);
  const p = [];
  for (let i = 0; i < sim.boxesPerSide; i++) {
    const x0 = sx(timeAtAdvance(sim.dischargeTakt(i)));
    const x1 = sx(timeAtAdvance(sim.dischargeTakt(i) + 1));
    const v = sim.stream[0][i];
    const w = Math.max(1, x1 - x0 - 0.5);
    p.push(`<rect x="${x0}" y="16" width="${w}" height="44" fill="${cfg.variants[v].color}" opacity="0.9"><title>SKU ${i + 1}: ${cfg.variants[v].name}</title></rect>`);
    if (i % cfg.cols === 0 && i > 0) p.push(`<line x1="${x0}" y1="12" x2="${x0}" y2="64" stroke="#0c1117" stroke-width="1.5"/>`);
  }
  const ticks = 6;
  for (let i = 0; i <= ticks; i++) { const tv = total * i / ticks, x = sx(tv);
    p.push(`<line x1="${x}" y1="62" x2="${x}" y2="68" stroke="#3a4757"/>`);
    p.push(`<text x="${x}" y="82" text-anchor="middle" fill="#8b98a8" font-size="10" font-family="monospace">${tv.toFixed(0)}s</text>`); }
  const px = sx(Math.min(t, total));
  p.push(`<line x1="${px}" y1="8" x2="${px}" y2="66" stroke="#fff" stroke-width="2"/>`);
  p.push(`<polygon points="${px - 5},8 ${px + 5},8 ${px},14" fill="#fff"/>`);
  $('gantt-svg').innerHTML = p.join('');
}

function renderWarnings() {
  const el = $('warnings');
  if (!sim || !sim.valid) { el.innerHTML = `<div class="warn-item bad">${sim ? escapeHtml(sim.message) : ''}</div>`; return; }
  const items = [];

  if (sim.targetMet) {
    items.push(`<div class="warn-item ok"><b>Target met.</b> batch avg ${sim.sBox.toFixed(2)} s/SKU ≈ ${fmt(sim.cartonsPerHour, 0)} cartons/h (steady ${sim.steadySBox.toFixed(2)}).</div>`);
  } else if (sim.steadyMet) {
    items.push(`<div class="warn-item"><b>Target reached at steady state.</b> This batch averages ${sim.sBox.toFixed(2)} s/SKU (startup included), but the long-run rate ${sim.steadySBox.toFixed(2)} s/SKU meets target ${cfg.targetT.toFixed(2)}. Raise <b>cartons per robot</b> (now ${cfg.cartonsPerRobot}) so the one-time startup amortises away.</div>`);
  } else {
    const sg = sim.suggest;
    const tip = sg && sg.feasible
      ? (sim.continuous
          ? `Run the belt at ≥ ${sg.beltSpeed.toFixed(2)} m/s (continuous).`
          : `Set conveyor move ≤ ${sg.tMove.toFixed(2)} s (belt ${sg.beltSpeed.toFixed(2)} m/s).`)
      : `Even at steady state the rate is ${sim.steadySBox.toFixed(2)} s/SKU — belt speed alone can't reach it. Add robots, speed up placement, or lower push-off time.`;
    items.push(`<div class="warn-item bad"><b>Below target.</b> ${sim.sBox.toFixed(2)} s/SKU (steady ${sim.steadySBox.toFixed(2)}) vs target ${cfg.targetT.toFixed(2)}. ${tip}</div>`);
  }

  if (!sim.beltOk)
    items.push(`<div class="warn-item bad"><b>Belt too fast.</b> Sequencing needs ${sim.beltSpeed.toFixed(2)} m/s but max is ${cfg.maxBeltSpeed.toFixed(2)} m/s. Increase takt time, reduce pitch/gap, or accept lower throughput.</div>`);

  const starved = sim.mags.filter(m => m.fires > 0 && !m.singleOpOk);
  if (starved.length) {
    const list = starved.map(m => `${m.name}/${m.side === 0 ? 'L' : 'R'} (empties every ${fmt(m.emptyEvery, 1)}s vs ${cfg.tRefill}s refill)`).join(', ');
    items.push(`<div class="warn-item bad"><b>Magazines drain faster than one operator can refill:</b> ${list}. Add a 2nd magazine for that variant on that side, raise capacity, or refill faster.</div>`);
  }

  if (isFinite(sim.opUtil) && sim.opUtil > 1)
    items.push(`<div class="warn-item"><b>Operators understaffed.</b> Refilling needs ≈ ${(sim.opUtil * 100).toFixed(0)}% of operator time — recommend ≈ ${sim.recommendedOps} (have ${cfg.operators}).</div>`);
  else if (cfg.operators > 0 && sim.totalRefills > 0)
    items.push(`<div class="warn-item ok"><b>Operator load OK.</b> ${sim.totalRefills} refills over the batch ≈ ${(sim.opUtil * 100).toFixed(0)}% of ${cfg.operators}-operator time.</div>`);

  if (sim.continuous && sim.pushWait > 0.5)
    items.push(`<div class="warn-item"><b>Push-off is the only belt stop.</b> The belt runs nonstop except ${cfg.cartons === 1 ? '' : sim.layers + ' × '}${cfg.tPush.toFixed(1)}s push freezes → ${sim.pushWait.toFixed(1)}s belt-still over the batch. Everything else (the drop) overlaps belt motion.</div>`);
  else if (sim.pushWait > 0.5)
    items.push(`<div class="warn-item"><b>Push-off slower than the drop.</b> Each push-off holds the belt still for ${cfg.tPush.toFixed(1)}s vs a ${cfg.tDrop.toFixed(1)}s drop → +${sim.pushWait.toFixed(1)}s of belt standstill over the batch. Lower the push-off time, or run continuous mode so the drop never stops the belt.</div>`);

  if (sim.robotGates)
    items.push(`<div class="warn-item"><b>Robots are the bottleneck.</b> The belt delivers every layer by ${sim.beltDoneTime.toFixed(1)}s, but placing (${cfg.tLayer}s each, every ${cfg.cartons}th layer per robot) only finishes at ${sim.allDoneTime.toFixed(1)}s. Speed up placement or add robots.${sim.totalWait > 0.5 ? ` Belt also held ${sim.totalWait.toFixed(1)}s by full buffers.` : ''}</div>`);
  else if (sim.totalWait > 0.5)
    items.push(`<div class="warn-item"><b>Some belt hold.</b> Full robot buffers stalled the belt ${sim.totalWait.toFixed(1)}s over the batch.</div>`);
  else
    items.push(`<div class="warn-item ok"><b>Robots keep up.</b> The waiting-buffer at each robot absorbs the ${cfg.tLayer}s placement; the belt streams and robots place in parallel.</div>`);

  items.push(`<div class="warn-item ok"><b>Sequencing feasible one-way.</b> Staggered magazine drops place any mix without reversing the belt — priming latency ${(sim.maxStation * sim.taktTime).toFixed(1)} s.</div>`);

  el.innerHTML = items.join('');
}

function renderMagTable() {
  const el = $('mag-table');
  if (!sim || !sim.valid) { el.innerHTML = ''; return; }
  let rows = '';
  for (const m of sim.mags) rows += `<tr>
      <td><span class="swatch" style="background:${m.color}"></span>${escapeHtml(m.name)} / ${m.side === 0 ? 'L' : (m.side === 1 ? 'R' : m.side + 1)}</td>
      <td>${m.fires}</td><td>${m.fires ? fmt(m.rate, 2) : '–'}</td>
      <td>${isFinite(m.emptyEvery) ? fmt(m.emptyEvery, 1) : '∞'}</td><td>${m.refillsNeeded}</td>
      <td class="${m.fires === 0 ? '' : (m.singleOpOk ? 'st-ok' : 'st-bad')}">${m.fires === 0 ? '–' : (m.singleOpOk ? 'ok' : 'starves')}</td></tr>`;
  el.innerHTML = `<table class="mags"><tr><th>Magazine</th><th>fires</th><th>SKU/s</th><th>empties (s)</th><th>refills</th><th>1-op?</th></tr>${rows}</table>`;
}

/* ============================================================
   PLAYBACK
   ============================================================ */
function setSpeed(v) {
  speed = v;
  const sl = $('speed');
  if (+sl.value !== v) sl.value = v;
  $('speed-v').textContent = v + '×';
  document.querySelectorAll('.speedbtns button').forEach(b => b.classList.toggle('active', +b.dataset.speed === v));
}

function setPlaying(v) {
  playing = v; $('play').textContent = v ? '⏸ Pause' : '▶ Play';
  if (v) { lastTs = performance.now(); requestAnimationFrame(loop); }
}
function togglePlay() {
  if (!sim || !sim.valid) return;
  if (!playing && playT >= sim.idealBatchTime) playT = 0;
  setPlaying(!playing);
}
function loop(ts) {
  if (!playing) return;
  playT += (ts - lastTs) / 1000 * speed; lastTs = ts;
  if (playT >= sim.idealBatchTime) { playT = sim.idealBatchTime; setPlaying(false); render(); return; }
  render(); requestAnimationFrame(loop);
}
function stepOnce() {
  if (!sim || !sim.valid) return;
  setPlaying(false);
  playT = Math.min(sim.idealBatchTime, playT + sim.taktTime);
  render();
}

/* ============================================================ */
if (typeof window !== 'undefined') {
  window.addEventListener('DOMContentLoaded', () => {
    initControls();
    setupCanvas();
    setSpeed(speed);
    recompute();
  });
}
if (typeof module !== 'undefined' && typeof window === 'undefined') {
  module.exports = { runSimulation, spreadSequence, defaultCfg };
}
