# Plan: Partial-update fast path for uniform-only config changes

## Overview

`Plot.update({ config })` is all-or-nothing. If the new config is **byte-identical** to the current
one it is a no-op (`src/core/Plot.js:283`, `JSON.stringify(config) === JSON.stringify(this.currentConfig)`);
otherwise it runs a full `_initialize()` — new `AxisRegistry`, re-run transforms, re-create every
layer, re-upload GPU buffers. There is no middle ground between "identical → nothing" and "any
difference → rebuild everything".

This is wasteful for the most common config changes of all: **axis options that reach the GPU only
as a uniform**. A zoom or pan writes its new range into `currentConfig.axes` via `setAxisDomain`
(`src/core/Plot.js:772-775`). In a typical host app the config is held in external state and
re-applied whenever it changes, so that range round-trips back through `update()` — and a plain zoom
pays for a complete teardown and rebuild of the plot, despite nothing structural having changed.

Domain (`min`/`max`) is the headline case, but it is not special. Each layer's draw command is
compiled **once** in `LayerType.createDrawCommand`. A whole set of axis-derived values are declared
there as `regl.prop(...)` and re-read live from `this.axisRegistry` (or, for a couple, straight from
`currentConfig`) on **every frame** inside `Plot._buildLayerProps` (`src/core/Plot.js:886-945`).
Changing any of them is a pure uniform update — a `scheduleRender()`, no `_initialize`, no GPU
re-upload, no shader recompile. The shader *source* baked at compile time depends only on
**structure** (which columns are bound; which color/filter axes *exist*), never on these values.

This plan adds a third case to the update path: when the only differences between the old and new
config are **uniform-fed fields** — built-in **axis** fields (covered directly here, since they already
flow through the live `axisRegistry`) and **layer parameters** that are uniform-only (e.g. `pointSize`) —
apply them in place and skip the rebuild.

> **Dependency — this plan requires [`layer-uniform-fast-path.md`](layer-uniform-fast-path.md) and is
> implemented after it.** That plan delivers the standalone, low-level layer-parameter API: the per-layer
> handle (`plot.layers[i]`), the `uniformParameterNames()` carveout (convention `u_X`↔`X` closure, or an
> `x-uniform` flag), and the in-place `set(param, value)` applier — plus the `this.layers` → `this._layers`
> rename. It does **no** `update()` diffing.
>
> **All `plot.update()` handling lives here**, for both axis fields and layer parameters: the single
> dispatch classifies a config diff and applies it, calling the dependency's `set()` primitive to apply a
> layer-parameter delta. The two plans do not overlap — the dependency is the primitive, this plan is the
> `update()` policy that drives it.

---

## Cost

The compare is cheap — cheaper than the `JSON.stringify` already on this path. The config is small
(a few layers, ≤4 spatial axes plus a few color/filter axes, some colorbars/transforms). The
**data** is not involved: it is already compared by identity (`data === this._lastRawDataArg`,
`src/core/Plot.js:284`), not serialized. The work avoided — a full `_initialize()` — costs
milliseconds to tens of ms in GPU uploads and draw-command construction; the compare costs
microseconds. The real cost is **correctness of the carveout list**, not CPU.

---

## The carveout: which axis fields are uniform-fed

Every field below is read live each frame in `_buildLayerProps` (`src/core/Plot.js:901-943`) and fed
to the shader as a `regl.prop` uniform. None affects the compiled shader source, so none needs a
rebuild. The config key is either **slot-keyed** (`axes.xaxis_bottom.*`, a spatial slot in
`AXIS_GEOMETRY`) or **QK-keyed** (`axes.<quantity_kind>.*`, how color/filter axes are addressed — see
`qkOv = axesOverrides[qk]` in `applyAutoDomainsFromLayers`). The in-place action per field:

| Config field | Applies to | Uniform | In-place action |
|---|---|---|---|
| `min` / `max` | spatial slot | `xDomain`/`yDomain`/`zDomain` | `setAxisDomain(slot, [min,max])` — existing (`Plot.js:967`) |
| `min` / `max` | color/filter QK | `color_range_*` / `filter_range_*` | `setAxisDomain(qk, [min,max])` — routes to `setDomain`/`setFilterBounds` via its QK branches |
| `scale` (`log`/`linear`) | spatial slot | `xScaleType`/`yScaleType`/`zScaleType` | `axisRegistry.setScaleType(slot, scale)` + log-positivity clamp (below) |
| `scale` (`log`/`linear`) | color/filter QK | `color_scale_type_*` / `filter_scale_type_*` | **nothing** — computed live from `currentConfig.axes[qk].scale` by `getScaleTypeFloat` (`AxisQuantityKindRegistry.js:32`); updating `currentConfig` is enough |
| `colorscale` (name) | color QK | `colorscale_*` (int index) | `axisRegistry.setColorscale(qk, name)` (new 2-line setter; sets `entry.colorscale`) |
| `alpha_blend` | color QK | `alpha_blend_*` | `axisRegistry.setAlphaBlend(qk, v)` (new 2-line setter) |
| `clamp_min` / `clamp_max` | color/filter QK | `color_filter_range_*` / `filter_range_*` | `axisRegistry.setClamp(qk, clampMin, clampMax)` — existing (`AxisRegistry.js:255`) |
| `locked` | spatial slot | — (no GPU) | pure metadata; `isAxisLocked` reads it live from `currentConfig` — nothing but the `currentConfig` swap |

Notes that make the table correct:

- **Spatial `scale` needs the registry call; color/filter `scale` does not.** The GPU `*ScaleType`
  for a *spatial* slot comes from `isLogScale(slot)`, which inspects the slot's **d3 scale object**,
  so the scale object must be swapped — `setScaleType` does exactly that in place, preserving the
  domain (`AxisRegistry.js:197`), and is already used live by the Colorbar/Filterbar floats. The
  *color/filter* `*_scale_type` uniform is derived directly from `currentConfig.axes[qk].scale` with
  no d3 scale involved, so it updates for free once `currentConfig` is replaced.
- **Log-positivity clamp.** Switching a spatial axis to `log` must reapply the guard
  `applyAutoDomainsFromLayers` uses: if the current domain min `<= 0`, clamp it to `Number.MIN_VALUE`
  (`AxisRegistry.js:366`). `_applyUniformDeltas` must do this after `setScaleType(slot, 'log')`.
- **`colorscale` is a uniform index into a pre-baked texture of *all registered* colorscales**
  (`buildColorscaleTexture`); switching among registered scales is just the `colorscale_*` int. An
  unregistered name falls back to index 0 (`ColorscaleRegistry.js:32`) — registration is global and
  version-tracked via the independent `_rebuildColorscaleTexture` path (`Plot.js:629`), never a layer
  rebuild, so it is out of scope here either way.

### Everything else is structural (rebuild)

`quantity_kind` (registry slot remap), adding/removing an axis key, `colorbar` / `filterbar` (spawn/
destroy `Float` sub-plots), `layers`, `transforms`, `interactions`, and any axis field not in the
table above. `visible` / `tickLabelsVisible` / `titleVisible` are **not** uniforms but also not layer
rebuilds — they drive SVG axis render + `_layoutMargin`; they are a separate "re-layout, no
`_initialize`" category, left out of this plan and noted as a later tier.

### The present↔absent rule (one invariant for every carved *axis* field)

> **Scope: axis carved fields only.** This invariant governs the `axes.*` fields in the table above. It
> does **not** apply to layer uniform parameters, which deliberately do the opposite — see
> [Layer-parameter deltas](#layer-parameter-deltas-depends-on-layer-uniform-fast-pathmd), where present↔absent
> also fast-paths. The asymmetry is real: an absent axis field means "recompute from data" (needs the
> layers); an absent layer uniform param means "fall back to the closure's baked default" (free).

A carved axis field going **present → absent** means "revert to the default/auto" — for `min`/`max` that
is `applyAutoDomainsFromLayers` (needs the layers), for `scale` the QK default, for `colorscale` the
QK default colorscale, etc. Rather than special-case each default, the carveout uses one safe
invariant: **an in-place change is allowed for an axis field only if it is defined → defined** (both old
and new configs carry it; for `min`/`max`, defined as finite numbers). **Any add/remove of a carved axis
field on any axis forces a rebuild.** This is always safe (worst case: an unnecessary rebuild) and
keeps the classifier uniform across axis fields. Per-field relaxation (e.g. color/filter `scale`, whose
value is purely `currentConfig`-derived, is safe even present↔absent) is a later refinement, not part
of the first cut.

### Recommended implementation — strip-and-stringify

Do not hand-roll a recursive differ; reuse the existing stringify on a reduced copy. Strip **all**
carved fields from every axis, then compare the remainder for structural equality.

```js
const CARVED_AXIS_FIELDS = ['min', 'max', 'scale', 'colorscale', 'alpha_blend', 'clamp_min', 'clamp_max', 'locked']
const strip = c => ({
  ...c,
  axes: Object.fromEntries(
    Object.entries(c.axes ?? {}).map(([k, a]) => {
      const rest = { ...(a ?? {}) }
      for (const f of CARVED_AXIS_FIELDS) delete rest[f]
      return [k, rest]
    })
  ),
})
const structuralSame =
  JSON.stringify(strip(newConfig)) === JSON.stringify(strip(this.currentConfig))
```

- `structuralSame === false` → full `_initialize()`, exactly as today.
- `structuralSame === true` and the configs are otherwise equal → current no-op path
  (`scheduleRender()`).
- `structuralSame === true` but they differ (only carved fields changed) → **in-place path**: for
  each axis whose carved fields changed, verify every change satisfies the defined→defined invariant;
  if all do, apply each via its row in the table, set `this.currentConfig = newConfig`,
  `scheduleRender()`. If **any** changed carved field fails the invariant (an add/remove), fall back
  to the full rebuild.

> **Decision point:** strip-and-stringify (above) vs. an explicit recursive walk that returns the set
> of differing leaf paths. Strip-and-stringify is ~12 lines, reuses existing machinery, and the
> carveout is one list of field names; the recursive walk is more general (per-path classification)
> but more code. Recommended: strip-and-stringify — the carved fields now share one invariant, so a
> single omit-list still suffices.

### Placement — `_applyUpdate`, not `update`

The existing short-circuit lives in `update()` (`src/core/Plot.js:283-288`), but `PlotGroup.update`
calls `_applyUpdate` directly (`src/core/PlotGroup.js:85`), bypassing it — so group updates already
always rebuild. Put the classification at the **top of `_applyUpdate`** (`src/core/Plot.js:239`), so
both direct `update()` and `PlotGroup.update` benefit, and so the no-op and in-place fast paths are
decided in one place before `currentConfig` is overwritten. This single dispatch point classifies and
applies **both** axis-field and layer-parameter deltas (the latter via the dependency's `set()` primitive
— see [Layer-parameter deltas](#layer-parameter-deltas-depends-on-layer-uniform-fast-pathmd)).

Sketch:
```js
async _applyUpdate({ config, data } = {}) {
  const dataChanged = data !== undefined && data !== this._lastRawDataArg
  // `_isReady()` gate is load-bearing — see "The `_isReady()` gate" below.
  if (config !== undefined && !dataChanged && this.currentConfig && this._rawData && this._isReady()) {
    const decision = this._classifyConfigChange(config)   // 'noop' | 'uniforms' | 'rebuild'
    if (decision === 'noop')     { this.currentConfig = config; this.scheduleRender(); return }
    if (decision === 'uniforms') {
      this._applyUniformDeltas(config)        // axis fields → axisRegistry (safe to swap currentConfig)
      this._applyLayerParamDeltas(config)     // layer params → closure-captured objects via set() (identity-preserving)
      this._commitUniformConfig(config)       // swap currentConfig, preserving layer-entry identity (see below)
      this.scheduleRender(); return
    }
  }
  // ... existing full-rebuild body unchanged ...
}
```
(The exact short-circuit in `update()` can then delegate to this, or be left as a cheap pre-filter.)

#### The `_isReady()` gate (why the fast path only runs on built, current layers)

The fast path must be entered **only when `this._isReady()`** (`src/core/Plot.js:625`,
`_readyEpoch === _initEpoch`). This is not an optimisation — it is a correctness requirement that
closes a race between the uniform fast path and an **in-flight `_initialize()`**.

The hazard: `_applyLayerParamDeltas` calls `this.layers[i].set(param, value)`, whose gate consults
`uniformParameterNames()`. Its **convention** branch (the `u_X`↔`X` closure match) reads the live GPU
layer via `_anyLayer()` → `this._layers`. But `_initialize()` **empties `this._layers` at its start**
(`src/core/Plot.js:532`) and **refills it incrementally**, pushing one layer at a time with
`await tdrYield()` between (`src/core/Plot.js:1221-1223`). So for the entire duration of a rebuild —
including the partially-pushed middle — `uniformParameterNames()` under-reports: convention params are
invisible (only `x-uniform`-flagged params survive, since the flag check does not touch `_layers`).

Without the gate, a `config` round-trip arriving while a rebuild is in flight (a `ResizeObserver`
`forceUpdate`, a `PlotGroup` sibling update, or a prior `update()` still awaiting) misbehaves:

- A **convention-param-only** diff (e.g. `pointSize`) is classified **`'rebuild'`** — not stale, but a
  silent, non-deterministic loss of the fast path (the same `pointSize` update fast-paths or rebuilds
  depending purely on timing).
- A **flagged-param-only** diff is classified **`'uniforms'`** and `set()` runs against an empty/partial
  `_layers`; it does not throw, but then relies on a delicate identity coincidence (the in-flight
  `_initialize` happening to read the same mutated layer-entry object the identity-preserving commit
  keeps) to not drop the delta.

`this._isReady()` is **exactly** the predicate that excludes all of this, where a `this._layers.length > 0`
check would **not**:

- It is **false for the whole in-flight window**, including the incremental-push gap where `_layers` is
  only partially filled — because `_initEpoch` is bumped at the **start** of `_initialize`
  (`src/core/Plot.js:515`) and `_readyEpoch` only catches up at the **end** (`src/core/Plot.js:617`).
  A length check is true the instant the first layer is pushed, still mid-rebuild.
- It is **false before the first build** (`_readyEpoch` starts `-1`, `_initEpoch` `0`).
- The uniform fast path **never touches the epochs**, so it leaves `_isReady()` true — consecutive
  fast-path updates stay on the fast path.

When the gate is false the dispatch falls through to the **full `_initialize()`** — the plan's declared
safe default, and the current behaviour anyway (an in-flight rebuild means a rebuild is already
happening). So `set()` is only ever invoked on built, current layers: the gate never throws, convention
detection is deterministic, and the in-flight-interleaving reasoning above cannot arise.

### In-place application details

- `_applyUniformDeltas(config)` diffs `config.axes[*]` against `this.currentConfig.axes[*]` over the
  carved fields and dispatches each change by the table. It must distinguish **slot-keyed** entries
  (`AXIS_GEOMETRY[key]` present → spatial actions) from **QK-keyed** entries (color/filter actions);
  `min`/`max` go through `setAxisDomain`, which already routes both.
- Add two trivial setters to `AxisRegistry`: `setColorscale(qk, name)` (`entry.colorscale = name`)
  and `setAlphaBlend(qk, v)` (`entry.alphaBlend = v`). `setScaleType`, `setClamp`, `setDomain`,
  `setFilterBounds` already exist.
- After applying deltas, overwrite `this.currentConfig = config` so the stored config matches exactly
  what the caller passed (this is also what makes the color/filter `scale` uniform pick up its new
  value, since it reads from `currentConfig`).
- All setters are synchronous, so the in-place path completes atomically within the call.
- **Filter axes couple range and clamp.** `setFilterBounds` sets both the domain end *and* the clamp
  flag for that end. When a filter axis changes both `min`/`max` and `clamp_*` in the same update,
  apply `clamp_*` last (or fold both into one `setFilterBounds` call) so the clamp flags are not
  overwritten by the range application. `_applyUniformDeltas` must order filter-axis sub-fields
  accordingly.
- Linked axes: `setAxisDomain` → registry `setDomain`; whether a domain delta from a config
  round-trip should propagate to linked plots depends on existing link semantics. **Decision point:**
  confirm the intended behaviour. If the host app is the source of truth and already drove the link,
  re-propagating could double-apply; if not, it should propagate. Match whatever `setAxisDomain` does
  today and document it. (Unchanged from the domain-only version — the wider carveout does not alter
  link behaviour.)

---

## Layer-parameter deltas (depends on `layer-uniform-fast-path.md`)

The same dispatch also fast-paths a config change confined to a layer's **uniform parameters** — the set
`plot.layers[i].uniformParameterNames()` returns (convention `u_X`↔`X` closure, or `x-uniform` flag; the
dependency owns this rule). A diff confined to `layers[i].<type>.<param>` where **every** changed
`<param>` is a uniform parameter is a `'uniforms'` verdict; anything else about a layer is structural.

**The invariant: every uniform parameter is fast-pathed, never reinit.** Any `<param>` in
`plot.layers[i].uniformParameterNames()` is applied via `plot.layers[i].set(param, value)` — it must
**never** route to `_initialize()`. This holds for **all three** transitions, not just a value change:

| transition | action | result |
|---|---|---|
| present → present (value change) | `set(param, newVal)` | closure re-reads the new value next frame |
| absent → present (added) | `set(param, newVal)` | closure now reads the explicit value |
| present → absent (removed) | `set(param, undefined)` | closure's `?? default` fires — reverts, no rebuild |

**This is the opposite of the axis `defined → defined` invariant, and deliberately so.** An absent *axis*
field means "recompute from data" (`applyAutoDomainsFromLayers`, needs the layers) → rebuild. An absent
*layer uniform param* means "fall back to the closure's baked default" — e.g. `u_pointSize: () =>
parameters.pointSize ?? 4` renders `4` the instant `pointSize` is `undefined`. So reversion is free and
`set(param, undefined)` achieves it with no rebuild. Crucially, `uniformParameterNames()` is derived from
the layer **type's schema + built uniforms**, not from whether the config currently carries the value — so
a removed param is still listable and still `set()`-able, and the present↔absent add/remove that forces a
rebuild on the axis side **fast-paths** here.

**Classification.** Extend strip-and-stringify (above) to also strip, from each layer entry, that
layer type's uniform parameters before the structural compare. Stripping absorbs **add/remove** of a
uniform param too (present↔absent of a uniform `<param>` leaves the stripped remainder equal → `'uniforms'`,
not rebuild — matching the invariant). Any layer change *not* confined to uniform parameters — a
new/removed layer, reordering, a changed `type`/`selection`/column reference, or a non-uniform parameter —
survives the strip into the remainder → structural → rebuild, exactly as today.

**Application — `_applyLayerParamDeltas(newConfig)`.** For each layer, for **each name in
`this.layers[i].uniformParameterNames()`** whose value differs between `currentConfig.layers[i][type]` and
`newConfig.layers[i][type]` — including the case where one side is `undefined` (a present↔absent change) —
apply it via the dependency's primitive, `this.layers[i].set(name, newConfig…[name])`. A removal passes
`undefined`, so the closure's `?? default` reverts the uniform; `set()`'s gate still admits the name because
`uniformParameterNames()` lists it from the schema regardless of the config value. That call mutates the
`parameters` object the layer's uniform closures hold by reference; the next frame re-reads it. No separate
registry, no `_initialize`.

**Critical identity constraint — why `currentConfig` is committed differently.** An axis field's live
source is `axisRegistry`, independent of config object identity, so `_applyUniformDeltas` can apply to the
registry and the whole `currentConfig` can then be replaced freely. A **layer parameter's live source is
the closure-captured `parameters` object** — specifically `currentConfig.layers[i][type]` as it stood at
the last `_initialize`. Therefore:

- The delta must be written **into that object** (which is what `set()` does — it targets
  `currentConfig.layers[i][type]` *before* any swap).
- The commit must **preserve the identity of the layer entries**. A blanket `this.currentConfig = newConfig`
  would repoint `currentConfig.layers` at `newConfig`'s fresh parameter objects, which the closures do
  **not** read — leaving the closures on the old, now-orphaned objects and silently dropping the change.

So `_commitUniformConfig(newConfig)` updates `currentConfig` while keeping the existing (now-mutated) layer
entries — they already equal `newConfig`'s layer entries by value, so the two configs are value-equal and
the closure-read object stays the live one. Axis fields may be swapped freely; **layer entries may not.**
This is the single place the two carveouts diverge in *how* they commit `currentConfig`.

---

## Implementation steps

1. **(Dependency first.)** Land [`layer-uniform-fast-path.md`](layer-uniform-fast-path.md) — it provides
   `plot.layers[i]`, `uniformParameterNames()`, `set(param, value)`, and the `this.layers` → `this._layers`
   rename this plan's dispatch relies on.
2. Add `_classifyConfigChange(newConfig)` → `'noop' | 'uniforms' | 'rebuild'` using strip-and-stringify
   over `CARVED_AXIS_FIELDS` **and** each layer type's uniform parameters, plus the defined→defined
   invariant per changed carved axis field.
3. Add `_applyUniformDeltas(newConfig)` that diffs `axes[*]` over the carved fields and dispatches per
   the table (slot vs QK; `setAxisDomain` / `setScaleType`+clamp / `setColorscale` / `setAlphaBlend` /
   `setClamp`; color/filter `scale` and `locked` are no-ops beyond the `currentConfig` commit).
4. Add `_applyLayerParamDeltas(newConfig)` that diffs `layers[i].<type>` over that type's uniform
   parameters and applies each via `this.layers[i].set(param, value)` — including present↔absent changes,
   where a removed param is applied as `set(param, undefined)` so the closure's baked default reverts it
   (no rebuild; the axis `defined→defined` invariant does **not** apply to layer uniform params).
5. Add `_commitUniformConfig(newConfig)` that updates `currentConfig` while **preserving layer-entry
   identity** (see the identity constraint) — the one commit path both deltas share.
6. Add `setColorscale(qk, name)` and `setAlphaBlend(qk, v)` to `AxisRegistry`.
7. Hook the dispatch at the top of `_applyUpdate` (`src/core/Plot.js:239`), before sizing / `_initialize`,
   **gated on `this._isReady()`** (`src/core/Plot.js:625`) so the fast path runs only on built, current
   layers; when not ready, fall through to the full rebuild (see "The `_isReady()` gate").
8. Leave `update()`'s existing equality short-circuit in place (or thin it to defer to
   `_classifyConfigChange`).
9. No change to `_initialize`'s rebuild body.

---

## Testing

> **Settle before asserting "no rebuild".** Every test that does an initial `update()` then a second
> `update({config})` and asserts `_initialize` was **not** called must first wait until the plot is
> ready (`_readyEpoch === _initEpoch`, e.g. await `requestAnimationFrame` in a short loop). The
> `ResizeObserver` fires an initial rAF `forceUpdate()` on a freshly-observed plot; if that rebuild is
> still in flight at the second `update()`, the `_isReady()` gate (correctly) routes it to a full
> rebuild and the assertion fails intermittently. This is the same `settle()` guard used in
> `test/layer-handle.test.js`. Applies to "skips rebuild", "zoom round-trip does not rebuild", the
> layer-parameter delta tests, and the identity-preserved test.

- **Fast path is gated on readiness:** issue an `update({config})` with only a carved/uniform change
  while a rebuild is in flight (`_isReady()` false); assert it takes the **rebuild** path (full
  `_initialize`), not the uniform path — the fast path must never run against an empty/partial
  `_layers`.
- **Each carved field skips rebuild:** spy on `_initialize` (or a layer's buffer creation). For each
  of `min`/`max` (spatial), `min`/`max` (color), `scale` (spatial), `scale` (color), `colorscale`,
  `alpha_blend`, `clamp_min`/`clamp_max` changed alone: assert `_initialize` was **not** called, the
  corresponding registry/uniform value updated, and a render was scheduled.
- **Spatial log switch clamps:** change a spatial axis `scale` linear→log while its domain min `<= 0`;
  assert in-place (`_initialize` not called), scale is now log, and domain min was clamped to
  `Number.MIN_VALUE`.
- **Color/filter scale needs no setter:** change a color axis `scale`; assert the next render's
  `color_scale_type_*` prop flipped with no `setScaleType` call and no `_initialize`.
- **Structural change still rebuilds:** add a layer, change a `quantity_kind`, change a `colorbar`
  field; assert `_initialize` ran for each.
- **present→absent falls back to rebuild (axis fields only):** remove `max` from an axis that had one
  (and separately, remove `colorscale`); assert `_initialize` ran. (This is the axis `defined→defined`
  invariant; layer uniform params do **not** rebuild on present↔absent — see the layer-param test below.)
- **absent→present falls back to rebuild (axis fields only):** add a `max` (and separately a `scale`) to
  an axis that had none; assert rebuild.
- **No-op unchanged:** byte-identical config still short-circuits to a plain render, no `_initialize`.
- **Data change forces rebuild:** a new-but-equal data object (identity differs) rebuilds regardless
  of config.
- **Mixed delta:** a carved field plus a structural field changed together → rebuild.
- **Filter range + clamp together:** change a filter axis `max` and `clamp_max` in one update; assert
  the final `filter_range_*` uniform reflects both (clamp not clobbered by range application).
- **Zoom round-trip does not rebuild:** simulate the host pattern — zoom (writes `currentConfig.axes`
  via `setAxisDomain`), read `getConfig()`, feed it back through `update({ config })`; assert no
  `_initialize`.
- **Uniform-parameter delta skips rebuild:** change `layers[0].<type>.pointSize` in the config and
  `update({ config })`; assert `_initialize` not called, `this.layers[0].set` was invoked (or the value
  applied), and the next frame renders the new value.
- **Uniform parameter present→absent fast-paths (no rebuild):** remove `pointSize` from a layer that had
  it; assert `_initialize` **not** called, `this.layers[0].set('pointSize', undefined)` was invoked, and
  the next frame renders the closure's baked default. (Opposite of the axis present→absent test above —
  layer uniform params revert via the closure default, never a rebuild.)
- **Uniform parameter absent→present fast-paths (no rebuild):** add `pointSize` to a layer that had none;
  assert `_initialize` **not** called and the next frame renders the new explicit value.
- **Non-uniform parameter rebuilds:** change a parameter not in `uniformParameterNames()` (a column
  reference / geometry-sizing param); assert `_initialize` ran.
- **Layer-entry identity preserved:** after a uniform-parameter delta, assert the closure-read parameters
  object is the same identity as `currentConfig.layers[0][type]` (not `newConfig`'s object), and the
  rendered value is the new one — guarding the identity constraint.
- **Mixed axis + layer-param delta:** change a carved axis field and a uniform parameter in one update;
  assert a single in-place apply, no `_initialize`.
- **Add/remove/reorder layer still rebuilds.**

Update `docs/configuration/PlotConfiguration.md` to document that `update()` applies the uniform-fed
axis fields (`min`, `max`, `scale`, `colorscale`, `alpha_blend`, `clamp_min`, `clamp_max`, `locked`)
in place (no rebuild), while any other config change rebuilds.

---

## Risks and trade-offs

- **Carveout correctness is the whole risk.** Marking a field in-place that actually needs a rebuild
  produces stale renders. Mitigation: every field in the table was traced to a `regl.prop` uniform in
  `_buildLayerProps` and a non-`_initialize` applier; the defined→defined invariant keeps the one
  genuinely rebuild-requiring transition (present↔absent / auto-revert) on the safe path. Widen
  further (e.g. `visible` as a re-layout tier) only one verified field at a time.
- **Layer-parameter carveout correctness.** A parameter wrongly reported by `uniformParameterNames()`
  (mis-`x-uniform`-flagged, or a convention match whose closure actually drives geometry) would apply as
  a uniform and leave stale buffers — a silently wrong render. That risk is owned by the dependency's
  declaration rules; this plan only trusts its carveout and otherwise rebuilds.
- **Layer-entry identity.** Committing `currentConfig` by blanket-swapping the layer entries (instead of
  the identity-preserving commit) would silently drop every layer-parameter delta. Covered by the
  identity-preserved test.
- **In-flight rebuild race (gated by `_isReady()`).** The layer-parameter applier calls `set()`, whose
  convention gate reads the live `_layers`, which `_initialize()` empties and refills incrementally. An
  `update({config})` arriving during an in-flight rebuild (resize, `PlotGroup` sibling, prior update)
  would otherwise either silently lose the fast path (convention param mis-classified `'rebuild'`) or run
  `set()` against an empty/partial `_layers`. Gating the fast path on `this._isReady()` deterministically
  routes those updates to a full rebuild instead — correctness is never at risk, and the cost is bounded
  (a rebuild is already in flight). See "The `_isReady()` gate".
- **`getConfig()` round-trip fidelity.** The host must feed back a config whose non-carved fields are
  stable; float-formatting / key-order differences in the *stripped* portion will (correctly) force a
  rebuild. This is a host-app memoization concern, documented, not fixed here.
- **Small surface, low blast radius.** The change is additive — a pre-filter in front of the existing
  rebuild. The fallback is always "rebuild", so the worst failure of a *too-conservative* classifier
  is the current behaviour (an unnecessary rebuild), never a stale plot.
