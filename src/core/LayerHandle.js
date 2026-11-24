import { getLayerType } from "./LayerTypeRegistry.js"

// Listener bucket key for "any parameter changed" subscriptions.
const ALL = Symbol("layerparam:all")

/**
 * A live, in-place handle onto one config layer's parameters, keyed by config index
 * (plot.layers[i]). The counterpart of Axis for layers: read with get(name), write a
 * uniform parameter in place with set(name, value) — no _initialize(), no rebuild.
 *
 * The handle is stateless apart from its subscriptions; it re-resolves
 * currentConfig.layers[index] on every call, so it stays valid across update().
 */
export class LayerHandle {
  constructor(plot, index) {
    this._plot = plot
    this._index = index
    this._listeners = new Map()   // paramName | ALL → Set<cb>
  }

  // The single [typeName, parameters] entry of this layer's config spec, or null when
  // the index no longer resolves to a config layer.
  _entry() {
    const spec = this._plot.currentConfig?.layers?.[this._index]
    if (!spec) return null
    const entries = Object.entries(spec)
    return entries.length === 1 ? entries[0] : null
  }

  _params() { return this._entry()?.[1] }

  get type() {
    const entry = this._entry()
    return entry ? getLayerType(entry[0]) : undefined
  }

  // The first built gpu Layer for this config index (one config entry fans out to N
  // sublayers, each capturing the same parameters object). Used to inspect the live
  // uniforms for convention detection. Undefined if the layer is not built.
  _anyLayer() {
    for (const layer of this._plot._layers ?? []) {
      if (layer.configLayerIndex === this._index) return layer
    }
    return undefined
  }

  get(name) { return this._params()?.[name] }

  // In-place write of a uniform parameter: mutate the shared parameters object every
  // (sub)layer's closure reads, schedule a render, fire listeners. Throws for a
  // non-uniform parameter — change those structurally via setConfig()/plot.update().
  set(name, value) {
    if (!this.uniformParameterNames().includes(name)) {
      throw new Error(
        `Layer parameter '${name}' is not a uniform parameter; change it via plot.update()/setConfig()`
      )
    }
    const params = this._params()
    if (!params) throw new Error(`Layer ${this._index} has no config entry`)
    params[name] = value
    this._plot.scheduleRender()
    this._fire(name, value)
  }

  // A parameter is a uniform parameter iff either (1) a closure-form uniform
  // layer.uniforms["u_<name>"] exists and <name> is a schema property (convention), or
  // (2) the schema property carries x-uniform: true (explicit flag). The union.
  uniformParameterNames(data = this._plot.currentData) {
    const type = this.type
    if (!type) return []
    const schemaProps = type.schema(data)?.properties ?? {}
    const names = new Set()
    const uniforms = this._anyLayer()?.uniforms ?? {}
    for (const uName of Object.keys(uniforms)) {
      if (!uName.startsWith('u_')) continue
      const p = uName.slice(2)
      if (schemaProps[p] && typeof uniforms[uName] === 'function') names.add(p)
    }
    for (const [p, def] of Object.entries(schemaProps)) {
      if (def && def['x-uniform'] === true) names.add(p)
    }
    return [...names]
  }

  schema(data = this._plot.currentData) { return this.type.schema(data) }

  // The schema with properties filtered to the uniform parameters and required pruned
  // to that set — the "only the live-tunable fields" view a schema-driven UI renders.
  uniformSchema(data = this._plot.currentData) {
    const full = this.schema(data)
    const uniformNames = new Set(this.uniformParameterNames(data))
    const properties = {}
    for (const [k, v] of Object.entries(full.properties ?? {})) {
      if (uniformNames.has(k)) properties[k] = v
    }
    const required = (full.required ?? []).filter(r => uniformNames.has(r))
    return { ...full, properties, required }
  }

  getConfig() { return { ...this._params() } }

  // Structural re-apply: replace this layer's spec and run the plot's normal config
  // path, so every parameter (including non-uniform ones) takes effect (mirrors
  // Axis.setConfig).
  async setConfig(cfg) {
    const plot = this._plot
    const entry = this._entry()
    const typeName = entry?.[0]
    if (!typeName) throw new Error(`Layer ${this._index} has no config entry`)
    const config = plot.currentConfig ?? {}
    const layers = [...(config.layers ?? [])]
    layers[this._index] = { [typeName]: cfg }
    await plot.update({ config: { ...config, layers } })
  }

  // subscribe(cb) — any uniform param change; subscribe(name, cb) — only that param.
  subscribe(nameOrCb, cb) {
    const [key, fn] = typeof nameOrCb === 'function' ? [ALL, nameOrCb] : [nameOrCb, cb]
    if (!this._listeners.has(key)) this._listeners.set(key, new Set())
    this._listeners.get(key).add(fn)
  }

  unsubscribe(nameOrCb, cb) {
    const [key, fn] = typeof nameOrCb === 'function' ? [ALL, nameOrCb] : [nameOrCb, cb]
    this._listeners.get(key)?.delete(fn)
  }

  _fire(param, value) {
    const payload = { param, value }
    for (const key of [param, ALL]) {
      const set = this._listeners.get(key)
      if (set) for (const cb of set) {
        try { cb(payload) } catch (e) { console.error('[gladly] Error in layer subscribe listener:', e) }
      }
    }
    this._plot._emitLayerParam({ type: 'layerparam', layer: this._index, param, value })
  }
}
