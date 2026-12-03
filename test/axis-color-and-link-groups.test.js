import { assert } from '@esm-bundle/chai'
import { Plot, PlotGroup, LayerType, registerLayerType, registerAxisQuantityKind } from '../src/index.js'
import { TICK_BAND_PX } from '../src/axes/Axis.js'

// ── Quantity kinds ───────────────────────────────────────────────────────────
const QK_X = 'acl_distance_m'
const QK_Y = 'acl_signal_v'
const QK_V = 'acl_value'
registerAxisQuantityKind(QK_X, { label: 'Distance (m)', scale: 'linear' })
registerAxisQuantityKind(QK_Y, { label: 'Signal (V)',   scale: 'linear' })
registerAxisQuantityKind(QK_V, { label: 'Value',        scale: 'linear' })

// A minimal layer type that asks for a y link group (parameter `group`) and reports a
// plain color (parameter `color`), both through config hooks: getAxisConfig and axisColor.
registerLayerType('acl_grouped', new LayerType({
  name: 'acl_grouped',
  xAxis: 'xaxis_bottom', xAxisQuantityKind: QK_X,
  yAxis: 'yaxis_left',   yAxisQuantityKind: QK_Y,
  getAxisConfig: (parameters) => ({ yAxisLinkGroup: parameters.group }),
  axisColor: (parameters) => parameters.color ?? null,
  vert: `#version 300 es
precision mediump float;
in float x;
in float y;
void main() { gl_Position = plot_pos(vec2(x, y)); gl_PointSize = 4.0; }`,
  frag: `#version 300 es
precision mediump float;
void main() { fragColor = gladly_apply_color(vec4(0.0, 0.0, 0.0, 1.0)); }`,
  schema: () => ({
    type: 'object',
    properties: { group: { type: 'string' }, color: { type: 'string' } },
  }),
  createLayer: () => [{
    attributes: { x: new Float32Array([0.5]), y: new Float32Array([0.5]) },
    domains: { [QK_X]: [0, 1], [QK_Y]: [0, 1] },
    primitive: 'points',
    vertexCount: 1,
  }],
}))

const WIDTH = 200, HEIGHT = 200

// On-screen: the MasterCanvas draws only plots in the viewport, and the color and
// lock assertions read what the last render drew.
function makeVisibleContainer() {
  const el = document.createElement('div')
  el.style.cssText = `width:${WIDTH}px;height:${HEIGHT}px;position:absolute;left:0;top:0`
  document.body.appendChild(el)
  return el
}

// Off-screen: link and pan tests need no render.
function makeContainer() {
  const el = document.createElement('div')
  el.style.cssText = `width:${WIDTH}px;height:${HEIGHT}px;position:absolute;left:-9999px;top:0`
  document.body.appendChild(el)
  return el
}

// A plot whose ResizeObserver is off, so no resize-triggered update() races the test.
function newPlot(container) {
  const p = new Plot(container)
  p.resizeObserver?.disconnect()
  return p
}

function makeData(n = 64) {
  const x = new Float32Array(n), y = new Float32Array(n), v = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    x[i] = i / (n - 1)
    y[i] = 0.5 + 0.4 * Math.sin(i / 4)
    v[i] = i
  }
  return {
    input: {
      x: { data: x, quantity_kind: QK_X },
      y: { data: y, quantity_kind: QK_Y },
      v: { data: v, quantity_kind: QK_V },
    },
  }
}

// A points layer of the test data on the default axes, with extra parameters.
const points = (extra = {}) => ({ points: { xData: 'input.x', yData: 'input.y', ...extra } })

// Resolve after the next completed render pass (axis cues are recorded during render).
function afterRender(plot) {
  return new Promise(resolve => {
    const cb = () => { plot._renderCallbacks.delete(cb); resolve() }
    plot._renderCallbacks.add(cb)
    plot.scheduleRender()
  })
}

// The RGBA pixels of the next render, read from the shared offscreen inside the render
// callback, before the frame is handed to the display canvas. Rows run bottom-up.
function pixelsAfterRender(plot) {
  return new Promise(resolve => {
    const cb = () => {
      plot._renderCallbacks.delete(cb)
      const gl = plot.regl._gl
      const buf = new Uint8Array(plot.width * plot.height * 4)
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.readPixels(0, 0, plot.width, plot.height, gl.RGBA, gl.UNSIGNED_BYTE, buf)
      resolve(buf)
    }
    plot._renderCallbacks.add(cb)
    plot.scheduleRender()
  })
}

// The pixels of columns [x0, x1) over the full height, as [r, g, b] in 0..255.
function columnPixels(plot, buf, x0, x1) {
  const out = []
  for (let row = 0; row < plot.height; row++) {
    for (let x = x0; x < x1; x++) {
      const i = (row * plot.width + x) * 4
      out.push([buf[i], buf[i + 1], buf[i + 2]])
    }
  }
  return out
}

function dragFromTo(plot, x0, y0, x1, y1, modifiers = {}) {
  const rect = plot._canvas.getBoundingClientRect()
  const at = (x, y) => ({ clientX: rect.left + x, clientY: rect.top + y, button: 0, bubbles: true, ...modifiers })
  plot._canvas.dispatchEvent(new MouseEvent('mousedown', { ...at(x0, y0), cancelable: true }))
  window.dispatchEvent(new MouseEvent('mousemove', at(x1, y1)))
  window.dispatchEvent(new MouseEvent('mouseup', at(x1, y1)))
}

const BLACK = [0, 0, 0, 1]
const RED   = [1, 0, 0, 1]
const BLUE  = [0, 0, 1, 1]

// ──────────────────────────────────────────────────────────────────────────────
// Axis colors
// ──────────────────────────────────────────────────────────────────────────────
describe('Axis colors', () => {
  let container, plot
  beforeEach(() => { container = makeVisibleContainer(); plot = newPlot(container) })
  afterEach(() => { plot.destroy(); document.body.removeChild(container) })

  it('an axis takes an explicit axes.<slot>.color', async () => {
    await plot.update({ data: makeData(), config: { layers: [points()], axes: { yaxis_left: { color: 'red' } } } })
    await afterRender(plot)
    assert.equal(plot.getAxisColor('yaxis_left'), 'red')
    assert.deepEqual(plot._getAxis('yaxis_left')._lastLineColor, RED)
    assert.deepEqual(plot._getAxis('xaxis_bottom')._lastLineColor, BLACK, 'other axes stay black')
  })

  it('an axis takes the color its layer reports, on both of the layer\'s axes', async () => {
    await plot.update({ data: makeData(), config: { layers: [points({ color: '#0000ff' })] } })
    await afterRender(plot)
    assert.deepEqual(plot._getAxis('yaxis_left')._lastLineColor, BLUE)
    assert.deepEqual(plot._getAxis('xaxis_bottom')._lastLineColor, BLUE)
  })

  it('an explicit color wins over the layer\'s', async () => {
    await plot.update({ data: makeData(), config: { layers: [points({ color: 'blue' })], axes: { yaxis_left: { color: 'red' } } } })
    assert.equal(plot.getAxisColor('yaxis_left'), 'red')
    assert.equal(plot.getAxisColor('xaxis_bottom'), 'blue')
  })

  it('layers of one color in different syntaxes give the axis that color', async () => {
    await plot.update({ data: makeData(), config: { layers: [points({ color: 'blue' }), points({ color: '#0000ff' })] } })
    await afterRender(plot)
    assert.deepEqual(plot._getAxis('yaxis_left')._lastLineColor, BLUE)
  })

  it('an axis with two colors on it stays black', async () => {
    await plot.update({ data: makeData(), config: { layers: [points({ color: 'red' }), points({ color: 'blue' })] } })
    await afterRender(plot)
    assert.isNull(plot.getAxisColor('yaxis_left'))
    assert.deepEqual(plot._getAxis('yaxis_left')._lastLineColor, BLACK)
  })

  it('a layer with a plain color beside one without leaves the shared axis black', async () => {
    await plot.update({
      data: makeData(),
      config: { layers: [points({ color: 'red' }), points({ yAxis: 'yaxis_right' })] },
    })
    assert.equal(plot.getAxisColor('yaxis_left'), 'red', 'its own y axis takes the color')
    assert.isNull(plot.getAxisColor('yaxis_right'), 'the other layer reports none')
    assert.isNull(plot.getAxisColor('xaxis_bottom'), 'the x axis they share stays black')
  })

  it('a layer colored through a colorscale reports no color, even with color set', async () => {
    await plot.update({ data: makeData(), config: { layers: [points({ vData: 'input.v', color: 'red' })] } })
    await afterRender(plot)
    assert.isNull(plot.getAxisColor('yaxis_left'))
    assert.deepEqual(plot._getAxis('yaxis_left')._lastLineColor, BLACK)
  })

  it('a lines layer reports its color too', async () => {
    await plot.update({ data: makeData(), config: { layers: [{ lines: { xData: 'input.x', yData: 'input.y', color: 'red' } }] } })
    assert.equal(plot.getAxisColor('yaxis_left'), 'red')
  })

  it('a layer type reports its color through an axisColor config hook', async () => {
    await plot.update({ data: makeData(), config: { layers: [{ acl_grouped: { color: 'blue' } }] } })
    assert.equal(plot.getAxisColor('yaxis_left'), 'blue')
  })

  it('a color changed in place on the layer recolors the axis without a rebuild', async () => {
    await plot.update({ data: makeData(), config: { layers: [points({ color: 'red' })] } })
    const layersBefore = plot._layers
    plot.layers[0].set('color', '#0000ff')
    await afterRender(plot)
    assert.strictEqual(plot._layers, layersBefore, 'no rebuild')
    assert.deepEqual(plot._getAxis('yaxis_left')._lastLineColor, BLUE)
  })

  it('points draw in their plain color', async () => {
    await plot.update({ data: makeData(), config: { layers: [points({ color: 'red' })] } })
    const buf = await pixelsAfterRender(plot)
    // Inside the plot area every non-white pixel is red, blended into the white at the
    // points' antialiased edges: (255, 255 - c, 255 - c), never gray or black.
    const inside = columnPixels(plot, buf, plot.margin.left + 2, plot.width - plot.margin.right - 2)
      .filter(([r, g, b]) => r < 250 || g < 250 || b < 250)
    assert.isAbove(inside.length, 0, 'the points drew')
    assert.isTrue(inside.some(([r, g, b]) => r === 255 && g === 0 && b === 0), 'solid red inside the points')
    for (const [r, g, b] of inside) { assert.equal(r, 255); assert.closeTo(g, b, 2) }
  })

  it('tick labels and title are tinted in the axis color', async () => {
    await plot.update({ data: makeData(), config: { layers: [points()], axes: { yaxis_left: { color: 'red' } } } })
    const buf = await pixelsAfterRender(plot)
    // The left margin outside the tick band holds only the y axis's labels and title.
    // Red glyphs blend into the white background as (255, 255 - c, 255 - c).
    const glyphs = columnPixels(plot, buf, 0, plot.margin.left - TICK_BAND_PX - 1)
      .filter(([r, g, b]) => g < 200)
    assert.isAbove(glyphs.length, 0, 'labels drew')
    for (const [r, g, b] of glyphs) {
      assert.isAbove(r, 240, 'red channel stays full: tinted, not black')
      assert.closeTo(g, b, 2)
    }
  })

  it('black axes still draw black labels', async () => {
    await plot.update({ data: makeData(), config: { layers: [points()] } })
    const buf = await pixelsAfterRender(plot)
    const glyphs = columnPixels(plot, buf, 0, plot.margin.left - TICK_BAND_PX - 1)
      .filter(([r, g, b]) => g < 100)
    assert.isAbove(glyphs.length, 0, 'labels drew')
    for (const [r] of glyphs) assert.isBelow(r, 100)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// The lock cue: the axis keeps its color; the lock glyph shows
// ──────────────────────────────────────────────────────────────────────────────
describe('Lock cue on a colored axis', () => {
  let container, plot
  beforeEach(() => { container = makeVisibleContainer(); plot = newPlot(container) })
  afterEach(() => { plot.destroy(); document.body.removeChild(container) })

  it('a locked axis keeps its color and shows the glyph beside its title', async () => {
    await plot.update({ data: makeData(), config: { layers: [points({ color: 'red' })], axes: { yaxis_left: { locked: true } } } })
    await afterRender(plot)
    const axis = plot._getAxis('yaxis_left')
    assert.deepEqual(axis._lastLineColor, RED)
    assert.isTrue(axis._lastDrewTitle)
    assert.isTrue(axis._lastDrewLockGlyph)
    assert.isFalse(axis._lastLockGlyphAtEnd)
  })

  it('with the title hidden the glyph is drawn at the far end, in the axis color', async () => {
    await plot.update({
      data: makeData(),
      config: { layers: [points({ color: 'red' })], axes: { yaxis_left: { locked: true, titleVisible: false } } },
    })
    await afterRender(plot)
    const axis = plot._getAxis('yaxis_left')
    assert.deepEqual(axis._lastLineColor, RED)
    assert.isFalse(axis._lastDrewTitle)
    assert.isTrue(axis._lastDrewLockGlyph)
    assert.isTrue(axis._lastLockGlyphAtEnd)
    assert.isTrue(axis._lastDrewLabels, 'the other tick labels still draw')
  })

  it('a title with no text also puts the glyph at the far end', async () => {
    await plot.update({ data: makeData(), config: { layers: [points()], axes: { yaxis_left: { locked: true, label: '' } } } })
    await afterRender(plot)
    assert.isTrue(plot._getAxis('yaxis_left')._lastLockGlyphAtEnd)
  })

  it('tick labels under the far-end glyph are skipped (a reserved box)', () => {
    const axis = plot._getAxis('yaxis_left')
    const atlas = { getEntry: () => ({ pw: 20, ph: 20 }) }
    const ticks = [0, 1]
    const screen = [[10, 100], [10, 10]]
    assert.deepEqual(axis._visibleTickIndices(ticks, screen, atlas), [0, 1])
    assert.deepEqual(axis._visibleTickIndices(ticks, screen, atlas, [[0, 0, 20, 20]]), [0])
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// Link groups
// ──────────────────────────────────────────────────────────────────────────────
describe('Link groups', () => {
  const names = ['a', 'b', 'c']
  let containers, plots, group

  beforeEach(() => {
    containers = names.map(() => makeContainer())
    plots = Object.fromEntries(names.map((n, i) => [n, newPlot(containers[i])]))
    group = new PlotGroup(plots, { autoLink: true })
  })
  afterEach(() => {
    group.destroy()
    for (const p of Object.values(plots)) p.destroy()
    for (const c of containers) document.body.removeChild(c)
  })

  // Give each plot its config; data is shared and only needs to exist.
  const update = (configs) => group.update({ data: { input: { x: new Float32Array([0, 1]) } }, plots: configs })
  // One acl_grouped layer per group given (undefined: a layer with no group); none
  // given means one layer with no group.
  const grouped = (...groups) => ({
    layers: (groups.length ? groups : [undefined]).map(g => ({ acl_grouped: g === undefined ? {} : { group: g } })),
  })
  const y = (name) => plots[name].axes.yaxis_left
  const x = (name) => plots[name].axes.xaxis_bottom

  it('two plots of one quantity kind in different link groups do not follow each other', async () => {
    await update({ a: grouped('g1'), b: grouped('g2'), c: grouped('g1') })
    assert.equal(plots.a.getAxisLinkGroup('yaxis_left'), 'g1')
    y('a').setDomain([0.2, 0.4])
    assert.deepEqual(y('c').getDomain(), [0.2, 0.4], 'same group follows')
    assert.deepEqual(y('b').getDomain(), [0, 1], 'other group does not')
    x('a').setDomain([0.1, 0.9])
    assert.deepEqual(x('b').getDomain(), [0.1, 0.9], 'axes with no group still link by quantity kind')
  })

  it('an axis with link: false follows nothing', async () => {
    await update({
      a: { ...grouped(), axes: { yaxis_left: { link: false } } },
      b: grouped(),
      c: grouped(),
    })
    assert.isNull(plots.a.getAxisLinkGroup('yaxis_left'))
    y('a').setDomain([0.2, 0.4])
    assert.deepEqual(y('b').getDomain(), [0, 1])
    y('b').setDomain([0.3, 0.6])
    assert.deepEqual(y('c').getDomain(), [0.3, 0.6], 'the others still link')
    assert.deepEqual(y('a').getDomain(), [0.2, 0.4])
    x('a').setDomain([0.1, 0.9])
    assert.deepEqual(x('b').getDomain(), [0.1, 0.9], 'its other axes still link')
  })

  it('a link string overrides the group the layers ask for', async () => {
    await update({
      a: { ...grouped('g1'), axes: { yaxis_left: { link: 'mine' } } },
      b: { ...grouped(), axes: { yaxis_left: { link: 'mine' } } },
      c: grouped('g1'),
    })
    y('a').setDomain([0.2, 0.4])
    assert.deepEqual(y('b').getDomain(), [0.2, 0.4])
    assert.deepEqual(y('c').getDomain(), [0, 1])
  })

  it('an axis whose layers disagree falls back to its quantity kind', async () => {
    await update({ a: grouped('g1', 'g2'), b: grouped(), c: grouped('g1') })
    assert.equal(plots.a.getAxisLinkGroup('yaxis_left'), QK_Y)
    y('a').setDomain([0.2, 0.4])
    assert.deepEqual(y('b').getDomain(), [0.2, 0.4], 'links with the plain quantity kind')
    assert.deepEqual(y('c').getDomain(), [0, 1], 'not with either group')
  })

  it('a layer without a group beside one with a group also falls back', async () => {
    await update({ a: grouped('g1', undefined), b: grouped(), c: grouped('g1') })
    assert.equal(plots.a.getAxisLinkGroup('yaxis_left'), QK_Y)
  })

  it('changing the link of an axis relinks it on update', async () => {
    await update({ a: grouped(), b: grouped(), c: grouped('g1') })
    await update({ a: { ...grouped(), axes: { yaxis_left: { link: false } } } })
    y('b').setDomain([0.3, 0.6])
    assert.deepEqual(y('a').getDomain(), [0, 1])
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// Alt+drag is left to the app
// ──────────────────────────────────────────────────────────────────────────────
describe('Alt+drag', () => {
  let container, plot
  beforeEach(() => { container = makeContainer(); plot = newPlot(container) })
  afterEach(() => { plot.destroy(); document.body.removeChild(container) })

  it('a left drag with Alt held does not pan; without it, it does', async () => {
    await plot.update({ data: makeData(), config: { layers: [points()], axes: { xaxis_bottom: { min: 0, max: 1 } } } })
    const cx = plot.margin.left + plot.plotWidth / 2, cy = plot.margin.top + plot.plotHeight / 2
    dragFromTo(plot, cx, cy, cx + 30, cy, { altKey: true })
    assert.deepEqual(plot.axes.xaxis_bottom.getDomain(), [0, 1], 'Alt+drag left the axis alone')
    dragFromTo(plot, cx, cy, cx + 30, cy)
    assert.notDeepEqual(plot.axes.xaxis_bottom.getDomain(), [0, 1], 'a plain drag pans')
  })
})
