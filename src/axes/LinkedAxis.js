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
 * State owned by AxisLink.js (the only mutator):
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
}
