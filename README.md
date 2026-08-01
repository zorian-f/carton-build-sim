# Magazine Sequencing Simulator

A feasibility / sequencing tool for the mixed-carton build cell. Hand-loaded
**magazines** drop single SKUs onto a **one-way side belt**; the belt indexes
the boxes to the robot, which places a **layer** into the **carton**.

This is a **sequencing model, not a physics simulation** — it answers
*"given these step-time estimates and this recipe, what throughput and belt
speed do we get, can we sequence any mix without reversing the belt, and where
is the bottleneck?"*

## Demo

[![Magazine sequencing simulator running a full batch](media/simulation.gif)](media/simulation.mp4)

*A full 6-carton (180-SKU) batch of the bundled default scenario — a 7-product
recipe in a 30-unit carton, a continuous belt at 0.20 m/s, and a 20 s robot place
time. The preview is sped up; click it for the full-resolution video
([MP4](media/simulation.mp4)).*

## Run it

Open `index.html` in any modern browser (double-click, or `open index.html`).
No install, no server, no dependencies. A single-file build,
`magazine-sequencing-simulator.standalone.html`, bundles the model, UI, and styles
into one HTML file you can open on its own.

## The model

- Carton = **5 layers × 2 rows × 3 SKUs = 30 SKUs** (the default geometry; all of
  it is configurable). SKU = 185 × 120 × 39 mm.
- Any number of **variants**, mixed per a **recipe** whose counts sum to the carton
  size. The bundled default ships with **7 products** in the 30-unit carton.
- **One magazine per variant per side** (e.g. 7 variants → 14 magazines), in
  **fixed order** along each belt: **A at the front (discharge / robot end) … the
  last variant at the back**.
- **One shared line feeds all 6 robots/cartons.** Each layer is built 6× → a
  batch = 6 × 30 = 180 SKUs. Both sides run in parallel.
- Each side belt is **one-directional — it never reverses.**

## Staggered-stream sequencing (the key idea)

Because the belt only moves forward, you sequence by **drop timing**, not belt
direction. Number each magazine by its distance from the discharge in box
pitches (A = 1 … back magazine = N). A box that should leave at stream position `i` from a
magazine `d` pitches back is dropped at:

```
drop takt(i) = i − d        (discharge takt = i + maxStation)
```

Back magazines drop **earlier**, front magazines **later**, so the boxes
converge into one **contiguous, correctly-ordered chain** at the robot — for
**any mix, with no belt reversal.** (Verified in the model: the reconstructed
discharge order always equals the intended stream order.) Random/simultaneous
dropping is what causes gaps and wrong order; the staggered schedule fixes it.

Consequences:
- Throughput is **takt-limited**: one SKU per takt per side, both sides parallel.
- A **repeated variant costs no extra time** (its boxes simply drop at two
  different takts).
- One-time **priming latency** = `maxStation × takt` before the first discharge.

### Belt speed & throughput

```
takt        = conveyor move time + SKU drop time
cell pitch  = SKU pitch + gap
belt speed  = cell pitch ÷ move time           [m/s]   (only while indexing; flagged vs a max)
batch time  = time until all cartons are placed   (max of belt rate, robot rate)
output      = batch time ÷ total SKUs             [s per SKU]
```

The **"takt one SKU further"** motion is the takt time × cell pitch.

### Belt motion: indexed vs continuous (Operating mode)

- **Indexed** — the belt start–stops every takt: it stands still for the drop,
  then accelerates/indexes one pitch. Belt speed above is the *peak while
  indexing*; the belt is actually moving only `move ÷ (move + drop)` of the time.
- **Continuous** — the belt runs at a constant speed and **only stops for the
  synchronized push-off**; SKUs are dropped onto the moving belt (the fall time
  overlaps motion, so there is no belt-still drop). No per-takt accel/decel.

Because the indexed belt moves only a fraction of each takt, a **continuous belt
hits the same throughput at a much lower peak speed** than an indexed belt — the
continuous speed only has to cover the cells in steady flow, not the start–stop
peak of each index.

Per set of `cartons` layers (`setBoxes = cartons × cols` cells per side) the
continuous cycle is `setBoxes·cellPitch ÷ v + tPush`, overlapped with the robots'
`tLayer` via the waiting buffer. The belt stops being the bottleneck once

```
v ≥ setBoxes · cellPitch ÷ (tLayer − tPush)
```

above which the robots cap throughput. The **Target back-solve** computes the
exact continuous speed needed for a given output (and flags the robot-bound
floor if the belt alone can't reach it).

### Robot stage (one belt, in series, back-pressure)

The assembled layers ride **one belt past the robots in series** (spatial
simulation). Robot *r* owns carton *r* and takes every `cartons`-th layer. When
a layer's lead reaches robot *r* it is **pushed off the belt** into that robot's
**waiting** buffer (the belt keeps flowing past — pass-by), advances to the
**station**, and is placed (`place time`). The buffer is 1 layer deep, so the
belt only **holds** (back-pressure) if a robot's buffer is still full when its
next owned layer arrives.

Effect: each robot must place faster than its layers arrive
(`place time < cartons × cols × takt`). If not, the **robots gate** and the batch
finishes later (the belt delivers, but placements lag); otherwise the **belt
gates**. The warning panel states which case you're in.

### Column-build variant (15er / 25er) — a 4th operating mode

A different cell layout, selectable as **Operating mode → Column-build variant**.
**One shared conveyor** (the same belt as the other modes) feeds all the robots.
Each **push round** it builds **one `2×3` sub-layer per robot** (`robots` of them,
one after another on the single line), then a **synchronized push** drops that
round onto the **Übergabeplatz**; three rounds — `2×3, 2×3, 1×3` — assemble each
robot's **5-high** block. The robots then take **`5×1` columns** (5 at once),
all in parallel. Two carton types, identical 3-round build, differing only in
width:

| Carton | Columns (5×1) | SKUs | Robot transfers |
|--------|---------------|------|-----------------|
| **15er** | 3 | 15 | 3 column takes |
| **25er** | 5 | 25 | 5 column takes |

The overlap is **partial**: while the robots empty the Übergabeplatz, the conveyor
can pre-build and stage only the **first** round on the belt — it can't push (or
build round 2) until the platz is clear. So one build round hides under
placement; rounds 2…N and all pushes are serial:

```
buildRound = robots · cols · takt                        (one 2×3 per robot, one shared line)
build      = pushRounds · (buildRound + tPush)           (full block: rounds × (build + push))
place      = cols · placeTime                            (robots in parallel; each takes `cols` 5×1 columns)
cycle      = build + max(0, place − buildRound)          [for `robots` cartons]
output     = cycle ÷ (robots · cartonSize)               [s per SKU]
```

with `takt = move + drop` and `placeTime` (the **Robot place time** slider) metered
**per 5×1 column**. Because a single conveyor builds `robots × pushRounds`
sub-layers per cycle (e.g. 6 × 3 = 18), the **block build is always on the
critical path**; the robots add a wait of `max(0, place − buildRound)` on top. So
the floor is the conveyor (`build`); more robots only shrink the wait, never below
it. With the default timings that lands at ≈ **1.18 s/SKU / 203 cartons-h (15er)**
and ≈ **1.17 s/SKU / 123 /h (25er)**.

The canvas is a **simulation in the same top-down style** as the other modes: the
belt assembles each round's `2×3` sub-layers (one per robot) and **conveys them**
to the discharge, where each round is **pushed down** onto the Übergabeplatz
(filling `2+2+1` into a `5×3` / `5×5` block); the robots then take `5×1` columns
(5 at once) into their Umkartons — the platz empties **by column**, refills **by
row**. The cards and warnings table **compare 15er vs 25er**; the variant's own
control panel picks which carton the canvas animates, and the timeline shows the
**cycle segments** (`build r1 ‖ place · push · build r2 · push · …`). The model is
unit-testable under Node via `runColumnBuild(cfg)`.

**Magazine sequencing (full parity with the other modes).** The column variant
runs the *same* recipe → magazine → staggered-drop machinery as the staggered
stream. Pick a **Recipe preset** (a few per carton, each summing to its size) — or
set a **recipe** of variants whose counts sum to the **selected carton** (15 or
25). Entering column mode auto-loads a valid preset (and stashes your stream
recipe, restored when you switch back to a belt mode), so it works immediately; the recipe is distributed across the `5×nC` block (`spreadSequence`),
one **magazine per variant** feeds the single shared belt, and the **staggered
drop schedule** (`dropTakt = i − stationDist(variant)`) sequences the mix into the
sub-layers — the reconstructed discharge order equals the intended order, no belt
reversal. The canvas draws the **variant magazines** above the belt (the ones
firing this round highlighted), the conveyed sub-layers and the block/cartons in
**recipe colours**, and a **discharge-stream strip** under the timeline. The
**per-magazine refill table** and operator-load warning are the same analytic
checks as the other modes, on each variant's per-batch draw. Timing is unchanged
— sequencing only sets *which variant* each drop is. If the recipe doesn't sum to
the selected carton the chip turns red and the canvas falls back to the uniform
schematic (throughput stays live, geometry-only).

### Column block (continuous belt + 5×3 waiting) — a 5th operating mode

The same column case on a **continuous belt** instead of the discrete-round build
above. The belt runs nonstop (drops overlap motion, freezing only for the
`pushesPerCycle` synchronized pushes) and a **waiting + station double-buffer**
holds a full 5×3 / 5×5 block: while the robots place the **current** block from the
station (5×1 columns), the belt already builds the **next** block in the waiting
buffer. So throughput is the *continuous* logic — the slower of the two stages:

```
beltSet  = robots · cartonSize · moveTime  +  pushesPerCycle · tPush   (one shared belt, drops overlap motion)
robotSet = cols · placeTime                                            (robots place in parallel)
cycle    = max(beltSet, robotSet)            [for `robots` cartons; double-buffered]
```

With the default timings that's **≈93 s/set → ~232 cartons-h (15er, belt-bound)**
and **≈153 s → ~141/h (25er)** — raise the **belt speed** (lower move time) to push
it toward the robot floor (`cols·placeTime`). It shares the column geometry,
recipe presets, magazine sequencing and refill table with the bespoke
`Column-build variant`; the two run side by side so you can compare the
partial-overlap and continuous approaches. Same `runColumnBuild(cfg)` model,
selected by `cfg.handoff === 'columnSync'`.

### Alternative strategy (discussed, not implemented)

**Block drop** — when a row's variants happen to sit at adjacent magazines in
the right order, drop all three at once and index the block out as a unit
(~1 index/row instead of ~3). Faster, but with 3-of-5 magazines varying per row
it rarely aligns for mixed recipes and degrades back to staggering. Worth it
only if recipes / magazine layout are biased to create alignments.

### Capacity & refill (analytic)

Each magazine's draw rate is compared with what one operator can top up within
the refill time. The tool flags magazines that **drain faster than they can be
refilled** (→ add a 2nd magazine for that variant, raise capacity, or refill
faster) and **operator under-staffing** (with a recommended head-count). The
on-belt fill bars show idealised cyclic depletion/refill.

## Reading the screen

The stage is a **pan/zoom canvas** (drag to pan, scroll to zoom, **Fit** to reset)
so the whole machine can be drawn full-size.

- **Top-down belts** (one per side): magazines in fixed order (A nearest the
  discharge), the active magazine highlighted as it drops, colored SKUs riding
  forward, then continuing past the robots.
- **Robots in series**: the belt runs past all robots; each robot owns one carton
  and takes every 6th layer. When a layer reaches its robot it is **pushed off the
  belt** (visible hand-off) into the **waiting** block-of-6 buffer, advances to the
  **station** block-of-6, and the robot places it — green ring = ready, red ring +
  countdown = placing. The buffer lets the belt flow past a busy robot; the belt
  only holds if a buffer is still full when the next owned layer arrives.
- **Discharge-stream timeline**: each block = one SKU leaving, colored by
  variant, layer boundaries marked; click to scrub.
- **Cards / warnings / per-magazine table**: throughput, belt speed vs max, batch
  time, and operator load. The output-vs-target verdict lives in the **Target
  (back-solve)** panel and the warnings list.

## Known simplifications (next-iteration candidates)

- One magazine per variant per side; duplicates for heavy variants (the fix
  when a magazine starves) are an easy extension — the schedule is data-driven.
- Magazine spacing assumed one box-pitch; depletion/refill shown idealised.
- Within-row order = magazine order (A leads); any order is feasible.
- All cartons in a batch share one recipe.

## Files

- `index.html` — layout & controls
- `app.js` — model + simulation + rendering (model is unit-testable under Node:
  `require('./app.js')` exposes `runSimulation`, `runColumnBuild`, `spreadSequence`, `defaultCfg`)
- `style.css` — styling
- `magazine-sequencing-simulator.standalone.html` — single-file build (model, UI,
  and styles inlined)
- `media/` — demo video, animated preview
