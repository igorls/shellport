/**
 * ShellPort — CanvasRenderer theme palette, contrast guard & flicker-free resize tests.
 */

import { describe, test, expect } from 'bun:test'
import { COLOR_DEFAULT, contrastRatioRGBA, hexToRGBA, packPaletteIndex } from '../vt.js'
// @ts-expect-error -- untyped browser JS module
import { CanvasRenderer } from './nanoterm/canvas-renderer.js'

function createMockCanvasEnv(dpr = 1) {
  const ops: Array<{ op: string; fillStyle?: string; args?: unknown[] }> = []
  let widthWrites = 0
  let heightWrites = 0
  let canvasWidth = 0
  let canvasHeight = 0

  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    font: '',
    textBaseline: 'alphabetic',
    setTransform(...args: unknown[]) {
      ops.push({ op: 'setTransform', args })
    },
    fillRect(...args: unknown[]) {
      ops.push({ op: 'fillRect', fillStyle: this.fillStyle, args })
    },
    measureText: () => ({ width: 8, fontBoundingBoxAscent: 11, fontBoundingBoxDescent: 3 }),
    fillText() {},
    save() {},
    restore() {},
    translate() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    getImageData: () => ({ data: new Uint8ClampedArray(64) }),
  }

  const canvas = {
    className: '',
    tabIndex: 0,
    style: {} as Record<string, string>,
    parentNode: null as unknown,
    get width() {
      return canvasWidth
    },
    set width(v: number) {
      widthWrites++
      canvasWidth = v
    },
    get height() {
      return canvasHeight
    },
    set height(v: number) {
      heightWrites++
      canvasHeight = v
    },
    getContext: () => ctx,
  }

  const container = {
    style: {} as Record<string, string>,
    children: [] as unknown[],
    appendChild(child: unknown) {
      this.children.push(child)
      ;(child as { parentNode: unknown }).parentNode = this
      return child
    },
    removeChild(child: unknown) {
      this.children = this.children.filter((c) => c !== child)
    },
  }

  const prevDoc = (globalThis as Record<string, unknown>).document
  const prevWin = (globalThis as Record<string, unknown>).window
  ;(globalThis as Record<string, unknown>).document = {
    createElement: () => canvas,
  }
  ;(globalThis as Record<string, unknown>).window = {
    devicePixelRatio: dpr,
  }

  const restore = () => {
    if (prevDoc === undefined) delete (globalThis as Record<string, unknown>).document
    else (globalThis as Record<string, unknown>).document = prevDoc
    if (prevWin === undefined) delete (globalThis as Record<string, unknown>).window
    else (globalThis as Record<string, unknown>).window = prevWin
  }

  return {
    container,
    canvas,
    ops,
    get widthWrites() {
      return widthWrites
    },
    get heightWrites() {
      return heightWrites
    },
    restore,
  }
}

describe('CanvasRenderer theme & resize invariants', () => {
  test('resizeCanvas immediately paints theme background and avoids redundant clears on fractional DPR', () => {
    const env = createMockCanvasEnv(1.25)
    try {
      const renderer = new CanvasRenderer(
        env.container as unknown as HTMLElement,
        { fontSize: 13, fontFamily: 'monospace', padding: 6, minimumContrastRatio: 4.5 },
        {
          background: '#dde2e6',
          foreground: '#161c22',
          cursor: '#8e2350',
          selection: 'rgba(142, 35, 80, 0.22)',
          minimumContrastRatio: 4.5,
        }
      )

      expect(env.canvas.style.backgroundColor).toBe('#dde2e6')
      expect(env.canvas.style.display).toBe('block')

      // First resize mutates dimensions once and immediately paints Fog background (#dde2e6), never black.
      renderer.resizeCanvas({ width: 800.5, height: 480.4 })
      expect(env.widthWrites).toBe(1)
      expect(env.heightWrites).toBe(1)
      const firstFill = env.ops.find((o) => o.op === 'fillRect')
      expect(firstFill?.fillStyle).toBe('#dde2e6')

      // Second resize with identical fractional dimensions must NOT rewrite canvas.width/height (no black clear!).
      renderer.resizeCanvas({ width: 800.5, height: 480.4 })
      expect(env.widthWrites).toBe(1)
      expect(env.heightWrites).toBe(1)
    } finally {
      env.restore()
    }
  })

  test('updateTheme live-recolors palette-indexed cells and enforces minimumContrastRatio on raw truecolor', () => {
    const env = createMockCanvasEnv(1)
    try {
      const darkPalette = [
        '#1d1f2b',
        '#f26d6d',
        '#4ade80',
        '#facc15',
        '#60a5fa',
        '#c084fc',
        '#2dd4bf',
        '#e4e4e7',
        '#8b92a1',
        '#ff8a8a',
        '#86efac',
        '#fde047',
        '#93c5fd',
        '#d8b4fe',
        '#5eead4',
        '#ffffff',
      ]
      const fogPalette = [
        '#161c22',
        '#a51d13',
        '#105f33',
        '#6c3d08',
        '#1845c2',
        '#781680',
        '#0c5d69',
        '#343c47',
        '#4b5461',
        '#971135',
        '#0c5437',
        '#77340b',
        '#1c3ca3',
        '#6423c7',
        '#095066',
        '#11161d',
      ]

      const renderer = new CanvasRenderer(
        env.container as unknown as HTMLElement,
        { fontSize: 13, fontFamily: 'monospace', padding: 6, minimumContrastRatio: 4.5 },
        {
          background: '#0a0a12',
          foreground: '#e4e4e7',
          cursor: '#7c3aed',
          selection: 'rgba(124, 58, 237, 0.3)',
          palette: darkPalette,
          minimumContrastRatio: 4.5,
        }
      )

      const brightYellowIdx = packPaletteIndex(11)
      const brightWhiteIdx = packPaletteIndex(15)

      expect(renderer._resolveFgRGBA(0, brightYellowIdx, COLOR_DEFAULT)).toBe(hexToRGBA('#fde047'))
      expect(renderer._resolveFgRGBA(0, brightWhiteIdx, COLOR_DEFAULT)).toBe(hexToRGBA('#ffffff'))

      // Switch live to Fog light theme — the SAME grid cells must resolve to Fog's readable palette!
      renderer.updateTheme({
        background: '#dde2e6',
        foreground: '#161c22',
        cursor: '#8e2350',
        selection: 'rgba(142, 35, 80, 0.22)',
        palette: fogPalette,
        minimumContrastRatio: 4.5,
      })

      expect(env.canvas.style.backgroundColor).toBe('#dde2e6')
      expect(renderer._resolveFgRGBA(0, brightYellowIdx, COLOR_DEFAULT)).toBe(hexToRGBA('#77340b'))
      expect(renderer._resolveFgRGBA(0, brightWhiteIdx, COLOR_DEFAULT)).toBe(hexToRGBA('#11161d'))

      // Raw truecolor white (#ffffff) emitted by a CLI on Fog is automatically lifted >= 4.5:1
      const liftedWhite = renderer._resolveFgRGBA(0, hexToRGBA('#ffffff'), COLOR_DEFAULT)
      expect(contrastRatioRGBA(liftedWhite, hexToRGBA('#dde2e6'))).toBeGreaterThanOrEqual(4.5)
    } finally {
      env.restore()
    }
  })
})
