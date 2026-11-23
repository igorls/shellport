// ═══════════════════════════════════════════════════════════════════════════
// NanoTermV2 Constants — Shared by all renderers
// ═══════════════════════════════════════════════════════════════════════════

export {
  MAX_SEQUENCE_SIZE,
  XTERM_256_PALETTE,
  CELL_WORDS,
  CELL_CP_SHIFT,
  CELL_FLAGS_MASK,
  COLOR_DEFAULT,
  COLOR_INDEX_TAG,
  SPACE_CP,
  hexToRGBA,
  rgbPack,
  packPaletteIndex,
  isPaletteIndex,
  unpackPaletteIndex,
  parseCssColorRGBA,
  buildPaletteRGBA,
  resolvePackedColor,
  relativeLuminanceRGBA,
  contrastRatioRGBA,
  ensureContrastRGBA,
  XTERM_256_RGBA,
  ATTR,
  DEC_SPECIAL_GRAPHICS,
} from '../../vt.js'

import { parseCssColorRGBA, contrastRatioRGBA, ensureContrastRGBA } from '../../vt.js'

/**
 * Resolve `fgRGBA` against `bgRGBA` with `minRatio`, using a zero-allocation
 * 48-bit integer key (`24-bit RGB fg + 24-bit RGB bg < Number.MAX_SAFE_INTEGER`).
 */
export function resolveContrastCached(cache, fgRGBA, bgRGBA, minRatio) {
  if (!(minRatio > 1)) return fgRGBA >>> 0
  const fgU = fgRGBA >>> 0
  const bgU = bgRGBA >>> 0
  const key = (fgU >>> 8) * 16777216 + (bgU >>> 8)
  let hit = cache.get(key)
  if (hit === undefined) {
    hit = ensureContrastRGBA(fgU, bgU, minRatio)
    if (cache.size > 4096) cache.clear()
    cache.set(key, hit)
  }
  return hit
}

/**
 * Choose a high-contrast glyph color for text sitting underneath a solid block
 * cursor: honors explicit `colors.cursorAccent`, otherwise picks whichever of
 * `themeBgRGBA` / `themeFgRGBA` has stronger contrast on `cursorRGBA` and
 * guarantees at least `max(4.5, minRatio)`.
 */
export function resolveCursorAccentRGBA(colors, themeFgRGBA, themeBgRGBA, cursorRGBA) {
  if (colors.cursorAccent) {
    return parseCssColorRGBA(colors.cursorAccent, themeBgRGBA)
  }
  const bgC = contrastRatioRGBA(themeBgRGBA, cursorRGBA)
  const fgC = contrastRatioRGBA(themeFgRGBA, cursorRGBA)
  const picked = bgC >= fgC ? themeBgRGBA : themeFgRGBA
  const minRatio = colors.minimumContrastRatio > 1 ? colors.minimumContrastRatio : 4.5
  return ensureContrastRGBA(picked, cursorRGBA, minRatio)
}

// CSS color string cache (terminals use <50 distinct colors)
export const _cssCache = new Map()
export function rgbaToCSS(rgba) {
  let css = _cssCache.get(rgba)
  if (css !== undefined) return css
  const r = (rgba >>> 24) & 0xff
  const g = (rgba >>> 16) & 0xff
  const b = (rgba >>> 8) & 0xff
  css = '#' + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)
  _cssCache.set(rgba, css)
  return css
}

// Box Drawing segment table: index = codePoint - 0x2500
// Each entry: [left, right, up, down] where 0=none, 1=light, 2=heavy, 3=double
// null entries fall back to font glyph rendering
export const BOX_DRAWING_SEGMENTS = [
  [1, 1, 0, 0],
  [2, 2, 0, 0],
  [0, 0, 1, 1],
  [0, 0, 2, 2], // 2500-2503 ─━│┃
  [1, 1, 0, 0],
  [2, 2, 0, 0],
  [0, 0, 1, 1],
  [0, 0, 2, 2], // 2504-2507 ┄┅┆┇
  [1, 1, 0, 0],
  [2, 2, 0, 0],
  [0, 0, 1, 1],
  [0, 0, 2, 2], // 2508-250B ┈┉┊┋
  [0, 1, 0, 1],
  [0, 2, 0, 1],
  [0, 1, 0, 2],
  [0, 2, 0, 2], // 250C-250F ┌┍┎┏
  [1, 0, 0, 1],
  [2, 0, 0, 1],
  [1, 0, 0, 2],
  [2, 0, 0, 2], // 2510-2513 ┐┑┒┓
  [0, 1, 1, 0],
  [0, 2, 1, 0],
  [0, 1, 2, 0],
  [0, 2, 2, 0], // 2514-2517 └┕┖┗
  [1, 0, 1, 0],
  [2, 0, 1, 0],
  [1, 0, 2, 0],
  [2, 0, 2, 0], // 2518-251B ┘┙┚┛
  [0, 1, 1, 1],
  [0, 2, 1, 1],
  [0, 1, 2, 1],
  [0, 1, 1, 2], // 251C-251F ├┝┞┟
  [0, 1, 2, 2],
  [0, 2, 2, 1],
  [0, 2, 1, 2],
  [0, 2, 2, 2], // 2520-2523 ┠┡┢┣
  [1, 0, 1, 1],
  [2, 0, 1, 1],
  [1, 0, 2, 1],
  [1, 0, 1, 2], // 2524-2527 ┤┥┦┧
  [1, 0, 2, 2],
  [2, 0, 2, 1],
  [2, 0, 1, 2],
  [2, 0, 2, 2], // 2528-252B ┨┩┪┫
  [1, 1, 0, 1],
  [2, 1, 0, 1],
  [1, 2, 0, 1],
  [2, 2, 0, 1], // 252C-252F ┬┭┮┯
  [1, 1, 0, 2],
  [2, 1, 0, 2],
  [1, 2, 0, 2],
  [2, 2, 0, 2], // 2530-2533 ┰┱┲┳
  [1, 1, 1, 0],
  [2, 1, 1, 0],
  [1, 2, 1, 0],
  [2, 2, 1, 0], // 2534-2537 ┴┵┶┷
  [1, 1, 2, 0],
  [2, 1, 2, 0],
  [1, 2, 2, 0],
  [2, 2, 2, 0], // 2538-253B ┸┹┺┻
  [1, 1, 1, 1],
  [2, 1, 1, 1],
  [1, 2, 1, 1],
  [2, 2, 1, 1], // 253C-253F ┼┽┾┿
  [1, 1, 2, 1],
  [1, 1, 1, 2],
  [1, 1, 2, 2],
  [2, 1, 2, 1], // 2540-2543 ╀╁╂╃
  [1, 2, 2, 1],
  [2, 1, 1, 2],
  [1, 2, 1, 2],
  [2, 2, 2, 1], // 2544-2547 ╄╅╆╇
  [2, 2, 1, 2],
  [2, 1, 2, 2],
  [1, 2, 2, 2],
  [2, 2, 2, 2], // 2548-254B ╈╉╊╋
  [1, 1, 0, 0],
  [2, 2, 0, 0],
  [0, 0, 1, 1],
  [0, 0, 2, 2], // 254C-254F ╌╍╎╏
  [3, 3, 0, 0],
  [0, 0, 3, 3], // 2550-2551 ═║
  [0, 3, 0, 1],
  [0, 1, 0, 3],
  [0, 3, 0, 3], // 2552-2554 ╒╓╔
  [3, 0, 0, 1],
  [1, 0, 0, 3],
  [3, 0, 0, 3], // 2555-2557 ╕╖╗
  [0, 3, 1, 0],
  [0, 1, 3, 0],
  [0, 3, 3, 0], // 2558-255A ╘╙╚
  [3, 0, 1, 0],
  [1, 0, 3, 0],
  [3, 0, 3, 0], // 255B-255D ╛╜╝
  [0, 3, 1, 1],
  [0, 1, 3, 3],
  [0, 3, 3, 3], // 255E-2560 ╞╟╠
  [3, 0, 1, 1],
  [1, 0, 3, 3],
  [3, 0, 3, 3], // 2561-2563 ╡╢╣
  [3, 3, 0, 1],
  [1, 1, 0, 3],
  [3, 3, 0, 3], // 2564-2566 ╤╥╦
  [3, 3, 1, 0],
  [1, 1, 3, 0],
  [3, 3, 3, 0], // 2567-2569 ╧╨╩
  [3, 3, 1, 1],
  [1, 1, 3, 3],
  [3, 3, 3, 3], // 256A-256C ╪╫╬
  null,
  null,
  null,
  null, // 256D-2570 ╭╮╯╰ (font-rendered curves)
  null,
  null,
  null, // 2571-2573 ╱╲╳ (diagonals)
  [1, 0, 0, 0],
  [0, 0, 1, 0],
  [0, 1, 0, 0],
  [0, 0, 0, 1], // 2574-2577 ╴╵╶╷
  [2, 0, 0, 0],
  [0, 0, 2, 0],
  [0, 2, 0, 0],
  [0, 0, 0, 2], // 2578-257B ╸╹╺╻
  [1, 2, 0, 0],
  [0, 0, 1, 2],
  [2, 1, 0, 0],
  [0, 0, 2, 1], // 257C-257F ╼╽╾╿
]
