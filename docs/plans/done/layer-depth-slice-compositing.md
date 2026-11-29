# Plan: Per-Sublayer Depth Slices + Layer-Controlled Compositing

## Overview

The just-merged `layers-draw-in-order` work gives every flat layer (`zAxis == null`) a
single scalar NDC-z nudge, `u_depthBias = layerIdx * 1e-4`, applied in `plot_pos` /
`plot_pos_3d` as `p.z -= u_depthBias * p.w`. This is an **offset subtracted from the
layer's true position** — it keeps a flat layer projected on its plane and only nudges it
toward the camera by draw order to break coplanar ties. Depth testing is always on; later
layers win the `less` test and stack on top, in both 2D and 3D. Each sublayer is already its
own `this._layers` entry with a distinct global `layerIdx`, so cross-sublayer *ordering*
already works.

What is missing:

1. **A sublayer gets a single offset *point*, not a *band*.** There is no room for a
   sublayer to order or occlude its own internal content: everything it draws lands at the
   exact same offset from its plane. We want each sublayer to own a bounded offset **slice**
   — from its own offset up to the next sublayer's offset — that its own geometry can spread
   across (self-occlusion / within-layer ordering) without ever colliding with a neighbour.
2. **No per-layer compositing control.** Blending is forced on for color layers and depth
   write (mask) is always on. A translucent overlay that should *not* write depth, or a layer
   that wants a specific blend function, cannot say so.

This plan generalises the scalar `u_depthBias` into a per-sublayer **depth slice**
`u_depthSlice = vec2(near_off, far_off)` of NDC-z **offsets** (still subtracted from the true
position, so positioning is unchanged), and adds per-layer **`blend`** (regl blend object)
and **`depthMask`** (bool) controls. It supersedes `docs/plans/layer-draw-order-depth.md`
(whose scalar step was implemented on the merged branch); that plan should move to
`docs/plans/done/` when this one lands.

**Key property:** at `dz = 0` (the default) the new mechanism reproduces the merged scalar
bias exactly — the offset is `near_off = layerIdx * step`. Nothing about layer *positioning*
changes; the slice only adds internal room.

**Driving requirement:** a current third-party consumer has flat layers (`zAxis == null`)
drawn in 3D plots whose own content must self-occlude in a defined order — today they collapse
to a single offset and z-fight. The `plot_pos(vec2, float dz)` overload (Part 1) is the
feature they need, so it is **in scope and required**, not deferred. Note the end-to-end win
requires the consumer's layer shaders to actually call the two-arg overload with a per-vertex
`dz`; the one-arg default (`dz = 0`) keeps every existing layer rendering exactly as now until
it opts in. If those consumer layers live outside this repo (e.g. the YmerFlow frontend
`PlotView` elements), updating them to pass `dz` is a required companion change there.

### Design decisions (settled with the user)

| Decision | Choice |
|---|---|
| Positioning | **Unchanged** — a flat layer stays projected on the plane its x/y axis slots define, with true camera depth (incl. plane tilt). The slice is a tiny **offset** from that position, never an absolute relocation. |
| What the slice does | A sublayer's intrinsic ordering depth `dz ∈ [0,1]` (0 = the sublayer's own base offset; default 0 for plain flat content) is remapped into its offset band `[near_off, far_off]` and subtracted from the true depth — bounded so internal content self-occludes without touching the neighbouring sublayer. |
| Compositing API | **Full regl `blend` passthrough + explicit `depthMask`** per layer. |
| Scope | **Unify 2D and 3D flat layers** on slices. Genuine 3D layers (`zAxis != null`) get slice `[0,0]` → zero offset → true full-range depth, untouched. |
| Allocation | **Flat per-sublayer**: sublayer `i` owns `[i·step, (i+1)·step]`, in global draw order — "from its z offset to the next layer's z offset". |

---

## Part 0: Fix the merge-conflict breakage (do this first)

The `layers-draw-in-order` merge (`631ac00`) left HEAD in a **broken, test-failing** state
and this must be fixed as the first step (the rest of the plan then builds on top):

- The branch commit (`5133c40`) *deleted* `depthEnable: this._is3D` from `_buildLayerProps`
  and replaced it with `u_depthBias`. The merge conflict resolution **re-added**
  `depthEnable` (now `Plot.js:1128`) **alongside** `u_depthBias` (`Plot.js:1131`).
- As a layer prop, `depthEnable` is **dead**: the layer draw command removed its
  `depth: { enable: regl.prop("depthEnable") }` key, so nothing reads it.
- The committed test `test/plot-layers.test.js:155` asserts
  `assert.notProperty(props[i], 'depthEnable')`, so **the suite is red on HEAD today.**

**Fix:** remove the `depthEnable: this._is3D` line from `_buildLayerProps` only.

**Scope guard — do NOT touch these:** `depthEnable` is a *live, unrelated* prop on the axis
draw path. `src/axes/Axis.js` (lines 352/408/480/517) and `src/core/MasterCanvas.js`
(`axisLineCmd` / `axisBillboardCmd`, `depth: { enable: regl.prop('depthEnable') }` at lines
24/76) legitimately use it to depth-enable axis lines/billboards in 3D. Leave them alone.

The rest of this plan subsumes the fix (it removes `u_depthBias` too and rewrites the test),
so Part 0 and the Part 5 test rewrite must land in the same change to keep the suite green.

---

## Behavioural model

- Every **flat** sublayer (`zAxis == null`), in any plot, keeps its real projected position
  and depth. It is additionally offset toward the camera by a tiny slice assigned from its
  global draw index — later sublayer → larger offset → on top (unchanged ordering outcome).
- Inside its slice, a sublayer's intrinsic ordering depth `dz ∈ [0,1]` (0 = its base offset
  `near_off`; 1 = `far_off`, toward the camera) is remapped into `[near_off, far_off]`. Plain
  flat content uses `dz = 0` (a point at `near_off`); a sublayer that supplies a varying `dz`
  spreads its own content across its band and **self-occludes without touching neighbouring
  slices**.
- **Genuine 3D** layers (`zAxis != null`) get slice `[0,0]`: the offset is identically zero,
  so they keep true full-range depth and occlude against everything.
- Each layer independently chooses `blend` (any regl blend config, or none) and `depthMask`
  (write depth or not). Defaults reproduce today's look exactly.

`dz` is a **separate channel from the spatial z**: feeding an order value through a layer's z
coordinate would move a flat layer off its plane, so intra-slice depth is supplied via a
dedicated `plot_pos` overload (Part 1), not via position.

---

## Part 1: Shader — the offset slice

### `src/axes/AxisRegistry.js` — `buildSpatialGlsl()`

- Replace the `uniform float u_depthBias;` declaration with:

  ```glsl
  uniform vec2 u_depthSlice;   // [near_off, far_off]: NDC-z offsets subtracted from true
                               // depth. vec2(0,0) (genuine 3D, or an unset uniform) = no offset.
  ```

- Rewrite `plot_pos` as an overload pair. The two-arg form takes the intra-slice ordering
  depth `dz`; the one-arg form (what all existing layers call) forwards `dz = 0`:

  ```glsl
  vec4 plot_pos(vec2 pos, float dz) {
    float nx = normalize_axis(pos.x, xDomain, xScaleType);
    float ny = normalize_axis(pos.y, yDomain, yScaleType);
    vec4 p;
    if (u_is3D > 0.5) {
      float nz = normalize_axis(zDomain.x, zDomain, zScaleType);  // flat layer's plane
      v_clip_pos = vec3(nx, ny, nz);
      p = u_mvp * vec4(nx*2.0-1.0, ny*2.0-1.0, nz*2.0-1.0, 1.0);
    } else {
      v_clip_pos = vec3(nx, ny, 0.5);
      p = u_mvp * vec4(nx*2.0-1.0, ny*2.0-1.0, 0.0, 1.0);
    }
    p.z -= mix(u_depthSlice.x, u_depthSlice.y, clamp(dz, 0.0, 1.0)) * p.w;
    return p;
  }
  vec4 plot_pos(vec2 pos) { return plot_pos(pos, 0.0); }
  ```

- In `plot_pos_3d` (genuine 3D layers), keep the offset subtraction but drive it from the
  slice; since genuine 3D layers always receive `u_depthSlice = [0,0]`, the offset is zero
  and true depth is preserved:

  ```glsl
  vec4 plot_pos_3d(vec3 pos) {
    float nx = normalize_axis(pos.x, xDomain, xScaleType);
    float ny = normalize_axis(pos.y, yDomain, yScaleType);
    float nz = normalize_axis(pos.z, zDomain, zScaleType);
    v_clip_pos = vec3(nx, ny, nz);
    vec4 p = u_mvp * vec4(nx*2.0-1.0, ny*2.0-1.0, nz*2.0-1.0, 1.0);
    p.z -= mix(u_depthSlice.x, u_depthSlice.y, nz) * p.w;   // [0,0] for 3D → 0
    return p;
  }
  ```

Notes:
- `p.z -=  … * p.w` is a constant NDC-z shift after the perspective divide — identical in
  kind to the merged scalar, only the amount now comes from `mix(near_off, far_off, dz)`.
  Positioning (`p.xy`) and clipping (`v_clip_pos`, assigned before the shift) are untouched.
- `mix(a, b, dz)`: `dz = 0 → near_off` (the sublayer's base offset), `dz = 1 → far_off`
  (nearer the camera — "higher within the layer"). A plain flat layer calls the one-arg
  `plot_pos(pos)` → `dz = 0` → sits at `near_off`, exactly reproducing the merged bias.
- `u_depthSlice = vec2(0,0)` ⇒ `mix(0,0,dz) = 0` ⇒ no offset, with **no branch needed**. This
  is both the genuine-3D case and the safe default for any custom draw command that uses
  `plot_pos` but never sets the uniform (GL defaults an unset uniform to zero).
- GLSL ES 3.00 supports overloading by signature, so adding `plot_pos(vec2,float)` next to
  `plot_pos(vec2)` is valid and existing call sites keep compiling unchanged.

---

## Part 2: Draw command — wire the slice + compositing

### `src/core/LayerType.js` — `createDrawCommand`

- In the uniforms map, replace `u_depthBias: regl.prop("u_depthBias")` with
  `u_depthSlice: regl.prop("u_depthSlice")`. (No `removeUniformDecl` needed — no layer source
  declares `u_depthSlice`.)

- Add an explicit depth block with a per-layer-overridable write mask (the depth *test* stays
  always-on; only the *write mask* is controllable):

  ```js
  depth: { enable: true, func: 'less', mask: regl.prop("depthMask") },
  ```

- Generalise the blend block so any layer can pass a full regl `blend` config, while keeping
  `blendEnable` as a prop (picking forces it off):

  ```js
  const hasColor = Object.keys(layer.colorAxes).length > 0
                || Object.keys(layer.colorAxes2d).length > 0
  const blendCfg = layer.blend
    ?? (hasColor
         ? { func: { srcRGB: 'src alpha', dstRGB: 'one minus src alpha', srcAlpha: 0, dstAlpha: 1 } }
         : null)
  // ...spread into drawConfig:
  ...(blendCfg ? { blend: { ...blendCfg, enable: regl.prop("blendEnable") } } : {})
  ```

  This preserves today's defaults exactly: color layers keep src-alpha blending, non-color
  layers keep blending disabled, unless a layer supplies its own `layer.blend`.

- `_captureConfig` keeps its explicit `depth: { enable: false }, blend: { enable: false }`.

Custom draw commands stay correct: `TileLayer` delegates to this method then overrides
`depth: { enable: false }` (tiles opt out; the extra `depthMask` prop is simply unreferenced);
`GltfLayer` and the terrain impls define their own `plot_pos_3d` and never reference
`u_depthSlice`.

### `src/core/Layer.js` — carry `depthMask`

- Add `depthMask = true` to the constructor destructure and `this.depthMask = depthMask`
  (next to the existing `this.blend = blend`).

### `src/core/LayerType.js` — `createLayer`

- Pass `depthMask: gpuConfig.depthMask ?? true` into the `new Layer({...})` call (next to
  `blend: gpuConfig.blend ?? null`).

---

## Part 3: Plot — compute slices + apply overrides

### `src/core/Plot.js`

- Rename the constant (the value is unchanged — it is the per-draw-order offset *and* the
  slice width):

  ```js
  // NDC-z offset per draw-order index for flat (non-3D) sublayers; also the width of each
  // sublayer's slice. Well above 24-bit depth quantization (~1.2e-7) yet tiny enough that a
  // flat layer can only win against real 3D geometry within this NDC of its plane.
  const DEPTH_SLICE_STEP = 1e-4
  ```

- In `_buildLayerProps(layer, layerIdx, …)`:
  - **Remove** `depthEnable: this._is3D` (Part 0) and `u_depthBias: …`.
  - **Add** the slice and the depth mask:

    ```js
    const near = layerIdx * DEPTH_SLICE_STEP
    const far  = near + DEPTH_SLICE_STEP
    // ...
    u_depthSlice: layer.zAxis == null ? [near, far] : [0, 0],   // [0,0] = genuine 3D, no offset
    depthMask:    pickMode > 0.5 ? true : layer.depthMask,       // pick writes depth so the
                                                                 // frontmost sublayer wins
    ```

  Flat sublayer `i` thus owns offset band `[i·step, (i+1)·step]`, contiguous with its
  neighbours; at the default `dz = 0` it sits at `i·step`, identical to the merged scalar.
  The pick pass forces `depthMask: true` (mirroring how it forces `blendEnable: false`) so
  hit-testing resolves to the frontmost sublayer — matching what is drawn on top.

---

## Part 4: Per-config-layer compositing override

Layer *types* set defaults via `gpuConfig.blend` / `gpuConfig.depthMask`. A plot author can
override per layer entry via two **reserved keys** on the layer spec parameters, matching the
agreed API shape:

```js
{ points: { xData: 'a', yData: 'b', depthMask: false } }
{ someFill: { …, blend: { func: { src: 'one', dst: 'one' } } } }
```

### `src/core/Plot.js` — `_processLayers`

- Before calling `layerType.createLayer`, pull the reserved keys out of `parameters` so they
  are not forwarded to the layer type (avoids schema-validation rejection and name clashes):

  ```js
  const { blend: blendOverride, depthMask: depthMaskOverride, ...layerParams } = parameters
  ```

  Use `layerParams` for `resolveAxisConfig` and `createLayer`.

- After each sublayer is created, apply the overrides:

  ```js
  if (blendOverride !== undefined)     layer.blend = blendOverride
  if (depthMaskOverride !== undefined) layer.depthMask = depthMaskOverride
  ```

- Add a one-line guard: if a layer type's schema already declares a `blend` or `depthMask`
  property, warn (reserved-name collision). Low risk — verify none do today with
  `grep -rn "depthMask\|'blend'" src/layers`.

(Reserved keys are a deliberate, documented part of the layer-spec surface, like `selection`
already is.)

---

## Part 5: Tests — `test/plot-layers.test.js`

The existing "flat layers get a draw-order depth bias; depthEnable is gone" and "a genuine 3D
layer gets no depth bias" tests assert the now-removed `u_depthBias` / `depthEnable` and must
be rewritten:

- **Slice offsets**: for a flat multi-layer plot, assert each `u_depthSlice` is a 2-tuple with
  `near = i·1e-4`, `far = near + 1e-4`, slices contiguous (`props[i].far === props[i+1].near`),
  and `near` strictly increasing with draw index (later = larger offset = on top).
- **Defaults**: assert `depthMask === true` by default and that `u_depthBias` / `depthEnable`
  are no longer present.
- **Genuine 3D**: a layer with a `zAxis` gets `u_depthSlice === [0, 0]`.
- **Compositing override**: build a layer with `{ depthMask: false }` and assert the built
  props carry `depthMask: false`; with `{ blend: {...} }` assert `layer.blend` is the override.
- **Pixel occlusion** (reuse `drawPixels`/`countAtMiddle`): two overlapping fills —
  - later fill opaque (`depthMask: true`, no blend) → covers the earlier fill where they
    overlap;
  - later fill translucent (alpha < 1, `depthMask: false`, src-alpha blend) → blends to a mix
    colour over the earlier fill.
- Keep the existing "line over fill" and "quantity-kind clash skip" tests (still valid — the
  default `dz = 0` reproduces the merged ordering).

---

## Part 6: Docs

- `docs/configuration/PlotConfiguration.md` — rewrite the "Layers draw in the order they are
  listed…" paragraph: always-on depth test, per-sublayer offset slices (later on top, in 2D
  and 3D, positioning on the layer's plane unchanged), and the `blend` / `depthMask` controls.
- `docs/configuration/BuiltInLayerTypes.md` — note the `blend` / `depthMask` reserved keys and
  their defaults where compositing is relevant (e.g. the tile / overlay notes).
- `docs/extension-api/LayerTypes.md` — document `gpuConfig.blend` / `gpuConfig.depthMask`
  defaults, and the `plot_pos(vec2 pos, float dz)` overload: a layer supplies an intra-slice
  ordering depth `dz ∈ [0,1]` (separate from spatial position) to order / occlude its own
  content within its slice.
- `docs/architecture/overview.md` — update the touched depth line to "always-on depth test +
  per-sublayer offset slices".
- Move `docs/plans/layer-draw-order-depth.md` → `docs/plans/done/` (superseded; its scalar
  step shipped) and cross-reference this plan.

---

## Cleanup rolled into this plan

- **The merge-conflict breakage (Part 0):** remove the dead `depthEnable` layer prop at
  `Plot.js:1128`, which fixes the currently-failing `assert.notProperty(props[i],
  'depthEnable')`. Leave the axis-path `depthEnable` (`Axis.js`, `MasterCanvas.js`) untouched.
- Remove `DEPTH_BIAS_STEP` and all `u_depthBias` references (shader, uniforms map, props,
  tests, prose).

---

## Risks / limitations

- **Flat layers vs very-close 3D geometry.** As with the merged scalar, a flat sublayer is
  nudged toward the camera by up to `(numFlatSublayers)·1e-4` NDC, so it can win the depth
  test against genuine 3D geometry sitting within that NDC window of the flat layer's plane —
  negligible in practice; the step is tunable.
- **Depth precision inside a slice.** Each slice is `1e-4` NDC wide against ~`1.2e-7`
  quantization (24-bit over `[-1,1]`) → ~800 distinguishable internal levels per sublayer —
  ample for intra-layer ordering; flagged, not a blocker.
- **Picking a translucent overlay.** Pick forces `depthMask: true`, so a translucent
  (visually see-through) overlay still occludes picks behind it. Pre-existing policy question
  (per-layer pick opt-out) — explicitly out of scope here.

---

## Out of scope

- Per-layer opt-out of picking.
- Any change to genuine 3D (`zAxis`) depth handling beyond "slice `[0,0]` ⇒ true depth".
- The quantity-kind-clash skip logic (untouched, sound as-is).
