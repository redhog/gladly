# Plan: terrain y axis is elevation, not generic distance

## Overview

Both terrain implementations declare the **vertical (y) axis quantity kind** as
`distance_meters_y`:

- `src/layers/gis/ImageTerrainImpl.js:774` (`resolveAxisConfig`)
- `src/layers/gis/QmTerrainImpl.js:352` (`resolveAxisConfig`)

But the value a terrain layer writes to that axis is **ground elevation in metres** —
the height decoded from the DTM tile and fed straight into `plot_pos_3d` as the y
component:

- `ImageTerrainImpl.js:707-708`
  ```glsl
  float elevation = decodeElev(texture(u_dtm_tex, a_dtm_uv));
  gl_Position = plot_pos_3d(vec3(x_pos, elevation, z_pos));
  ```
- `QmTerrainImpl.js:52`
  ```glsl
  gl_Position = plot_pos_3d(vec3(a_x_pos, a_elevation, a_z_pos));
  ```

Elevation — height above a vertical datum — is a **specific physical quantity**, not an
arbitrary signed vertical length. `distance_meters_y` is the generic "some number of
metres along the y axis" kind (used, correctly, by `GltfLayer` for model-space offsets).
Labelling a terrain's y axis `distance_meters_y` is therefore wrong on two counts.

### Why it matters

A quantity kind is the contract gladly uses to decide which data may share an axis.
`Plot._processLayers` requires **exact** agreement: a layer whose quantity kind differs
from the one an earlier layer already placed on the same axis is skipped
(`src/core/Plot.js:1382-1390`):

```js
const clash = spatial.find(([slot, qk]) => (this.axisRegistry.getQkForSlot(slot) ?? qk) !== qk)
if (clash) { /* emit error, `continue` — layer dropped */ }
```

Consequence: a terrain surface **cannot share its vertical axis with any other layer
that correctly calls that axis's quantity "elevation."** Whichever layer is processed
second is silently dropped from the plot. The terrain and the other layer agree
perfectly on geometry — both are y-up, both emit metres of elevation — yet gladly
refuses to co-plot them purely because the terrain mislabels the axis as a generic
distance. The only way to combine them today is for the *other* layer to also adopt the
wrong `distance_meters_y` name, which spreads the error rather than fixing it.

The fix is to give the terrain's y axis the quantity kind it actually carries:
`elevation_m`.

## Design decisions (settled)

1. **New quantity-kind name: `elevation_m`.** Follows the existing `<quantity>_<unit>`
   convention (cf. `distance_meters_y`, `epsg_<code>_x`). Scoped to metres because the
   decoders (`decodeElev`, quantized-mesh heights) produce metres.

2. **Scope is terrain only.** `GltfLayer` keeps `distance_meters_x/y/z`: a glTF model's
   axes are arbitrary model-space offsets, not elevation, so its generic distance kinds
   are correct. This plan does not touch it.

3. **Register `elevation_m` with a human label.** Unregistered quantity kinds fall back
   to `{ label: name, scale: 'linear' }` (`src/axes/AxisQuantityKindRegistry.js:20-23`),
   which would render the axis title as the raw string `elevation_m`. Register it once,
   as a module side effect of the terrain shell, with a proper label:

   ```js
   registerAxisQuantityKind('elevation_m', { label: 'Elevation (m)', scale: 'linear' })
   ```

   This mirrors how `EpsgUtils.js:61-62` registers `epsg_<code>_x/y` with labels.

4. **No configurability, no backwards compatibility.** A terrain's y value *is*
   elevation; it is not a tunable. The hardcoded kind is replaced outright (consistent
   with the project's no-back-compat stance). Callers that currently rely on the terrain
   putting `distance_meters_y` on the axis must rename that axis's kind to `elevation_m`.

## Changes

### 1. `src/layers/gis/ImageTerrainImpl.js`
`resolveAxisConfig` (line 774): `yAxisQuantityKind: 'distance_meters_y'`
→ `yAxisQuantityKind: 'elevation_m'`.

`createLayer` already forwards `axisConfig.yAxisQuantityKind` (line 889), so it inherits
the change — no second edit there.

### 2. `src/layers/gis/QmTerrainImpl.js`
`resolveAxisConfig` (line 352): `yAxisQuantityKind: 'distance_meters_y'`
→ `yAxisQuantityKind: 'elevation_m'`.

`createLayer` forwards `axisConfig.yAxisQuantityKind` (line 427) — inherits the change.

### 3. Register the quantity kind
In `src/layers/gis/TerrainTileLayer.js` (the shell imported for both impls, already a
registration side-effect module), add alongside the existing `registerLayerType('terrain', …)`:

```js
import { registerAxisQuantityKind } from '../../axes/AxisQuantityKindRegistry.js'
registerAxisQuantityKind('elevation_m', { label: 'Elevation (m)', scale: 'linear' })
```

So any plot that uses the terrain layer type has the label available.

## Verification

- **Standalone terrain** (`example/terrain.js`): `yaxis_left` is configured by min/max
  only, with no quantity kind, so there is no earlier kind to clash with — the terrain
  sets `yaxis_left` to `elevation_m` and renders as before. The example's own comment
  (`example/terrain.js:42`, "y = elevation (metres)") already describes this; the axis
  title now reads "Elevation (m)" instead of the raw kind string.

- **Terrain shares its vertical axis with an elevation layer:** build a two-layer config
  where a second layer also declares `yAxisQuantityKind: 'elevation_m'` on `yaxis_left`.
  Before: the second-processed layer is dropped with
  `axis 'yaxis_left' has quantity kind 'elevation_m', the layer has 'distance_meters_y'`.
  After: both layers attach and render on the shared vertical scale. Add a test asserting
  `_processLayers` emits no clash error and both layers survive.

- **No regression for glTF:** `GltfLayer` still reports `distance_meters_y`; a terrain +
  glTF plot sharing `yaxis_left` now clashes *intentionally* (elevation ≠ model-space
  distance) — document this as expected, not a bug.

- `grep -rn "distance_meters_y" src/` returns only `GltfLayer.js` afterwards.

## Out of scope

- Converting elevation to other vertical units (feet, etc.).
- Any change to x/z axis kinds (`epsg_<code>_x/y`) or to `GltfLayer`.
- Adding user-facing configurability for the terrain vertical quantity kind.
