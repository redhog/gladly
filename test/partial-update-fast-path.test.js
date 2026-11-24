import { assert } from '@esm-bundle/chai'
import { Plot, registerAxisQuantityKind } from '../src/index.js'

// Quantity kinds for the four roles the `points` built-in can drive: spatial x/y, a colour
// axis (vData) and a filter axis (fData). A colour axis carries a default colorscale.
const QK_X = 'pufp_x'
const QK_Y = 'pufp_y'
const QK_C = 'pufp_color'
const QK_F = 'pufp_filter'
registerAxisQuantityKind(QK_X, { label: 'X', scale: 'linear' })
registerAxisQuantityKind(QK_Y, { label: 'Y', scale: 'linear' })
registerAxisQuantityKind(QK_C, { label: 'C', scale: 'linear', colorscale: 'viridis' })
registerAxisQuantityKind(QK_F, { label: 'F', scale: 'linear' })

const WIDTH = 200, HEIGHT = 200
const MARGIN = { top: 20, right: 20, bottom: 20, left: 20 }

// Off-screen so the MasterCanvas never kicks off an async render; ResizeObserver
// disconnected so its initial rAF forceUpdate() can't race the synchronous
// post-update() assertions (same pattern as axis-config-features).
function makeContainer() {
  const el = document.createElement('div')
  el.style.cssText = `width:${WIDTH}px;height:${HEIGHT}px;position:absolute;left:-9999px;top:0`
  document.body.appendChild(el)
  return el
}
function newPlot(container) {
  const p = new Plot(container, { margin: MARGIN })
  p.resizeObserver?.disconnect()
  return p
}

// One data object, reused by identity so passing it again never counts as a data change.
const N = 16
const data = (() => {
  const x = new Float32Array(N), y = new Float32Array(N), c = new Float32Array(N), f = new Float32Array(N)
  for (let i = 0; i < N; i++) { const t = i / (N - 1); x[i] = t; y[i] = t; c[i] = t * 10; f[i] = t * 5 }
  return { input: {
    x: { data: x, quantity_kind: QK_X },
    y: { data: y, quantity_kind: QK_Y },
    c: { data: c, quantity_kind: QK_C },
    f: { data: f, quantity_kind: QK_F },
  } }
})()

// A single points layer wired to all four axes; `axes` and extra layer params are overlaid.
function cfg(axes = {}, params = {}) {
  return {
    layers: [{ points: {
      xData: 'input.x', yData: 'input.y', vData: 'input.c', fData: 'input.f',
      xAxis: 'xaxis_bottom', yAxis: 'yaxis_left', pointSize: 4, ...params,
    } }],
    axes,
  }
}

function spyInit(plot) {
  let n = 0
  const orig = plot._initialize.bind(plot)
  plot._initialize = async (...a) => { n++; return orig(...a) }
  return () => n
}

function theLayer(plot) { return plot._layers.find(l => l.configLayerIndex === 0) }
function props(plot) { return plot._buildLayerProps(theLayer(plot), 0) }

describe('partial-update fast path', () => {
  let container, plot
  beforeEach(() => { container = makeContainer(); plot = newPlot(container) })
  afterEach(() => { plot.destroy(); document.body.removeChild(container) })

  // ── gate ──────────────────────────────────────────────────────────────────

  it('is gated on readiness: an in-flight rebuild (_isReady false) routes to rebuild', async () => {
    await plot.update({ data, config: cfg({ xaxis_bottom: { min: 0, max: 1 } }) })
    const init = spyInit(plot)
    plot._isReady = () => false     // simulate an _initialize() still in flight
    await plot.update({ config: cfg({ xaxis_bottom: { min: 0.2, max: 0.8 } }) })
    assert.strictEqual(init(), 1, 'uniform-only change rebuilt while not ready')
  })

  // ── each carved axis field skips rebuild ────────────────────────────────────

  it('spatial min/max skips rebuild and updates the scale domain', async () => {
    await plot.update({ data, config: cfg({ xaxis_bottom: { min: 0, max: 1 } }) })
    const init = spyInit(plot); plot._dirty = false
    await plot.update({ config: cfg({ xaxis_bottom: { min: 0.2, max: 0.8 } }) })
    assert.strictEqual(init(), 0, 'no rebuild')
    assert.deepEqual(plot.axisRegistry.getScale('xaxis_bottom').domain(), [0.2, 0.8])
    assert.isTrue(plot._dirty, 'a render was scheduled')
  })

  it('color min/max skips rebuild and updates the registry domain', async () => {
    await plot.update({ data, config: cfg({ [QK_C]: { min: 0, max: 10 } }) })
    const init = spyInit(plot)
    await plot.update({ config: cfg({ [QK_C]: { min: 2, max: 8 } }) })
    assert.strictEqual(init(), 0)
    assert.deepEqual(plot.axisRegistry.getDomain(QK_C), [2, 8])
  })

  it('spatial scale (linear→log) skips rebuild and swaps the scale', async () => {
    await plot.update({ data, config: cfg({ xaxis_bottom: { min: 0.1, max: 1, scale: 'linear' } }) })
    const init = spyInit(plot)
    await plot.update({ config: cfg({ xaxis_bottom: { min: 0.1, max: 1, scale: 'log' } }) })
    assert.strictEqual(init(), 0)
    assert.isTrue(plot.axisRegistry.isLogScale('xaxis_bottom'))
    assert.strictEqual(props(plot).xScaleType, 1.0)
  })

  it('colorscale change skips rebuild and flips the colorscale index', async () => {
    await plot.update({ data, config: cfg({ [QK_C]: { colorscale: 'viridis' } }) })
    const before = plot.axisRegistry.getColorscaleIndex(QK_C)
    const init = spyInit(plot)
    await plot.update({ config: cfg({ [QK_C]: { colorscale: 'magma' } }) })
    assert.strictEqual(init(), 0)
    assert.strictEqual(plot.axisRegistry.getColorscale(QK_C), 'magma')
    assert.notStrictEqual(plot.axisRegistry.getColorscaleIndex(QK_C), before)
  })

  it('alpha_blend change skips rebuild and updates the uniform', async () => {
    await plot.update({ data, config: cfg({ [QK_C]: { alpha_blend: 0 } }) })
    const init = spyInit(plot)
    await plot.update({ config: cfg({ [QK_C]: { alpha_blend: 0.5 } }) })
    assert.strictEqual(init(), 0)
    assert.strictEqual(plot.axisRegistry.getAlphaBlend(QK_C), 0.5)
  })

  it('clamp_min/clamp_max change skips rebuild and updates the clamp flags', async () => {
    await plot.update({ data, config: cfg({ [QK_C]: { clamp_min: true, clamp_max: true } }) })
    const init = spyInit(plot)
    await plot.update({ config: cfg({ [QK_C]: { clamp_min: false, clamp_max: true } }) })
    assert.strictEqual(init(), 0)
    assert.strictEqual(plot.axisRegistry.getClampMin(QK_C), false)
    assert.strictEqual(plot.axisRegistry.getClampMax(QK_C), true)
  })

  it('spatial log switch clamps a non-positive domain min to Number.MIN_VALUE', async () => {
    await plot.update({ data, config: cfg({ xaxis_bottom: { min: -1, max: 1, scale: 'linear' } }) })
    const init = spyInit(plot)
    await plot.update({ config: cfg({ xaxis_bottom: { min: -1, max: 1, scale: 'log' } }) })
    assert.strictEqual(init(), 0)
    assert.isTrue(plot.axisRegistry.isLogScale('xaxis_bottom'))
    assert.strictEqual(plot.axisRegistry.getDomain(QK_X)[0], Number.MIN_VALUE)
  })

  it('color scale needs no setScaleType: the uniform flips from currentConfig alone', async () => {
    await plot.update({ data, config: cfg({ [QK_C]: { scale: 'linear' } }) })
    const init = spyInit(plot)
    let setScaleTypeCalls = 0
    const orig = plot.axisRegistry.setScaleType.bind(plot.axisRegistry)
    plot.axisRegistry.setScaleType = (...a) => { setScaleTypeCalls++; return orig(...a) }
    await plot.update({ config: cfg({ [QK_C]: { scale: 'log' } }) })
    assert.strictEqual(init(), 0, 'no rebuild')
    assert.strictEqual(setScaleTypeCalls, 0, 'no d3 scale swap for a color axis')
    assert.strictEqual(props(plot)[`color_scale_type_${QK_C}`], 1.0)
  })

  // ── layer uniform parameters ────────────────────────────────────────────────

  it('uniform-parameter (pointSize) change skips rebuild', async () => {
    await plot.update({ data, config: cfg() })
    const init = spyInit(plot)
    await plot.update({ config: cfg({}, { pointSize: 12 }) })
    assert.strictEqual(init(), 0)
    assert.strictEqual(theLayer(plot).uniforms.u_pointSize(), 12)
  })

  it('uniform parameter present→absent fast-paths and reverts to the closure default', async () => {
    await plot.update({ data, config: cfg({}, { pointSize: 12 }) })
    const init = spyInit(plot)
    await plot.update({ config: cfg() })          // pointSize restored to its default 4 in cfg()
    assert.strictEqual(init(), 0)
    assert.strictEqual(theLayer(plot).uniforms.u_pointSize(), 4)
  })

  it('uniform parameter removed entirely fast-paths to the baked default', async () => {
    await plot.update({ data, config: cfg({}, { pointSize: 12 }) })
    const init = spyInit(plot)
    // Build a layer spec with NO pointSize key at all.
    const spec = cfg()
    delete spec.layers[0].points.pointSize
    await plot.update({ config: spec })
    assert.strictEqual(init(), 0, 'removal of a uniform param does not rebuild')
    assert.strictEqual(theLayer(plot).uniforms.u_pointSize(), 4, 'closure ?? default reverts')
  })

  it('layer-entry identity is preserved across a uniform-parameter delta', async () => {
    await plot.update({ data, config: cfg({}, { pointSize: 4 }) })
    const paramsBefore = plot.currentConfig.layers[0].points
    await plot.update({ config: cfg({}, { pointSize: 9 }) })
    assert.strictEqual(plot.currentConfig.layers[0].points, paramsBefore,
      'currentConfig keeps the closure-captured parameters object')
    assert.strictEqual(plot.currentConfig.layers[0].points.pointSize, 9, 'and it holds the new value')
    assert.strictEqual(theLayer(plot).uniforms.u_pointSize(), 9)
  })

  // ── structural changes still rebuild ────────────────────────────────────────

  it('a non-uniform layer parameter change rebuilds', async () => {
    await plot.update({ data, config: cfg() })
    const init = spyInit(plot)
    await plot.update({ config: cfg({}, { xData: 'input.y' }) })   // column reference → structural
    assert.strictEqual(init(), 1)
  })

  it('adding a layer rebuilds', async () => {
    await plot.update({ data, config: cfg() })
    const init = spyInit(plot)
    const two = cfg()
    two.layers.push({ points: { xData: 'input.x', yData: 'input.y', pointSize: 4 } })
    await plot.update({ config: two })
    assert.strictEqual(init(), 1)
  })

  it('a colorbar field change (non-carved) rebuilds', async () => {
    await plot.update({ data, config: cfg({ [QK_C]: { colorbar: 'none' } }) })
    const init = spyInit(plot)
    await plot.update({ config: cfg({ [QK_C]: { colorbar: 'vertical' } }) })
    assert.strictEqual(init(), 1)
  })

  it('a carved axis field present→absent rebuilds (min removed, colorscale removed)', async () => {
    await plot.update({ data, config: cfg({ xaxis_bottom: { min: 0, max: 1 } }) })
    let init = spyInit(plot)
    await plot.update({ config: cfg({ xaxis_bottom: { max: 1 } }) })   // min removed
    assert.strictEqual(init(), 1, 'removing min rebuilds')

    await plot.update({ data, config: cfg({ [QK_C]: { colorscale: 'viridis' } }) })
    init = spyInit(plot)
    await plot.update({ config: cfg({ [QK_C]: {} }) })                 // colorscale removed
    assert.strictEqual(init(), 1, 'removing colorscale rebuilds')
  })

  it('a carved axis field absent→present rebuilds (max added, scale added)', async () => {
    await plot.update({ data, config: cfg({ xaxis_bottom: { min: 0 } }) })
    let init = spyInit(plot)
    await plot.update({ config: cfg({ xaxis_bottom: { min: 0, max: 1 } }) })   // max added
    assert.strictEqual(init(), 1, 'adding max rebuilds')

    await plot.update({ data, config: cfg({ xaxis_bottom: { min: 0, max: 1 } }) })
    init = spyInit(plot)
    await plot.update({ config: cfg({ xaxis_bottom: { min: 0, max: 1, scale: 'log' } }) })  // scale added
    assert.strictEqual(init(), 1, 'adding scale rebuilds')
  })

  it('a data change forces a rebuild even with an identical config', async () => {
    await plot.update({ data, config: cfg() })
    const init = spyInit(plot)
    const data2 = { input: data.input }   // new object identity, same (valid) columns
    await plot.update({ data: data2, config: cfg() })
    assert.strictEqual(init(), 1)
  })

  it('a mixed carved + structural delta rebuilds', async () => {
    await plot.update({ data, config: cfg({ xaxis_bottom: { min: 0, max: 1 } }) })
    const init = spyInit(plot)
    await plot.update({ config: cfg({ xaxis_bottom: { min: 0.2, max: 0.8 } }, { xData: 'input.y' }) })
    assert.strictEqual(init(), 1)
  })

  // ── combined / round-trip ───────────────────────────────────────────────────

  it('a byte-identical config is a no-op (no rebuild)', async () => {
    const c = cfg({ xaxis_bottom: { min: 0, max: 1 } })
    await plot.update({ data, config: c })
    const init = spyInit(plot); plot._dirty = false
    await plot.update({ config: cfg({ xaxis_bottom: { min: 0, max: 1 } }) })  // equal by value
    assert.strictEqual(init(), 0)
    assert.isTrue(plot._dirty, 'still schedules a render')
  })

  it('filter range + clamp in one update: the final uniform reflects both', async () => {
    await plot.update({ data, config: cfg({ [QK_F]: { min: 1, max: 4, clamp_min: false, clamp_max: false } }) })
    const init = spyInit(plot)
    await plot.update({ config: cfg({ [QK_F]: { min: 1, max: 3, clamp_min: false, clamp_max: true } }) })
    assert.strictEqual(init(), 0, 'no rebuild')
    // [min, max, minActive(=!clampMin), maxActive(=!clampMax)] → clamp not clobbered by range.
    assert.deepEqual(plot.axisRegistry.getFilterRangeUniform(QK_F), [1, 3, 1, 0])
  })

  it('a mixed carved-axis + layer-param delta applies in place (no rebuild)', async () => {
    await plot.update({ data, config: cfg({ xaxis_bottom: { min: 0, max: 1 } }, { pointSize: 4 }) })
    const init = spyInit(plot)
    await plot.update({ config: cfg({ xaxis_bottom: { min: 0.2, max: 0.8 } }, { pointSize: 10 }) })
    assert.strictEqual(init(), 0)
    assert.deepEqual(plot.axisRegistry.getScale('xaxis_bottom').domain(), [0.2, 0.8])
    assert.strictEqual(theLayer(plot).uniforms.u_pointSize(), 10)
  })

  it('a zoom round-trip through getConfig() does not rebuild', async () => {
    await plot.update({ data, config: cfg({ xaxis_bottom: { min: 0, max: 1 }, yaxis_left: { min: 0, max: 1 } }) })
    // Align currentConfig with getConfig()'s enriched shape so a later round-trip differs
    // only in the carved domain fields (the realistic host-keeps-state pattern).
    await plot.update({ config: plot.getConfig() })
    const init = spyInit(plot); plot._dirty = false
    plot.setAxisDomain('xaxis_bottom', [0.1, 0.9])    // a zoom writes the registry + currentConfig
    await plot.update({ config: plot.getConfig() })
    assert.strictEqual(init(), 0, 'the fed-back config is a uniform-only delta')
    assert.deepEqual(plot.axisRegistry.getScale('xaxis_bottom').domain(), [0.1, 0.9])
  })
})
