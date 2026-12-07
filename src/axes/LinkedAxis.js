/**
 * A LinkedAxis is a neutral relay ("hub") for one quantity kind.
 *
 * It implements the duck-typed axis interface that linkAxes() consumes
 * (quantityKind, getDomain(), setDomain(domain, opts), subscribe(cb),
 * unsubscribe(cb), plus _linkedAxes), but is a pure relay: it has no backing
 * plot, scale, or render. PlotGroup auto-linking wires every real axis sharing
 * a quantity kind to a single hub (a star topology, K edges) instead of linking
 * every pair directly (a complete graph, K·(K−1)/2 edges).
 *
 * Because the hub is a single choke point whose _propagating guard is held
 * across its entire broadcast, a leaf axis echoing a change back to the hub
 * mid-broadcast hits the guard and returns immediately — so one logical domain
 * change costs O(K) setDomain calls instead of blowing up super-linearly.
 */
export class LinkedAxis {
  constructor(quantityKind) {
    this._quantityKind = quantityKind
    this._domain       = null
    this._listeners    = new Set()
    this._linkedAxes   = new Set()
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
