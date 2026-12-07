/**
 * Links two Axis (or duck-typed axis) objects bidirectionally.
 *
 * When either axis's domain changes via setDomain(), the other is updated to match.
 * Quantity kinds are validated at link time if both are known.
 *
 * Returns an object with an unlink() method to tear down the link.
 *
 * Any object that implements the Axis interface may be used:
 *   { quantityKind, getDomain(), setDomain(domain), subscribe(cb), unsubscribe(cb) }
 */
export function linkAxes(axis1, axis2) {
  const qk1 = axis1.quantityKind
  const qk2 = axis2.quantityKind
  if (qk1 && qk2 && qk1 !== qk2) {
    throw new Error(`Cannot link axes with incompatible quantity kinds: ${qk1} vs ${qk2}`)
  }

  // Forward the received origin plot rather than recomputing it from the local
  // neighbour: with a LinkedAxis hub in the middle (no _plot of its own) the
  // true origin must survive the hop. Falls back to the local plot when the
  // option is absent (e.g. the axis→hub leg, where the hub carries no origin).
  const cb1 = (domain, opts) => axis2.setDomain(domain, { sourcePlot: opts?.sourcePlot ?? axis1._plot })
  const cb2 = (domain, opts) => axis1.setDomain(domain, { sourcePlot: opts?.sourcePlot ?? axis2._plot })

  axis1.subscribe(cb1)
  axis2.subscribe(cb2)
  axis1._linkedAxes.add(axis2)
  axis2._linkedAxes.add(axis1)

  return {
    unlink() {
      axis1.unsubscribe(cb1)
      axis2.unsubscribe(cb2)
      axis1._linkedAxes.delete(axis2)
      axis2._linkedAxes.delete(axis1)
    }
  }
}
