# Plan: Unify manual and auto axis linking on a shared hub

## Overview

`docs/plans/done/axis-link-propagation-blowup.md` introduced a `LinkedAxis`
relay ("hub") so that a `PlotGroup` with `autoLink: true` propagates one domain
change to K sharing axes in **O(K)** instead of blowing up super-linearly. But
it scoped the hub to `PlotGroup` only: manual `linkAxes(a, b)` stayed a direct
pairwise edge, and `PlotGroup` grew its own private `_hubs` map plus a bespoke
spoke-linking loop. That split was not a deliberate design choice — it was
sloppiness in the earlier plan session.

This plan removes the split. There is **one** linking mechanism, owned by the
`linkAxes` layer and used identically by manual callers (including the Float
widgets) and by `PlotGroup`:

- `linkAxes(a, b)` records an **edge** between two axes and guarantees they share
  a single hub. If neither is linked it creates a hub; if either is already
  linked it reuses that hub; if both are already linked (to different hubs) it
  **merges** the two hubs into one.
- The returned `handle.unlink()` removes **that one edge**. Because a hub is just
  the connected component of the edge graph, removing an edge can **split** a hub
  back into two (or detach an axis entirely) — which reproduces exactly what
  pairwise unlink meant before, while chains and groups now share one hub and
  propagate in O(K).
- `PlotGroup` no longer owns any hub state. It just calls `linkAxes` / `unlink`
  like any other caller, wiring each quantity kind as a **star** (K−1 edges).

Decisions taken with the user:
- **Both endpoints already linked → merge** the two hubs into one (fully
  transitive; a later unlink can split them back apart via the edge graph).
- **PlotGroup uses minimal star edges (K−1)** per quantity kind, not a complete
  graph — O(K) link/unlink bookkeeping as well as O(K) propagation.

## Background: what exists now

- `src/axes/AxisLink.js` — `linkAxes(axis1, axis2)` wires two callbacks
  (`axis1 → axis2`, `axis2 → axis1`), records each in the other's
  `_linkedAxes` set, and returns `{ unlink() }`. QK compatibility is validated
  at link time (`:15-17`).
- `src/axes/LinkedAxis.js` — the relay hub: `_quantityKind`, `_domain`,
  `_listeners`, `_linkedAxes`, `_propagating`; `setDomain` guards on
  `_propagating` and fans out to `_listeners`, forwarding `{ sourcePlot }`.
- `src/axes/Axis.js` — `_listeners` (public subscribers + wired link callbacks),
  `_linkedAxes`, `_propagating`; `setDomain` applies the domain, schedules a
  render, and fans out to `_listeners` forwarding `{ sourcePlot }` (`:105`).
- `src/core/PlotGroup.js` — owns `_hubs` (QK → LinkedAxis) and builds a star in
  `_updateAutoLinks` via `linkAxes(axis, hub)` per spoke (`:145-183`); tears hubs
  down in `destroy` (`:116`).
- `src/core/Plot.js` — `_validateLinks()` (`:577`) walks each axis's
  `_linkedAxes` and throws if a linked neighbour's QK is incompatible;
  `destroy()` (`:1348-1350`) clears each axis's `_listeners` but does **not**
  remove the axis from any hub.
- `src/floats/{Filterbar,Colorbar,Colorbar2d}.js` — the only manual `linkAxes`
  callers: each links its own axis to a target-plot axis and calls
  `handle.unlink()` in its `destroy()`.

## Design: an edge graph with one hub per connected component

### Mental model

Each `linkAxes(a, b)` call is an **undirected edge** between two real axes. The
set of edges forms a graph over axes. A **hub** (`LinkedAxis`) is created per
**connected component** of that graph that has ≥2 axes. Every axis in a
component is a **spoke** on that component's single hub, so domain propagation is
a star (origin → hub → every other spoke), O(K) per logical change — unchanged
from the done plan's hot path.

All graph mutation happens only at `linkAxes` / `unlink` time (the cold path).
The hot path (`setDomain` fan-out through the hub) is untouched.

### Data model

`LinkedAxis` (hub) — replace `_linkedAxes` with explicit spoke + edge state:
- `_quantityKind`, `_domain`, `_listeners`, `_propagating` — **unchanged**.
- `_spokes: Map<Axis, { toHub, toAxis }>` — the member axes and the two wired
  callbacks for each (so a spoke can be detached precisely). Replaces
  `_linkedAxes`.
- `_edges: Array<{ a, b }>` — the edges among its spokes. Each `linkAxes` call
  contributes exactly one edge object (duplicates allowed, so two independent
  `linkAxes(a, b)` calls are two edges and one `unlink` removes only one).

`Axis`:
- add `_hub` — the `LinkedAxis` this axis belongs to, or `null`. Replaces
  `_linkedAxes`.
- `_listeners`, `_propagating` — **unchanged**.

`_linkedAxes` is removed from both classes (clean break — gladly rule 5).

### Spoke wiring helpers (in `AxisLink.js`)

Attaching/detaching a spoke is the wiring the done plan already does inside
`linkAxes(axis, hub)`, factored into reusable helpers:

```js
function attachSpoke(hub, axis) {
  // QK: adopt or validate. hub.qk null → adopt axis.qk; both non-null & differ → throw.
  const aqk = axis.quantityKind
  if (aqk) {
    if (hub._quantityKind && hub._quantityKind !== aqk) throw incompatible(axis, hub)
    hub._quantityKind ??= aqk
  }
  const toHub  = (domain, opts) => hub.setDomain(domain,  { sourcePlot: opts?.sourcePlot ?? axis._plot })
  const toAxis = (domain, opts) => axis.setDomain(domain, { sourcePlot: opts?.sourcePlot ?? null })
  axis.subscribe(toHub)      // axis → hub
  hub.subscribe(toAxis)      // hub  → axis
  hub._spokes.set(axis, { toHub, toAxis })
  axis._hub = hub
}

function detachSpoke(hub, axis) {
  const cbs = hub._spokes.get(axis); if (!cbs) return
  axis.unsubscribe(cbs.toHub)
  hub.unsubscribe(cbs.toAxis)
  hub._spokes.delete(axis)
  axis._hub = null
}
```

These are exactly the forwarding semantics already shipped (`AxisLink.js:19-24`,
`Axis.js:105`): the origin `sourcePlot` is forwarded end-to-end, falling back to
the local plot on the axis→hub leg and to `null` on the hub→axis leg.

### `linkAxes(a, b)`

```js
export function linkAxes(a, b) {
  // 1. QK compatibility between the two endpoints (unchanged behaviour).
  const qa = a.quantityKind, qb = b.quantityKind
  if (qa && qb && qa !== qb) throw incompatible(a, b)

  // 2. Resolve to a single shared hub.
  let hub
  if (a._hub && b._hub) {
    hub = (a._hub === b._hub) ? a._hub : mergeHubs(a._hub, b._hub)
  } else if (a._hub) { hub = a._hub; if (!hub._spokes.has(b)) attachSpoke(hub, b) }
  else if (b._hub) { hub = b._hub; if (!hub._spokes.has(a)) attachSpoke(hub, a) }
  else { hub = new LinkedAxis(qa || qb); attachSpoke(hub, a); attachSpoke(hub, b) }

  // 3. Record the edge; unlink removes exactly this edge.
  const edge = { a, b }
  hub._edges.push(edge)
  return { unlink: () => removeEdge(edge) }
}
```

`mergeHubs(h1, h2)` picks the larger as keeper `H`, the other as `G`, validates
QK compatibility, then for each spoke of `G`: `detachSpoke(G, s); attachSpoke(H, s)`,
appends `G._edges` to `H._edges`, and discards `G`. Returns `H`.

No hub is ever referenced from outside this module (manual callers hold edge
handles; `PlotGroup` holds handles too — see below), so changing hub identity on
merge/split is safe.

### `handle.unlink()` — remove one edge, split if disconnected

```js
function removeEdge(edge) {
  const hub = edge.a._hub           // === edge.b._hub (or null if already torn down)
  if (!hub) return
  const i = hub._edges.indexOf(edge)
  if (i < 0) return
  hub._edges.splice(i, 1)

  // Tear the whole hub down, then rebuild one hub per surviving connected
  // component. A component of size 1 (an axis with no remaining edge) is simply
  // left detached. "Rebuild from the remaining edges" avoids fiddly in-place
  // surgery and is cheap — a hub holds a handful of spokes.
  const spokes = [...hub._spokes.keys()]
  const edges  = hub._edges
  for (const s of spokes) detachSpoke(hub, s)   // hub now empty; discarded

  for (const component of connectedComponents(spokes, edges)) {
    if (component.nodes.length < 2) continue    // singleton: stays detached
    const nh = new LinkedAxis(null)
    for (const s of component.nodes) attachSpoke(nh, s)   // re-adopts QK from spokes
    nh._edges = component.edges
  }
}
```

`connectedComponents(nodes, edges)` is a small union-find/BFS over a handful of
axes returning `{ nodes, edges }` per component. Worked examples:

- Float widget (`link(a,b)`, then `unlink`): edges `{}` → both singletons →
  both detached, hub gone. Clean round-trip.
- Chain (`link(a,b)`, `link(b,c)`, then `unlink(b,c)`): remaining edge `{ab}` →
  component `{a,b}` keeps a hub, `c` detached. Matches old pairwise semantics.
- Triangle (`a-b`, `b-c`, `a-c`, then `unlink(a,b)`): remaining `{bc, ac}` stays
  one component → nobody detached (a still reachable via a-c). Correct.
- Joined groups (`a-b`, `c-d`, `b-c`, then `unlink(b-c)`): remaining `{ab, cd}`
  → splits back into `{a,b}` and `{c,d}` on two hubs. The merge is reversible.

### QK validation (`Plot._validateLinks`)

Rewrite the body to walk the axis's **hub spokes** instead of `_linkedAxes`
(which no longer exists):

```js
_validateLinks() {
  for (const [name, axis] of this._axisCache) {
    const qk = axis.quantityKind
    if (!qk || !axis._hub) continue
    for (const other of axis._hub._spokes.keys()) {
      if (other === axis) continue
      const oqk = other.quantityKind
      if (oqk && oqk !== qk) throw new Error(
        `Axis '${name}' (quantity kind '${qk}') is linked to axis '${other._name}' ` +
        `with incompatible quantity kind '${oqk}'. Unlink the axes before changing ` +
        `their quantity kinds, or update both plots atomically via PlotGroup.`)
    }
  }
}
```

This preserves the existing contract (`Plot.js:577-592`) — a QK drift after an
update that leaves two linked axes incompatible still throws — now resolved
through the hub rather than a direct pairwise set. `other._name` is a real axis
slot name (spokes are real axes, never hubs), so the message is unchanged.

### `Plot.destroy()` — detach this plot's axes from their hubs

`destroy()` currently clears `axis._listeners` (`Plot.js:1348-1350`) but leaves
the axis as a live spoke on any shared hub, so the hub would keep calling
`setDomain` on a destroyed plot. Replace the `_listeners.clear()` loop with a
detach:

```js
for (const axis of this._axisCache.values()) {
  if (axis._hub) detachSpoke(axis._hub, axis)   // also drops the hub→axis callback
  axis._listeners.clear()
}
```

Detaching a spoke does not rebuild components — the remaining spokes stay on
their hub, which is correct (destroying one plot shouldn't relink the others
differently). Edges referencing the destroyed axis become inert; the owning
handle's `unlink()` already no-ops when its axis has no hub. (Float widgets
unlink their own handle in `destroy()` before `super.destroy()`, so their edge
is gone first either way.)

## PlotGroup: delegate to `linkAxes`, star edges, reconcile on remove

Remove all private hub state (`this._hubs`, the `LinkedAxis` import, the
`hub._listeners.size` cleanup) — the hub now lives entirely in the link layer.
`_updateAutoLinks` reverts to using `linkAxes` / `handle.unlink`, but builds a
**star** per quantity kind (link each axis to the first entry, the
representative) instead of the done plan's spoke-to-private-hub loop or the
original complete-graph loop:

```js
// Desired edges: for each QK with ≥2 axes, link entries[0] to each other entry.
const desired = new Set()
for (const [qk, entries] of qkAxes) {
  if (entries.length < 2) continue
  const rep = entries[0]
  for (let i = 1; i < entries.length; i++) desired.add(_edgeKey(qk, rep, entries[i]))
}

// Remove stale edge handles (and selection links, re-added below) …
for (const [key, entry] of this._links) {
  if (!desired.has(key)) { entry.unlink(); this._links.delete(key) }
}

// Create missing edges via the shared linkAxes (auto-creates/reuses one hub per QK).
for (const [qk, entries] of qkAxes) {
  if (entries.length < 2) continue
  const rep = entries[0]
  const repAxis = this._plots.get(rep.plotName)._getAxis(rep.axisId)
  for (let i = 1; i < entries.length; i++) {
    const e = entries[i], key = _edgeKey(qk, rep, e)
    if (this._links.has(key)) continue
    const axis = this._plots.get(e.plotName)._getAxis(e.axisId)
    const handle = linkAxes(repAxis, axis)           // all share one hub
    this._links.set(key, { unlink: handle.unlink, plotA: rep.plotName, plotB: e.plotName })
  }
}
```

`_edgeKey(qk, rep, e)` is the done plan's `_spokeKey` generalised to name both
endpoints (`hub:${qk}\0${rep...}--${e...}`). The selection-link section below is
untouched; because selection keys are never in `desired`, they continue to be
torn down and recreated each reconcile exactly as today.

`remove(name)` must now **reconcile** under `autoLink`, because the star is
centred on the representative: if the removed plot held the representative,
unlinking its edges would otherwise detach every survivor. Change `remove` to:

```js
remove(name) {
  if (!this._plots.has(name)) return
  this._removeLinksForPlot(name)      // unlink handles whose rep or spoke was this plot
  const plot = this._plots.get(name)
  if (plot._group === this) plot._group = null
  this._plots.delete(name)
  if (this._autoLink) this._updateAutoLinks()   // re-star the survivors
}
```

`destroy()` drops the `this._hubs.clear()` line (there is no `_hubs`); unlinking
every handle already tears the edges down, and each hub dissolves as its last
edge is removed.

## Scope / behaviour notes

- **Float widgets gain group membership for free.** A `Filterbar`/`Colorbar`
  that links its axis to a target axis already in a `PlotGroup` hub now joins
  that hub (one-endpoint-linked case), so it syncs with *all* plots sharing the
  QK, not just the target. `handle.unlink()` on destroy removes only its edge,
  detaching just the widget's axis. This is the intended consequence of
  unifying the mechanism and is strictly more useful.
- **No public API change.** `linkAxes(a, b) → { unlink() }` is unchanged; only
  its internal wiring and transitivity change. `LinkedAxis` stays internal
  (not exported from `src/index.js`).

## Affected code

- `src/axes/LinkedAxis.js` — replace `_linkedAxes` with `_spokes` (Map) and add
  `_edges` (Array); keep `setDomain`/guard/forwarding as-is.
- `src/axes/AxisLink.js` — rewrite `linkAxes` to the edge/hub-resolution form;
  add `attachSpoke`, `detachSpoke`, `mergeHubs`, `removeEdge`,
  `connectedComponents` helpers; keep the QK-incompatible error.
- `src/axes/Axis.js` — replace `_linkedAxes` with `_hub` (init `null`); no change
  to `setDomain`.
- `src/core/Plot.js` — `_validateLinks` walks `axis._hub._spokes` (`:577`);
  `destroy` detaches each axis from its hub before clearing listeners (`:1348`).
- `src/core/PlotGroup.js` — drop `_hubs` and the `LinkedAxis` import; rewrite
  `_updateAutoLinks` axis section to star edges via `linkAxes`; `remove`
  reconciles under `autoLink`; `destroy` drops the `_hubs.clear()`;
  `_spokeKey` → `_edgeKey` (both endpoints).
- `src/floats/{Filterbar,Colorbar,Colorbar2d}.js` — **no change** (verifies the
  manual `linkAxes` + `handle.unlink()` contract still holds).

## Test plan

Existing `test/axis-link.test.js` and `test/plot-group.test.js` must keep
passing unchanged (pairwise propagation, unlink stops propagation, bidirectional
no-recursion, incompatible-QK throw; autoLink mirror/propagate/independent,
destroy, add, remove). New tests:

- **Chain shares one hub, O(K) propagation.** `link(a,b)`, `link(b,c)`: a change
  on `a` reaches `b` and `c`; count that each axis's `setDomain` body runs once
  per logical change (not factorially).
- **Transitive mirror.** After `link(a,b)` + `link(b,c)`, setting any one axis
  mirrors to the other two.
- **Pairwise unlink splits correctly.** `link(a,b)`, `link(b,c)`, then
  `unlink(b,c)`: `a`↔`b` still mirror; `c` is independent. And `unlink(a,b)` on a
  triangle leaves all three still linked.
- **Merge of two groups.** `link(a,b)`, `link(c,d)`, then `link(b,c)`: all four
  mirror; a subsequent `unlink(b,c)` splits back into `{a,b}` and `{c,d}`.
- **PlotGroup uses the shared hub (star).** K plots sharing a QK: one `setDomain`
  reaches all K exactly once, in O(K) calls; exactly one hub exists for the QK;
  it is entered once per logical change (echoes are guarded no-ops).
- **PlotGroup remove re-stars survivors.** Remove the plot holding the
  representative; the remaining plots still mirror each other.
- **Plot.destroy detaches.** Destroying a linked plot leaves its former
  co-linked axis functional and removes the destroyed axis from the hub (no
  setDomain on the dead plot).
- **Float widget round-trip.** Creating and destroying a `Colorbar`/`Filterbar`
  linked to a grouped target leaves the group intact and detaches only the
  widget's axis.
- **`sourcePlot` survives.** A link-driven `scheduleRender` on a leaf receives
  the origin plot, through the hub, in chain and merged-group cases.
