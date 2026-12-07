# Plan: Fix super-linear domain propagation in linked axis groups

## Overview

When a `PlotGroup` with `autoLink: true` holds several plots whose axes share the
same quantity kind, panning or zooming one of those axes becomes dramatically
slower as the number of sharing axes grows. Profiling a pan shows the active
frame time dominated not by rendering but by a tight recursion through
`Axis.setDomain` and the `linkAxes` callbacks, with `setDomain` (and the d3
`scale.domain(...)` setter it drives) called **hundreds of times per
mouse-move** for a single logical domain change.

The cost is super-linear in **K = the number of axis instances that share one
quantity kind** across the group. For small K it is invisible; once K reaches a
handful of axes it stalls the interaction. This plan documents the root cause
and the fix: replace the complete-graph link mesh with a **hub** (a
`LinkedAxis` relay, one per quantity kind — the moral equivalent of a
`PlotGroup` for a single axis's domain), making one domain change cost **O(K)**
instead of the current blow-up.

## Root cause

Two independent design choices combine to produce the blow-up.

### 1. The auto-link graph is a complete graph — O(K²) edges

`PlotGroup._updateAutoLinks()` links **every pair** of axes that share a
quantity kind, not a spanning tree:

- `src/core/PlotGroup.js:145` — the nested `for i … for j = i+1` loop that
  enumerates every pair into `desiredKeys`.
- `src/core/PlotGroup.js:163` — the matching loop that actually calls
  `linkAxes(axisA, axisB)` for each pair (`src/core/PlotGroup.js:173`).

For K axes sharing a quantity kind this creates **K·(K−1)/2** bidirectional
links. Every axis ends up directly subscribed to every other axis.

Each link is a pair of callbacks that simply forward the new domain to the other
axis, with no "where did this come from" suppression:

- `src/axes/AxisLink.js:19-20`
  ```js
  const cb1 = (domain) => axis2.setDomain(domain, { sourcePlot: axis1._plot })
  const cb2 = (domain) => axis1.setDomain(domain, { sourcePlot: axis2._plot })
  ```
  `sourcePlot` is carried only so the render scheduler knows the origin — it is
  **not** used to stop the change echoing straight back to the originator.

### 2. The re-entrancy guard is released too early — paths, not edges

`Axis.setDomain` notifies every listener, guarded only by a **per-axis**
`_propagating` flag that is set for the duration of *that axis's own* listener
loop and cleared immediately afterwards:

- `src/axes/Axis.js:95` — `setDomain(domain, …)`
- `src/axes/Axis.js:96` — `if (this._propagating) return`
- `src/axes/Axis.js:101` — `this._propagating = true`
- `src/axes/Axis.js:105` — `for (const cb of this._listeners) cb(domain)` ← the
  fan-out point
- `src/axes/Axis.js:107` — `this._propagating = false` (in `finally`)

Because the flag is cleared as soon as an axis finishes notifying its own
listeners, that axis can be **re-entered** when the propagation reaches it again
along a *different* path through the complete graph. The guard therefore
prevents immediate self-recursion but **not** repeated visits via alternate
routes.

### Why this is factorial, not O(K²)

On a complete graph the propagation does not visit each of the K·(K−1)/2 edges
once. Starting from the panned axis, it walks every distinct simple path through
the mesh, re-entering already-updated axes each time the guard has been cleared.
The number of such paths out of one node of a complete graph Kₙ is on the order
of **e·(n−1)!** — factorial in K. Each visit runs the full
`setDomain` body, including a d3 `scale.domain(...)` write and a
`scheduleRender`. The interaction handler calls `setDomain` once per
`mousemove`, so the entire factorial cascade re-runs on every pointer sample
during a drag.

This matches the profile: for a single pan, `Axis.setDomain` and the d3 domain
setter appear across hundreds of distinct call-tree nodes and account for the
bulk of active (non-idle) time, while actual rendering (`_tick`) is minor.

## Solution: a `LinkedAxis` hub per quantity kind

The goal: a single user-initiated domain change propagates to all K sharing
axes **exactly once each** — O(K) `setDomain` / `scale.domain` calls, one render
schedule per plot — regardless of how many axes share the kind.

Instead of linking axes to each other pairwise (a complete graph), introduce a
**hub**: a neutral relay object, one per quantity kind, that every sharing axis
links to. This is a **star topology** — K edges instead of K·(K−1)/2 — and it is
the natural single-axis analogue of what `PlotGroup` already is for a set of
plots: a coordinator the real objects attach to, rather than N² direct bindings.

### Why the hub fixes *both* problems, with no generation token

The star does more than cut edge count. Because the hub is a single choke point
whose `_propagating` guard is held across its *entire* broadcast, the factorial
echo collapses to a cheap guarded no-op. Trace one pan — everything is
synchronous:

1. `A.setDomain(d)` → `A._propagating = true`, applies the domain, schedules A's
   render, notifies A's one listener (the hub callback).
2. `hub.setDomain(d)` → `hub._propagating = true`, fans out to leaves B, C, D…
3. `B.setDomain(d)` → applies, schedules B's render, notifies B's one listener
   (back to the hub). But the hub is still mid-broadcast, so
   `hub._propagating` is still `true` → the call **returns immediately**. The
   echo dies at the hub.
4. Same for C, D…; then the hub's loop finishes and clears its flag.

Total per logical change: `A` once, the hub once (+ K cheap guarded bounces that
return instantly), each leaf once → **O(K)** `setDomain` / `scale.domain` calls
and **K** render schedules (one per plot, which is required). Because a star has
no alternate paths, the *existing* per-axis guard — held across the synchronous
fan-out — is already sufficient. The generation-token and hold-the-guard-group
options considered in earlier drafts are **not needed**; the topology change
alone makes correctness independent of K.

### `setDomain(null)` reset needs no hub data

The hub has no backing plot/scale, so it cannot resolve a `null` (reset-to-data)
domain. It never has to: the *source* axis resolves `null` to concrete numbers
before it propagates (`src/axes/Axis.js:97-100`), so the hub only ever receives a
concrete `[min, max]`. The hub stores and relays it verbatim; each leaf applies
it directly.

### `sourcePlot` forwarding through the hub

`sourcePlot` must survive the extra hop so the render scheduler still learns the
true origin plot (see "sourcePlot / render throttling" below). Today the listener
fan-out at `src/axes/Axis.js:105` drops it — `for (const cb of this._listeners)
cb(domain)` passes no options, so each pairwise hop recomputes `sourcePlot` as
the *immediate* neighbour's plot. With a relay in the middle that has no plot,
that breaks. Fix: forward the options through the fan-out —

```js
for (const cb of this._listeners) cb(domain, { sourcePlot })
```

This is backward compatible (existing callbacks ignore the second argument) and
is strictly more correct: the true origin now propagates end-to-end instead of
being rewritten at every hop. The hub's per-leaf callback reads the forwarded
origin and passes it on:

```js
// axis → hub  (hub is the "other axis" from linkAxes' point of view)
const cbToHub  = (domain, opts) => hub.setDomain(domain, { sourcePlot: opts?.sourcePlot ?? axis._plot })
// hub → axis
const cbToLeaf = (domain, opts) => leaf.setDomain(domain, { sourcePlot: opts?.sourcePlot ?? null })
```

### The `LinkedAxis` object

A new `src/axes/LinkedAxis.js` implements the duck-typed axis interface the
existing `linkAxes` already documents
(`quantityKind, getDomain(), setDomain(domain, opts), subscribe(cb),
unsubscribe(cb)`, plus `_linkedAxes`), but is a pure relay:

- Holds only `_quantityKind`, `_domain`, `_listeners`, `_linkedAxes`,
  `_propagating`. No `_plot`, no scale, no render.
- `setDomain(domain, { sourcePlot } = {})`: guard on `_propagating`; store
  `_domain`; fan out `for (const cb of this._listeners) cb(domain, { sourcePlot })`;
  clear the guard in `finally`. (Same shape as `Axis.setDomain` minus the
  plot/scale/render lines — those belong to the real axes, not the relay.)
- `quantityKind` returns `_quantityKind` so `linkAxes`' QK validation
  (`src/axes/AxisLink.js:15-17`) still guards against wiring incompatible kinds
  to a hub.

`linkAxes(axis, hub)` is reused unchanged for each spoke — the hub is just
"the other axis". `PlotGroup` owns the hubs and the K spoke links, and tears
them all down the same way it tears down links today.

### Scope: PlotGroup auto-linking only

Manual `linkAxes(a, b)` outside a `PlotGroup` stays pairwise — fine for the
common 2-axis case, and 3+ manual links are rare. The hub is introduced as a
`PlotGroup` auto-link mechanism; promoting manual multi-axis linking to a shared
hub can be a later follow-up if a use case appears.

## Secondary bugfix: `_blockedLag` is never updated (dead throttle)

While tracing `sourcePlot` we found the render-throttle it feeds is currently
**dead code**.

### What `sourcePlot` is for

`Axis.setDomain` passes `sourcePlot` to `this._plot.scheduleRender(sourcePlot)`
(`src/axes/Axis.js:104`). In `scheduleRender` (`src/core/Plot.js:1692`) it is used
**only** for link backpressure — not for echo suppression:

```js
const source = this._pendingSourcePlot
if (source && source._blockedLag > BLOCKED_LAG_THRESHOLD) {   // 30 ms
  const delay = LINK_THROTTLE_MS - (performance.now() - this._lastRenderEnd)  // 150 ms
  if (delay > 0) { /* defer this plot's render */ }
}
```

Intent: when panning an axis on plot A drives a linked axis on plot B, and A is
itself render-bound, B rate-limits its link-driven re-renders to ≥150 ms apart so
a slow origin can't flood its linked plots faster than they can draw. A plot's
*own* interactions call `scheduleRender()` with no argument and are never
throttled.

### Why it is broken

`_blockedLag` is initialized to `0` (`src/core/Plot.js:298`) and **never written
anywhere else** — so `source._blockedLag > 30` is always false and the throttle
branch never fires.

Timeline (from `git log -S'_blockedLag'`):

- `0aaebf9` "Throttle dependent plots" — **introduced** `_blockedLag`, the
  constants (`BLOCKED_LAG_THRESHOLD`, `BLOCKED_LAG_ALPHA`), the reader, and the
  EMA **writer**. The writer lived inside `Plot.scheduleRender`'s own
  per-plot `requestAnimationFrame(async rafTime => {…})` callback:
  ```js
  const schedTime = performance.now()          // when the RAF was queued
  this._rafId = requestAnimationFrame(async (rafTime) => {
    const now = performance.now()
    const lag = now - schedTime                // RAF wait: schedule → callback
    if (this._dirty) {
      const t0 = performance.now()
      await this.render()
      const dt = performance.now() - t0         // this plot's own render time
      const blockedLag = Math.max(0, lag - dt)  // delay NOT due to our own work
      this._blockedLag = this._blockedLag * (1 - BLOCKED_LAG_ALPHA)
                       + blockedLag * BLOCKED_LAG_ALPHA
      this._lastRenderEnd = performance.now()
    }
  })
  ```
  Semantics: `blockedLag = max(0, RAF_wait − own_render_time)` — high when
  *other* plots' renders delay this plot's frames, ~0 for cheap plots.
  `BLOCKED_LAG_ALPHA = 0.5`, threshold 30 ms.

- `231d7b6` "First attempt at a single context" — the MasterCanvas refactor
  replaced Plot's per-plot RAF loop with a central loop in
  `src/core/MasterCanvas.js`. `Plot.scheduleRender` now ends in
  `getMasterCanvas().schedulePlotRender(this)` instead of queuing its own RAF.
  **That deleted RAF callback was the sole home of `schedTime`, `lag`, `dt`, and
  the EMA assignment**, so the writer vanished with it. The field, constants,
  reader, and a relocated `this._lastRenderEnd = performance.now()` all survived;
  only the measurement that fed `_blockedLag` lost its home.

This was an accidental casualty of the refactor, not a deliberate removal — it
went unnoticed because `_blockedLag` staying `0` silently makes the throttle a
no-op rather than erroring. The done-plan doc overstates it:
`docs/plans/done/single-context-viewport-engine.md:255` claims the EMA "is
retained … since it measures that plot's own render time versus its RAF wait
time", but only the field and reader were retained, not the writer.

### Fix: reinstate the EMA in the MasterCanvas-era render path

Reconstruct the two inputs the formula needs in the new architecture:

1. **RAF wait — stamp the schedule time.** In
   `MasterCanvas.schedulePlotRender` (`src/core/MasterCanvas.js:126`), record when
   a plot first enters the dirty set, guarding on membership so coalesced
   re-marks keep the *earliest* time (matching the old single `schedTime` per
   RAF):
   ```js
   schedulePlotRender(plot) {
     if (!this._dirtyPlots.has(plot)) plot._scheduledAt = performance.now()
     this._dirtyPlots.add(plot)
     this._scheduleRAF()
   }
   ```

2. **Render duration + EMA — compute in `_drawSync()`**, the direct successor of
   the old `render()`, which already owns `this._lastRenderEnd = performance.now()`
   (`src/core/Plot.js:1102`) and where `BLOCKED_LAG_ALPHA` is already in module
   scope (so nothing has to be exported to MasterCanvas):
   - At the top of `_drawSync()` (`src/core/Plot.js:984`): `const t0 = performance.now()`
   - Replace the lone `this._lastRenderEnd = performance.now()` at `:1102` with:
     ```js
     const end = performance.now()
     const dt  = end - t0                                               // own render time
     const lag = this._scheduledAt != null ? t0 - this._scheduledAt : 0 // RAF wait
     const blockedLag = Math.max(0, lag - dt)
     this._blockedLag = this._blockedLag * (1 - BLOCKED_LAG_ALPHA) + blockedLag * BLOCKED_LAG_ALPHA
     this._lastRenderEnd = end
     this._scheduledAt = null
     ```
   - Initialize `this._scheduledAt = null` next to `src/core/Plot.js:298` so the
     first render has a defined `lag`.

The constants (`src/core/Plot.js:37-38`), field (`:298`), and reader (`:1699`)
need no change — re-adding the writer alone makes the existing throttle branch
live again.

Note on what `dt` measures: the old `await this.render()` is now split into async
`_prepareRender()` (Phase 1, `src/core/MasterCanvas.js:154-156`) and sync
`_drawSync()` (Phase 2, called at `:170`). Measuring `t0..end` around
`_drawSync` captures the synchronous GPU-submit cost, the faithful analogue of
the original "own render time". Also fix the overstated claim at
`docs/plans/done/single-context-viewport-engine.md:255` once the writer is back.

## Affected code

- **New** `src/axes/LinkedAxis.js` — the relay hub (duck-typed axis interface,
  no plot/scale/render).
- `src/axes/Axis.js` — forward `{ sourcePlot }` through the listener fan-out
  (`:105`); no change to the guard (`:96`, `:101`, `:107`), which is already
  sufficient under a star topology.
- `src/axes/AxisLink.js` — callbacks (`:19-20`) forward the received
  `sourcePlot` instead of recomputing it, falling back to the local plot when
  absent (for the axis→hub leg).
- `src/core/PlotGroup.js` — `_updateAutoLinks` (`:117`): build one hub per
  quantity kind and link each sharing axis to it (K edges), replacing the nested
  pair loops (`:145`, `:163`, `:173`); hubs are owned and torn down by the group
  like the current links.
- `src/core/Plot.js` — reinstate the `_blockedLag` EMA writer: `const t0` at
  `_drawSync` (`:984`), the EMA block replacing `:1102`, and `_scheduledAt` init
  near `:298`.
- `src/core/MasterCanvas.js` — stamp `plot._scheduledAt` in
  `schedulePlotRender` (`:126`).
- `docs/plans/done/single-context-viewport-engine.md:255` — correct the
  "retained" claim once the writer is restored.

## Test plan

- **Propagation is O(K), not factorial.** Build a `PlotGroup` with K plots
  sharing one quantity kind, stub/count `scale.domain` and `setDomain` calls,
  issue one `setDomain` on one axis, and assert the total count is O(K) — not
  growing factorially — and that every linked axis ends on the new domain
  exactly once.
- **Hub choke point.** Assert the hub's `setDomain` is entered once per logical
  change and that each leaf's echo back to the hub is a guarded no-op (the hub's
  fan-out loop body runs exactly K times, not K² or more).
- **Regression — mirroring.** With K = 2 and K = 3, linked axes still mirror each
  other and a reset (`setDomain(null)`) still propagates to all of them as a
  concrete range.
- **No echo loop.** Panning axis A leaves A on the dragged domain (not snapped
  back by a returning propagation).
- **`sourcePlot` survives the hub.** A link-driven `scheduleRender` on a leaf
  plot receives the *origin* plot as `sourcePlot`, not the hub (which has none)
  and not an intermediate.
- **`_blockedLag` writer.** After a render, `_blockedLag` is a finite non-negative
  EMA (not stuck at 0); a plot whose frames are delayed by other plots' renders
  accumulates `_blockedLag > BLOCKED_LAG_THRESHOLD` and its link-driven renders
  are then throttled to ≥ `LINK_THROTTLE_MS` apart; a cheap plot stays ~0 and is
  never throttled.
