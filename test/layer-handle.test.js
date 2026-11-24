import { assert } from '@esm-bundle/chai'
import { Plot, LayerType, registerLayerType, getMasterCanvas } from '../src/index.js'

const WIDTH = 200
const HEIGHT = 200
const MARGIN = { top: 10, right: 10, bottom: 10, left: 10 }

// A single point at the centre of the [0,1]² data square, sized by the u_pointSize
// closure uniform (convention: u_pointSize ⇄ pointSize). `opacity` is a flagged uniform
// parameter backed by its own closure; `title` is a schema property with NO backing
// uniform, so it is never a uniform parameter (the gate must reject set('title', …)).
registerLayerType('sized_point', new LayerType({
  name: 'sized_point',
  xAxis: 'xaxis_bottom', xAxisQuantityKind: 'test_x',
  yAxis: 'yaxis_left',   yAxisQuantityKind: 'test_y',
  vert: `#version 300 es
precision mediump float;
in float x;
in float y;
uniform float u_pointSize;
void main() { gl_Position = plot_pos(vec2(x, y)); gl_PointSize = u_pointSize; }`,
  frag: `#version 300 es
precision mediump float;
uniform float u_opacity;
void main() { fragColor = gladly_apply_color(vec4(0.0, 0.0, 0.0, u_opacity)); }`,
  schema: () => ({
    type: 'object',
    properties: {
      pointSize: { type: 'integer', default: 4, minimum: 1 },
      opacity:   { type: 'number', default: 1, 'x-uniform': true },
      title:     { type: 'string', default: '' },
    },
    required: ['pointSize'],
  }),
  createLayer: (regl, parameters) => [{
    attributes: { x: new Float32Array([0.5]), y: new Float32Array([0.5]) },
    uniforms: {
      u_pointSize: () => parameters.pointSize ?? 4,
      u_opacity:   () => parameters.opacity ?? 1,
    },
    domains: { test_x: [0, 1], test_y: [0, 1] },
    primitive: 'points',
    vertexCount: 1,
  }],
}))

// One config entry expanding to two gpu sublayers, both reading the SAME parameters
// object through their own u_pointSize closure — proves a single set() fans out.
registerLayerType('double_point', new LayerType({
  name: 'double_point',
  xAxis: 'xaxis_bottom', xAxisQuantityKind: 'test_x',
  yAxis: 'yaxis_left',   yAxisQuantityKind: 'test_y',
  vert: `#version 300 es
precision mediump float;
in float x;
in float y;
uniform float u_pointSize;
void main() { gl_Position = plot_pos(vec2(x, y)); gl_PointSize = u_pointSize; }`,
  frag: `#version 300 es
precision mediump float;
void main() { fragColor = gladly_apply_color(vec4(0.0, 0.0, 0.0, 1.0)); }`,
  schema: () => ({
    type: 'object',
    properties: { pointSize: { type: 'integer', default: 4, minimum: 1 } },
    required: ['pointSize'],
  }),
  createLayer: (regl, parameters) => ([0.3, 0.7].map(yv => ({
    attributes: { x: new Float32Array([yv]), y: new Float32Array([yv]) },
    uniforms: { u_pointSize: () => parameters.pointSize ?? 4 },
    domains: { test_x: [0, 1], test_y: [0, 1] },
    primitive: 'points',
    vertexCount: 1,
  }))),
}))

function makeContainer() {
  const el = document.createElement('div')
  el.style.width = `${WIDTH}px`
  el.style.height = `${HEIGHT}px`
  el.style.position = 'absolute'
  el.style.left = '-9999px'
  document.body.appendChild(el)
  return el
}

async function drawPixels(plot) {
  await plot._prepareRender()
  plot._updateDimensions(plot._canvas.getBoundingClientRect())
  const offscreen = getMasterCanvas()._offscreen
  offscreen.width = plot.width
  offscreen.height = plot.height
  plot.regl.poll()
  plot._drawSync()
  const gl = plot.regl._gl
  const pixels = new Uint8Array(plot.width * plot.height * 4)
  gl.readPixels(0, 0, plot.width, plot.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels)
  return pixels
}

// Wait out any ResizeObserver-triggered forceUpdate still rebuilding gpu layers, so a
// test that inspects plot._layers / calls set() right after an awaited update() does not
// race the harness's initial rAF rebuild (which transiently empties _layers).
async function settle(plot) {
  const want = plot.currentConfig?.layers?.length ?? 0
  for (let i = 0; i < 10 && plot._layers.length !== want; i++) {
    await new Promise(r => requestAnimationFrame(r))
  }
}

// Count dark (drawn) pixels over the white background.
function countDark(plot, pixels) {
  let n = 0
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i] < 200 && pixels[i + 1] < 200 && pixels[i + 2] < 200) n++
  }
  return n
}

const spec = (extra = {}) => ({ layers: [{ sized_point: { pointSize: 4, ...extra } }] })

describe('LayerHandle (plot.layers)', () => {
  let container, plot

  beforeEach(() => {
    container = makeContainer()
    plot = new Plot(container, { margin: MARGIN })
  })

  afterEach(() => {
    plot.destroy()
    document.body.removeChild(container)
  })

  it('reads the current config value, and a prior set', async () => {
    await plot.update({ data: {}, config: spec() })
    await settle(plot)
    assert.strictEqual(plot.layers[0].get('pointSize'), 4)
    plot.layers[0].set('pointSize', 9)
    assert.strictEqual(plot.layers[0].get('pointSize'), 9)
  })

  it('set() skips _initialize, schedules a render, and does not rebuild gpu layers', async () => {
    await plot.update({ data: {}, config: spec() })
    await settle(plot)
    const layersBefore = plot._layers
    let initCalls = 0
    const orig = plot._initialize.bind(plot)
    plot._initialize = async (...a) => { initCalls++; return orig(...a) }
    plot._dirty = false

    plot.layers[0].set('pointSize', 12)

    assert.strictEqual(initCalls, 0, '_initialize not called')
    assert.strictEqual(plot._layers, layersBefore, 'same gpu layer array — no rebuild')
    assert.isTrue(plot._dirty, 'a render was scheduled')
    assert.strictEqual(plot._layers[0].uniforms.u_pointSize(), 12, 'closure reads the new value live')
  })

  it('closure liveness: the next frame renders the new point size', async () => {
    await plot.update({ data: {}, config: spec({ pointSize: 4 }) })
    await settle(plot)
    const small = countDark(plot, await drawPixels(plot))
    await settle(plot)
    plot.layers[0].set('pointSize', 20)
    const large = countDark(plot, await drawPixels(plot))
    assert.isAbove(large, small, 'a larger pointSize covers more pixels after an in-place set')
  })

  it('gate: a non-uniform parameter throws; convention + flagged params succeed', async () => {
    await plot.update({ data: {}, config: spec() })
    await settle(plot)
    assert.throws(() => plot.layers[0].set('title', 'x'), /not a uniform parameter/)
    assert.doesNotThrow(() => plot.layers[0].set('pointSize', 6))   // convention
    assert.doesNotThrow(() => plot.layers[0].set('opacity', 0.5))   // flag + closure
  })

  it('sublayer fan-out: one set updates every sublayer', async () => {
    await plot.update({ data: {}, config: { layers: [{ double_point: { pointSize: 4 } }] } })
    await settle(plot)
    const subs = plot._layers.filter(l => l.configLayerIndex === 0)
    assert.lengthOf(subs, 2)
    plot.layers[0].set('pointSize', 15)
    for (const s of subs) assert.strictEqual(s.uniforms.u_pointSize(), 15)
  })

  it('uniformParameterNames: convention + flag; uniformSchema filters and prunes required', async () => {
    await plot.update({ data: {}, config: spec() })
    await settle(plot)
    const names = plot.layers[0].uniformParameterNames()
    assert.includeMembers(names, ['pointSize', 'opacity'])
    assert.notInclude(names, 'title')

    const us = plot.layers[0].uniformSchema()
    assert.hasAllKeys(us.properties, ['pointSize', 'opacity'])
    assert.deepEqual(us.required, ['pointSize'], 'required pruned to uniform params')
  })

  it('events: per-name, all, plot-level, and unsubscribe', async () => {
    await plot.update({ data: {}, config: spec() })
    await settle(plot)
    const handle = plot.layers[0]
    const all = [], one = [], plotLevel = []
    handle.subscribe(e => all.push(e))
    handle.subscribe('pointSize', e => one.push(e))
    plot.on('layerparam', e => plotLevel.push(e))

    handle.set('pointSize', 7)
    handle.set('opacity', 0.2)

    assert.lengthOf(all, 2, 'ALL fires on every param')
    assert.deepEqual(one, [{ param: 'pointSize', value: 7 }], 'per-name fires only for its param')
    assert.deepEqual(plotLevel[0], { type: 'layerparam', layer: 0, param: 'pointSize', value: 7 })

    const cb = e => all.push(e)
    handle.subscribe(cb)
    handle.unsubscribe(cb)
    handle.set('pointSize', 8)
    assert.lengthOf(all, 3, 'unsubscribed cb does not fire (only the surviving ALL)')
  })

  it('collection protocol: length, iteration, out-of-range, symbol key', async () => {
    await plot.update({ data: {}, config: { layers: [
      { sized_point: { pointSize: 4 } },
      { sized_point: { pointSize: 4 } },
    ] } })
    assert.strictEqual(plot.layers.length, 2)
    const handles = [...plot.layers]
    assert.lengthOf(handles, 2)
    assert.strictEqual(handles[0], plot.layers[0])
    assert.isUndefined(plot.layers[2], 'out-of-range index')
    assert.isUndefined(plot.layers[Symbol('x')], 'non-iterator symbol key')

    await plot.update({ config: { layers: [{ sized_point: { pointSize: 4 } }] } })
    assert.strictEqual(plot.layers.length, 1, 'length tracks config across update()')
  })

  it('handle stability: same instance across update(); subscription survives rebuild', async () => {
    await plot.update({ data: {}, config: spec() })
    await settle(plot)
    const handle = plot.layers[0]
    const seen = []
    handle.subscribe(e => seen.push(e))

    // Change a NON-uniform parameter (title) so the update() is a genuine rebuild — a
    // uniform-only change (e.g. pointSize) now fast-paths and fires 'layerparam' itself
    // (see partial-update-domain-fast-path), which would add a spurious `seen` entry.
    await plot.update({ config: spec({ title: 'x' }) })
    await settle(plot)
    assert.strictEqual(plot.layers[0], handle, 'same handle instance after update()')

    plot.layers[0].set('pointSize', 11)
    assert.lengthOf(seen, 1, 'subscription survived the rebuild')
  })

  it('config stays in sync: set shows in getConfig(); a later update() preserves it', async () => {
    await plot.update({ data: {}, config: spec() })
    await settle(plot)
    plot.layers[0].set('pointSize', 13)
    assert.strictEqual(plot.getConfig().layers[0].sized_point.pointSize, 13)

    await plot.forceUpdate()
    assert.strictEqual(plot.layers[0].get('pointSize'), 13, 'rebuild preserved the in-place value')
  })
})
