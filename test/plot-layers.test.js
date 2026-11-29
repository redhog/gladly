import { assert } from '@esm-bundle/chai'
import { Plot, LayerType, registerLayerType, getMasterCanvas } from '../src/index.js'

const WIDTH = 200
const HEIGHT = 200
const MARGIN = { top: 10, right: 10, bottom: 10, left: 10 }

// Fills the whole [0,1] x [0,1] data square in red, as a curtain or an image layer does.
registerLayerType('test_fill', new LayerType({
  name: 'test_fill',
  xAxis: 'xaxis_bottom', xAxisQuantityKind: 'test_x',
  yAxis: 'yaxis_left',   yAxisQuantityKind: 'test_y',
  vert: `#version 300 es
precision mediump float;
in float x;
in float y;
void main() { gl_Position = plot_pos(vec2(x, y)); }`,
  frag: `#version 300 es
precision mediump float;
void main() { fragColor = gladly_apply_color(vec4(1.0, 0.0, 0.0, 1.0)); }`,
  schema: () => ({ type: 'object', properties: {} }),
  createLayer: () => [{
    attributes: { x: new Float32Array([0, 1, 0, 1]), y: new Float32Array([0, 0, 1, 1]) },
    uniforms: {},
    domains: { test_x: [0, 1], test_y: [0, 1] },
    primitive: 'triangle strip',
    vertexCount: 4,
  }],
}))

// Same fill but with a z axis, so adding it makes the plot 3D (a genuine 3D layer).
registerLayerType('test_fill_3d', new LayerType({
  name: 'test_fill_3d',
  xAxis: 'xaxis_bottom',     xAxisQuantityKind: 'test_x',
  yAxis: 'yaxis_left',       yAxisQuantityKind: 'test_y',
  zAxis: 'zaxis_bottom_left', zAxisQuantityKind: 'test_z',
  vert: `#version 300 es
precision mediump float;
in float x;
in float y;
in float z;
void main() { gl_Position = plot_pos_3d(vec3(x, y, z)); }`,
  frag: `#version 300 es
precision mediump float;
void main() { fragColor = gladly_apply_color(vec4(0.0, 0.0, 1.0, 1.0)); }`,
  schema: () => ({ type: 'object', properties: {} }),
  createLayer: () => [{
    attributes: {
      x: new Float32Array([0, 1, 0, 1]),
      y: new Float32Array([0, 0, 1, 1]),
      z: new Float32Array([0, 0, 0, 0]),
    },
    uniforms: {},
    domains: { test_x: [0, 1], test_y: [0, 1], test_z: [0, 1] },
    primitive: 'triangle strip',
    vertexCount: 4,
  }],
}))

// Whole-square fills in fixed colours, for occlusion/compositing tests. Each colour is its own
// layer type with the RGBA literal baked into its own `frag` — crucially NOT a shared fill type
// parameterised by a colour uniform. The draw-command cache is keyed by (vert, frag), so two
// layers with identical source would share one compiled command that bakes the FIRST layer's
// static uniforms into BOTH draws — the later fill would then silently render the earlier fill's
// colour and the occlusion test would be meaningless. Distinct frag text → distinct commands.
// gpuConfig may carry `blend` / `depthMask` — the layer type's own compositing choice.
function registerFill(name, rgba, gpu = {}) {
  registerLayerType(name, new LayerType({
    name,
    xAxis: 'xaxis_bottom', xAxisQuantityKind: 'test_x',
    yAxis: 'yaxis_left',   yAxisQuantityKind: 'test_y',
    vert: `#version 300 es
precision mediump float;
in float x;
in float y;
void main() { gl_Position = plot_pos(vec2(x, y)); }`,
    frag: `#version 300 es
precision mediump float;
// ${name}
void main() { fragColor = gladly_apply_color(vec4(${rgba.join(', ')})); }`,
    schema: () => ({ type: 'object', properties: {} }),
    createLayer: () => [{
      attributes: { x: new Float32Array([0, 1, 0, 1]), y: new Float32Array([0, 0, 1, 1]) },
      uniforms: {},
      domains: { test_x: [0, 1], test_y: [0, 1] },
      primitive: 'triangle strip',
      vertexCount: 4,
      ...gpu,
    }],
  }))
}
registerFill('test_fill_green', [0, 1, 0, 1])    // opaque green
// A translucent-overlay layer type: it decides its own src-alpha blend and leaves depth alone.
registerFill('test_fill_green_t', [0, 1, 0, 0.5], {
  blend: { func: { srcRGB: 'src alpha', dstRGB: 'one minus src alpha', srcAlpha: 1, dstAlpha: 1 } },
  depthMask: false,
})

// A horizontal line across the middle of the fill. zb has no quantity kind of its own.
function makeData() {
  return {
    input: {
      data: {
        x:  new Float32Array([0, 1]),
        y:  new Float32Array([0.5, 0.5]),
        zb: new Float32Array([0.2, 0.2]),
      },
      quantity_kinds: { x: 'test_x', y: 'test_y' },
    },
  }
}

function makeContainer() {
  const el = document.createElement('div')
  el.style.width = `${WIDTH}px`
  el.style.height = `${HEIGHT}px`
  el.style.position = 'absolute'
  el.style.left = '-9999px'
  document.body.appendChild(el)
  return el
}

// Draws the plot into the shared offscreen as MasterCanvas does and reads it back before
// the bitmap is handed on. MasterCanvas itself skips these off-screen test containers.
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

// Counts pixels inside the plot area, within `band` rows of data y = 0.5, that match `test`.
// Uses the plot's ACTUAL margins (auto-expanded to fit axis tick labels), not the requested
// MARGIN — the plot area is offset by those computed margins, not the ones passed in.
function countAtMiddle(plot, pixels, test, band = 2) {
  const m = plot.margin
  const mid = Math.round(m.bottom + plot.plotHeight / 2)
  let n = 0
  for (let row = mid - band; row <= mid + band; row++) {
    for (let col = m.left + 2; col < plot.width - m.right - 2; col++) {
      const i = (row * plot.width + col) * 4
      if (test(pixels[i], pixels[i + 1], pixels[i + 2])) n++
    }
  }
  return n
}

const isRed = (r, g, b) => r > 200 && g < 30 && b < 30
// The black line is antialiased, so over the red fill it comes out dark red, not black.
const isLine = (r, g, b) => r < 200

describe('Plot layers', () => {
  let container, plot

  beforeEach(() => {
    container = makeContainer()
    plot = new Plot(container, { margin: MARGIN })
  })

  afterEach(() => {
    plot.destroy()
    document.body.removeChild(container)
  })

  it('a 2D layer drawn after a filled layer shows on top of it', async () => {
    await plot.update({
      data: makeData(),
      config: { layers: [
        { test_fill: {} },
        { lines: { xData: 'input.x', yData: 'input.y' } },
      ] },
    })
    const pixels = await drawPixels(plot)
    assert.isAbove(countAtMiddle(plot, pixels, isRed, 20), 0, 'the fill draws')
    assert.isAbove(countAtMiddle(plot, pixels, isLine), plot.plotWidth / 2, 'the line draws over the fill')
  })

  it('flat layers get contiguous draw-order depth slices; depthBias/depthEnable are gone', async () => {
    await plot.update({
      data: makeData(),
      config: { layers: [
        { test_fill: {} },
        { lines: { xData: 'input.x', yData: 'input.y' } },
      ] },
    })
    const props = plot._layers.map((layer, i) => plot._buildLayerProps(layer, i))
    assert.lengthOf(props, 2)
    for (let i = 0; i < props.length; i++) {
      const slice = props[i].u_depthSlice
      assert.lengthOf(slice, 2, `layer ${i} slice is a 2-tuple`)
      assert.strictEqual(slice[0], i * 1e-4, `layer ${i} near offset`)
      assert.strictEqual(slice[1], (i + 1) * 1e-4, `layer ${i} far offset`)
      assert.strictEqual(props[i].depthMask, true, `layer ${i} default depthMask`)
      assert.notProperty(props[i], 'u_depthBias')
      assert.notProperty(props[i], 'depthEnable')
    }
    // Slices are contiguous and strictly increasing with draw index (later = on top).
    for (let i = 0; i + 1 < props.length; i++) {
      assert.strictEqual(props[i].u_depthSlice[1], props[i + 1].u_depthSlice[0], `slice ${i}/${i + 1} contiguous`)
      assert.isBelow(props[i].u_depthSlice[0], props[i + 1].u_depthSlice[0], `slice ${i} before ${i + 1}`)
    }
  })

  it('a genuine 3D layer gets a zero slice', async () => {
    await plot.update({
      data: makeData(),
      config: { layers: [
        { test_fill_3d: {} },
        { lines: { xData: 'input.x', yData: 'input.y' } },
      ] },
    })
    assert.isTrue(plot._is3D, 'plot is 3D')
    const props = plot._layers.map((layer, i) => plot._buildLayerProps(layer, i))
    const idx3d = plot._layers.findIndex(layer => layer.zAxis != null)
    assert.isAbove(idx3d, -1, 'the 3D layer is present')
    assert.deepEqual(props[idx3d].u_depthSlice, [0, 0])
  })

  it("a layer type's gpuConfig blend/depthMask flow to the built layer and props", async () => {
    await plot.update({
      data: makeData(),
      config: { layers: [
        { test_fill: {} },           // no blend, writes depth (defaults)
        { test_fill_green_t: {} },   // the type sets blend + depthMask:false in its gpuConfig
      ] },
    })
    assert.lengthOf(plot._layers, 2)
    assert.strictEqual(plot._layers[0].depthMask, true, 'default depthMask is true')
    assert.isNull(plot._layers[0].blend, 'default blend is null')
    assert.strictEqual(plot._layers[1].depthMask, false, "the type's depthMask:false is carried")
    assert.isObject(plot._layers[1].blend, "the type's blend config is carried")
    const props = plot._layers.map((layer, i) => plot._buildLayerProps(layer, i))
    assert.strictEqual(props[1].depthMask, false, 'built props carry depthMask: false')
    // Pick pass forces depthMask back on so the frontmost sublayer wins hit-testing.
    assert.strictEqual(plot._buildLayerProps(plot._layers[1], 1, { pickMode: 1.0 }).depthMask, true)
  })

  it('an opaque later fill occludes the earlier fill where they overlap', async () => {
    await plot.update({
      data: makeData(),
      config: { layers: [
        { test_fill: {} },          // red, drawn first (slice [0, 1e-4])
        { test_fill_green: {} },    // green, opaque, later (slice [1e-4, 2e-4] → nearer → on top)
      ] },
    })
    const pixels = await drawPixels(plot)
    const isGreen = (r, g, b) => g > 200 && r < 30 && b < 30
    assert.isAbove(countAtMiddle(plot, pixels, isGreen, 20), plot.plotWidth / 2, 'the green fill covers the red')
    assert.strictEqual(countAtMiddle(plot, pixels, isRed, 20), 0, 'no red remains visible')
  })

  it('a translucent later fill with depthMask:false blends over the earlier fill', async () => {
    await plot.update({
      data: makeData(),
      config: { layers: [
        { test_fill: {} },           // red base
        { test_fill_green_t: {} },   // the type blends src-alpha over and leaves depth alone
      ] },
    })
    const pixels = await drawPixels(plot)
    // Half green over opaque red → a mix: both channels present, neither pure.
    const isMix = (r, g, b) => r > 80 && r < 220 && g > 80 && g < 220 && b < 60
    assert.isAbove(countAtMiddle(plot, pixels, isMix, 20), plot.plotWidth / 2, 'the overlap blends to a mix colour')
    assert.strictEqual(countAtMiddle(plot, pixels, isRed, 20), 0, 'the pure red base is tinted everywhere')
  })

  it('a layer whose quantity kind clashes with its axis is skipped, the others still draw', async () => {
    const errors = []
    plot.on('error', e => errors.push(e.message))
    await plot.update({
      data: makeData(),
      config: { layers: [
        { test_fill: {} },
        { lines: { xData: 'input.x', yData: 'input.zb' } },
        { lines: { xData: 'input.x', yData: 'input.y' } },
      ] },
    })
    // The ResizeObserver may run update() again, reporting the same layer once per update.
    assert.isNotEmpty(errors)
    for (const message of errors) {
      assert.include(message, "Layer 'lines' (index 1) skipped")
      assert.include(message, "'yaxis_left' has quantity kind 'test_y'")
    }
    assert.deepEqual(plot._layers.map(l => l.configLayerIndex), [0, 2])
    assert.deepEqual(plot.axes.yaxis_left.getDomain(), [0, 1])
    const pixels = await drawPixels(plot)
    assert.isAbove(countAtMiddle(plot, pixels, isLine), plot.plotWidth / 2, 'the later line still draws')
  })
})
