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
  `require('./app.js')` exposes `runSimulation`, `spreadSequence`, `defaultCfg`)
- `style.css` — styling
- `magazine-sequencing-simulator.standalone.html` — single-file build (model, UI,
  and styles inlined)
- `media/` — demo video, animated preview
