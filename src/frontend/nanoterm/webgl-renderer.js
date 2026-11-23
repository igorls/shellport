// ═══════════════════════════════════════════════════════════════════════════
// WebGLRenderer — GPU-accelerated rendering backend using WebGL2
//
// Architecture: Full-Screen Quad + Data Texture + Dynamic Glyph Atlas
// - Single draw call per frame (two triangles covering canvas)
// - Grid data uploaded as RGBA32UI texture (zero-copy from Uint32Array)
// - Text glyphs rasterized to offscreen canvas, uploaded to atlas texture
// - Block/box-drawing/braille characters rendered procedurally in shader
// ═══════════════════════════════════════════════════════════════════════════

import {
  CELL_WORDS,
  CELL_CP_SHIFT,
  CELL_FLAGS_MASK,
  COLOR_DEFAULT,
  SPACE_CP,
  ATTR,
  BOX_DRAWING_SEGMENTS,
  parseCssColorRGBA,
  buildPaletteRGBA,
  resolvePackedColor,
  resolveContrastCached,
  resolveCursorAccentRGBA,
} from './constants.js'

// ── Shader Sources ──────────────────────────────────────────────────────────

const VERTEX_SHADER = `#version 300 es
precision highp float;
out vec2 v_uv;
void main() {
    // Full-screen quad from vertex ID (no buffers needed)
    // Vertices: (-1,-1), (3,-1), (-1,3) — oversized triangle covers viewport
    float x = float((gl_VertexID & 1) << 2) - 1.0;
    float y = float((gl_VertexID & 2) << 1) - 1.0;
    v_uv = vec2((x + 1.0) * 0.5, 1.0 - (y + 1.0) * 0.5); // flip Y for top-left origin
    gl_Position = vec4(x, y, 0.0, 1.0);
}`

const FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp usampler2D;

in vec2 v_uv;
out vec4 fragColor;

// Grid data texture (RGBA32UI) — each texel = one cell
uniform usampler2D u_gridTex;
// Glyph atlas texture (RGBA)
uniform sampler2D u_atlasTex;

// Terminal dimensions
uniform ivec2 u_gridSize;       // cols, rows
uniform vec2 u_charSize;        // charWidth, charHeight in pixels
uniform vec2 u_canvasSize;      // canvas width, height in CSS pixels
uniform float u_padding;        // terminal padding
uniform float u_atlasGridSize;  // atlas slots per row (e.g., 64)
uniform vec2 u_atlasTexSize;    // atlas texture size in pixels
uniform vec2 u_atlasCellSize;   // atlas cell size in pixels (charWidth, charHeight)

// Default theme colors (RGBA packed as uint, decoded here)
uniform vec4 u_defaultFg;
uniform vec4 u_defaultBg;

// Cursor
uniform ivec2 u_cursorPos;      // col, row
uniform int u_cursorVisible;    // 0 = hidden, 1 = block, 2 = underline, 3 = bar
uniform vec4 u_cursorColor;
uniform vec4 u_cursorAccent;

// Selection
uniform ivec4 u_selection;      // startCol, startRow, endCol, endRow (-1 = no selection)
uniform vec4 u_selectionColor;

// SGR flag bits (must match ATTR constants)
const uint FLAG_BOLD         = 1u;
const uint FLAG_ITALIC       = 4u;
const uint FLAG_UNDERLINE    = 8u;
const uint FLAG_INVERSE      = 32u;
const uint FLAG_STRIKETHROUGH = 128u;
const uint FLAG_DBL_UNDERLINE = 256u;

// Box drawing segments: stored as a small data texture or decoded from grid word3
uniform usampler2D u_boxTex;    // 128x1 RGBA32UI texture with [left, right, up, down] weights

// ── Helpers ─────────────────────────────────────────────────────────────────

vec4 unpackRGBA(uint packed) {
    return vec4(
        float((packed >> 24u) & 0xFFu) / 255.0,
        float((packed >> 16u) & 0xFFu) / 255.0,
        float((packed >>  8u) & 0xFFu) / 255.0,
        float( packed         & 0xFFu) / 255.0
    );
}

vec4 resolveColor(uint color, vec4 defaultColor) {
    return color == 0u ? defaultColor : unpackRGBA(color);
}

// Perfect anti-aliased square-capped bounding box SDF
float boxAlpha(vec2 p, float minX, float maxX, float minY, float maxY) {
    float dx = max(minX - p.x, p.x - maxX);
    float dy = max(minY - p.y, p.y - maxY);
    float d = length(max(vec2(dx, dy), 0.0)) + min(max(dx, dy), 0.0);
    return smoothstep(0.5, -0.5, d);
}

// ── Main Fragment ───────────────────────────────────────────────────────────

void main() {
    // Convert UV to pixel coordinates (CSS pixels)
    vec2 pixelPos = v_uv * u_canvasSize;

    // Account for padding
    vec2 termPos = pixelPos - vec2(u_padding);

    // Which cell are we in?
    ivec2 cell = ivec2(floor(termPos / u_charSize));

    // Out-of-bounds → background
    if (cell.x < 0 || cell.y < 0 || cell.x >= u_gridSize.x || cell.y >= u_gridSize.y ||
        termPos.x < 0.0 || termPos.y < 0.0) {
        fragColor = u_defaultBg;
        return;
    }

    // Local UV within this cell [0, 1]
    // Use explicit subtraction instead of fract() to avoid float precision
    // at cell boundaries that cause micro-gap artifacts
    vec2 localUV = (termPos - vec2(cell) * u_charSize) / u_charSize;

    // Fetch cell data from grid texture
    uvec4 cellData = texelFetch(u_gridTex, cell, 0);
    uint word0 = cellData.r;  // codepoint + flags
    uint fgPacked = cellData.g;  // FG RGBA
    uint bgPacked = cellData.b;  // BG RGBA
    uint atlasIdx = cellData.a;  // atlas UV index

    uint codepoint = word0 >> 11u;
    uint flags = word0 & 0x7FFu;

    // ── Resolve colors (with inversion) ──
    vec4 bgColor, fgColor;
    if ((flags & FLAG_INVERSE) != 0u) {
        bgColor = resolveColor(fgPacked, u_defaultFg);
        fgColor = resolveColor(bgPacked, u_defaultBg);
    } else {
        bgColor = resolveColor(bgPacked, u_defaultBg);
        fgColor = resolveColor(fgPacked, u_defaultFg);
    }

    // Start with background
    vec4 color = bgColor;

    // ── Procedural block characters (U+2580–U+259F) ──
    if (codepoint >= 0x2580u && codepoint <= 0x259Fu) {
        vec4 blockColor = fgColor;

        if (codepoint == 0x2588u) {
            // Full block
            color = blockColor;
        } else if (codepoint == 0x2580u) {
            // Upper half
            if (localUV.y < 0.5) color = blockColor;
        } else if (codepoint >= 0x2581u && codepoint <= 0x2587u) {
            // Lower N/8 blocks
            float frac = float(codepoint - 0x2580u) / 8.0;
            if (localUV.y >= 1.0 - frac) color = blockColor;
        } else if (codepoint >= 0x2589u && codepoint <= 0x258Fu) {
            // Left N/8 blocks
            float frac = float(0x2590u - codepoint) / 8.0;
            if (localUV.x < frac) color = blockColor;
        } else if (codepoint == 0x2590u) {
            // Right half
            if (localUV.x >= 0.5) color = blockColor;
        } else if (codepoint >= 0x2591u && codepoint <= 0x2593u) {
            // Shade characters (stipple pattern using checkerboard)
            float density = float(codepoint - 0x2590u) * 0.25;
            // Use a hash-like pattern for stipple
            vec2 pixInCell = localUV * u_charSize;
            float pattern = fract(sin(dot(floor(pixInCell), vec2(12.9898, 78.233))) * 43758.5453);
            if (pattern < density) color = blockColor;
        } else if (codepoint == 0x2594u) {
            // Upper 1/8 block
            if (localUV.y < 0.125) color = blockColor;
        } else if (codepoint == 0x2595u) {
            // Right 1/8 block
            if (localUV.x >= 0.875) color = blockColor;
        } else if (codepoint >= 0x2596u && codepoint <= 0x259Fu) {
            // Quadrant characters
            // Bit layout: TL=8, TR=4, BL=2, BR=1
            uint qIdx = codepoint - 0x2596u;
            // Quadrant masks for 0x2596-0x259F
            uint masks[10] = uint[10](
                0x2u, 0x1u, 0x8u, 0xBu, 0x9u,
                0xEu, 0xDu, 0x4u, 0x6u, 0x7u
            );
            uint mask = masks[qIdx];
            bool inLeft = localUV.x < 0.5;
            bool inTop  = localUV.y < 0.5;
            bool hit = false;
            if (inTop  && inLeft  && (mask & 8u) != 0u) hit = true;
            if (inTop  && !inLeft && (mask & 4u) != 0u) hit = true;
            if (!inTop && inLeft  && (mask & 2u) != 0u) hit = true;
            if (!inTop && !inLeft && (mask & 1u) != 0u) hit = true;
            if (hit) color = blockColor;
        }
    }
    // ── Procedural box drawing (U+2500–U+257F) ──
    else if (codepoint >= 0x2500u && codepoint <= 0x257Fu) {
        uint idx = codepoint - 0x2500u;
        uvec4 boxData = texelFetch(u_boxTex, ivec2(int(idx), 0), 0);
        uint lw = boxData.r;
        uint rw = boxData.g;
        uint uw = boxData.b;
        uint dw = boxData.a;

        // Null entries (all weights 0) = curved/diagonal chars → fall through to atlas
        if (lw != 0u || rw != 0u || uw != 0u || dw != 0u) {
            vec2 px = localUV * u_charSize;
            // Snap to exact pixel centers for perfectly crisp 1-pixel lines
            float cx = floor(u_charSize.x * 0.5) + 0.5;
            float cy = floor(u_charSize.y * 0.5) + 0.5;

            float hw1 = 0.5;
            float hw2_x = max(1.0, floor(u_charSize.x * 0.1) + 0.5);
            float hw2_y = max(1.0, floor(u_charSize.y * 0.1) + 0.5);
            float gap_x = max(1.0, floor(u_charSize.x * 0.15));
            float gap_y = max(1.0, floor(u_charSize.y * 0.15));

            float extU_out = uw == 3u ? gap_x + hw1 : (uw == 2u ? hw2_x : (uw == 1u ? hw1 : 0.0));
            float extD_out = dw == 3u ? gap_x + hw1 : (dw == 2u ? hw2_x : (dw == 1u ? hw1 : 0.0));
            float extL_out = lw == 3u ? gap_y + hw1 : (lw == 2u ? hw2_y : (lw == 1u ? hw1 : 0.0));
            float extR_out = rw == 3u ? gap_y + hw1 : (rw == 2u ? hw2_y : (rw == 1u ? hw1 : 0.0));

            float extU_in = uw == 3u ? gap_x - hw1 : (uw == 2u ? -hw2_x : (uw == 1u ? -hw1 : 0.0));
            float extD_in = dw == 3u ? gap_x - hw1 : (dw == 2u ? -hw2_x : (dw == 1u ? -hw1 : 0.0));
            float extL_in = lw == 3u ? gap_y - hw1 : (lw == 2u ? -hw2_y : (lw == 1u ? -hw1 : 0.0));
            float extR_in = rw == 3u ? gap_y - hw1 : (rw == 2u ? -hw2_y : (rw == 1u ? -hw1 : 0.0));

            // Ensure minimum hw1 overlap where segments meet at cx/cy
            // Without this, boxAlpha returns 0.5 at box edges, creating visible dips
            float hOverlap = max(max(extU_out, extD_out), hw1);
            float vOverlap = max(max(extL_out, extR_out), hw1);

            float aOut = 0.0;
            if (lw > 0u) aOut = max(aOut, boxAlpha(px, -1.0, cx + hOverlap, cy - (lw==3u ? gap_y+hw1 : (lw==2u ? hw2_y : hw1)), cy + (lw==3u ? gap_y+hw1 : (lw==2u ? hw2_y : hw1))));
            if (rw > 0u) aOut = max(aOut, boxAlpha(px, cx - hOverlap, u_charSize.x + 1.0, cy - (rw==3u ? gap_y+hw1 : (rw==2u ? hw2_y : hw1)), cy + (rw==3u ? gap_y+hw1 : (rw==2u ? hw2_y : hw1))));
            if (uw > 0u) aOut = max(aOut, boxAlpha(px, cx - (uw==3u ? gap_x+hw1 : (uw==2u ? hw2_x : hw1)), cx + (uw==3u ? gap_x+hw1 : (uw==2u ? hw2_x : hw1)), -1.0, cy + vOverlap));
            if (dw > 0u) aOut = max(aOut, boxAlpha(px, cx - (dw==3u ? gap_x+hw1 : (dw==2u ? hw2_x : hw1)), cx + (dw==3u ? gap_x+hw1 : (dw==2u ? hw2_x : hw1)), cy - vOverlap, u_charSize.y + 1.0));

            float aIn = 0.0;
            if (lw == 3u) aIn = max(aIn, boxAlpha(px, -1.0, cx + max(extU_in, extD_in), cy - (gap_y-hw1), cy + (gap_y-hw1)));
            if (rw == 3u) aIn = max(aIn, boxAlpha(px, cx - max(extU_in, extD_in), u_charSize.x + 1.0, cy - (gap_y-hw1), cy + (gap_y-hw1)));
            if (uw == 3u) aIn = max(aIn, boxAlpha(px, cx - (gap_x-hw1), cx + (gap_x-hw1), -1.0, cy + max(extL_in, extR_in)));
            if (dw == 3u) aIn = max(aIn, boxAlpha(px, cx - (gap_x-hw1), cx + (gap_x-hw1), cy - max(extL_in, extR_in), u_charSize.y + 1.0));

            // CSG subtraction: carves perfect double-line joints
            float alpha = max(0.0, aOut - aIn);
            if (alpha > 0.0) color = mix(color, fgColor, alpha);
        }
        // Null entries: procedural rounded corners + diagonals
        else {
            float alpha = 0.0;
            float hw1 = 0.5;

            if (codepoint >= 0x256Du && codepoint <= 0x2570u) {
                vec2 px = localUV * u_charSize;
                float cx = floor(u_charSize.x * 0.5) + 0.5;
                float cy = floor(u_charSize.y * 0.5) + 0.5;
                vec2 center; float a, b;
                bool inQuadrant = false;

                // Allow stroke to bleed across boundary to prevent slicing
                float bleed = 1.5;

                if (codepoint == 0x256Du) { // ╭
                    center = vec2(u_charSize.x, u_charSize.y);
                    a = u_charSize.x - cx; b = u_charSize.y - cy;
                    inQuadrant = (px.x >= cx - bleed && px.y >= cy - bleed);
                } else if (codepoint == 0x256Eu) { // ╮
                    center = vec2(0.0, u_charSize.y);
                    a = cx; b = u_charSize.y - cy;
                    inQuadrant = (px.x <= cx + bleed && px.y >= cy - bleed);
                } else if (codepoint == 0x256Fu) { // ╯
                    center = vec2(0.0, 0.0);
                    a = cx; b = cy;
                    inQuadrant = (px.x <= cx + bleed && px.y <= cy + bleed);
                } else { // ╰
                    center = vec2(u_charSize.x, 0.0);
                    a = u_charSize.x - cx; b = cy;
                    inQuadrant = (px.x >= cx - bleed && px.y <= cy + bleed);
                }

                if (inQuadrant) {
                    vec2 d = px - center;
                    if (length(d) > 0.0001) {
                        vec2 p_scaled = d / vec2(a, b);
                        float delta = length(p_scaled) - 1.0;
                        vec2 dir = normalize(p_scaled);
                        float T = length(dir * vec2(1.0/a, 1.0/b));
                        float dist = abs(delta) / T;
                        alpha = max(alpha, smoothstep(hw1 + 0.5, hw1 - 0.5, dist));
                    }
                }
            }
            else if (codepoint >= 0x2571u && codepoint <= 0x2573u) {
                vec2 px = localUV * u_charSize;
                float A = 1.0 / u_charSize.x;
                float B = 1.0 / u_charSize.y;
                float len = sqrt(A*A + B*B);
                if (codepoint == 0x2571u || codepoint == 0x2573u) {
                    float d1 = abs(px.x * A + px.y * B - 1.0) / len;
                    alpha = max(alpha, smoothstep(hw1 + 0.5, hw1 - 0.5, d1));
                }
                if (codepoint == 0x2572u || codepoint == 0x2573u) {
                    float d2 = abs(px.x * A - px.y * B) / len;
                    alpha = max(alpha, smoothstep(hw1 + 0.5, hw1 - 0.5, d2));
                }
            }

            if (alpha > 0.0) color = mix(color, fgColor, alpha);
        }
    }
    // ── Procedural braille (U+2800–U+28FF) ──
    else if (codepoint >= 0x2800u && codepoint <= 0x28FFu) {
        uint bits = codepoint - 0x2800u;
        if (bits != 0u) {
            float dotR = 0.12; // dot radius in UV space
            // Braille grid: 2 cols × 4 rows
            // Left column at x=0.3, right at x=0.7
            // Rows at y = 0.15, 0.35, 0.55, 0.75
            // Bit mapping: b0=TL, b1=ML, b2=BL, b3=TR, b4=MR, b5=BR, b6=LL, b7=LR
            vec2 dotPositions[8] = vec2[8](
                vec2(0.3, 0.15), vec2(0.3, 0.35), vec2(0.3, 0.55),
                vec2(0.3, 0.75), // b0-b2, b6(bit6)
                vec2(0.7, 0.15), vec2(0.7, 0.35), vec2(0.7, 0.55),
                vec2(0.7, 0.75)  // b3-b5, b7(bit7)
            );
            // Remap bit indices: bits [0,1,2,6, 3,4,5,7] → positions [0,1,2,3, 4,5,6,7]
            uint bitMap[8] = uint[8](0u, 1u, 2u, 6u, 3u, 4u, 5u, 7u);
            
            for (int i = 0; i < 8; i++) {
                if ((bits & (1u << bitMap[i])) != 0u) {
                    float d = length(localUV - dotPositions[i]);
                    if (d < dotR) {
                        color = fgColor;
                        break;
                    }
                }
            }
        }
    }
    // ── Atlas text rendering ──
    else if (codepoint > 32u && atlasIdx > 0u) {
        // Decode atlas position from index
        uint atlasX = (atlasIdx - 1u) % uint(u_atlasGridSize);
        uint atlasY = (atlasIdx - 1u) / uint(u_atlasGridSize);

        // Calculate UV in atlas texture
        vec2 atlasUV = vec2(
            (float(atlasX) * u_atlasCellSize.x + localUV.x * u_atlasCellSize.x) / u_atlasTexSize.x,
            (float(atlasY) * u_atlasCellSize.y + localUV.y * u_atlasCellSize.y) / u_atlasTexSize.y
        );

        // Note: italic glyphs are already rasterized italic in the atlas
        // No shader skew needed — it caused double-application artifacts

        vec4 glyph = texture(u_atlasTex, atlasUV);
        // Alpha compositing: glyph alpha modulates fg color over bg
        color = mix(color, fgColor, glyph.a);
    }

    // ── Decorations ──
    if ((flags & FLAG_UNDERLINE) != 0u) {
        if (localUV.y > 0.88 && localUV.y < 0.94) color = fgColor;
    }
    if ((flags & FLAG_DBL_UNDERLINE) != 0u) {
        if ((localUV.y > 0.82 && localUV.y < 0.86) ||
            (localUV.y > 0.90 && localUV.y < 0.94)) color = fgColor;
    }
    if ((flags & FLAG_STRIKETHROUGH) != 0u) {
        if (localUV.y > 0.46 && localUV.y < 0.54) color = fgColor;
    }

    // ── Selection overlay ──
    if (u_selection.x >= 0) {
        int selStartCol = u_selection.x;
        int selStartRow = u_selection.y;
        int selEndCol = u_selection.z;
        int selEndRow = u_selection.w;

        bool inSelection = false;
        if (cell.y > selStartRow && cell.y < selEndRow) {
            inSelection = true;
        } else if (cell.y == selStartRow && cell.y == selEndRow) {
            inSelection = cell.x >= selStartCol && cell.x < selEndCol;
        } else if (cell.y == selStartRow) {
            inSelection = cell.x >= selStartCol;
        } else if (cell.y == selEndRow) {
            inSelection = cell.x < selEndCol;
        }

        if (inSelection) {
            color = mix(color, vec4(u_selectionColor.rgb, 1.0), u_selectionColor.a);
        }
    }

    // ── Cursor ──
    if (u_cursorVisible > 0 && cell.x == u_cursorPos.x && cell.y == u_cursorPos.y) {
        if (u_cursorVisible == 1) {
            // Block cursor
            color = u_cursorColor;
            // Re-render glyph in cursor-accent color for legibility
            if (codepoint > 32u && atlasIdx > 0u) {
                uint ax = (atlasIdx - 1u) % uint(u_atlasGridSize);
                uint ay = (atlasIdx - 1u) / uint(u_atlasGridSize);
                vec2 aUV = vec2(
                    (float(ax) * u_atlasCellSize.x + localUV.x * u_atlasCellSize.x) / u_atlasTexSize.x,
                    (float(ay) * u_atlasCellSize.y + localUV.y * u_atlasCellSize.y) / u_atlasTexSize.y
                );
                vec4 g = texture(u_atlasTex, aUV);
                color = mix(color, u_cursorAccent, g.a);
            }
        } else if (u_cursorVisible == 2) {
            // Underline cursor
            if (localUV.y > 0.85) color = u_cursorColor;
        } else if (u_cursorVisible == 3) {
            // Bar cursor
            if (localUV.x < 2.0 / u_charSize.x) color = u_cursorColor;
        }
    }

    fragColor = vec4(color.rgb, 1.0);
}`

// ── Atlas Constants ─────────────────────────────────────────────────────────

const ATLAS_SIZE = 2048 // Atlas texture size (2048×2048)

// ═══════════════════════════════════════════════════════════════════════════
// WebGLRenderer Class
// ═══════════════════════════════════════════════════════════════════════════

export class WebGLRenderer {
  constructor(container, options, colors) {
    this.options = options
    this.colors = colors
    this.charWidth = 0
    this.charHeight = 0
    this._renderCols = 0
    this._contrastCache = new Map()

    // Create canvas
    this.canvas = document.createElement('canvas')
    this.canvas.className = 'term-canvas'
    this.canvas.tabIndex = 0
    this.canvas.style.display = 'block'
    container.appendChild(this.canvas)

    this._applyThemeColors(colors)

    // Glyph availability cache (shared with CanvasRenderer approach)
    this._glyphCache = new Map()
    this._puaAvailable = false
    this._tofuData = null

    // Atlas state
    this._atlasMap = new Map() // codepoint|flags → atlasIndex (1-based)
    this._atlasNextSlot = 1 // next free slot (1-based, 0 = empty)
    this._atlasCanvas = null
    this._atlasCtx = null
    this._atlasSlotsPerRow = 0
    this._lastFontSpec = null

    // WebGL state
    this.gl = null
    this.program = null
    this.uniforms = {}
    this.gridTexture = null
    this.atlasTexture = null
    this.boxTexture = null
    this._lastGridCols = 0
    this._lastGridRows = 0

    // Init WebGL2
    this._initGL()
  }

  _applyThemeColors(colors) {
    this.colors = colors
    this.themeFgRGBA = parseCssColorRGBA(colors.foreground, 0xe0e0e0ff)
    this.themeBgRGBA = parseCssColorRGBA(colors.background, 0x0a0a0aff)
    this.cursorRGBA = parseCssColorRGBA(colors.cursor, 0xa78bfaff)
    this.selectionRGBA = parseCssColorRGBA(colors.selection, 0xa78bfa4d)
    this.paletteRGBA = buildPaletteRGBA(colors.palette)
    this.minimumContrastRatio =
      typeof colors.minimumContrastRatio === 'number'
        ? colors.minimumContrastRatio
        : (this.options.minimumContrastRatio ?? 1)
    this.cursorAccentRGBA = resolveCursorAccentRGBA(
      colors,
      this.themeFgRGBA,
      this.themeBgRGBA,
      this.cursorRGBA
    )
    this._contrastCache.clear()
    if (this.canvas && this.canvas.style) {
      this.canvas.style.backgroundColor = colors.background
    }
  }

  // ── WebGL2 Initialization ───────────────────────────────────────────────

  _initGL() {
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    })

    if (!gl) throw new Error('WebGL2 not supported')
    this.gl = gl

    // Compile shaders
    const vs = this._compileShader(gl.VERTEX_SHADER, VERTEX_SHADER)
    const fs = this._compileShader(gl.FRAGMENT_SHADER, FRAGMENT_SHADER)

    // Link program
    const prog = gl.createProgram()
    gl.attachShader(prog, vs)
    gl.attachShader(prog, fs)
    gl.linkProgram(prog)
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error('Shader link failed: ' + gl.getProgramInfoLog(prog))
    }
    this.program = prog
    gl.useProgram(prog)

    // Cache uniform locations
    const names = [
      'u_gridTex',
      'u_atlasTex',
      'u_boxTex',
      'u_gridSize',
      'u_charSize',
      'u_canvasSize',
      'u_padding',
      'u_atlasGridSize',
      'u_atlasTexSize',
      'u_atlasCellSize',
      'u_defaultFg',
      'u_defaultBg',
      'u_cursorPos',
      'u_cursorVisible',
      'u_cursorColor',
      'u_cursorAccent',
      'u_selection',
      'u_selectionColor',
    ]
    for (const n of names) {
      this.uniforms[n] = gl.getUniformLocation(prog, n)
    }

    // Create textures
    this.gridTexture = this._createTexture(gl.TEXTURE0)
    this.atlasTexture = this._createTexture(gl.TEXTURE1)
    this.boxTexture = this._createTexture(gl.TEXTURE2)

    // Bind texture units
    gl.uniform1i(this.uniforms.u_gridTex, 0)
    gl.uniform1i(this.uniforms.u_atlasTex, 1)
    gl.uniform1i(this.uniforms.u_boxTex, 2)

    // Upload box drawing segment data
    this._uploadBoxTexture()

    // Create empty VAO (Full-Screen Quad uses gl_VertexID)
    this._vao = gl.createVertexArray()
  }

  _compileShader(type, source) {
    const gl = this.gl
    const shader = gl.createShader(type)
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader)
      gl.deleteShader(shader)
      throw new Error(`Shader compile failed (${type === gl.VERTEX_SHADER ? 'VS' : 'FS'}): ${log}`)
    }
    return shader
  }

  _createTexture(unit) {
    const gl = this.gl
    const tex = gl.createTexture()
    gl.activeTexture(unit)
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return tex
  }

  _uploadBoxTexture() {
    const gl = this.gl
    // Upload BOX_DRAWING_SEGMENTS as 128×1 RGBA32UI texture
    const count = BOX_DRAWING_SEGMENTS.length
    const data = new Uint32Array(count * 4)
    for (let i = 0; i < count; i++) {
      const seg = BOX_DRAWING_SEGMENTS[i]
      if (!seg) continue // null entries (rounded corners, diagonals) → zeros
      data[i * 4 + 0] = seg[0] // left weight
      data[i * 4 + 1] = seg[1] // right weight
      data[i * 4 + 2] = seg[2] // up weight
      data[i * 4 + 3] = seg[3] // down weight
    }
    gl.activeTexture(gl.TEXTURE2)
    gl.bindTexture(gl.TEXTURE_2D, this.boxTexture)
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA32UI,
      count,
      1,
      0,
      gl.RGBA_INTEGER,
      gl.UNSIGNED_INT,
      data
    )
  }

  // ── Font Measurement (CPU-side, identical to CanvasRenderer) ─────────────

  measureChar(forceAtlasReset = false) {
    const testCanvas = document.createElement('canvas')
    const testCtx = testCanvas.getContext('2d')
    const fontSize = this.options.fontSize
    const fontSpec = `${fontSize}px ${this.options.fontFamily}`
    testCtx.font = fontSpec
    const m = testCtx.measureText('W')
    const nextCharWidth = Math.ceil(m.width)
    const lineHeight = this.options.lineHeight || 1.15
    const nextCharHeight = Math.ceil(fontSize * lineHeight)

    const fontChanged =
      forceAtlasReset ||
      this._lastFontSpec !== fontSpec ||
      this.charWidth !== nextCharWidth ||
      this.charHeight !== nextCharHeight

    this.charWidth = nextCharWidth
    this.charHeight = nextCharHeight
    this._lastFontSpec = fontSpec

    if (fontChanged) {
      // Invalidate atlas on font change. Plain resize probes with unchanged
      // metrics must not clear the atlas, or the existing framebuffer goes
      // blank until another write happens.
      this._resetAtlas()
    }

    // Probe PUA glyphs
    this._tofuData = null
    this._glyphCache.clear()
    this._puaAvailable =
      this._probeGlyph('\uE0B0') || this._probeGlyph('\uE0A0') || this._probeGlyph('\uF001')
  }

  // ── Glyph Probing (identical to CanvasRenderer) ─────────────────────────

  _probeGlyph(ch) {
    const fontSpec = `${this.options.fontSize}px ${this.options.fontFamily}`
    const size = Math.max(24, this.options.fontSize + 8)

    if (!this._tofuData) {
      const ref = document.createElement('canvas')
      ref.width = size
      ref.height = size
      const rctx = ref.getContext('2d', { willReadFrequently: true })
      rctx.font = fontSpec
      rctx.textBaseline = 'top'
      rctx.fillStyle = '#fff'
      rctx.fillText('\uFFFF', 2, 2)
      this._tofuData = rctx.getImageData(0, 0, size, size).data
    }

    const probe = document.createElement('canvas')
    probe.width = size
    probe.height = size
    const pctx = probe.getContext('2d', { willReadFrequently: true })
    pctx.font = fontSpec
    pctx.textBaseline = 'top'
    pctx.fillStyle = '#fff'
    pctx.fillText(ch, 2, 2)
    const testData = pctx.getImageData(0, 0, size, size).data

    let diff = 0
    let hasPixels = false
    for (let i = 3; i < testData.length; i += 4) {
      if (testData[i] > 0) hasPixels = true
      if (testData[i] !== this._tofuData[i]) diff++
    }

    if (diff === 0 && hasPixels) return false
    if (!hasPixels) return false
    return true
  }

  _isGlyphRenderable(cp) {
    if (cp < 0x0530) return true
    if (cp >= 0x4e00 && cp <= 0x9fff) return true
    if (cp >= 0xe000 && cp <= 0xf8ff) return this._puaAvailable
    if (cp >= 0xf0000) return this._puaAvailable
    const cached = this._glyphCache.get(cp)
    if (cached !== undefined) return cached
    const renderable = this._probeGlyph(String.fromCodePoint(cp))
    this._glyphCache.set(cp, renderable)
    return renderable
  }

  // ── Glyph Atlas ─────────────────────────────────────────────────────────

  _resetAtlas() {
    this._atlasMap.clear()
    this._atlasNextSlot = 1

    if (this.charWidth > 0 && this.charHeight > 0) {
      const dpr = window.devicePixelRatio || 1
      this._atlasDpr = dpr
      this._atlasCharW = Math.ceil(this.charWidth * dpr)
      this._atlasCharH = Math.ceil(this.charHeight * dpr)
      this._atlasSlotsPerRow = Math.floor(ATLAS_SIZE / this._atlasCharW)
    }

    // Create/recreate offscreen atlas canvas
    this._atlasCanvas = document.createElement('canvas')
    this._atlasCanvas.width = ATLAS_SIZE
    this._atlasCanvas.height = ATLAS_SIZE
    this._atlasCtx = this._atlasCanvas.getContext('2d', { willReadFrequently: true })

    // Clear atlas canvas
    this._atlasCtx.clearRect(0, 0, ATLAS_SIZE, ATLAS_SIZE)

    // Upload empty atlas texture
    if (this.gl && this.atlasTexture) {
      const gl = this.gl
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, this.atlasTexture)
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        ATLAS_SIZE,
        ATLAS_SIZE,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        null
      )
    }
  }

  /**
   * Get or create atlas slot for a codepoint with given flags (bold/italic).
   * Returns the 1-based atlas index, or 0 if the glyph can't be rendered.
   */
  _getAtlasIndex(cp, flags) {
    // Skip special characters (rendered procedurally in shader)
    if (cp >= 0x2500 && cp <= 0x259f) return 0
    if (cp >= 0x2800 && cp <= 0x28ff) return 0
    if (cp === SPACE_CP || cp === 0) return 0

    // Key includes bold/italic flags for distinct atlas entries
    const styleFlags = flags & (ATTR.BOLD | ATTR.ITALIC)
    const key = (cp << 4) | styleFlags

    const existing = this._atlasMap.get(key)
    if (existing !== undefined) return existing

    // Check if glyph is renderable
    if (!this._isGlyphRenderable(cp)) {
      this._atlasMap.set(key, 0)
      return 0
    }

    // Check atlas capacity
    const maxSlots =
      this._atlasSlotsPerRow * Math.floor(ATLAS_SIZE / (this._atlasCharH || this.charHeight))
    if (this._atlasNextSlot >= maxSlots) {
      // Atlas full — rebuild (clear and re-upload visible glyphs)
      this._rebuildAtlas()
    }

    // Assign slot
    const slot = this._atlasNextSlot++
    this._atlasMap.set(key, slot)

    // Rasterize glyph to offscreen canvas at physical pixel size (HiDPI)
    const dpr = this._atlasDpr || 1
    const cw = this._atlasCharW || this.charWidth
    const ch = this._atlasCharH || this.charHeight
    const slotX = ((slot - 1) % this._atlasSlotsPerRow) * cw
    const slotY = Math.floor((slot - 1) / this._atlasSlotsPerRow) * ch

    const ctx = this._atlasCtx
    ctx.clearRect(slotX, slotY, cw, ch)

    const fontParts = []
    if (styleFlags & ATTR.BOLD) fontParts.push('bold')
    if (styleFlags & ATTR.ITALIC) fontParts.push('italic')
    fontParts.push(`${this.options.fontSize * dpr}px`)
    fontParts.push(this.options.fontFamily)
    const fontString = fontParts.join(' ')
    ctx.font = fontString
    // Center the font box (em square, ascent+descent) inside the slot. The
    // shader maps the slot 1:1 onto the cell quad, so a 'top' raster leaves the
    // glyph top-hugging the cell. Measured at the raster size (fontSize*dpr),
    // the alphabetic baseline is placed so the ink center lands on the slot
    // center — matching CanvasRenderer and the shader's box-drawing center.
    // Fall back to 'middle' when font box metrics are unavailable.
    const mm = ctx.measureText('W')
    const fa = mm.fontBoundingBoxAscent
    const fd = mm.fontBoundingBoxDescent
    let baseMode = 'middle'
    let baseY = slotY + ch / 2
    if (Number.isFinite(fa) && Number.isFinite(fd) && fa + fd > 0) {
      baseMode = 'alphabetic'
      baseY = slotY + (ch - (fa + fd)) / 2 + fa
    }
    ctx.textBaseline = baseMode
    ctx.fillStyle = '#fff' // White glyph — shader tints with FG color via alpha
    ctx.fillText(String.fromCodePoint(cp), slotX, baseY)

    // Upload this single glyph to the GPU atlas texture
    const gl = this.gl
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTexture)
    // Extract just this glyph's pixels
    const pixels = ctx.getImageData(slotX, slotY, cw, ch)
    gl.texSubImage2D(gl.TEXTURE_2D, 0, slotX, slotY, cw, ch, gl.RGBA, gl.UNSIGNED_BYTE, pixels.data)

    return slot
  }

  _rebuildAtlas() {
    // Clear and start over — simpler than LRU
    this._atlasMap.clear()
    this._atlasNextSlot = 1
    this._atlasCtx.clearRect(0, 0, ATLAS_SIZE, ATLAS_SIZE)
  }

  // ── Resize ──────────────────────────────────────────────────────────────

  resizeCanvas(containerRect) {
    const dpr = window.devicePixelRatio || 1
    const nextW = Math.max(1, Math.round(containerRect.width * dpr))
    const nextH = Math.max(1, Math.round(containerRect.height * dpr))
    if (this.canvas.width !== nextW) this.canvas.width = nextW
    if (this.canvas.height !== nextH) this.canvas.height = nextH
    this.canvas.style.width = containerRect.width + 'px'
    this.canvas.style.height = containerRect.height + 'px'

    if (this.gl) {
      this.gl.viewport(0, 0, this.canvas.width, this.canvas.height)
      const dbg = this.themeBgRGBA
      this.gl.clearColor(
        ((dbg >>> 24) & 0xff) / 255,
        ((dbg >>> 16) & 0xff) / 255,
        ((dbg >>> 8) & 0xff) / 255,
        1.0
      )
      this.gl.clear(this.gl.COLOR_BUFFER_BIT)
    }
  }

  // ── Main Render ─────────────────────────────────────────────────────────

  render(term) {
    const gl = this.gl
    if (!gl || !term.grid) return

    const dpr = window.devicePixelRatio || 1
    const cssWidth = this.canvas.width / dpr
    const cssHeight = this.canvas.height / dpr
    const pad = this.options.padding

    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    gl.useProgram(this.program)

    // ── Build visible grid snapshot ──
    // Assemble visible rows into a contiguous Uint32Array for GPU upload
    const { gridData, visibleCols, visibleRows } = this._buildVisibleGrid(term)

    // ── Process atlas for all visible glyphs (BEFORE texture upload) ──
    // This fills gridData[i*4+3] with atlas indices
    const atlasSizeBefore = this._atlasMap.size
    this._updateAtlasForGrid(gridData, visibleCols, visibleRows)
    const atlasChanged = this._atlasMap.size !== atlasSizeBefore

    // ── Upload grid data texture (now includes atlas indices) ──
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.gridTexture)

    if (visibleCols !== this._lastGridCols || visibleRows !== this._lastGridRows) {
      // Reallocate texture
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA32UI,
        visibleCols,
        visibleRows,
        0,
        gl.RGBA_INTEGER,
        gl.UNSIGNED_INT,
        gridData
      )
      this._lastGridCols = visibleCols
      this._lastGridRows = visibleRows
    } else {
      // Update existing texture
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        visibleCols,
        visibleRows,
        gl.RGBA_INTEGER,
        gl.UNSIGNED_INT,
        gridData
      )
    }

    // ── Set uniforms ──
    gl.uniform2i(this.uniforms.u_gridSize, visibleCols, visibleRows)
    gl.uniform2f(this.uniforms.u_charSize, this.charWidth, this.charHeight)
    gl.uniform2f(this.uniforms.u_canvasSize, cssWidth, cssHeight)
    gl.uniform1f(this.uniforms.u_padding, pad)

    // Atlas info
    gl.uniform1f(this.uniforms.u_atlasGridSize, this._atlasSlotsPerRow)
    gl.uniform2f(this.uniforms.u_atlasTexSize, ATLAS_SIZE, ATLAS_SIZE)
    gl.uniform2f(
      this.uniforms.u_atlasCellSize,
      this._atlasCharW || this.charWidth,
      this._atlasCharH || this.charHeight
    )

    // Default colors
    const dfg = this.themeFgRGBA
    const dbg = this.themeBgRGBA
    gl.uniform4f(
      this.uniforms.u_defaultFg,
      ((dfg >>> 24) & 0xff) / 255,
      ((dfg >>> 16) & 0xff) / 255,
      ((dfg >>> 8) & 0xff) / 255,
      (dfg & 0xff) / 255
    )
    gl.uniform4f(
      this.uniforms.u_defaultBg,
      ((dbg >>> 24) & 0xff) / 255,
      ((dbg >>> 16) & 0xff) / 255,
      ((dbg >>> 8) & 0xff) / 255,
      (dbg & 0xff) / 255
    )

    // Cursor
    const cursorStyle = this.options.cursorStyle || 'block'
    let cursorVis = 0
    if (term.cursorVisible && term.focused) {
      if (!this.options.cursorBlink || term.cursorBlinkState) {
        if (cursorStyle === 'block') cursorVis = 1
        else if (cursorStyle === 'underline') cursorVis = 2
        else if (cursorStyle === 'bar') cursorVis = 3
      }
    }
    gl.uniform2i(this.uniforms.u_cursorPos, term.cursorX, term.cursorY)
    gl.uniform1i(this.uniforms.u_cursorVisible, cursorVis)

    const cc = this.cursorRGBA
    gl.uniform4f(
      this.uniforms.u_cursorColor,
      ((cc >>> 24) & 0xff) / 255,
      ((cc >>> 16) & 0xff) / 255,
      ((cc >>> 8) & 0xff) / 255,
      (cc & 0xff) / 255
    )

    const ca = this.cursorAccentRGBA
    gl.uniform4f(
      this.uniforms.u_cursorAccent,
      ((ca >>> 24) & 0xff) / 255,
      ((ca >>> 16) & 0xff) / 255,
      ((ca >>> 8) & 0xff) / 255,
      1.0
    )

    const sc = this.selectionRGBA
    gl.uniform4f(
      this.uniforms.u_selectionColor,
      ((sc >>> 24) & 0xff) / 255,
      ((sc >>> 16) & 0xff) / 255,
      ((sc >>> 8) & 0xff) / 255,
      (sc & 0xff) / 255
    )

    // Selection
    if (term.selection) {
      gl.uniform4i(
        this.uniforms.u_selection,
        term.selection.startCol,
        term.selection.startRow,
        term.selection.endCol,
        term.selection.endRow
      )
    } else {
      gl.uniform4i(this.uniforms.u_selection, -1, -1, -1, -1)
    }

    // ── Draw ──
    gl.bindVertexArray(this._vao)
    gl.drawArrays(gl.TRIANGLES, 0, 3)
    gl.bindVertexArray(null)

    if (atlasChanged && typeof term.triggerRender === 'function') {
      term.triggerRender()
    }
  }

  // ── Build Visible Grid ──────────────────────────────────────────────────

  _copyResolvedCell(gridData, destIdx, srcBuf, srcIdx) {
    const word0 = srcBuf[srcIdx] >>> 0
    const rawFg = srcBuf[srcIdx + 1] >>> 0
    const rawBg = srcBuf[srcIdx + 2] >>> 0
    const inverse = (word0 & ATTR.INVERSE) !== 0
    const resolvedBg = inverse
      ? resolvePackedColor(rawFg, this.themeFgRGBA, this.paletteRGBA)
      : resolvePackedColor(rawBg, this.themeBgRGBA, this.paletteRGBA)
    let resolvedFg = inverse
      ? resolvePackedColor(rawBg, this.themeBgRGBA, this.paletteRGBA)
      : resolvePackedColor(rawFg, this.themeFgRGBA, this.paletteRGBA)

    if (this.minimumContrastRatio > 1) {
      const cp = word0 >>> CELL_CP_SHIFT
      const skipContrast =
        rawFg !== COLOR_DEFAULT &&
        rawBg !== COLOR_DEFAULT &&
        (rawFg === rawBg || (cp >= 0x2580 && cp <= 0x259f))
      if (!skipContrast) {
        resolvedFg = resolveContrastCached(
          this._contrastCache,
          resolvedFg,
          resolvedBg,
          this.minimumContrastRatio
        )
      }
    }

    // Clear ATTR.INVERSE since inversion is already applied into resolvedFg/Bg.
    gridData[destIdx + 0] = (word0 & ~ATTR.INVERSE) >>> 0
    gridData[destIdx + 1] = resolvedFg
    gridData[destIdx + 2] = resolvedBg
    gridData[destIdx + 3] = srcBuf[srcIdx + 3] >>> 0
  }

  _buildVisibleGrid(term) {
    const cols = term.cols
    const rows = term.rows
    const scrollbackVisible = term.scrollbackOffset > 0 && !term.useAlternate

    // Output: cols × rows RGBA32UI (4 uints per cell, 1 texel per cell)
    // Cache the array to avoid per-frame garbage (Fix #5)
    const size = cols * rows * 4
    if (!this._gridData || this._gridData.length !== size) {
      this._gridData = new Uint32Array(size)
    }
    const gridData = this._gridData

    let destRow = 0

    if (scrollbackVisible) {
      const scrollbackStart = Math.max(0, term.scrollbackBuffer.length - term.scrollbackOffset)
      const scrollbackRows = Math.min(term.scrollbackOffset, rows)

      // Copy scrollback rows
      for (let i = 0; i < scrollbackRows; i++) {
        const idx = scrollbackStart + i
        if (idx < term.scrollbackBuffer.length) {
          const sbRow = term.scrollbackBuffer[idx]
          const sbCols = sbRow.length / CELL_WORDS
          const copyCount = Math.min(sbCols, cols)
          const destOff = destRow * cols * 4
          for (let x = 0; x < copyCount; x++) {
            this._copyResolvedCell(gridData, destOff + x * 4, sbRow, x * CELL_WORDS)
          }
        }
        destRow++
      }

      // Copy active grid rows
      const activeStart = 0
      const activeCount = rows - scrollbackRows
      for (let y = 0; y < activeCount; y++) {
        const srcOff = (activeStart + y) * cols * CELL_WORDS
        const destOff = destRow * cols * 4
        for (let x = 0; x < cols; x++) {
          this._copyResolvedCell(gridData, destOff + x * 4, term.grid, srcOff + x * CELL_WORDS)
        }
        destRow++
      }
    } else {
      // Direct copy from active grid
      for (let y = 0; y < rows; y++) {
        const srcOff = y * cols * CELL_WORDS
        const destOff = y * cols * 4
        for (let x = 0; x < cols; x++) {
          this._copyResolvedCell(gridData, destOff + x * 4, term.grid, srcOff + x * CELL_WORDS)
        }
      }
    }

    return { gridData, visibleCols: cols, visibleRows: rows }
  }

  // ── Update Atlas for Visible Grid ───────────────────────────────────────

  _updateAtlasForGrid(gridData, cols, rows) {
    const total = cols * rows
    let rebuilds = 0
    let i = 0

    while (i < total) {
      const word0 = gridData[i * 4]
      const cp = word0 >>> CELL_CP_SHIFT
      const flags = word0 & CELL_FLAGS_MASK

      if (cp <= 32 || (cp >= 0x2500 && cp <= 0x259f) || (cp >= 0x2800 && cp <= 0x28ff)) {
        i++
        continue
      }

      const expectedSlot = this._atlasNextSlot
      const atlasIdx = this._getAtlasIndex(cp, flags)

      // Atlas wiped mid-frame! Restart loop to update invalid indices
      if (this._atlasNextSlot < expectedSlot) {
        rebuilds++
        if (rebuilds > 1) {
          gridData[i * 4 + 3] = atlasIdx
          i++
          continue
        } // Failsafe
        i = 0
        continue
      }

      gridData[i * 4 + 3] = atlasIdx
      i++
    }
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────

  updateTheme(colors) {
    this._applyThemeColors(colors)
    // No atlas rebuild needed — glyphs are white, shader tints with fg/bg
  }

  destroy() {
    const gl = this.gl
    if (gl) {
      if (this.gridTexture) gl.deleteTexture(this.gridTexture)
      if (this.atlasTexture) gl.deleteTexture(this.atlasTexture)
      if (this.boxTexture) gl.deleteTexture(this.boxTexture)
      if (this.program) gl.deleteProgram(this.program)
      if (this._vao) gl.deleteVertexArray(this._vao)

      // Forcibly return the WebGL context slot to the browser
      const ext = gl.getExtension('WEBGL_lose_context')
      if (ext) ext.loseContext()
      this.gl = null
    }
    this._gridData = null
    if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas)
  }
}
