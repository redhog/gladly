// Parsed colors by their CSS string; layers and axes parse their colors every frame.
const _parsed = new Map()
// A 1x1 canvas the browser paints a color into, so every CSS color syntax parses.
let _ctx = null

// Any CSS color ('#3380cc', '#f80c', 'red', 'rgb(255 128 0 / 50%)', ...) → [r, g, b, a],
// each 0..1. Throws on a string that is not a CSS color.
export function parseCssColor(color) {
  const cached = _parsed.get(color)
  if (cached) return cached
  if (typeof color !== 'string' || !CSS.supports('color', color)) {
    throw new Error(`Invalid CSS color: ${color}`)
  }
  _ctx ??= new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })
  // Paint one pixel in the color and read it back: the browser does the parsing.
  _ctx.clearRect(0, 0, 1, 1)
  _ctx.fillStyle = color
  _ctx.fillRect(0, 0, 1, 1)
  const [r, g, b, a] = _ctx.getImageData(0, 0, 1, 1).data
  const rgba = [r / 255, g / 255, b / 255, a / 255]
  _parsed.set(color, rgba)
  return rgba
}

// True when two CSS colors are the same color, whatever their syntax ('red' and '#ff0000').
export function sameCssColor(a, b) {
  const ca = parseCssColor(a), cb = parseCssColor(b)
  return ca.every((v, i) => v === cb[i])
}
