# LayerHandle (`plot.layers`)

A live, in-place handle onto one config layer's parameters. The counterpart of [`Axis`](Axis.md)
for layers: `plot.axes[name]` → `Axis`, `plot.layers[i]` → `LayerHandle`.

```js
plot.layers[0].get("pointSize")     // read the current value
plot.layers[0].set("pointSize", 8)  // write in place — no rebuild, next frame draws it
```

`plot.layers` is keyed by **config layer index** — `plot.layers[i]` corresponds to
`config.layers[i]`, the layer spec you passed to `plot.update()`, regardless of how many internal
GPU draw calls that one spec expands into. (The internal GPU-layer array lives at `plot._layers` and
is not part of the public API.)

Handles are **stable** — the same object is returned across `plot.update()` calls, so subscriptions
survive reconfiguration. A handle stores no parameter state of its own; it re-resolves
`config.layers[i]` on every call.

---

## The fast path, and its one precondition

`set(name, value)` mutates the layer's live `parameters` object and schedules a render. It performs
**no rebuild** (`_initialize` is not called): regl re-evaluates function-valued ("closure-form")
uniforms every frame, and those closures capture the `parameters` object by reference, so the next
frame renders the new value for free. Because the live value *is* the config, a later full rebuild
preserves the change with no reconciliation.

This only works for parameters whose backing uniform is **closure-form**. Such parameters are called
**uniform parameters**, and `set()` is **gated** to them — setting anything else throws. Everything
else is a structural change: use [`setConfig()`](#layersetconfigcfg) or `plot.update({ config })`.

> **Scope.** `set()` is a sharp, low-level tool: it writes a parameter in place and re-renders. It
> does *not* diff configs or reason about whether a change is safe for your intent. If you have a
> whole new config and want the "skip the rebuild when only uniform parameters changed" policy, that
> belongs in a config-diffing wrapper on top of this API, not here.

---

## Collection protocol

`plot.layers` is read-only and array-like:

```js
plot.layers.length            // number of config layers
plot.layers[0]                // the handle for config.layers[0] (undefined if out of range)
for (const layer of plot.layers) { … }   // one handle per config entry, in index order
[...plot.layers]              // → LayerHandle[]
```

`length` tracks `config.layers.length` across `update()`. Array *methods* (`.map`/`.filter`) are
**not** provided — spread first: `[...plot.layers].map(...)`. Out-of-range and non-integer keys
return `undefined`.

---

## Interface

### `layer.type`

The [`LayerType`](../extension-api/LayerTypes.md) instance backing this config entry.

### `layer.get(name)`

Returns the current value of parameter `name` from the live config (`undefined` if absent). Read and
write target the same object, so a `get` after a `set` always reflects the write.

### `layer.set(name, value)`

Writes a **uniform parameter** in place: mutates the shared `parameters` object every (sub)layer's
closure reads, schedules a render, and fires listeners. No `_initialize()`, no GPU rebuild.

- **Gated.** Throws if `name` is not in `uniformParameterNames()` (change those via `setConfig()` /
  `plot.update()`).
- **Fans out for free.** When one config entry expands to several GPU sublayers (e.g. fill + stroke),
  they all share the one `parameters` object, so a single `set()` updates every sublayer — and every
  tile of a tiled layer, which is one layer with one shared uniform set.

```js
plot.layers[0].set("pointSize", 8)
```

### `layer.uniformParameterNames(data?)`

The parameters `set()` accepts and `uniformSchema()` exposes. A parameter `X` qualifies **iff either**:

1. **Convention** — a closure-form uniform `u_<X>` exists on the built layer and `X` is a schema
   property (auto-detected, no author syntax); **or**
2. **Flag** — the schema property `X` carries `x-uniform: true`.

The union of the two. Convention requires the layer to be built (the uniforms live on the GPU layer).
See [Writing Layer Types → live uniform parameters](../extension-api/LayerTypes.md#live-uniform-parameters-x-uniform)
for the author side.

### `layer.schema(data?)`

The full layer-type schema — `layer.type.schema(data)`. Instance-level (depends on the layer type and
data), unlike the static `Axis.schema()`. Defaults `data` to `plot.currentData`.

### `layer.uniformSchema(data?)`

The `schema(data)` with `properties` filtered to `uniformParameterNames()` and `required` pruned to
that set — the "only the live-tunable fields" view a schema-driven UI renders as live controls.

### `layer.getConfig()`

A shallow copy of this layer's live parameters object.

### `layer.setConfig(cfg)`

Structural re-apply: replaces this layer's spec and runs the plot's normal config path
(`plot.update({ config })`), so **every** parameter — uniform or not — takes effect. Returns a
promise. This is the heavier counterpart of `set()`.

```js
await plot.layers[0].setConfig({ xData: "a.x", yData: "a.y", pointSize: 10 })
```

### `layer.subscribe(callback)` / `layer.subscribe(name, callback)`

Subscribe to uniform-parameter changes on this layer. `subscribe(cb)` fires on **any** parameter;
`subscribe(name, cb)` fires only for that parameter. The callback receives `{ param, value }`.

```js
plot.layers[0].subscribe(({ param, value }) => { … })             // any
plot.layers[0].subscribe("pointSize", ({ value }) => { … })       // just pointSize
```

### `layer.unsubscribe(callback)` / `layer.unsubscribe(name, callback)`

Removes a subscriber (mirror the `subscribe` call that added it).

---

## Plot-level event

```js
plot.on('layerparam', ({ type, layer, param, value }) => { … })
```

Fires on every `set()`, once per write, with the config `layer` index and the `param`/`value`. The
per-handle `subscribe` and this plot-level event mirror the two-tier axis model
(`axis.subscribe` + `plot.on('axisoptions')`).

---

## Contrast with the Axis API

| | **Axis** (`plot.axes.<name>`) | **LayerHandle** (`plot.layers[i]`) |
|---|---|---|
| Key | canonical name | config **index** |
| Read / write | `getDomain()` / `setDomain(v)` | `get(name)` / `set(name, v)` |
| State lives in | a *derived* store (`axisRegistry`) | the *source* config (`currentConfig`) |
| Read vs config | can diverge (zoom mutates the registry) | identical (write target == read source) |
| Events | `subscribe` + `on('axisoptions')` | `subscribe([name,])` + `on('layerparam')` |
| Schema | static `Axis.schema()` | instance `schema(data)` + `uniformSchema(data)` |
