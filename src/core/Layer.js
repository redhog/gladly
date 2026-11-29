export class Layer {
  constructor({ type, attributes, uniforms, domains = {}, lineWidth = 1, primitive = "points", xAxis = "xaxis_bottom", yAxis = "yaxis_left", zAxis = null, xAxisQuantityKind, yAxisQuantityKind, zAxisQuantityKind, colorAxes = {}, colorAxes2d = {}, filterAxes = {}, vertexCount = null, instanceCount = null, attributeDivisors = {}, blend = null, depthMask = true, selection = undefined }) {
    // Validate that all attributes are non-null/undefined
    // (Float32Array, regl textures, numbers, and expression objects are all valid)
    for (const [key, value] of Object.entries(attributes)) {
      if (value == null) {
        throw new Error(`Attribute '${key}' must not be null or undefined`)
      }
    }

    // Validate colorAxes: must be a dict mapping GLSL name suffix to quantity kind string
    for (const quantityKind of Object.values(colorAxes)) {
      if (typeof quantityKind !== 'string') {
        throw new Error(`Color axis quantity kind must be a string, got ${typeof quantityKind}`)
      }
    }

    // Validate filterAxes: must be a dict mapping GLSL name suffix to quantity kind string
    for (const quantityKind of Object.values(filterAxes)) {
      if (typeof quantityKind !== 'string') {
        throw new Error(`Filter axis quantity kind must be a string, got ${typeof quantityKind}`)
      }
    }

    if (!type?.suppressWarnings) {
      if (vertexCount !== null && vertexCount === 0) {
        console.warn(`[gladly] Layer '${type?.name ?? 'unknown'}': vertexCount is 0 — this layer will draw nothing`)
      }
      if (instanceCount !== null && instanceCount === 0) {
        console.warn(`[gladly] Layer '${type?.name ?? 'unknown'}': instanceCount is 0 — this layer will draw nothing`)
      }
    }

    this.type = type
    this.attributes = attributes
    this.uniforms = uniforms
    this.domains = domains
    this.lineWidth = lineWidth
    this.primitive = primitive
    this.xAxis = xAxis
    this.yAxis = yAxis
    this.zAxis = zAxis
    this.xAxisQuantityKind = xAxisQuantityKind
    this.yAxisQuantityKind = yAxisQuantityKind
    this.zAxisQuantityKind = zAxisQuantityKind
    // colorAxes: Record<suffix, qk> — maps GLSL name suffix to quantity kind for each color axis
    // e.g. { '': 'temperature_K' } or { '': 'temp_K', '2': 'pressure_Pa' }
    this.colorAxes = colorAxes
    // colorAxes2d: Record<suffix2d, [suffix1, suffix2]> — maps a 2D function name suffix to a pair
    // of colorAxes suffixes; generates map_color_2d_SUFFIX(vec2) GLSL wrapper
    this.colorAxes2d = colorAxes2d
    // filterAxes: Record<suffix, qk> — maps GLSL name suffix to quantity kind for each filter axis
    this.filterAxes = filterAxes
    this.vertexCount = vertexCount
    this.instanceCount = instanceCount
    this.attributeDivisors = attributeDivisors
    this.blend = blend
    this.depthMask = depthMask
    // Optional per-sublayer selection override: a selection name to join, or 'none' to opt out.
    // When undefined, the sublayer inherits the config layer's parameters.selection (see Plot.js).
    this.selection = selection
  }
}
