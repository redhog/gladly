import { assert } from '@esm-bundle/chai'
import { Plot, linkAxes } from '../src/index.js'

const WIDTH = 200, HEIGHT = 200

function makeContainer() {
  const el = document.createElement('div')
  el.style.cssText = `width:${WIDTH}px;height:${HEIGHT}px;position:absolute;left:-9999px`
  document.body.appendChild(el)
  return el
}

function makeData(n = 100) {
  const x = new Float32Array(n), y = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    x[i] = i / (n - 1)
    y[i] = 0.5 + 0.4 * Math.sin((i / n) * Math.PI * 2)
  }
  return { x, y }
}

const basicUpdate = (d) => ({
  data:   { input: d },
  config: { layers: [{ points: { xData: 'input.x', yData: 'input.y' } }] },
})

// ─── Axis interface ────────────────────────────────────────────────────────────

describe('Axis', () => {
  let container, plot

  beforeEach(() => {
    container = makeContainer()
    plot = new Plot(container)
  })

  afterEach(() => {
    plot.destroy()
    document.body.removeChild(container)
  })

  it('getDomain() returns null before any update()', () => {
    assert.isNull(plot.axes.xaxis_bottom.getDomain())
  })

  it('quantityKind is null before any update()', () => {
    assert.isNull(plot.axes.xaxis_bottom.quantityKind)
  })

  it('axes proxy returns the same Axis instance on repeated access', () => {
    assert.strictEqual(plot.axes.xaxis_bottom, plot.axes.xaxis_bottom)
  })

  it('Axis instance is stable across update() calls', async () => {
    const axisRef = plot.axes.xaxis_bottom
    await plot.update(basicUpdate(makeData()))
    assert.strictEqual(plot.axes.xaxis_bottom, axisRef)
  })

  it('getDomain() returns a finite [min, max] pair after update()', async () => {
    await plot.update(basicUpdate(makeData()))
    const domain = plot.axes.xaxis_bottom.getDomain()
    assert.isArray(domain)
    assert.equal(domain.length, 2)
    assert.isFinite(domain[0])
    assert.isFinite(domain[1])
    assert.isBelow(domain[0], domain[1])
  })

  it('setDomain() updates getDomain()', async () => {
    await plot.update(basicUpdate(makeData()))
    plot.axes.xaxis_bottom.setDomain([10, 20])
    assert.deepEqual(plot.axes.xaxis_bottom.getDomain(), [10, 20])
  })

  it('subscribe() fires when setDomain() is called', async () => {
    await plot.update(basicUpdate(makeData()))
    const received = []
    plot.axes.xaxis_bottom.subscribe((d) => received.push(d))
    plot.axes.xaxis_bottom.setDomain([5, 15])
    assert.deepEqual(received, [[5, 15]])
  })

  it('multiple subscribe() callbacks all fire', async () => {
    await plot.update(basicUpdate(makeData()))
    const log = []
    plot.axes.xaxis_bottom.subscribe((d) => log.push('A'))
    plot.axes.xaxis_bottom.subscribe((d) => log.push('B'))
    plot.axes.xaxis_bottom.setDomain([1, 2])
    assert.deepEqual(log.sort(), ['A', 'B'])
  })

  it('unsubscribe() prevents the callback from firing', async () => {
    await plot.update(basicUpdate(makeData()))
    const received = []
    const cb = (d) => received.push(d)
    const axis = plot.axes.xaxis_bottom
    axis.subscribe(cb)
    axis.unsubscribe(cb)
    axis.setDomain([5, 15])
    assert.isEmpty(received)
  })
})

// ─── linkAxes ─────────────────────────────────────────────────────────────────

describe('linkAxes', () => {
  let cA, cB, plotA, plotB

  beforeEach(() => {
    cA = makeContainer(); cB = makeContainer()
    plotA = new Plot(cA); plotB = new Plot(cB)
  })

  afterEach(() => {
    plotA.destroy(); plotB.destroy()
    document.body.removeChild(cA); document.body.removeChild(cB)
  })

  async function initBoth() {
    await Promise.all([plotA.update(basicUpdate(makeData())), plotB.update(basicUpdate(makeData()))])
  }

  it('propagates setDomain from A to B', async () => {
    await initBoth()
    const link = linkAxes(plotA.axes.xaxis_bottom, plotB.axes.xaxis_bottom)
    plotA.axes.xaxis_bottom.setDomain([0.2, 0.8])
    assert.deepEqual(plotB.axes.xaxis_bottom.getDomain(), [0.2, 0.8])
    link.unlink()
  })

  it('propagates setDomain from B to A', async () => {
    await initBoth()
    const link = linkAxes(plotA.axes.xaxis_bottom, plotB.axes.xaxis_bottom)
    plotB.axes.xaxis_bottom.setDomain([0.1, 0.5])
    assert.deepEqual(plotA.axes.xaxis_bottom.getDomain(), [0.1, 0.5])
    link.unlink()
  })

  it('unlink() stops domain propagation', async () => {
    await initBoth()
    const domainBBefore = plotB.axes.xaxis_bottom.getDomain()
    const link = linkAxes(plotA.axes.xaxis_bottom, plotB.axes.xaxis_bottom)
    link.unlink()
    plotA.axes.xaxis_bottom.setDomain([0.3, 0.7])
    assert.deepEqual(plotB.axes.xaxis_bottom.getDomain(), domainBBefore)
  })

  it('does not cause infinite recursion with bidirectional links', async () => {
    await initBoth()
    const link = linkAxes(plotA.axes.xaxis_bottom, plotB.axes.xaxis_bottom)
    // Re-entrancy guard should prevent stack overflow
    assert.doesNotThrow(() => plotA.axes.xaxis_bottom.setDomain([0.4, 0.6]))
    link.unlink()
  })

  it('throws when linking axes with incompatible quantity kinds', async () => {
    // plotA: QK = 'input.x', plotC: QK = 'run.x'
    const cC = makeContainer()
    const plotC = new Plot(cC)
    try {
      await plotA.update(basicUpdate(makeData()))
      await plotC.update({
        data:   { run: makeData() },
        config: { layers: [{ points: { xData: 'run.x', yData: 'run.y' } }] },
      })
      assert.throws(
        () => linkAxes(plotA.axes.xaxis_bottom, plotC.axes.xaxis_bottom),
        /incompatible/i
      )
    } finally {
      plotC.destroy()
      document.body.removeChild(cC)
    }
  })

  it('linkAxes before update() succeeds because both QKs are null', () => {
    assert.doesNotThrow(() => {
      const link = linkAxes(plotA.axes.xaxis_bottom, plotB.axes.xaxis_bottom)
      link.unlink()
    })
  })
})

// ─── linkAxes edge graph (shared hub, transitivity, split/merge) ────────────────

describe('linkAxes edge graph', () => {
  let containers, plots

  // Build N independent plots, all updated with the same single-QK config.
  async function makePlots(n) {
    containers = []
    plots = []
    for (let i = 0; i < n; i++) {
      const c = makeContainer()
      containers.push(c)
      const p = new Plot(c)
      plots.push(p)
      await p.update(basicUpdate(makeData()))
    }
    return plots.map(p => p.axes.xaxis_bottom)
  }

  afterEach(() => {
    for (const p of plots ?? []) p.destroy()
    for (const c of containers ?? []) document.body.removeChild(c)
    plots = null; containers = null
  })

  it('chain shares one hub and propagates O(K) to all members', async () => {
    const [a, b, c] = await makePlots(3)
    linkAxes(a, b)
    linkAxes(b, c)

    // All three share exactly one hub.
    assert.ok(a._hub)
    assert.strictEqual(a._hub, b._hub)
    assert.strictEqual(b._hub, c._hub)

    // Count real-axis setDomain bodies per logical change: O(K), not factorial.
    let calls = 0
    for (const ax of [a, b, c]) {
      const orig = ax.setDomain.bind(ax)
      ax.setDomain = (d, o) => { calls++; return orig(d, o) }
    }
    a.setDomain([0.2, 0.8])
    assert.deepEqual(b.getDomain(), [0.2, 0.8])
    assert.deepEqual(c.getDomain(), [0.2, 0.8])
    assert.isAtMost(calls, 3 * 3)
  })

  it('transitive mirror — setting any one axis mirrors to the other two', async () => {
    const [a, b, c] = await makePlots(3)
    linkAxes(a, b)
    linkAxes(b, c)

    c.setDomain([0.1, 0.4])
    assert.deepEqual(a.getDomain(), [0.1, 0.4])
    assert.deepEqual(b.getDomain(), [0.1, 0.4])

    b.setDomain([0.5, 0.9])
    assert.deepEqual(a.getDomain(), [0.5, 0.9])
    assert.deepEqual(c.getDomain(), [0.5, 0.9])
  })

  it('pairwise unlink on a chain splits correctly', async () => {
    const [a, b, c] = await makePlots(3)
    linkAxes(a, b)
    const bc = linkAxes(b, c)

    bc.unlink()
    // a↔b still mirror.
    a.setDomain([0.3, 0.7])
    assert.deepEqual(b.getDomain(), [0.3, 0.7])
    // c is now independent.
    assert.notDeepEqual(c.getDomain(), [0.3, 0.7])
    assert.isNull(c._hub)
  })

  it('unlink one edge of a triangle leaves all three linked', async () => {
    const [a, b, c] = await makePlots(3)
    const ab = linkAxes(a, b)
    linkAxes(b, c)
    linkAxes(a, c)

    ab.unlink()
    // a still reachable via a-c; all three stay in one component.
    assert.ok(a._hub && b._hub && c._hub)
    assert.strictEqual(a._hub, b._hub)
    assert.strictEqual(b._hub, c._hub)
    a.setDomain([0.25, 0.75])
    assert.deepEqual(b.getDomain(), [0.25, 0.75])
    assert.deepEqual(c.getDomain(), [0.25, 0.75])
  })

  it('merge of two groups, then unlink splits them back', async () => {
    const [a, b, c, d] = await makePlots(4)
    linkAxes(a, b)
    linkAxes(c, d)
    const bc = linkAxes(b, c)

    // All four now share one hub and mirror.
    assert.strictEqual(a._hub, d._hub)
    a.setDomain([0.2, 0.6])
    assert.deepEqual(b.getDomain(), [0.2, 0.6])
    assert.deepEqual(c.getDomain(), [0.2, 0.6])
    assert.deepEqual(d.getDomain(), [0.2, 0.6])

    // Removing the joining edge splits back into {a,b} and {c,d}.
    bc.unlink()
    assert.strictEqual(a._hub, b._hub)
    assert.strictEqual(c._hub, d._hub)
    assert.notStrictEqual(a._hub, c._hub)

    a.setDomain([0.1, 0.3])
    assert.deepEqual(b.getDomain(), [0.1, 0.3])
    assert.notDeepEqual(c.getDomain(), [0.1, 0.3])
    assert.notDeepEqual(d.getDomain(), [0.1, 0.3])
  })

  it('sourcePlot survives through the hub in a chain', async () => {
    const [a, b, c] = await makePlots(3)
    linkAxes(a, b)
    linkAxes(b, c)

    let seen
    const sr = plots[2].scheduleRender.bind(plots[2])
    plots[2].scheduleRender = (src) => { if (src) seen = src; return sr(src) }

    a.setDomain([0.25, 0.75])
    assert.strictEqual(seen, plots[0], 'leaf sees the origin plot through the hub')
  })

  it('Plot.destroy detaches the destroyed axis from the hub', async () => {
    const [a, b, c] = await makePlots(3)
    linkAxes(a, b)
    linkAxes(b, c)
    const hub = a._hub

    // Destroy the middle plot; its axis must leave the hub (no setDomain on a dead plot).
    plots[1].destroy()
    assert.isNull(b._hub)
    assert.isFalse(hub._spokes.has(b))

    // The surviving co-linked axes stay functional and still mirror each other.
    a.setDomain([0.3, 0.7])
    assert.deepEqual(c.getDomain(), [0.3, 0.7])

    // afterEach will destroy plots[1] again — ensure that is a safe no-op.
    plots.splice(1, 1)
  })
})
