/**
 * A LinkedAxis is a neutral relay ("hub") for one connected component of the
 * axis-link graph (and therefore one quantity kind).
 *
 * It implements the duck-typed axis interface that AxisLink's spoke wiring
 * consumes (quantityKind, getDomain(), setDomain(domain, opts), subscribe(cb),
 * unsubscribe(cb)), but is a pure relay: it has no backing plot, scale, or
 * render. Every real axis in the component is a spoke on this single hub, so one
 * logical domain change propagates as a star (origin → hub → every other spoke).
 *
 * Because the hub is a single choke point whose _propagating guard is held
 * across its entire broadcast, a leaf axis echoing a change back to the hub
 * mid-broadcast hits the guard and returns immediately — so one logical domain
 * change costs O(K) setDomain calls instead of blowing up super-linearly.
 *
 * Spoke lifecycle (attach/detach) lives here as methods rather than in AxisLink,
 * so the only consumer that merely needs to drop an axis (Plot.destroy) can call
 * axis._hub.detachSpoke(axis) without importing anything from AxisLink — keeping
 * Plot.js out of a static cross-module dependency on the link layer.
 *
 * State (mutated by attach/detach here and by AxisLink's graph bookkeeping):
 *   _spokes: Map<Axis, { toHub, toAxis }> — member axes + their wired callbacks
 *   _edges:  Array<{ a, b }>              — the edges among its spokes
 */
export class LinkedAxis {
  constructor(quantityKind) {
    this._quantityKind = quantityKind
    this._domain       = null
    this._listeners    = new Set()
    this._spokes       = new Map()
    this._edges        = []
    this._propagating  = false
  }

  get quantityKind() { return this._quantityKind }

  getDomain() { return this._domain }

  // The hub has no plot/scale, so it never resolves a null (reset-to-data)
  // domain — the source axis always resolves null to concrete numbers before
  // propagating, so the hub only ever receives a concrete [min, max]. It stores
  // and relays it verbatim, forwarding the true origin plot through the hop.
  setDomain(domain, { sourcePlot = null } = {}) {
    if (this._propagating) return
    this._propagating = true
    try {
      this._domain = domain
      for (const cb of this._listeners) cb(domain, { sourcePlot })
    } finally {
      this._propagating = false
    }
  }

  subscribe(callback)   { this._listeners.add(callback) }
  unsubscribe(callback) { this._listeners.delete(callback) }

  // Attach `axis` as a spoke: adopt or validate the quantity kind, wire the two
  // forwarding callbacks, and record them so the spoke can be detached precisely.
  // The origin plot is forwarded end-to-end, falling back to the local plot on
  // the axis→hub leg and to null on the hub→axis leg (the hub carries no plot).
  attachSpoke(axis) {
    const aqk = axis.quantityKind
    if (aqk) {
      if (this._quantityKind && this._quantityKind !== aqk) {
        throw new Error(`Cannot link axes with incompatible quantity kinds: ${this._quantityKind} vs ${aqk}`)
      }
      this._quantityKind ??= aqk
    }
    const toHub  = (domain, opts) => this.setDomain(domain,  { sourcePlot: opts?.sourcePlot ?? axis._plot })
    const toAxis = (domain, opts) => axis.setDomain(domain, { sourcePlot: opts?.sourcePlot ?? null })
    axis.subscribe(toHub)   // axis → hub
    this.subscribe(toAxis)  // hub  → axis
    this._spokes.set(axis, { toHub, toAxis })
    axis._hub = this
  }

  detachSpoke(axis) {
    const cbs = this._spokes.get(axis)
    if (!cbs) return
    axis.unsubscribe(cbs.toHub)
    this.unsubscribe(cbs.toAxis)
    this._spokes.delete(axis)
    axis._hub = null
  }
}
