# Plan: layer-type pick mapping (`pickInfo`) + extensible `LayerType` constructor

## Overview

`Plot.pick(x, y)` (`src/core/Plot.js:1534`) GPU-hit-tests one pixel and decodes
it into:

```js
{ layerIndex, configLayerIndex, tile, index, layer }
```

`index` is the decoded `a_pickId` minus the tile offset — i.e. a **primitive-space**
index: the *vertex* index for a non-instanced layer, or the *instance* index for an
instanced one. The pickId buffer is built unconditionally in
`LayerType.createDrawCommand` as `[0, 1, … pickCount-1]`, with
`pickCount = instanceCount ?? vertexCount` (`LayerType.js:196-212`).

The problem: **how a primitive maps back to the user's data rows is layer-type
specific**, and nothing in the pick path knows it. Surveying the built-ins:

| Layer type | `pickCount` source | primitive | what `index` is | data row(s) |
|---|---|---|---|---|
| `points` (`PointsLayer.js`) | `vertexCount = N` | vertex | data row | `index` (1:1) |
| `lines` (`LinesLayer.js:167`) | `instanceCount = N-1` | segment | segment `i` | rows `i`, `i+1` |
| `bars` (`BarsLayer.js:156`) | `instanceCount = bins` | bin quad | bin index | row `index` of the (pre-aggregated) x/y columns |
| `colorbar` / `colorbar2d` / `filterbar` | `vertexCount = 4 / 4 / 0` | gradient quad | quad corner | none (decorative) |
| `tile` (`gis/TileLayer.js:493`) | `vertexCount = N*N*6` per tile | mesh vertex | triangle vertex | none (raster mesh) |
| gis terrain (`ImageTerrainImpl`, `QmTerrainImpl`) | `N*N*6` / mesh | mesh vertex | triangle vertex | none (raster/terrain mesh) |
| `gltf` (`GltfLayer.js:353`) | `vertexCount = totalCount` | model vertex | model vertex | none / model-defined |

Today the only documented recovery (`docs/user-api/Plot.md:336-345`) is to index
`layer.attributes` at `index`, which yields GPU-attribute values *in primitive
space* — never the original data index, and meaningless for `bars`/`tile`.

A second, independent problem blocks fixing the first cleanly: the `LayerType`
constructor (`LayerType.js:89-119`) destructures a **fixed** list of fields
(`schema, createLayer, getAxisConfig, createDrawCommand`, plus axis/shader fields)
and silently drops anything else. So `new LayerType({ …, pickInfo: fn })` loses
`pickInfo`; a library user can only add behaviour by subclassing. Any new
overridable method — including the pick mapper — cannot be retrofitted through the
public declarative constructor.

This plan adds:

- **Part A** — an overridable `pickInfo(layer, primitive)` method on `LayerType`,
  called by `Plot.pick()` and merged into the result.
- **Part B** — generic function-injection in the `LayerType` constructor, so any
  method (including `pickInfo`) can be supplied declaratively without subclassing.
- **Part C** — built-in overrides for every registered layer type, and docs.

## Design decisions (settled)

1. **Mapper return shape: free-form object, merged.** `pickInfo` returns an
   arbitrary object; `Plot.pick()` spreads it into the pick result next to the
   existing `layer/tile/index`. Each layer type names its own keys, so a layer with
   no single source row (`bars`, `tile`) can say so (`dataIndex: null`) while still
   adding whatever it *does* know (`bin`, geo coords). A single mandatory numeric
   `dataIndex` was rejected as lossy.
2. **Constructor fix: generic function injection.** Future-proofs the extension
   point — users attach any method declaratively. Rejected: just adding `pickInfo`
   to the destructure (leaves the general retrofit problem unsolved).
3. **Scope: all built-ins, including tile/gis.** Every registered layer type gets a
   `pickInfo`; those with no data row return `dataIndex: null` (plus cheap extras
   where available).

## Part A — `pickInfo` on `LayerType`

Add a default method on `LayerType` (prototype), synchronous and pure given the
layer plus the primitive coordinates:

```js
// src/core/LayerType.js
/**
 * Map a pick hit from primitive space (vertex/instance index within a tile) to
 * data space. Receives the Layer (so per-layer state stashed by the factory is in
 * scope) and the decoded primitive coords. Returns a free-form object that
 * Plot.pick() merges into its result. Default: identity (1 vertex = 1 data row).
 * @param {Layer} layer
 * @param {{ tile: number, index: number, globalId: number }} primitive
 * @returns {object}  merged into the pick result (e.g. { dataIndex })
 */
pickInfo(layer, { tile, index, globalId }) {
  return { dataIndex: index }
}
```

Because the method receives `layer`, it subsumes the "per-layer pick method" idea:
any per-layer mapping data the factory produced is reachable via `layer.*` — no
second mechanism is introduced. (If a future need arises for a *per-layer* override
distinct from the type default, `Plot.pick()` can prefer `layer.pickInfo` when
present; not implemented now to avoid speculative surface.)

### Return-value contract

- `pickInfo` **must return an object** (never `undefined`/`null`). The default and
  every built-in return a plain object; `Plot.pick()` spreads it unconditionally,
  so a non-object would throw.
- The returned object is **merged into** the pick result after the fixed fields
  (`layerIndex, configLayerIndex, tile, index, layer`). It normally only *adds*
  keys; because `...info` is spread last it *can* override `index`/`tile`, but that
  is not the intent.
- **`dataIndex` is the common convention** for "the source-data row this hit maps
  to." Every built-in returns it (even if `null`), so callers can rely on the key
  existing.

- **`dataIndex` is tile-local — it indexes within the result's `tile`, not
  globally.** The default `dataIndex === index`, and `index` is the primitive index
  *within the hit tile* (`globalId - offsets[tile]`). For a tiled layer the data
  columns are `Float32Array[]` (one per tile), so `dataIndex` alone does **not**
  locate a datum — it must be paired with `tile`:

  ```
  value for column `col` = layer.attributes[col][tile][dataIndex]   // tiled layer (Float32Array[])
                         = layer.attributes[col][dataIndex]          // non-tiled layer (tile === 0)
  ```

  For a non-tiled layer `tile` is always `0` and `globalId === index`, so the
  distinction collapses and `dataIndex` reads as a plain row index. The name
  "dataIndex" is therefore only self-contained for non-tiled layers; the docs
  (Part C) must state loudly that it is relative to `tile`. (A globally-unique id is
  available separately as `globalId` on the `primitive` arg if a layer type wants
  to surface one.)

- **`dataIndex: null`** is the sentinel for "this primitive has no single source
  row" — aggregate layers (`bars` conceptually), raster meshes (`tile`, gis
  terrain), model meshes (`gltf`). Use `null` specifically (not `undefined` or an
  absent key) so `result.dataIndex != null` is a reliable "has a row" test.

### `Plot.pick()` change (`src/core/Plot.js:1576-1585`)

Replace the result assembly so the layer type interprets the hit:

```js
const layerIndex = pixels[0] - 1
const globalId   = (pixels[1] << 16) | (pixels[2] << 8) | pixels[3]
const layer      = this.layers[layerIndex]
const offsets    = layer._tilePickOffsets ?? [0]
let tile = 0
for (let t = offsets.length - 1; t >= 0; t--) {
  if (offsets[t] <= globalId) { tile = t; break }
}
const index = globalId - offsets[tile]
const info  = layer.type.pickInfo(layer, { tile, index, globalId })
result = { layerIndex, configLayerIndex: layer.configLayerIndex, tile, index, layer, ...info }
```

Notes:
- The identity default keeps today's behaviour for `points` (result still has
  `index`, and now also `dataIndex === index`).
- `...info` spread last lets a layer type override `index`/`tile` too if it must,
  though normally it only *adds* keys.
- `globalId` is the raw decoded pickId (pre-offset); passed through for layers that
  reason in global rather than per-tile space.

## Part B — extensible constructor (`src/core/LayerType.js:89-119`)

Keep the explicit handling of the four known named methods (their non-trivial
private-name mapping: `schema`→`_schema`, `createLayer`→`_createLayer`,
`getAxisConfig`→`_getAxisConfig`, `createDrawCommand`→`this.createDrawCommand`).
Then, after those, copy any **remaining function-valued** config property onto the
instance, **skipping names already defined on the prototype chain** so it can never
clobber `createDrawCommand`, a subclass method (e.g. `LinesLayerType.createDrawCommand`),
or the newly added default `pickInfo`:

```js
const handled = new Set([
  'name', 'suppressWarnings',
  'xAxis','xAxisQuantityKind','yAxis','yAxisQuantityKind','zAxis','zAxisQuantityKind',
  'colorAxisQuantityKinds','colorAxis2dQuantityKinds','filterAxisQuantityKinds',
  'getAxisConfig','vert','frag','schema','createLayer','createDrawCommand',
])
for (const [key, val] of Object.entries(arguments[0])) {
  if (handled.has(key)) continue
  if (typeof val !== 'function') continue
  if (key in this) continue   // never shadow a prototype/own method (e.g. pickInfo default)
}
```

Design detail to resolve in implementation: the default `pickInfo` lives on the
prototype, so `('pickInfo' in this)` is **true**, which the `key in this` guard
would reject — defeating the whole point for `pickInfo` specifically. Options:

- **(chosen)** Guard against a small **reserved set** of internal method names
  rather than `key in this`. Overridable public methods (`pickInfo`, and any future
  ones) are *not* reserved, so a config value replaces the prototype default; truly
  internal methods (`resolveAxisConfig`, `createLayer`, `createDrawCommand`, …) are
  reserved and cannot be clobbered.

```js
const RESERVED = new Set([
  'resolveAxisConfig', 'createLayer', 'createDrawCommand', 'schema',
])
for (const [key, val] of Object.entries(cfg)) {
  if (handled.has(key) || RESERVED.has(key)) continue
  if (typeof val === 'function') this[key] = val
}
```

This makes `pickInfo` (and future overridable hooks) injectable while protecting
the core machinery. Bind the destructured config to a named `cfg` const at the top
of the constructor so the generic loop can re-iterate it.

## Part C — built-in overrides + docs

Add a `pickInfo` where the default identity is wrong or lossy. Each lives in its
own layer file (or in `ScatterShared` where shared):

- **`points`** — no override needed; identity (`dataIndex = index`) is correct.
- **`lines`** (`LinesLayer.js`) — instance = segment:
  ```js
  pickInfo(layer, { index }) {
    return { dataIndex: index, segment: index, endpoints: [index, index + 1] }
  }
  ```
- **`bars`** (`BarsLayer.js`) — instance = bin; the x/y columns are already
  per-bin, so the bin index *is* the data row of those columns:
  ```js
  pickInfo(layer, { index }) { return { dataIndex: index, bin: index } }
  ```
- **`colorbar` / `colorbar2d` / `filterbar`** — decorative quads, no data:
  ```js
  pickInfo() { return { dataIndex: null } }
  ```
- **`tile`** (`gis/TileLayer.js`) — raster mesh, no data row. Return
  `{ dataIndex: null, tile }`. Optional (confirm during implementation): recover a
  geographic position from the tile's position columns at `index` and add
  `{ lon, lat }` / world coords — cheap if the position `Float32Array`s for the hit
  tile are readable at pick time; skip if it would force a GPU read-back.
- **gis terrain** (`ImageTerrainImpl.js`, `QmTerrainImpl.js`) — same treatment as
  `tile`: `{ dataIndex: null, tile }`, with optional geo coords.
- **`gltf`** (`GltfLayer.js`) — model-vertex space, no source row; return
  `{ dataIndex: null }` (revisit if a per-instance model id is meaningful).

### Docs

- `docs/user-api/Plot.md` — rewrite the `pick(x, y)` section (`:304-351`): the
  result now carries layer-type-supplied keys (`dataIndex`, and per-type extras);
  document the identity default and the merge; update the "read the data values"
  example to use `dataIndex` and note `dataIndex: null` for aggregate/raster layers.
  **State loudly that `dataIndex` is relative to `tile`** (within-tile), show the
  tiled vs non-tiled read (`attributes[col][tile][dataIndex]` vs
  `attributes[col][dataIndex]`), and mention `globalId` for a cross-tile id.
- `docs/extension-api/LayerTypes.md` — document (a) the `pickInfo(layer, primitive)`
  method with its full signature and merge semantics, and (b) the generic
  function-injection: any method can now be passed in the constructor config and is
  attached to the instance (except the reserved internal names), so custom hooks
  need no subclass.

## Scope / out of scope

- **In:** the `pickInfo` method + default, the `Plot.pick()` merge, the generic
  constructor injection, overrides for all registered built-ins, and the two doc
  updates.
- **Out:** changing the pick encoding (still layer/tile/vertex in the framebuffer),
  async `pickInfo` (kept sync — all mappings here are pure), and any per-*layer*
  (as opposed to per-*type*) override mechanism.

## Risks / things to verify during implementation

- **`key in this` vs reserved-set** (Part B): the default `pickInfo` on the
  prototype means a plain `in this` guard would block overriding it via config. The
  reserved-set approach is the reason this plan does not use `in this`. Verify the
  reserved set covers every internal method and nothing else.
- **Subclass `createDrawCommand`** (`LinesLayerType`, `PointsLayerType`,
  `BarsLayerType`): these define `createDrawCommand` on the subclass prototype and
  do **not** pass it through config, so neither the explicit handling nor the
  generic loop touches them. Confirm no built-in passes an overridable hook named
  the same as an internal method.
- **tile/gis geo extras**: only add `lon/lat` if recoverable without a GPU
  read-back at pick time; otherwise ship `{ dataIndex: null, tile }` and leave geo
  recovery to a follow-up.
```
