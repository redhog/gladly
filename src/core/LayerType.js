import { Layer } from "./Layer.js"
import { buildColorGlsl, getRegisteredColorscales } from "../colorscales/ColorscaleRegistry.js"
import { buildFilterGlsl, buildColorFilterGlsl, buildSpatialGlsl } from "../axes/AxisRegistry.js"
import { resolveAttributeExpr } from "../compute/ComputationRegistry.js"
import { SAMPLE_COLUMN_GLSL, SAMPLE_COLUMN_ND_GLSL } from "../data/ColumnData.js"

function buildClipFragGlsl() {
  return `in vec3 v_clip_pos;
uniform float u_is3D;`
}

function buildApplyColorGlsl() {
  return `out vec4 fragColor;
uniform float u_pickingMode;
uniform float u_pickLayerIndex;
in float v_pickId;
in float v_selection;
vec4 gladly_apply_color(vec4 color) {
  if (u_pickingMode > 0.5) {
    float layerIdx = u_pickLayerIndex + 1.0;
    float dataIdx = floor(v_pickId + 0.5);
    return vec4(
      layerIdx / 255.0,
      floor(dataIdx / 65536.0) / 255.0,
      floor(mod(dataIdx, 65536.0) / 256.0) / 255.0,
      mod(dataIdx, 256.0) / 255.0
    );
  }
  return color;
}`
}

function removeAttributeDecl(src, varName) {
  return src.replace(
    new RegExp(`[ \\t]*in\\s+(?:(?:lowp|mediump|highp)\\s+)?\\w+\\s+${varName}\\s*;[ \\t]*\\n?`, 'g'),
    ''
  )
}

function removeUniformDecl(src, varName) {
  return src.replace(
    new RegExp(`[ \\t]*uniform\\s+(?:(?:lowp|mediump|highp)\\s+)?\\w+\\s+${varName}\\s*;[ \\t]*\\n?`, 'g'),
    ''
  )
}

function injectIntoMainStart(src, code) {
  return src.replace(
    /void\s+main\s*\(\s*(?:void\s*)?\)\s*\{/,
    match => `${match}\n  ${code}`
  )
}

function injectPickIdAssignment(src) {
  const lastBrace = src.lastIndexOf('}')
  if (lastBrace === -1) return src
  const captureBlock = `  float global_pick_id = a_pickId + u_tile_pick_offset;
  v_pickId = global_pick_id;
  if (u_mode > 0.5) {
    vec2 ndc = gl_Position.xy / gl_Position.w;
    float texW = u_capture_tex_size.x;
    float tx = mod(global_pick_id, texW);
    float ty = floor(global_pick_id / texW);
    gl_Position = vec4(
        (tx + 0.5) / texW * 2.0 - 1.0,
        (ty + 0.5) / u_capture_tex_size.y * 2.0 - 1.0,
        0.0, 1.0);
    gl_PointSize = 1.0;
    v_capture_data = vec4(ndc, global_pick_id, u_capture_endpoint);
  }
`
  return src.slice(0, lastBrace) + captureBlock + '}'
}

function injectInto(src, helpers) {
  const injected = helpers.filter(Boolean).join('\n')
  if (!injected) return src
  const versionRe = /^[ \t]*#version[^\n]*\n?/
  const versionMatch = src.match(versionRe)
  const version = versionMatch ? versionMatch[0] : ''
  const rest = version ? src.slice(version.length) : src
  const precisionRe = /^\s*precision\s+\S+\s+\S+\s*;\s*$/mg
  const precisions = rest.match(precisionRe) ?? []
  const body = rest.replace(precisionRe, '')
  return version + precisions.join('\n') + '\n' + injected + '\n' + body
}

// Names the generic function-injection loop (Part B) must never copy onto the
// instance, because they are internal methods whose public behaviour would break if
// an arbitrary config function shadowed them.
const RESERVED_METHODS = new Set([
  'resolveAxisConfig', 'createLayer', 'createDrawCommand', 'schema', 'pickInfo',
])

// Config keys the explicit constructor block already consumes; the generic loop
// skips these (they are handled above, not arbitrary hooks).
const HANDLED_KEYS = new Set([
  'name', 'suppressWarnings',
  'xAxis', 'xAxisQuantityKind', 'yAxis', 'yAxisQuantityKind', 'zAxis', 'zAxisQuantityKind',
  'colorAxisQuantityKinds', 'colorAxis2dQuantityKinds', 'filterAxisQuantityKinds',
  'getAxisConfig', 'vert', 'frag', 'schema', 'createLayer', 'createDrawCommand', 'pickInfo',
])

export class LayerType {
  constructor(cfg) {
    const {
      name,
      xAxis, xAxisQuantityKind,
      yAxis, yAxisQuantityKind,
      zAxis, zAxisQuantityKind,
      colorAxisQuantityKinds,
      colorAxis2dQuantityKinds,
      filterAxisQuantityKinds,
      getAxisConfig,
      vert, frag, schema, createLayer, createDrawCommand, pickInfo,
      suppressWarnings = false
    } = cfg
    this.name = name
    this.suppressWarnings = suppressWarnings
    this.xAxis = xAxis
    this.xAxisQuantityKind = xAxisQuantityKind
    this.yAxis = yAxis
    this.yAxisQuantityKind = yAxisQuantityKind
    this.zAxis = zAxis ?? null
    this.zAxisQuantityKind = zAxisQuantityKind ?? null
    this.colorAxisQuantityKinds = colorAxisQuantityKinds ?? {}
    this.colorAxis2dQuantityKinds = colorAxis2dQuantityKinds ?? {}
    this.filterAxisQuantityKinds = filterAxisQuantityKinds ?? {}
    this.vert = vert
    this.frag = frag

    if (schema) this._schema = schema
    if (createLayer) this._createLayer = createLayer
    if (getAxisConfig) this._getAxisConfig = getAxisConfig
    if (createDrawCommand) this.createDrawCommand = createDrawCommand
    if (pickInfo) this._pickInfo = pickInfo        // ← mirrors _createLayer

    // Generic function injection: any OTHER function-valued config property is
    // attached to the instance, so future overridable hooks need no subclass. The
    // named hooks above are skipped (HANDLED_KEYS); reserved internal method names are
    // never clobbered (RESERVED_METHODS).
    for (const [key, val] of Object.entries(cfg)) {
      if (HANDLED_KEYS.has(key) || RESERVED_METHODS.has(key)) continue
      if (typeof val === 'function') this[key] = val
    }
  }

  /**
   * Map a pick hit from primitive space (vertex/instance index within a tile) to
   * data space. Mirrors createLayer's calling convention: the leading
   * (regl, parameters, data, plot) are exactly what createLayer received, so a layer
   * type's pickInfo can reference the same parameters/data it built from. The
   * pick-specific `layer` (the created Layer — per-layer state stashed by the factory
   * is reachable via layer.*) and `primitive` (decoded pick coords) are appended.
   * Returns a free-form object that Plot.pick() merges into its result.
   * Default (no _pickInfo supplied): identity (1 vertex = 1 data row).
   * @param {import('regl').Regl} regl
   * @param {object} parameters          the layer's config parameters
   * @param {DataGroup} data             plot.currentData
   * @param {Plot} plot
   * @param {Layer} layer
   * @param {{ tile: number, index: number, globalId: number }} primitive
   * @returns {object}  merged into the pick result (e.g. { dataIndex })
   */
  pickInfo(regl, parameters, data, plot, layer, primitive) {
    if (this._pickInfo) return this._pickInfo.call(this, regl, parameters, data, plot, layer, primitive)
    return { dataIndex: primitive.index }
  }

  /**
   * The plain CSS color this layer draws in, reported so the axes it is drawn against
   * can take it (an axis takes the color when every layer on it reports the same one).
   * Default: null, a layer with no single color (e.g. colored through a colorscale).
   * A layer type overrides it with an `axisColor` function in its config or a method.
   * @param {object} parameters  the layer's config parameters
   * @returns {string|null}      a CSS color, or null
   */
  axisColor(parameters) {
    return null
  }

  async createDrawCommand(regl, layer, plot) {
    // --- Resolve attributes ---
    let vertSrc = this.vert
    const bufferAttrs = {}         // name → Float32Array (single-tile fixed geometry)
    const tiledBufferAttrs = {}    // name → Float32Array[] (multi-tile fixed geometry)
    const allTextures = {}         // uniformName → fn[] (always arrays; length = nTiles)
    const allDataColumns = []      // ColumnData instances for refresh()
    const mainInjections = []      // float name = expr; injected inside main()

    const ndTextures = {}          // sampler2D textures for nD columns only (also in allTextures)
    const ndColumnHelperLines = [] // shape uniform decls + typed wrapper fns
    const ndShapeUniforms = {}     // { u_col_name_shape: [x, y, z, w] }

    for (const [key, expr] of Object.entries(layer.attributes)) {
      const result = await resolveAttributeExpr(regl, expr, key, plot)
      if (result.kind === 'buffer-tiled') {
        if (result.values.length > 1) {
          tiledBufferAttrs[key] = result.values
        } else {
          bufferAttrs[key] = result.values[0]
        }
      } else {
        vertSrc = removeAttributeDecl(vertSrc, key)
        Object.assign(allTextures, result.textures)
        allDataColumns.push(result.col)

        if (result.col.ndim === 1) {
          mainInjections.push(`float ${key} = ${result.glslExpr};`)
        } else {
          // nD column: inject shape uniform + typed wrapper; skip auto-assignment
          const uName = `u_col_${key}`
          const s = result.col.shape
          ndShapeUniforms[`${uName}_shape`] = [s[0] ?? 1, s[1] ?? 1, s[2] ?? 1, s[3] ?? 1]
          Object.assign(ndTextures, result.textures)
          const ndim = result.col.ndim
          const ivecType = ndim <= 2 ? 'ivec2' : ndim === 3 ? 'ivec3' : 'ivec4'
          const idxExpand = ndim <= 2 ? `ivec4(idx, 0, 0)` : ndim === 3 ? `ivec4(idx, 0)` : `idx`
          ndColumnHelperLines.push(
            `uniform ivec4 ${uName}_shape;`,
            `float sample_${key}(${ivecType} idx) {`,
            `  return sampleColumnND(${uName}, ${uName}_shape, ${idxExpand});`,
            `}`
          )
        }
      }
    }

    // Validate consistency of tile counts across all texture columns and tiled buffer attrs.
    let nTiles = 1
    for (const [, fns] of Object.entries(allTextures)) {
      const n = fns.length
      if (nTiles === 1) nTiles = n
      else if (nTiles !== n) throw new Error(`[gladly] Layer '${this.name}': tile count mismatch in texture columns (${nTiles} vs ${n})`)
    }
    for (const [, arrs] of Object.entries(tiledBufferAttrs)) {
      const n = arrs.length
      if (nTiles === 1) nTiles = n
      else if (nTiles !== n) throw new Error(`[gladly] Layer '${this.name}': tile count mismatch between tiled buffer attributes and texture columns (${nTiles} vs ${n})`)
    }

    layer._dataColumns = allDataColumns

    if (mainInjections.length > 0) {
      vertSrc = injectIntoMainStart(vertSrc, mainInjections.join('\n  '))
    }

    // Validate buffer attributes
    if (!this.suppressWarnings) {
      for (const [key, buf] of Object.entries(bufferAttrs)) {
        if (buf instanceof Float32Array && buf.length === 0) {
          console.warn(`[gladly] Layer '${this.name}': buffer attribute '${key}' is an empty Float32Array — this layer may draw nothing`)
        }
      }
    }

    // Pick IDs
    const isInstanced = layer.instanceCount !== null
    const tiledBufferKeys = Object.keys(tiledBufferAttrs)
    const pickCount = isInstanced ? layer.instanceCount :
      (layer.vertexCount ??
        Object.values(bufferAttrs).find(v => v instanceof Float32Array)?.length ??
        (tiledBufferKeys.length > 0 ? tiledBufferAttrs[tiledBufferKeys[0]][0].length : null) ??
        0)
    if (pickCount === 0 && !this.suppressWarnings) {
      console.warn(
        `[gladly] Layer '${this.name}': ` +
        `${isInstanced ? 'instanceCount' : 'vertex count'} resolved to 0 — ` +
        `this layer will draw nothing. Check that data columns are non-empty.`
      )
    }
    const pickIds = new Float32Array(pickCount)
    for (let i = 0; i < pickCount; i++) pickIds[i] = i

    // Sampler declarations for column textures
    const samplerDecls = Object.keys(allTextures)
      .map(n => `uniform sampler2D ${n};`)
      .join('\n')

    // Build regl attributes
    const attributes = {
      ...Object.fromEntries(
        Object.entries(bufferAttrs).map(([key, buffer]) => {
          const divisor = layer.attributeDivisors[key]
          return [key, divisor !== undefined ? { buffer, divisor } : { buffer }]
        })
      ),
      // Tiled buffer attrs are emitted as Float32Array[] so Plot.js tile loop handles them.
      ...Object.fromEntries(
        Object.entries(tiledBufferAttrs).map(([key, arrays]) => [key, arrays])
      ),
      a_pickId: isInstanced ? { buffer: pickIds, divisor: 1 } : { buffer: pickIds }
    }

    // Build uniforms
    const uniforms = {
      ...ndShapeUniforms,
      xDomain:    regl.prop("xDomain"),
      yDomain:    regl.prop("yDomain"),
      zDomain:    regl.prop("zDomain"),
      xScaleType: regl.prop("xScaleType"),
      yScaleType: regl.prop("yScaleType"),
      zScaleType: regl.prop("zScaleType"),
      u_is3D:     regl.prop("u_is3D"),
      u_mvp:      regl.prop("u_mvp"),
      u_depthSlice: regl.prop("u_depthSlice"),
      u_pickingMode:    regl.prop('u_pickingMode'),
      u_pickLayerIndex: regl.prop('u_pickLayerIndex'),
      ...layer.uniforms,
      ...Object.fromEntries(Object.entries(allTextures).map(([k, fn]) => [k, fn]))
    }

    for (const [suffix, qk] of Object.entries(layer.colorAxes)) {
      const pk = qk.replace(/\./g, '_')
      uniforms[`colorscale${suffix}`]            = regl.prop(`colorscale_${pk}`)
      uniforms[`color_range${suffix}`]           = regl.prop(`color_range_${pk}`)
      uniforms[`color_scale_type${suffix}`]      = regl.prop(`color_scale_type_${pk}`)
      uniforms[`alpha_blend${suffix}`]           = regl.prop(`alpha_blend_${pk}`)
      uniforms[`color_filter_range${suffix}`]    = regl.prop(`color_filter_range_${pk}`)
    }

    for (const [suffix, qk] of Object.entries(layer.filterAxes)) {
      const pk = qk.replace(/\./g, '_')
      uniforms[`filter_range${suffix}`]      = regl.prop(`filter_range_${pk}`)
      uniforms[`filter_scale_type${suffix}`] = regl.prop(`filter_scale_type_${pk}`)
    }

    uniforms['u_mode']             = regl.prop('u_mode')
    uniforms['u_capture_tex_size'] = regl.prop('u_capture_tex_size')
    uniforms['u_capture_endpoint'] = regl.prop('u_capture_endpoint')
    uniforms['u_tile_pick_offset'] = regl.prop('u_tile_pick_offset')

    // Strip spatial uniforms from vert (re-declared in buildSpatialGlsl)
    vertSrc = removeUniformDecl(vertSrc, 'xDomain')
    vertSrc = removeUniformDecl(vertSrc, 'yDomain')
    vertSrc = removeUniformDecl(vertSrc, 'zDomain')
    vertSrc = removeUniformDecl(vertSrc, 'xScaleType')
    vertSrc = removeUniformDecl(vertSrc, 'yScaleType')
    vertSrc = removeUniformDecl(vertSrc, 'zScaleType')
    vertSrc = removeUniformDecl(vertSrc, 'u_is3D')
    vertSrc = removeUniformDecl(vertSrc, 'u_mvp')

    const spatialGlsl = buildSpatialGlsl()
    const colorGlsl = (Object.keys(layer.colorAxes).length > 0 || Object.keys(layer.colorAxes2d).length > 0) ? buildColorGlsl() : ''
    if (colorGlsl && getRegisteredColorscales().size > 0) {
      uniforms['u_colorscale_tex'] = [() => plot.colorscaleTexture]
    }
    const filterGlsl = Object.keys(layer.filterAxes).length > 0 ? buildFilterGlsl() : ''
    const pickVertDecls = `in float a_pickId;\nout float v_pickId;\nout vec4 v_capture_data;\nuniform float u_mode;\nuniform vec2 u_capture_tex_size;\nuniform float u_capture_endpoint;\nuniform float u_tile_pick_offset;`

    const hasNdColumns = ndColumnHelperLines.length > 0
    const ndColumnHelpersStr = ndColumnHelperLines.join('\n')

    // Column helpers for vert: precision + all samplers + sampleColumn + sampleColumnND + wrappers
    const columnHelpers = allDataColumns.length > 0
      ? [
          'precision highp sampler2D;',
          samplerDecls,
          SAMPLE_COLUMN_GLSL,
          hasNdColumns ? SAMPLE_COLUMN_ND_GLSL : '',
          ndColumnHelpersStr,
        ].filter(Boolean).join('\n')
      : ''

    // Column helpers for frag: only nD column samplers + sampleColumnND + wrappers
    // (1D columns stay in vert; their a_pickId is a vertex attribute)
    const ndFragHelpers = hasNdColumns
      ? [
          'precision highp sampler2D;',
          ...Object.keys(ndTextures).map(n => `uniform sampler2D ${n};`),
          SAMPLE_COLUMN_ND_GLSL,
          ndColumnHelpersStr,
        ].join('\n')
      : ''

    const fnSuffix = (s) => s.replace(/^_+/, '')

    // v_selection varying: always declared in all shaders.
    // Defaults to -1.0 (no active selection); sampled from the selection texture
    // when a selection column is bound.  gladly_apply_color reads it directly,
    // so fading applies to ALL color paths (1D, 2D, custom).
    const selCol = layer.selectionColumn ?? null
    const selectionVertDecls = [
      selCol && allDataColumns.length === 0 ? 'precision highp sampler2D;' : '',
      selCol && allDataColumns.length === 0 ? SAMPLE_COLUMN_GLSL : '',
      selCol ? 'uniform sampler2D u_sel_col;' : '',
      selCol ? 'uniform float u_sel_length;' : '',
      'out float v_selection;',
    ].filter(Boolean).join('\n')
    if (selCol) {
      // 1×1 zero texture used when a tile slot has no texture yet (e.g. before first rebuild).
      const nullSelTex = regl.texture({ width: 1, height: 1, format: 'rgba', type: 'float', data: new Float32Array(4) })
      // Proxy fn[]: length and per-tile closures read live from the current _tiles array.
      // Always length ≥ 1 so isTiledTexClosure() treats it as a tiled uniform and the tile
      // loop rebinds u_sel_col per tile.  Returns nullSelTex for out-of-range tile indices
      // so no tile is skipped while the column is being rebuilt.
      uniforms['u_sel_col'] = new Proxy([], {
        get(target, prop) {
          if (prop === 'length') return Math.max(layer.selectionColumn?._tiles?.length ?? 0, 1)
          const t = Number(prop)
          if (!isNaN(t)) return () => layer.selectionColumn?._tiles?.[t]?.texture ?? nullSelTex
          return Reflect.get(target, prop)
        }
      })
      uniforms['u_sel_length'] = () => layer.selectionColumn?._active ? 1 : 0
    }
    const selExpr = selCol
      ? `u_sel_length > 0.5 ? sampleColumn(u_sel_col, a_pickId) : -1.0`
      : `-1.0`
    vertSrc = injectIntoMainStart(vertSrc, `v_selection = ${selExpr};`)

    const colorHelperLines = []
    let fragSrc = this.frag
    for (const [suffix] of Object.entries(layer.colorAxes)) {
      const colorFnCall = `map_color_s(colorscale${suffix}, color_range${suffix}, value, color_scale_type${suffix}, alpha_blend${suffix})`
      colorHelperLines.push(
        `uniform int colorscale${suffix};`,
        `uniform vec2 color_range${suffix};`,
        `uniform float color_scale_type${suffix};`,
        `uniform float alpha_blend${suffix};`,
        `vec4 map_color_${fnSuffix(suffix)}(float value) {`,
        `  return ${colorFnCall};`,
        `}`,
        `vec4 map_color_2d_x_${fnSuffix(suffix)}(float value) {`,
        `  return map_color_s_2d(colorscale${suffix}, color_range${suffix}, value, color_scale_type${suffix}, alpha_blend${suffix},`,
        `                        colorscale${suffix}, color_range${suffix}, GLADLY_NAN, color_scale_type${suffix}, 0.0);`,
        `}`,
        `vec4 map_color_2d_y_${fnSuffix(suffix)}(float value) {`,
        `  return map_color_s_2d(colorscale${suffix}, color_range${suffix}, GLADLY_NAN, color_scale_type${suffix}, 0.0,`,
        `                        colorscale${suffix}, color_range${suffix}, value, color_scale_type${suffix}, alpha_blend${suffix});`,
        `}`
      )
      fragSrc = removeUniformDecl(fragSrc, `colorscale${suffix}`)
      fragSrc = removeUniformDecl(fragSrc, `color_range${suffix}`)
      fragSrc = removeUniformDecl(fragSrc, `color_scale_type${suffix}`)
      fragSrc = removeUniformDecl(fragSrc, `alpha_blend${suffix}`)
    }
    const colorHelpers = colorHelperLines.join('\n')

    const color2dHelperLines = []
    for (const [suffix2d, [s1, s2]] of Object.entries(layer.colorAxes2d)) {
      color2dHelperLines.push(
        `vec4 map_color_2d_${fnSuffix(suffix2d)}(vec2 values) {`,
        `  return map_color_s_2d(colorscale${s1}, color_range${s1}, values.x, color_scale_type${s1}, alpha_blend${s1},`,
        `                        colorscale${s2}, color_range${s2}, values.y, color_scale_type${s2}, alpha_blend${s2});`,
        `}`
      )
    }
    const color2dHelpers = color2dHelperLines.join('\n')

    const filterHelperLines = []
    for (const [suffix] of Object.entries(layer.filterAxes)) {
      filterHelperLines.push(
        `uniform vec4 filter_range${suffix};`,
        `bool filter_${fnSuffix(suffix)}(float value) {`,
        `  return filter_in_range(filter_range${suffix}, value);`,
        `}`
      )
      vertSrc = removeUniformDecl(vertSrc, `filter_range${suffix}`)
    }
    const filterHelpers = filterHelperLines.join('\n')

    const colorFilterGlsl = Object.keys(layer.colorAxes).length > 0 ? buildColorFilterGlsl() : ''
    const colorFilterHelperLines = []
    for (const [suffix] of Object.entries(layer.colorAxes)) {
      colorFilterHelperLines.push(
        `uniform vec4 color_filter_range${suffix};`,
        `bool color_filter_${fnSuffix(suffix)}(float value) {`,
        `  return color_filter_in_range(color_filter_range${suffix}, value);`,
        `}`
      )
    }
    const colorFilterHelpers = colorFilterHelperLines.join('\n')

    const clipFragDiscard = `if (u_is3D > 0.5 && (v_clip_pos.x < 0.0 || v_clip_pos.x > 1.0 || v_clip_pos.y < 0.0 || v_clip_pos.y > 1.0 || v_clip_pos.z < 0.0 || v_clip_pos.z > 1.0)) discard;`

    const hasColor = Object.keys(layer.colorAxes).length > 0
                  || Object.keys(layer.colorAxes2d).length > 0
    const blendCfg = layer.blend
      ?? (hasColor
           ? { func: { srcRGB: 'src alpha', dstRGB: 'one minus src alpha', srcAlpha: 0, dstAlpha: 1 } }
           : null)

    const drawConfig = {
      vert: injectPickIdAssignment(injectInto(vertSrc, [spatialGlsl, filterGlsl, filterHelpers, colorFilterGlsl, colorFilterHelpers, columnHelpers, pickVertDecls, selectionVertDecls])),
      frag: injectIntoMainStart(injectInto(fragSrc, [buildApplyColorGlsl(), buildClipFragGlsl(), colorGlsl, colorHelpers, color2dHelpers, filterGlsl, filterHelpers, ndFragHelpers]), clipFragDiscard),
      attributes,
      uniforms,
      viewport: regl.prop("viewport"),
      // Depth test always on; flat sublayers get a per-draw-order NDC-z offset slice
      // (u_depthSlice, applied in plot_pos) so later ones win the depth test and stack on top,
      // in both 2D and 3D. Genuine 3D layers get slice [0,0] and keep true depth occlusion.
      // The write mask is per-layer overridable so a translucent overlay can leave depth alone.
      depth: { enable: true, func: 'less', mask: regl.prop("depthMask") },
      primitive: layer.primitive,
      lineWidth: layer.lineWidth,
      count: regl.prop("count"),
      // blendEnable is a prop so picking can force it off: the pick pass writes integer
      // ids packed into RGBA, and src-alpha blending (alpha = low id byte) would scale
      // those bytes away, destroying the id. Defaults to true for the visible render.
      // Color layers blend by default; non-color layers don't — unless the layer supplies
      // its own `layer.blend` (full regl blend config passthrough).
      ...(blendCfg ? { blend: { ...blendCfg, enable: regl.prop("blendEnable") } } : {})
    }

    if (layer.instanceCount !== null) {
      drawConfig.instances = regl.prop("instances")
    }

    const captureFrag = `#version 300 es\nprecision highp float;\nin vec4 v_capture_data;\nout vec4 fragColor;\nvoid main() { fragColor = v_capture_data; }`
    drawConfig._captureConfig = {
      ...drawConfig,
      frag: captureFrag,
      primitive: 'points',
      depth: { enable: false },
      blend: { enable: false },
    }

    return drawConfig
  }

  schema(data) {
    if (this._schema) return this._schema(data)
    throw new Error(`LayerType '${this.name}' does not implement schema()`)
  }

  resolveAxisConfig(parameters, data) {
    const resolved = {
      xAxis: this.xAxis,
      xAxisQuantityKind: this.xAxisQuantityKind,
      yAxis: this.yAxis,
      yAxisQuantityKind: this.yAxisQuantityKind,
      zAxis: this.zAxis,
      zAxisQuantityKind: this.zAxisQuantityKind,
      colorAxisQuantityKinds: { ...this.colorAxisQuantityKinds },
      colorAxis2dQuantityKinds: { ...this.colorAxis2dQuantityKinds },
      filterAxisQuantityKinds: { ...this.filterAxisQuantityKinds },
      // The link group each spatial axis of this layer asks for (see PlotGroup's
      // autoLink); null asks for none, and the axis links by its quantity kind.
      xAxisLinkGroup: null,
      yAxisLinkGroup: null,
      zAxisLinkGroup: null,
    }

    if (this._getAxisConfig) {
      const dynamic = this._getAxisConfig.call(this, parameters, data)
      if (dynamic.xAxis !== undefined)                    resolved.xAxis = dynamic.xAxis
      if (dynamic.xAxisQuantityKind !== undefined)        resolved.xAxisQuantityKind = dynamic.xAxisQuantityKind
      if (dynamic.yAxis !== undefined)                    resolved.yAxis = dynamic.yAxis
      if (dynamic.yAxisQuantityKind !== undefined)        resolved.yAxisQuantityKind = dynamic.yAxisQuantityKind
      if (dynamic.zAxis !== undefined)                    resolved.zAxis = dynamic.zAxis
      if (dynamic.zAxisQuantityKind !== undefined)        resolved.zAxisQuantityKind = dynamic.zAxisQuantityKind
      if (dynamic.colorAxisQuantityKinds !== undefined)   resolved.colorAxisQuantityKinds = dynamic.colorAxisQuantityKinds
      if (dynamic.colorAxis2dQuantityKinds !== undefined) resolved.colorAxis2dQuantityKinds = dynamic.colorAxis2dQuantityKinds
      if (dynamic.filterAxisQuantityKinds !== undefined)  resolved.filterAxisQuantityKinds = dynamic.filterAxisQuantityKinds
      if (dynamic.xAxisLinkGroup !== undefined)           resolved.xAxisLinkGroup = dynamic.xAxisLinkGroup
      if (dynamic.yAxisLinkGroup !== undefined)           resolved.yAxisLinkGroup = dynamic.yAxisLinkGroup
      if (dynamic.zAxisLinkGroup !== undefined)           resolved.zAxisLinkGroup = dynamic.zAxisLinkGroup
    }

    return resolved
  }

  async createLayer(regl, parameters, data, plot) {
    if (!this._createLayer) {
      throw new Error(`LayerType '${this.name}' does not implement createLayer()`)
    }
    const gpuConfigs = await this._createLayer.call(this, regl, parameters, data, plot)
    const axisConfig = this.resolveAxisConfig(parameters, data)

    return gpuConfigs.map(gpuConfig => new Layer({
      type: this,
      attributes: gpuConfig.attributes ?? {},
      uniforms: gpuConfig.uniforms ?? {},
      domains: gpuConfig.domains ?? {},
      lineWidth: gpuConfig.lineWidth ?? 1,
      primitive: gpuConfig.primitive ?? "points",
      vertexCount: gpuConfig.vertexCount ?? null,
      instanceCount: gpuConfig.instanceCount ?? null,
      attributeDivisors: gpuConfig.attributeDivisors ?? {},
      blend: gpuConfig.blend ?? null,
      depthMask: gpuConfig.depthMask ?? true,
      selection: gpuConfig.selection,
      xAxis: axisConfig.xAxis,
      yAxis: axisConfig.yAxis,
      zAxis: axisConfig.zAxis,
      xAxisQuantityKind: axisConfig.xAxisQuantityKind,
      yAxisQuantityKind: axisConfig.yAxisQuantityKind,
      zAxisQuantityKind: axisConfig.zAxisQuantityKind,
      colorAxes: axisConfig.colorAxisQuantityKinds,
      colorAxes2d: axisConfig.colorAxis2dQuantityKinds,
      filterAxes: axisConfig.filterAxisQuantityKinds,
    }))
  }
}
