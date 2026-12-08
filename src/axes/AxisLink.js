import { LinkedAxis } from "./LinkedAxis.js"

/**
 * Links two Axis (or duck-typed axis) objects.
 *
 * Linking is modelled as an undirected **edge graph** over axes. Each
 * linkAxes(a, b) call records one edge and guarantees a and b share a single
 * relay hub (a LinkedAxis), created per connected component. Domain changes
 * propagate as a star through the hub (origin → hub → every other spoke), O(K)
 * per logical change regardless of how the component was built up.
 *
 * - If neither axis is linked, a new hub is created for both.
 * - If exactly one is linked, the other joins that hub.
 * - If both are already linked to different hubs, the two hubs are merged.
 *
 * The returned handle.unlink() removes exactly that one edge. Because a hub is
 * just the connected component of the edge graph, removing an edge can split a
 * hub back into two (or detach an axis entirely) — reproducing pairwise unlink
 * semantics while chains and groups share one hub.
 *
 * Quantity kinds are validated at link time if both are known.
 *
 * Any object that implements the Axis interface may be used:
 *   { quantityKind, getDomain(), setDomain(domain), subscribe(cb), unsubscribe(cb) }
 */
export function linkAxes(a, b) {
  // 1. QK compatibility between the two endpoints (unchanged behaviour).
  const qa = a.quantityKind, qb = b.quantityKind
  if (qa && qb && qa !== qb) throw incompatible(qa, qb)

  // 2. Resolve to a single shared hub.
  let hub
  if (a._hub && b._hub) {
    hub = (a._hub === b._hub) ? a._hub : mergeHubs(a._hub, b._hub)
  } else if (a._hub) {
    hub = a._hub
    if (!hub._spokes.has(b)) hub.attachSpoke(b)
  } else if (b._hub) {
    hub = b._hub
    if (!hub._spokes.has(a)) hub.attachSpoke(a)
  } else {
    hub = new LinkedAxis(qa || qb)
    hub.attachSpoke(a)
    hub.attachSpoke(b)
  }

  // 3. Record the edge; unlink removes exactly this edge.
  const edge = { a, b }
  hub._edges.push(edge)
  return { unlink: () => removeEdge(edge) }
}

// ─── Hub merge ────────────────────────────────────────────────────────────────

// Merge hub G into hub H (keeping the larger as H), moving every spoke and edge.
// Returns the surviving hub. (Spoke attach/detach themselves live on LinkedAxis.)
function mergeHubs(h1, h2) {
  let H = h1, G = h2
  if (G._spokes.size > H._spokes.size) { H = h2; G = h1 }
  if (H._quantityKind && G._quantityKind && H._quantityKind !== G._quantityKind) {
    throw incompatible(H._quantityKind, G._quantityKind)
  }
  for (const s of [...G._spokes.keys()]) {
    G.detachSpoke(s)
    if (!H._spokes.has(s)) H.attachSpoke(s)
  }
  H._edges.push(...G._edges)
  return H
}

// ─── Unlink ─────────────────────────────────────────────────────────────────

// Remove one edge; rebuild one hub per surviving connected component. A
// component of size 1 (an axis with no remaining edge) is left detached.
// "Rebuild from the remaining edges" avoids fiddly in-place surgery and is
// cheap — a hub holds a handful of spokes.
function removeEdge(edge) {
  const hub = edge.a._hub   // === edge.b._hub (or null if already torn down)
  if (!hub) return
  const i = hub._edges.indexOf(edge)
  if (i < 0) return
  hub._edges.splice(i, 1)

  const spokes = [...hub._spokes.keys()]
  const edges  = [...hub._edges]
  for (const s of spokes) hub.detachSpoke(s)   // hub now empty; discarded

  for (const component of connectedComponents(spokes, edges)) {
    if (component.nodes.length < 2) continue    // singleton: stays detached
    const nh = new LinkedAxis(null)
    for (const s of component.nodes) nh.attachSpoke(s)   // re-adopts QK from spokes
    nh._edges = component.edges
  }
}

// Union-find over a handful of axes. Returns { nodes, edges } per component.
function connectedComponents(nodes, edges) {
  const parent = new Map()
  const find = (x) => {
    while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x) }
    return x
  }
  const union = (x, y) => { parent.set(find(x), find(y)) }

  for (const n of nodes) parent.set(n, n)
  for (const e of edges) union(e.a, e.b)

  const byRoot = new Map()
  for (const n of nodes) {
    const r = find(n)
    if (!byRoot.has(r)) byRoot.set(r, { nodes: [], edges: [] })
    byRoot.get(r).nodes.push(n)
  }
  for (const e of edges) byRoot.get(find(e.a)).edges.push(e)
  return byRoot.values()
}

function incompatible(qk1, qk2) {
  return new Error(`Cannot link axes with incompatible quantity kinds: ${qk1} vs ${qk2}`)
}
