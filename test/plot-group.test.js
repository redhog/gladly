import { assert } from '@esm-bundle/chai'
import { Plot, PlotGroup, Colorbar } from '../src/index.js'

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

const PLOT_CONFIGS = {
  plotA: { layers: [{ points: { xData: 'input.x', yData: 'input.y' } }] },
  plotB: { layers: [{ points: { xData: 'input.x', yData: 'input.y' } }] },
}

describe('PlotGroup', () => {
  let cA, cB, plotA, plotB, group

  beforeEach(() => {
    cA = makeContainer(); cB = makeContainer()
    plotA = new Plot(cA);  plotB = new Plot(cB)
    group = null
  })

  afterEach(() => {
    group?.destroy()
    plotA.destroy(); plotB.destroy()
    document.body.removeChild(cA); document.body.removeChild(cB)
  })

  // ─── update() ───────────────────────────────────────────────────────────────

  it('update() provides the same normalized DataGroup instance to all member plots', async () => {
    group = new PlotGroup({ plotA, plotB })
    await group.update({ data: { input: makeData() }, plots: PLOT_CONFIGS })
    assert.strictEqual(plotA._rawData, plotB._rawData)
  })

  it('plots not mentioned in plots:{} keep their current config after update()', async () => {
    group = new PlotGroup({ plotA, plotB })
    await group.update({ data: { input: makeData() }, plots: PLOT_CONFIGS })
    const configBefore = plotB.currentConfig
    // Update only plotA
    await group.update({ plots: { plotA: PLOT_CONFIGS.plotA } })
    assert.deepEqual(plotB.currentConfig, configBefore)
  })

  // ─── autoLink ───────────────────────────────────────────────────────────────

  it('autoLink: true — axes with matching QK are linked after update()', async () => {
    group = new PlotGroup({ plotA, plotB }, { autoLink: true })
    await group.update({ data: { input: makeData() }, plots: PLOT_CONFIGS })
    // Both xaxis_bottom share QK 'input.x' → link created
    plotA.axes.xaxis_bottom.setDomain([0.1, 0.9])
    assert.deepEqual(plotB.axes.xaxis_bottom.getDomain(), [0.1, 0.9])
  })

  it('autoLink propagates domain changes from B to A', async () => {
    group = new PlotGroup({ plotA, plotB }, { autoLink: true })
    await group.update({ data: { input: makeData() }, plots: PLOT_CONFIGS })
    plotB.axes.xaxis_bottom.setDomain([0.2, 0.8])
    assert.deepEqual(plotA.axes.xaxis_bottom.getDomain(), [0.2, 0.8])
  })

  it('autoLink: false — axes are independent by default', async () => {
    group = new PlotGroup({ plotA, plotB }, { autoLink: false })
    await group.update({ data: { input: makeData() }, plots: PLOT_CONFIGS })
    const domainBBefore = plotB.axes.xaxis_bottom.getDomain()
    plotA.axes.xaxis_bottom.setDomain([0.3, 0.7])
    assert.deepEqual(plotB.axes.xaxis_bottom.getDomain(), domainBBefore)
  })

  // ─── destroy() ──────────────────────────────────────────────────────────────

  it('destroy() removes auto-links so domains no longer propagate', async () => {
    group = new PlotGroup({ plotA, plotB }, { autoLink: true })
    await group.update({ data: { input: makeData() }, plots: PLOT_CONFIGS })
    const domainBBefore = plotB.axes.xaxis_bottom.getDomain()
    group.destroy()
    group = null
    plotA.axes.xaxis_bottom.setDomain([0.05, 0.15])
    assert.deepEqual(plotB.axes.xaxis_bottom.getDomain(), domainBBefore)
  })

  // ─── add() / remove() ───────────────────────────────────────────────────────

  it('add() integrates a new plot into auto-linking', async () => {
    const cC = makeContainer()
    const plotC = new Plot(cC)
    try {
      group = new PlotGroup({ plotA }, { autoLink: true })
      await group.update({ data: { input: makeData() }, plots: { plotA: PLOT_CONFIGS.plotA } })

      group.add('plotC', plotC)
      // Give plotC the same data and config, then trigger a group update so autoLink reconciles.
      await plotC.update({
        data:   plotA._rawData,
        config: { layers: [{ points: { xData: 'input.x', yData: 'input.y' } }] },
      })
      await group.update({})   // reconcile auto-links with the new QK in place

      plotA.axes.xaxis_bottom.setDomain([0.3, 0.7])
      assert.deepEqual(plotC.axes.xaxis_bottom.getDomain(), [0.3, 0.7])
    } finally {
      plotC.destroy()
      document.body.removeChild(cC)
    }
  })

  it('remove() tears down links to the removed plot', async () => {
    group = new PlotGroup({ plotA, plotB }, { autoLink: true })
    await group.update({ data: { input: makeData() }, plots: PLOT_CONFIGS })
    const domainBBefore = plotB.axes.xaxis_bottom.getDomain()
    group.remove('plotB')
    plotA.axes.xaxis_bottom.setDomain([0.05, 0.15])
    assert.deepEqual(plotB.axes.xaxis_bottom.getDomain(), domainBBefore)
  })

  it('remove() on an unknown name is a no-op', () => {
    group = new PlotGroup({ plotA, plotB })
    assert.doesNotThrow(() => group.remove('doesNotExist'))
  })
})

// ─── autoLink hub topology (O(K) propagation) ──────────────────────────────────

describe('PlotGroup autoLink hub', () => {
  let containers, plots, group

  // Build K plots sharing one quantity kind ('input.x') on xaxis_bottom.
  async function makeGroup(K) {
    containers = []
    plots = {}
    for (let i = 0; i < K; i++) {
      const c = makeContainer()
      containers.push(c)
      plots[`p${i}`] = new Plot(c)
    }
    group = new PlotGroup(plots, { autoLink: true })
    const cfgs = {}
    for (const name of Object.keys(plots)) cfgs[name] = PLOT_CONFIGS.plotA
    await group.update({ data: { input: makeData() }, plots: cfgs })
    return Object.values(plots)
  }

  afterEach(() => {
    group?.destroy()
    for (const p of Object.values(plots ?? {})) p.destroy()
    for (const c of containers ?? []) document.body.removeChild(c)
    group = null; plots = null; containers = null
  })

  it('one setDomain propagates to all K axes exactly once, in O(K) calls', async () => {
    const K = 6
    const ps = await makeGroup(K)
    const axes = ps.map(p => p.axes.xaxis_bottom)

    // Count every real-axis setDomain invocation (including guarded no-op echoes).
    let axisCalls = 0
    for (const ax of axes) {
      const orig = ax.setDomain.bind(ax)
      ax.setDomain = (d, o) => { axisCalls++; return orig(d, o) }
    }
    // Count the hub's broadcast fan-out iterations. The hub now lives on the
    // link graph, reachable from any spoke axis; all K axes share one hub.
    const hub = axes[0]._hub
    assert.ok(hub, 'a single hub exists for the shared quantity kind')
    for (const ax of axes) assert.strictEqual(ax._hub, hub, 'all axes share one hub')
    let hubEntered = 0
    const hubOrig = hub.setDomain.bind(hub)
    hub.setDomain = (d, o) => { hubEntered++; return hubOrig(d, o) }

    axes[0].setDomain([0.2, 0.8])

    // Every linked axis ends on the new domain, exactly once each.
    for (const ax of axes) assert.deepEqual(ax.getDomain(), [0.2, 0.8])
    // O(K): the origin + each leaf applies once, plus K cheap guarded echoes —
    // far below the factorial blow-up a complete graph would produce for K=6.
    assert.isAtMost(axisCalls, 3 * K)
    // The hub is the single choke point: entered once per logical change
    // (every leaf's echo back into it is a guarded no-op that still invokes it).
    assert.isAtMost(hubEntered, K)
    assert.isAtLeast(hubEntered, 1)
  })

  it('K = 3 axes mirror each other and reset propagates as a concrete range', async () => {
    const ps = await makeGroup(3)
    const [a, b, c] = ps.map(p => p.axes.xaxis_bottom)

    b.setDomain([0.3, 0.6])
    assert.deepEqual(a.getDomain(), [0.3, 0.6])
    assert.deepEqual(c.getDomain(), [0.3, 0.6])

    // Reset one axis to its data range — a concrete [min,max] must reach them all.
    a.setDomain(null)
    const resetDomain = a.getDomain()
    assert.isArray(resetDomain)
    assert.isFinite(resetDomain[0]); assert.isFinite(resetDomain[1])
    assert.deepEqual(b.getDomain(), resetDomain)
    assert.deepEqual(c.getDomain(), resetDomain)
  })

  it('panning one axis leaves it on the dragged domain (no echo snap-back)', async () => {
    const ps = await makeGroup(4)
    ps[0].axes.xaxis_bottom.setDomain([0.15, 0.85])
    assert.deepEqual(ps[0].axes.xaxis_bottom.getDomain(), [0.15, 0.85])
  })

  it('a leaf plot receives the origin plot as sourcePlot through the hub', async () => {
    const ps = await makeGroup(3)
    const origin = ps[0]
    const leaf = ps[2]
    let seen
    const sr = leaf.scheduleRender.bind(leaf)
    leaf.scheduleRender = (src) => { if (src) seen = src; return sr(src) }

    origin.axes.xaxis_bottom.setDomain([0.25, 0.75])
    assert.strictEqual(seen, origin, 'leaf sees the true origin plot, not the hub')
  })

  it('remove() of the representative re-stars the survivors', async () => {
    await makeGroup(3)
    // p0 holds the representative (entries[0] of the shared QK).
    group.remove('p0')
    const b = plots.p1.axes.xaxis_bottom
    const c = plots.p2.axes.xaxis_bottom
    // Survivors still share a hub and mirror each other.
    assert.ok(b._hub)
    assert.strictEqual(b._hub, c._hub)
    b.setDomain([0.3, 0.6])
    assert.deepEqual(c.getDomain(), [0.3, 0.6])
  })
})

// ─── Float widget round-trip against a grouped target ──────────────────────────

// A Colorbar Float links its spatial axis to the target plot's colour axis via the
// same manual linkAxes() path, and calls handle.unlink() in destroy(). With the
// shared-hub mechanism it joins the group's hub for that quantity kind (one endpoint
// already linked), so it syncs with every grouped plot — not just the target — and
// its destroy() detaches only its own axis, leaving the group intact.
//
// Hub identity is compared with === inside assert.isTrue, never handed to chai's deep
// equality: a LinkedAxis references its spoke Axes, which reference their Plots, which
// are deeply circular — chai's differ recurses that graph and dies on `e.toJSON`.
describe('PlotGroup + Colorbar Float round-trip', () => {
  const COLOR_QK = 'input.v'
  let cA, cB, cBar, plotA, plotB, group, colorbar

  const colorConfig = {
    layers: [{ points: { xData: 'input.x', yData: 'input.y', vData: 'input.v' } }],
    axes:   { [COLOR_QK]: { min: 0, max: 1 } },
  }

  function makeColorData(n = 100) {
    const d = makeData(n)
    const v = new Float32Array(n)
    for (let i = 0; i < n; i++) v[i] = i / (n - 1)
    return { ...d, v }
  }

  beforeEach(async () => {
    cA = makeContainer(); cB = makeContainer(); cBar = makeContainer()
    plotA = new Plot(cA); plotB = new Plot(cB)
    group = new PlotGroup({ plotA, plotB }, { autoLink: true })
    await group.update({ data: { input: makeColorData() }, plots: { plotA: colorConfig, plotB: colorConfig } })
  })

  afterEach(() => {
    colorbar?.destroy()
    group?.destroy()
    plotA.destroy(); plotB.destroy()
    for (const c of [cA, cB, cBar]) document.body.removeChild(c)
  })

  it('a colorbar linked to a grouped target joins its hub, then detaches cleanly on destroy', async () => {
    // The group's two colour axes (shared QK) are auto-linked onto one hub.
    const hub = plotA.axes[COLOR_QK]._hub
    assert.ok(hub, 'grouped colour axes share a hub')
    assert.isTrue(plotB.axes[COLOR_QK]._hub === hub)

    // The colorbar links its spatial axis to plotA's colour axis → it joins that hub.
    colorbar = new Colorbar(cBar, plotA, COLOR_QK, { orientation: 'horizontal' })
    await colorbar.forceUpdate()
    const barAxis = colorbar.axes.xaxis_bottom
    assert.isTrue(barAxis._hub === hub, 'widget axis joins the group hub')

    // Destroying the widget unlinks only its edge; the group stays intact. (removeEdge
    // rebuilds a fresh hub per surviving component, so the group's hub identity may
    // change on the split — only membership and mirroring must hold.)
    colorbar.destroy()
    colorbar = null
    assert.isNull(barAxis._hub, 'widget axis detached')
    assert.ok(plotA.axes[COLOR_QK]._hub, 'group still hubbed')
    assert.isTrue(plotA.axes[COLOR_QK]._hub === plotB.axes[COLOR_QK]._hub, 'group shares one hub')

    plotA.axes[COLOR_QK].setDomain([0.2, 0.7])
    assert.deepEqual(plotB.getAxisDomain(COLOR_QK), [0.2, 0.7], 'group still mirrors')
  })
})
