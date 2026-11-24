# Plan: A live layer-parameter API (`plot.layers`)

## Overview

This plan adds a **programmatic, in-place API for a layer's parameters**, modelled as closely as
possible on the axis API (`plot.axes[name]` → `Axis`). You read and write a layer parameter directly:

```js
plot.layers[0].get("pointSize")        // read current value
plot.layers[0].set("pointSize", 8)     // write in place — no _initialize(), no rebuild
```

A `set()` mutates the layer's live `parameters` object and schedules a render. For the subset of
parameters that reach the GPU only as a **closure-form uniform**, the next frame renders the new value
with **no `_initialize()`** — regl re-evaluates function-valued uniforms every draw, and those closures
capture the `parameters` object by reference (`src/layers/PointsLayer.js:102`,
`src/core/LayerType.js:296`). That is the whole fast path: it needs no new per-frame machinery, no
`regl.prop` wiring, and no change to `createDrawCommand`.

### What this plan is, and is not

- **This plan (the *mechanism* + *API*):** a stable `plot.layers` proxy, a per-layer handle with
  `get`/`set`/`subscribe`/`uniformParameterNames`/`uniformSchema`, the in-place write, the event model,
  and the static rule for which parameters are uniform parameters.
- **The dependent plan (the *policy*):** deciding, when `plot.update({config})` is called with a whole
  new config, whether the diff is confined to uniform parameters so the rebuild can be skipped. That
  config-to-config classification is **out of scope here** and lives in the companion fast-path plan,
  which calls *into* this API. See [`partial-update-domain-fast-path.md`](partial-update-domain-fast-path.md),
  which does the analogous thing for **axis** config fields.

This split matters: `set()` here is a sharp, low-level tool that writes a parameter in place and
re-renders. It does not diff configs and does not reason about whether a given change is safe for the
caller's intent — the dependent plan is the safe wrapper that only calls `set()` for changes it has
classified as uniform-only.

---

## Why the mechanism is this simple

Three facts about the existing code combine to make an in-place parameter write Just Work for
closure-form uniforms, with no new rendering machinery:

1. **A uniform is declared as a name→value entry returned by `createLayer`.** `gpuConfig.uniforms` is
   stored verbatim as `layer.uniforms` (`LayerType.js:545`) and spread into the regl draw command
   (`...layer.uniforms`, `LayerType.js:296`). The GLSL side has a matching `uniform` declaration.
2. **Closure-form uniforms are re-read every frame, and capture `parameters` by reference.**
   `u_pointSize: () => parameters.pointSize ?? 4` holds a live reference to the exact `parameters`
   object passed into `createLayer` — which is `currentConfig.layers[i][typeName]` (`Plot.js:1153`,
   never cloned on the path to the closure). `createDrawCommand` only passes the closures through; it
   never copies or rebinds `parameters`.
3. **Sublayers share one `parameters` object.** When a layer type returns several gpuConfigs (several
   `Layer`s) from one `createLayer` call, every sublayer's closures capture the *same* `parameters`.
   So a single mutation propagates to all sublayers, each re-mapping it through its own closure
   (fill vs stroke stay distinct; a shared param updates all consistently). Tiling is unrelated — a
   tiled layer is one `Layer` with per-tile buffer/texture arrays and one shared uniform set
   (`Plot.js:1326`), so a param write covers every tile too.

Therefore `set(name, value)` is: write `currentConfig.layers[i][typeName][name]`, call
`scheduleRender()`, fire listeners. No `liveUniforms` map, no `regl.prop` re-declaration, no
`_initialize()`. As a bonus, because the live value *is* the config, a later full rebuild preserves the
change with no reconciliation.

**Constant-form uniforms are not covered.** A uniform baked as a constant (`u_binHalfWidth: binHalfWidth`,
`u_color: parseCssColor(color)`) is compiled into the regl command and does not change when
`parameters` changes. Making such a parameter live is an **opt-in rewrite** by the layer-type author:
turn the uniform into a closure that reads the parameter
(`u_color: () => parseCssColor(parameters.color ?? default)`). This is the same cost as any other
layer-type change and is the price of making that parameter fast-pathable.

---

## Design

### Part 1 — `plot.layers` proxy and the layer handle

Mirror `GlBase.get axes()` (`src/core/GlBase.js:32`). Today `this.layers` is the **internal array** of
built gpu `Layer`s — `[]` at construction (`Plot.js:253`), reset in `_initialize` (`:532`), filled by
`this.layers.push(layer)` (`:1223`), and iterated across render, auto-domain, picking, and selection
(`:296`, `:519`, `:526`, `:740`, `:817`, `:848`, `:1386`, `:1537`–`:1657`). It is also read as an array
**outside `Plot`** by `SelectionPipeline.js:43`/`:51` (`for (const layer of plot.layers)` /
`plot.layers[layerIdx]`). It is **not a documented public API** — it appears in the docs only as an
internal field (`docs/architecture/Modules.md:111`, `this.layers // Layer[]`), never in `docs/user-api/`
or `docs/extension-api/`. So repurposing the name breaks no documented contract; the new handle API
below is **net-new user-facing surface**.

Rename that array to `this._layers` and expose a public **`get layers()`** returning a stable proxy
keyed by **config layer index**:

```js
get layers() {
  if (!this._layerHandleProxy) {
    this._layerHandleProxy = new Proxy(this._layerHandleCache, {
      get: (cache, key) => {
        const count = this.currentConfig?.layers?.length ?? 0
        if (key === 'length') return count
        if (key === Symbol.iterator) {
          return function* () { for (let i = 0; i < count; i++) yield this.layers[i] }.bind(this)
        }
        if (typeof key === 'symbol') return undefined     // guard: Number(symbol) throws
        const i = Number(key)
        if (!Number.isInteger(i) || i < 0 || i >= count) return undefined
        if (!cache.has(i)) cache.set(i, new LayerHandle(this, i))
        return cache.get(i)
      },
    })
  }
  return this._layerHandleProxy
}
```

- **Indexable and iterable, like an array (read-only).** `plot.layers.length` returns the config layer
  count (from `currentConfig.layers`), and `Symbol.iterator` yields one handle per config entry, so
  `for (const layer of plot.layers)`, `[...plot.layers]`, and `Array.from(plot.layers)` all work.
  Out-of-range and non-integer keys return `undefined` (the `i >= count` bound also stops iteration
  from re-entering past the end), and the `typeof key === 'symbol'` guard keeps non-iterator symbol
  lookups — `Symbol.toPrimitive`, inspection hooks — from reaching `Number(key)`, which throws on a
  symbol. Array *methods* (`.map`/`.filter`) are deliberately **not** provided; spread first
  (`[...plot.layers].map(...)`). This is a richer collection protocol than `plot.axes` (keyed-only, no
  length/iteration), justified because layers have a natural integer ordering and count where axes do
  not.
- Keyed by **config index** (`plot.layers[0]`), not a name — layers have no canonical identity, and one
  config entry maps 1:1 to the handle regardless of how many gpu `Layer`s it expands into.
- The handle is **stable across `update()`** (cached, like `Axis`), so subscriptions survive rebuilds;
  it holds no state, re-resolving `currentConfig.layers[i]` on every call. It resolves its config index
  to the matching gpu `Layer`(s) via `layer.configLayerIndex` (set at `Plot.js:1213`) — the 1→N sublayer
  fan-out the mechanism relies on.
- **The index semantics change.** Old `this.layers` is indexed by **gpu-layer position**: a config entry
  expanding to N sublayers occupies N array slots. New `plot.layers[i]` is indexed by **config entry**.
  They coincide only in the common 1:1 case. So consumers that use gpu-layer indexing
  (`SelectionPipeline.js:51` `plot.layers[layerIdx]`) must move to `plot._layers[layerIdx]` — they cannot
  read the new proxy, which means something different.
- **Rename `this.layers` → `this._layers`** is breaking (acceptable — no backwards-compat at this stage),
  but touches more than `Plot`: every internal iteration above **and** `SelectionPipeline.js`, plus the
  internal-field doc `docs/architecture/Modules.md:111`.

`LayerHandle` is a **plain object** (not a proxy — methods, not dynamic properties, so there is no
namespace to reserve):

```js
class LayerHandle {
  constructor(plot, index) { this._plot = plot; this._index = index; this._listeners = new Map() }

  _entry()      { /* currentConfig.layers[index] → [typeName, parameters] (one key) */ }
  get type()    { /* getLayerType(typeName) */ }

  get(name)     { return this._params()?.[name] }
  set(name, value) { /* see Part 2; gated to uniformParameterNames() */ }

  uniformParameterNames() { /* see Part 3 */ }
  uniformSchema(data)     { /* schema(data).properties filtered to uniformParameterNames(), required pruned */ }
  schema(data)            { return this.type.schema(data) }

  getConfig()       { return { ...this._params() } }
  async setConfig(cfg) { /* structural: re-apply via plot.update(), like Axis.setConfig (Axis.js:539) */ }

  subscribe(nameOrCb, cb)   { /* see Part 4 */ }
  unsubscribe(nameOrCb, cb) { /* see Part 4 */ }
}
```

### Part 2 — the in-place write

```js
set(name, value) {
  if (!this.uniformParameterNames().includes(name)) {
    throw new Error(`Layer parameter '${name}' is not a uniform parameter; change it via plot.update()/setConfig()`)
  }
  const [typeName, params] = this._entry()
  params[name] = value                 // mutate the shared parameters object in place
  this._plot.scheduleRender()
  this._fire(name, value)              // per-name + ALL listeners, and the plot-level event
}
```

- Writes the **shared `parameters` object** (`currentConfig.layers[index][typeName]`) — the same object
  every (sub)layer's closure reads. No sublayer iteration, no tile iteration.
- **Gated** to uniform parameters (Part 3); a non-uniform parameter throws (this API is in-place only).
- `get(name)` reads the same object, so read and write never diverge (contrast the axis domain, which
  zoom can push away from the config — see the contrast table).

### Part 3 — which parameters are "uniform parameters"

A parameter `X` is a uniform parameter (listable, settable here, included in `uniformSchema`) **iff
either**:

1. **Convention (auto-detected, zero author syntax):** `layer.uniforms["u_" + X]` exists and is
   **closure-form** (`typeof === 'function'`), and `X` is a property of the layer type's schema.
2. **Flag (explicit override):** the schema property `X` carries `x-uniform: true`.

The result is the **union**. Rationale, grounded in the current built-ins:

| layer | uniform | form | qualifies by convention |
|---|---|---|---|
| Points | `u_pointSize: () => parameters.pointSize ?? 4` | closure | ✅ `pointSize` |
| Lines  | `u_lineColorMode: lineColorMode === "midpoint" ? 1 : 0` | constant (+transform) | ❌ |
| Bars   | `u_color: parseCssColor(color)` | constant (+transform) | ❌ |
| Bars   | `u_horizontal: orientation === "horizontal" ? 1 : 0` | constant (rename+transform) | ❌ |
| Bars   | `u_binHalfWidth: binHalfWidth` | constant (no backing param) | ❌ |

- Today **only `pointSize`** qualifies by convention; every other built-in uniform is a baked constant,
  and/or renamed/transformed/computed, so the `u_X ⇄ X` naming cannot recover its parameter. The flag
  exists for exactly those cases.
- The param↔uniform mapping is **not** otherwise recoverable — a uniform closure body is opaque, so
  there is no way to know `u_horizontal` reads `orientation`. Convention covers the self-consistent
  `u_X`/`X` closure case; the flag covers everything else.
- **The flag grants listability, not liveness.** A flagged parameter still only updates in place if its
  backing uniform is **closure-form**. So flagging a currently-constant uniform parameter (`color`,
  `orientation`, `lineColorMode`) is a *promise by the author* of both the mapping **and** that they
  have rewritten the uniform as a closure reading that parameter. Convention (1) verifies closure-form
  and assumes the mapping; the flag (2) verifies nothing and promises both.

```js
uniformParameterNames() {
  const schemaProps = this.schema(/*data*/).properties ?? {}
  const names = new Set()
  // (1) convention
  for (const uName of Object.keys(this._anyLayer()?.uniforms ?? {})) {
    if (!uName.startsWith('u_')) continue
    const p = uName.slice(2)
    if (schemaProps[p] && typeof this._anyLayer().uniforms[uName] === 'function') names.add(p)
  }
  // (2) explicit flag
  for (const [p, def] of Object.entries(schemaProps)) if (def['x-uniform'] === true) names.add(p)
  return [...names]
}
```

### Part 4 — events (mirror the axis two-tier model)

Axes expose per-instance `subscribe`/`unsubscribe` (`Axis.js:126`) plus plot-level
`plot.on('axisoptions'|'axislimit', cb)` (`Plot.js:1418`, `:1493`). Mirror both, with the per-handle
subscription able to target a **single parameter or all**:

```js
handle.subscribe(cb)                  // any uniform param change → cb({ param, value })
handle.subscribe("pointSize", cb)     // only that param → cb({ param, value })
handle.unsubscribe(cb)                // mirror
handle.unsubscribe("pointSize", cb)

plot.on('layerparam', cb)             // plot-level → cb({ type:'layerparam', layer: i, param, value })
```

Implementation: `this._listeners` is a `Map<paramName | ALL, Set<cb>>`; `set()` fires the param's bucket
and the `ALL` bucket, then `plot._emitLayerParam({ type:'layerparam', layer:this._index, param, value })`.
Add `'layerparam'` to `Plot.on` and an `_emitLayerParam` iterating `_layerParamListeners`, exactly like
`_emitAxisOptions`. (Emitting `'layerparam'` on the `update({config})` path by diffing, the way
`_emitAxisOptionsDiff` does, is deferred to the dependent plan where the config diff already happens.)

### Part 5 — schema accessors

- `handle.schema(data)` → `type.schema(data)` (the full layer-type schema; **instance-level**, because
  it depends on the layer type and data — unlike `Axis.schema()` which is static, `Axis.js:548`).
- `handle.uniformSchema(data)` → `schema(data)` with `properties` filtered to
  `uniformParameterNames()` and `required` pruned to that set. This is the "only the uniform parameter
  fields" view a schema-driven UI uses to render live controls.

---

## Contrast with the Axis API

| | **Axis** (`plot.axes.<name>`) | **LayerHandle** (`plot.layers[i]`) |
|---|---|---|
| Key | canonical name (slot / quantity kind) | config **index** |
| Handle | first-class object, fixed methods | plain object, keyed accessors |
| Read / write | `getDomain()` / `setDomain(v)` | `get(name)` / `set(name, v)` |
| Property set | one fixed concept (the domain) | open set of parameters |
| State lives in | a *derived* store (`axisRegistry`) | the *source* config (`currentConfig`) |
| Read vs config | can diverge (zoom mutates the registry) | identical (write target == read source) |
| Live channel to GPU | `axisRegistry` → `regl.prop`, per frame | closures capture the config object, per frame |
| Setter work | rich (null→data extent, log, link propagation) | thin (write field, render, emit) |
| Events | `subscribe`/`unsubscribe` + `on('axisoptions')` | `subscribe([name,])`/`unsubscribe` + `on('layerparam')` |
| Schema | static `Axis.schema()` | instance `schema(data)` + `uniformSchema(data)` |

The layer API is the axis API with the registry removed (the config *is* the live store), methods kept
but keyed by parameter name, and the value semantics stripped to a plain in-place write.

---

## Author contract (opt-in)

To make a parameter live-tunable through this API, the layer type must ensure its backing uniform is
**closure-form and reads that parameter**:

- If the uniform is already `u_<param>: () => parameters.<param>` → nothing to do; convention picks it up
  (today: `pointSize`).
- Otherwise (renamed, transformed, or currently constant) → rewrite the uniform as a closure
  (`u_color: () => parseCssColor(parameters.color ?? default)`) **and** flag the parameter
  `x-uniform: true`.

Flagging without closure-ifying yields a silently-stale control (the flag lists it, but the constant
uniform never changes). This is the same mis-declaration risk as the companion axis plan and is
reviewed per parameter.

---

## Implementation steps

1. `Plot`/`GlBase`: rename internal `this.layers` → `this._layers`; update all internal iterations
   (`Plot.js` render/auto-domain/picking/selection) **and** the external array reads in
   `SelectionPipeline.js:43`/`:51` (the latter keeps using gpu-layer indexing against `plot._layers`).
2. Add `get layers()` proxy over a `_layerHandleCache` (mirror `get axes()`), keyed by config index,
   with array-like `length` (from `currentConfig.layers`) and a `Symbol.iterator` that yields one handle
   per config entry; guard symbol keys and bound integer keys to the layer count.
3. Add `LayerHandle` (plain object): `get`, `set` (gated), `uniformParameterNames`, `uniformSchema`,
   `schema`, `getConfig`, `setConfig`, `subscribe`/`unsubscribe` (per-name + ALL).
4. `Plot`: add `'layerparam'` to `on()` and `_emitLayerParam` + `_layerParamListeners`.
5. `set()` body: mutate `currentConfig.layers[i][typeName][name]`, `scheduleRender()`, fire listeners +
   emit. No changes to `LayerType.createDrawCommand`, `Layer`, or `_buildLayerProps`.
6. Support `x-uniform: true` in layer-type schemas (read-only consumption — just a flag the handle reads).
7. Optionally convert chosen built-in uniforms from constant to closure form so their parameters become
   live (start with none beyond `pointSize`; widen one verified parameter at a time).
8. Docs: `plot.layers[i]` is **net-new user-facing API** (no prior documented contract) — add it to
   `docs/user-api/` next to `Axis`; document the `x-uniform` flag + closure contract in
   `docs/extension-api/LayerTypes.md`; and update the internal-field reference
   `docs/architecture/Modules.md:111` (`this.layers // Layer[]` → `this._layers // Layer[]`).

---

## Testing

- **Read:** `plot.layers[0].get("pointSize")` returns the current config value; reflects a prior `set`.
- **Write skips rebuild:** spy on `_initialize`; `plot.layers[0].set("pointSize", 8)`; assert
  `_initialize` not called, render scheduled, and the next frame draws the new point size (read back a
  pixel / `gl_PointSize`).
- **Closure liveness:** the rendered size matches the new value (the old closure-capture staleness would
  render the old size).
- **Gate:** `set()` on a non-uniform parameter throws; `set()` on a convention param (`pointSize`) and a
  flagged param both succeed.
- **Sublayer fan-out:** a layer type returning multiple gpuConfigs updates all sublayers from one `set`;
  fill/stroke divergence preserved when they read different parameters.
- **Tiled layer:** one `set` updates every tile (one shared uniform set).
- **`uniformParameterNames` / `uniformSchema`:** convention yields `pointSize` for Points with no flag;
  a flagged param appears; `uniformSchema` contains only those properties with `required` pruned.
- **Events:** `subscribe(cb)` fires on any param set; `subscribe("pointSize", cb)` fires only for that
  param; `plot.on('layerparam', cb)` receives `{ layer, param, value }`; `unsubscribe` stops delivery.
- **Collection protocol:** `plot.layers.length` equals `currentConfig.layers.length` and tracks it
  across `update()`; `for (const l of plot.layers)` and `[...plot.layers]` yield exactly one handle per
  config entry in index order; an out-of-range index and a non-iterator symbol key both return
  `undefined` (no throw).
- **Handle stability:** the same handle instance is returned across `update()`; a subscription survives
  a rebuild.
- **Config stays in sync:** after `set`, `plot.getConfig().layers[i]` reflects the new value, and a
  subsequent full `update()` preserves it.

---

## Risks and trade-offs

- **Mis-declaration (the main risk).** A parameter wrongly treated as a uniform parameter — a flag on a
  param that also sizes geometry, or a convention match whose closure actually drives an attribute —
  updates the uniform but leaves stale buffers: a silently wrong render, not a rebuild. Mitigation: the
  gate is opt-in and small; convention only matches a closure-form `u_X` with a same-named schema param;
  start with `pointSize` and widen one verified parameter at a time. The bar for adding `x-uniform` is
  high precisely because the failure mode is a stale plot.
- **Constant uniforms are invisible to the fast path** until rewritten as closures. This is intended
  (opt-in), but means flagging alone is insufficient — see the author contract.
- **Opaque mapping.** Convention assumes `u_X` reads `parameters.X`; an irregular layer type that maps
  `u_X` to another parameter would be mis-listed. Such a layer type should not rely on convention — it
  flags the real parameter and closure-ifies against it.
- **Low blast radius.** The mechanism touches no rendering machinery (no `createDrawCommand`, `Layer`,
  or per-frame prop changes). The new surface is a proxy, a plain handle, and one event — all additive
  except the `this.layers` → `this._layers` rename.
- **Scope discipline.** This API will silently do the wrong thing if a caller uses `set()` for a
  structural parameter. That is by design — the safe, config-diffing wrapper is the dependent plan; this
  layer is the primitive it builds on.
