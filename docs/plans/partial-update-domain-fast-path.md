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
config are **uniform-fed axis fields**, apply them in place via the registry (or just by swapping
`currentConfig`) and skip the rebuild. A companion plan,
[`layer-uniform-fast-path.md`](layer-uniform-fast-path.md), extends the same dispatch to
**layer-type parameters** that are themselves only uniforms (e.g. `pointSize`); this plan covers the
built-in axis fields, which already flow through a live source.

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

### The present↔absent rule (one invariant for every carved field)

A carved field going **present → absent** means "revert to the default/auto" — for `min`/`max` that
is `applyAutoDomainsFromLayers` (needs the layers), for `scale` the QK default, for `colorscale` the
QK default colorscale, etc. Rather than special-case each default, the carveout uses one safe
invariant: **an in-place change is allowed for a field only if it is defined → defined** (both old
and new configs carry it; for `min`/`max`, defined as finite numbers). **Any add/remove of a carved
field on any axis forces a rebuild.** This is always safe (worst case: an unnecessary rebuild) and
keeps the classifier uniform across fields. Per-field relaxation (e.g. color/filter `scale`, whose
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
decided in one place before `currentConfig` is overwritten. This is also the single dispatch point
the companion layer-uniform plan hooks into.

Sketch:
```js
async _applyUpdate({ config, data } = {}) {
  const dataChanged = data !== undefined && data !== this._lastRawDataArg
  if (config !== undefined && !dataChanged && this.currentConfig && this._rawData) {
    const decision = this._classifyConfigChange(config)   // 'noop' | 'uniforms' | 'rebuild'
    if (decision === 'noop')     { this.currentConfig = config; this.scheduleRender(); return }
    if (decision === 'uniforms') { this._applyUniformDeltas(config); this.currentConfig = config; this.scheduleRender(); return }
  }
  // ... existing full-rebuild body unchanged ...
}
```
(The exact short-circuit in `update()` can then delegate to this, or be left as a cheap pre-filter.)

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

## Implementation steps

1. Add `_classifyConfigChange(newConfig)` → `'noop' | 'uniforms' | 'rebuild'` using strip-and-stringify
   over `CARVED_AXIS_FIELDS`, plus the defined→defined invariant check per changed carved field.
2. Add `_applyUniformDeltas(newConfig)` that diffs `axes[*]` over the carved fields and dispatches per
   the table (slot vs QK; `setAxisDomain` / `setScaleType`+clamp / `setColorscale` / `setAlphaBlend` /
   `setClamp`; color/filter `scale` and `locked` are no-ops beyond the `currentConfig` swap).
3. Add `setColorscale(qk, name)` and `setAlphaBlend(qk, v)` to `AxisRegistry`.
4. Hook both at the top of `_applyUpdate` (`src/core/Plot.js:239`), before sizing / `_initialize`.
5. Leave `update()`'s existing equality short-circuit in place (or thin it to defer to
   `_classifyConfigChange`).
6. No change to `_initialize`'s rebuild body.

---

## Testing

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
- **present→absent falls back to rebuild:** remove `max` from an axis that had one (and separately,
  remove `colorscale`); assert `_initialize` ran.
- **absent→present falls back to rebuild:** add a `max` (and separately a `scale`) to an axis that had
  none; assert rebuild.
- **No-op unchanged:** byte-identical config still short-circuits to a plain render, no `_initialize`.
- **Data change forces rebuild:** a new-but-equal data object (identity differs) rebuilds regardless
  of config.
- **Mixed delta:** a carved field plus a structural field changed together → rebuild.
- **Filter range + clamp together:** change a filter axis `max` and `clamp_max` in one update; assert
  the final `filter_range_*` uniform reflects both (clamp not clobbered by range application).
- **Zoom round-trip does not rebuild:** simulate the host pattern — zoom (writes `currentConfig.axes`
  via `setAxisDomain`), read `getConfig()`, feed it back through `update({ config })`; assert no
  `_initialize`.

Update `docs/configuration/PlotConfiguration.md` to document that `update()` applies the uniform-fed
axis fields (`min`, `max`, `scale`, `colorscale`, `alpha_blend`, `clamp_min`, `clamp_max`, `locked`)
in place (no rebuild), while any other config change rebuilds.

---

## Risks and trade-offs

- **Carveout correctness is the whole risk.** Marking a field in-place that actually needs a rebuild
  produces stale renders. Mitigation: every field in the table was traced to a `regl.prop` uniform in
  `_buildLayerProps` and a non-`_initialize` applier; the defined→defined invariant keeps the one
  genuinely rebuild-requiring transition (present↔absent / auto-revert) on the safe path. Widen
  further (e.g. `visible` as a re-layout tier, or layer parameters via the companion plan) only one
  verified field at a time.
- **`getConfig()` round-trip fidelity.** The host must feed back a config whose non-carved fields are
  stable; float-formatting / key-order differences in the *stripped* portion will (correctly) force a
  rebuild. This is a host-app memoization concern, documented, not fixed here.
- **Small surface, low blast radius.** The change is additive — a pre-filter in front of the existing
  rebuild. The fallback is always "rebuild", so the worst failure of a *too-conservative* classifier
  is the current behaviour (an unnecessary rebuild), never a stale plot.
