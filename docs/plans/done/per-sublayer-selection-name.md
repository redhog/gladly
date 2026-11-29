# Plan: Per-sublayer selection name (opt a sublayer out of / into a selection)

## Overview

A `LayerType.createLayer()` may return **several gpu-layers** ("sublayers") for one
config-layer spec. Today **all** of those sublayers inherit one selection name from the
config layer's `parameters.selection`: the registration loop in `_initialize` reads
`parameters.selection` and applies it to every gpu-layer it iterates. A sublayer cannot say
"I am *not* part of this selection" (nor "I belong to a different one").

This plan adds a **per-sublayer override**: a gpu-layer object returned by `createLayer`
may carry its own `selection` field. When present it wins over `parameters.selection`
for that sublayer; `'none'` (the existing sentinel) opts the sublayer out of selection
entirely. When the field is absent, behaviour is unchanged (inherit `parameters.selection`).

The motivating case: a `LayerType` draws an always-present decoration (e.g. a marker) as an
extra gpu-layer alongside its data gpu-layer. The decoration rides in the same selection as the
data, so a lasso hands back a mask with more elements than the data has, and a consumer that
assumes mask length equals data length rejects it. The fix is to make the decoration its **own
sublayer** that opts out with `selection: 'none'`. That fix is impossible without this hook.

## What exists

Read against the current `src/core/Plot.js`.

- **Registration — `_initialize`, the layer-processing loop (~1402-1423).**
  ```js
  gpuLayers = await layerType.createLayer(this.regl, parameters, data, this)
  ...
  for (const layer of gpuLayers) {
    const selectionName = (parameters.selection && parameters.selection !== 'none') ? parameters.selection : null
    if (selectionName && this._lastRawDataArg != null) {
      const N = layer.instanceCount ?? layer.vertexCount ?? 0
      const selCol = globalSelectionRegistry.register(
        this._lastRawDataArg, selectionName, this, this.regl, N > 0 ? [N] : [])
      layer.selectionName   = selectionName
      layer.selectionColumn = selCol
    }
  }
  ```
  `selectionName` is derived **only** from `parameters.selection`, shared by every sublayer
  of the spec. The gpu-layer objects returned by `createLayer` currently carry only
  `attributes / uniforms / domains / primitive / lineWidth / instanceCount / vertexCount /
  attributeDivisors` — there is **no** `selection` key, so adding one is collision-free.
  `layer.selectionName` / `layer.selectionColumn` are set here and read everywhere else.

- **Unregister — `_initialize` (~729-732).** Iterates the previous `this._layers` and calls
  `globalSelectionRegistry.unregister(this._lastRawDataArg, layer.selectionName, this)` for
  each layer that has a `selectionName`. Already **per-sublayer** (keys off the field this
  plan sets). No change needed.

- **Lasso drive — `selectLasso` (~1862-1886).** Collects `selectionColumns` from
  `this._layers` where `layer.selectionName && layer.selectionColumn`, runs the pipeline, then
  `_readbackAndNotify()`s each distinct `selectionName` once. Already per-sublayer. No change
  needed.

- **Interaction setup — `_initialize` (~807-825).** When `interactions.lasso === true`, it
  derives the set of lasso interactions from the **config specs**, not from sublayers:
  ```js
  const selectionNames = [...new Set(
    layers.flatMap(layerSpec => Object.values(layerSpec).map(cfg => cfg.selection).filter(s => s && s !== 'none'))
  )]
  ```
  Crucially this runs **before** the layer-processing loop, i.e. **before `createLayer`** — so
  the per-sublayer `selection` fields do not exist yet at this point.

- **`globalSelectionRegistry`** (`src/selection/SelectionRegistry.js`) keys the shared
  `SelectionColumn` on `(dataRef, name)`, where `dataRef` is the plot-wide `_lastRawDataArg`.
  Two sublayers with the same name therefore share one `SelectionColumn`, and each sublayer's
  render rebuilds that column to its own `_tileSizes` (`Plot.js` ~1528-1532) — so two
  sublayers sharing a name fight over the column's tile layout. This is exactly why opting a
  sublayer **out** (rather than letting it share) is the correct primitive.

## Design

### Semantics

A gpu-layer object returned from `createLayer` may set a `selection` property:

- **absent / `undefined`** — inherit `parameters.selection` (today's behaviour, unchanged).
- **`'none'`** — this sublayer is **not** part of any selection (no registration, no column,
  never appears in `selectLasso`, never readback).
- **a string name** — this sublayer joins the selection of that name instead of the spec's.

Precedence: the per-sublayer `selection` **wins** over `parameters.selection` when present.

### Driving a sublayer-introduced selection

A per-sublayer `selection` may be a name **no config layer declares**. This works because
`selectLasso` (`Plot.js` ~1862) is **global and name-agnostic**: it sweeps every layer that has
a `selectionName`/`selectionColumn` and reads back every distinct name. `LassoInteraction`
stores a `selectionName` but **never reads it** on fire — `_select` calls `plot.selectLasso()`
with no name. So any **one** active lasso interaction drives **every** registered selection,
including sublayer-introduced ones.

The only gap is when `interactions.lasso === true` **and no config layer declares any
selection**: the auto-setup derives its interaction list from config names (`Plot.js` ~808),
so an empty list means **zero** interactions and nothing ever calls `selectLasso`. The fix is
one line — fall back to a single nameless interaction so a driver always exists when lasso is
on:

```js
lassoSpecs = (selectionNames.length ? selectionNames : [undefined])
  .map(selection => ({ selection, trigger: 'shift' }))
```

With that, a sublayer may **narrow** (opt out with `'none'`), **re-point** to any name, or
**introduce a brand-new name**, and in every case the selection is both registered and
lasso-drivable.

### The change

Two sites.

**1. Registration loop (~1411):**

```js
for (const layer of gpuLayers) {
  const sel = (layer.selection !== undefined) ? layer.selection : parameters.selection
  const selectionName = (sel && sel !== 'none') ? sel : null
  if (selectionName && this._lastRawDataArg != null) {
    const N = layer.instanceCount ?? layer.vertexCount ?? 0
    const selCol = globalSelectionRegistry.register(
      this._lastRawDataArg, selectionName, this, this.regl, N > 0 ? [N] : [])
    layer.selectionName   = selectionName
    layer.selectionColumn = selCol
  }
  // layer with selectionName == null (incl. 'none') simply isn't registered — unchanged path
}
```

Unregister and `selectLasso` already key off the resulting `layer.selectionName`; a sublayer
that opts out has no `selectionName` and is transparently skipped by both.

**2. Interaction auto-setup (~808):** fall back to one nameless interaction so a sublayer-only
selection is drivable even when no config layer declares a selection (see "Driving a
sublayer-introduced selection" above):

```js
lassoSpecs = (selectionNames.length ? selectionNames : [undefined])
  .map(selection => ({ selection, trigger: 'shift' }))
```

## Testing / verification

- **Unit (selection registration).** Build a plot with a `LayerType` whose `createLayer`
  returns two sublayers — one inheriting `parameters.selection = 'brush'`, one with
  `selection: 'none'`. Assert only the first gets a `selectionName` / `selectionColumn`, and
  that the `SelectionColumn` for `'brush'` is rebuilt to the **first** sublayer's tile layout
  only (the opted-out sublayer never touches it).
- **Regression.** Existing single-sublayer layer types (points/lines/bars with
  `selection: 'brush'`) still register exactly as before (field absent → inherit).
- **Lasso end-to-end.** A lasso over the two-sublayer plot returns a mask whose tile count
  matches the data sublayer alone (the opted-out sublayer contributes no tiles to the shared
  column).

## Documentation

- `docs/extension-api/LayerTypes.md`: document the optional `selection` field on a returned
  gpu-layer (`'none'` to opt out; a name to re-point; absent to inherit), and the scope limit
  (does not create new lasso interactions).

## Future work (out of scope)

- Per-name lasso triggers/modes for sublayer-introduced names. Because `selectLasso` is global,
  the nameless fallback interaction drives sublayer-only selections with the default
  trigger/mode; giving a sublayer-introduced name its *own* trigger or mode would need the
  interaction auto-setup to know sublayer names at config time (e.g.
  `LayerType.selectionNames(parameters)`, or deferring `LassoInteraction` construction until
  after `createLayer`). Not needed for the motivating cases.

## Release

Bump `gladly-plot` patch version (0.0.29 → 0.0.30) and publish. Consumers on `^0.0.29` must
bump their dependency to `^0.0.30` (caret on a `0.0.x` package pins the exact patch, so the new
version is not picked up implicitly).
