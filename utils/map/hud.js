import { createWidget, widget, prop, align, text_style, event } from '@zos/ui'
import { back } from '@zos/router'
import { showToast } from '@zos/interaction'
import { notify as sendWatchNotify, cancel as cancelWatchNotify } from '@zos/notification'
import { formatDistance, formatEta } from '../geo'
import {
  SCREEN_W,
  SCREEN_H,
  ZOOM_SCALES,
  DRAG_IDLE_COMMIT_MS,
  HALF_TURN_TRIGGER_M,
  HALF_TURN_HIDE_M,
  HALF_TURN_MAP_SHIFT_Y,
  STYLE_LABELS,
  VOICE_LABELS,
  THEME,
  formatArrivalClock,
  speedGaugeColor
} from './constants'

const BEZEL_ARC_START = 228
const BEZEL_ARC_END = 312
const BEZEL_ARC_SPAN = BEZEL_ARC_END - BEZEL_ARC_START
const SPEED_ARC_START = 135
const SPEED_ARC_SPAN = 270

export function buildMapWidgets(ctx) {
  // 0. Deep AMOLED obsidian backdrop
  createWidget(widget.FILL_RECT, {
    x: 0,
    y: 0,
    w: SCREEN_W,
    h: SCREEN_H,
    color: THEME.bg
  })

  // 1. Vector Radar Canvas Layer (ONLY visible when VEC mode or OFFLINE vector fallback is active)
  ctx.state.widgets.canvas = createWidget(widget.CANVAS, {
    x: 0,
    y: 0,
    w: SCREEN_W,
    h: SCREEN_H
  })
  ctx.state.widgets.canvas.setProperty(prop.VISIBLE, false)

  // 2. Real Map Image Layer (256x256 PNG hardware-upscaled to 480x480 via auto_scale)
  ctx.state.widgets.mapImg = createWidget(widget.IMG, {
    x: 0,
    y: 0,
    w: SCREEN_W,
    h: SCREEN_H,
    auto_scale: true,
    auto_scale_obj_fit: true,
    src: ''
  })
  ctx.state.widgets.mapImg.setProperty(prop.VISIBLE, false)

  // 2a. Top rim cap for Half-Screen Turn Card (sits behind bezelArc so the rim arc stays visible and NEVER blocks touch)
  ctx.state.widgets.halfTopRim = createWidget(widget.FILL_RECT, {
    x: 0,
    y: 0,
    w: SCREEN_W,
    h: 22,
    color: THEME.surface
  })
  ctx.state.widgets.halfTopRim.setProperty(prop.VISIBLE, false)

  // 2b. Perimeter Top-Bezel Turn-Approach Arc (strictly BELOW touchLayer & all buttons so its 468x468 box never swallows touches)
  createWidget(widget.ARC, {
    x: 6,
    y: 6,
    w: 468,
    h: 468,
    start_angle: BEZEL_ARC_START,
    end_angle: BEZEL_ARC_END,
    line_width: 5,
    color: THEME.borderSubtle
  })
  ctx.state.widgets.bezelArcFill = createWidget(widget.ARC, {
    x: 6,
    y: 6,
    w: 468,
    h: 468,
    start_angle: BEZEL_ARC_START,
    end_angle: BEZEL_ARC_START + 8,
    line_width: 5,
    color: THEME.cyan
  })

  // 3. Full-screen transparent drag layer (sits below all HUD controls)
  const touchLayer = createWidget(widget.IMG, {
    x: 0,
    y: 0,
    w: SCREEN_W,
    h: SCREEN_H,
    src: ''
  })
  touchLayer.addEventListener(event.CLICK_DOWN, (info) => {
    if (!info || typeof info.x !== 'number') return
    if (ctx.panTimer) {
      clearTimeout(ctx.panTimer)
      ctx.panTimer = null
    }
    ctx.clearDragIdleTimer()
    ctx.state.dragActive = true
    ctx.state.dragStartX = info.x
    ctx.state.dragStartY = info.y
    ctx.state.dragLastX = info.x
    ctx.state.dragLastY = info.y
    ctx.state.dragBaseOffX = ctx.state.mapImgOffX || 0
    ctx.state.dragBaseOffY = ctx.state.mapImgOffY || 0
    ctx.state.lastDragRenderTs = 0
    // Keep left-bezel swipe-right-to-exit working; block it when dragging inside the map
    ctx.state.suppressSwipeBack = info.x >= 28
  })
  touchLayer.addEventListener(event.MOVE, (info) => {
    if (!ctx.state.dragActive || !info || typeof info.x !== 'number') return
    ctx.state.dragLastX = info.x
    ctx.state.dragLastY = info.y
    ctx.clearDragIdleTimer()
    ctx.dragIdleTimer = setTimeout(() => {
      ctx.dragIdleTimer = null
      if (ctx.destroyed || !ctx.state.dragActive) return
      ctx.finishMapDrag(ctx.state.dragLastX, ctx.state.dragLastY, true)
    }, DRAG_IDLE_COMMIT_MS)
    const now = Date.now()
    if (now - ctx.state.lastDragRenderTs < 32) return
    ctx.state.lastDragRenderTs = now
    if (!ctx.isVectorLayerActive() && ctx.state.hasRealMapImg) {
      const nx = Math.max(
        -220,
        Math.min(220, Math.round(ctx.state.dragBaseOffX + (info.x - ctx.state.dragStartX)))
      )
      const ny = Math.max(
        -220,
        Math.min(220, Math.round(ctx.state.dragBaseOffY + (info.y - ctx.state.dragStartY)))
      )
      if (Math.abs(nx - ctx.state.mapImgOffX) >= 2 || Math.abs(ny - ctx.state.mapImgOffY) >= 2) {
        ctx.setMapImgOffset(nx, ny)
      }
    }
  })
  touchLayer.addEventListener(event.CLICK_UP, (info) => {
    if (!ctx.state.dragActive) return
    const endX = info && typeof info.x === 'number' ? info.x : ctx.state.dragLastX
    const endY = info && typeof info.y === 'number' ? info.y : ctx.state.dragLastY
    ctx.finishMapDrag(endX, endY, false)
  })
  if (event.MOVE_OUT !== undefined) {
    touchLayer.addEventListener(event.MOVE_OUT, (info) => {
      if (!ctx.state.dragActive) return
      const endX = info && typeof info.x === 'number' ? info.x : ctx.state.dragLastX
      const endY = info && typeof info.y === 'number' ? info.y : ctx.state.dragLastY
      ctx.finishMapDrag(endX, endY, false)
    })
  }

  // 4. Top Cockpit Turn Capsule (bezel-safe concentric stadium pill: max corner R = 236.2px < 240px)
  ctx.state.widgets.topHudBg = createWidget(widget.FILL_RECT, {
    x: 100,
    y: 32,
    w: 280,
    h: 76,
    radius: 38,
    color: THEME.surface,
    alpha: 246
  })
  ctx.state.widgets.topHudStroke = createWidget(widget.STROKE_RECT, {
    x: 100,
    y: 32,
    w: 280,
    h: 76,
    radius: 38,
    line_width: 2,
    color: THEME.border
  })
  ctx.state.widgets.turnArrowBg = createWidget(widget.FILL_RECT, {
    x: 108,
    y: 40,
    w: 60,
    h: 60,
    radius: 30,
    color: THEME.cyanDeep
  })
  ctx.state.widgets.turnArrow = createWidget(widget.TEXT, {
    x: 108,
    y: 40,
    w: 60,
    h: 60,
    color: THEME.cyan,
    text_size: 38,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: '↑'
  })
  ctx.state.widgets.turnDist = createWidget(widget.TEXT, {
    x: 176,
    y: 37,
    w: 178,
    h: 38,
    color: THEME.textPrimary,
    text_size: 30,
    align_h: align.LEFT,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: ctx.state.gpsFix ? 'Routing...' : 'Locating'
  })
  ctx.state.widgets.turnRoad = createWidget(widget.TEXT, {
    x: 176,
    y: 74,
    w: 178,
    h: 26,
    color: THEME.textSecondary,
    text_size: 18,
    align_h: align.LEFT,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: ctx.state.dest.name || 'Destination'
  })
  const topExpandHint = createWidget(widget.TEXT, {
    x: 354,
    y: 53,
    w: 20,
    h: 34,
    color: THEME.textMuted,
    text_size: 16,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: '▾'
  })
  const topHit = createWidget(widget.IMG, {
    x: 100,
    y: 32,
    w: 280,
    h: 76,
    src: ''
  })
  topHit.addEventListener(event.CLICK_UP, () => {
    if (ctx.state.wrongWayAlert) {
      ctx.state.wrongWayMutedUntil = Date.now() + 12000
      ctx.setWrongWayAlert(false)
      return
    }
    ctx.toggleHudLayout()
  })

  ctx.state.widgets.topHudGroup = [
    ctx.state.widgets.topHudBg,
    ctx.state.widgets.topHudStroke,
    ctx.state.widgets.turnArrowBg,
    ctx.state.widgets.turnArrow,
    ctx.state.widgets.turnDist,
    ctx.state.widgets.turnRoad,
    topExpandHint,
    topHit
  ]

  // 6. Left Edge Rail: Slim Zoom Rocker + 270-deg Circular Speedometer Gauge Pod
  const zoomBg = createWidget(widget.FILL_RECT, {
    x: 16,
    y: 146,
    w: 48,
    h: 108,
    radius: 24,
    color: THEME.surface,
    alpha: 238
  })
  const zoomStroke = createWidget(widget.STROKE_RECT, {
    x: 16,
    y: 146,
    w: 48,
    h: 108,
    radius: 24,
    line_width: 2,
    color: THEME.border
  })
  const zoomPlusBtn = createWidget(widget.BUTTON, {
    x: 18,
    y: 148,
    w: 44,
    h: 50,
    radius: 22,
    normal_color: THEME.surface,
    press_color: THEME.surfaceElevated,
    color: THEME.textPrimary,
    text_size: 28,
    text: '+',
    click_func: () => ctx.changeZoom(-1)
  })
  const zoomDiv = createWidget(widget.FILL_RECT, {
    x: 26,
    y: 199,
    w: 28,
    h: 2,
    color: THEME.border
  })
  const zoomMinusBtn = createWidget(widget.BUTTON, {
    x: 18,
    y: 202,
    w: 44,
    h: 50,
    radius: 22,
    normal_color: THEME.surface,
    press_color: THEME.surfaceElevated,
    color: THEME.textPrimary,
    text_size: 28,
    text: '−',
    click_func: () => ctx.changeZoom(1)
  })

  // Circular Speedometer Pod with 270-deg live arc ring (max R = 232.0px < 240px)
  createWidget(widget.FILL_RECT, {
    x: 18,
    y: 268,
    w: 68,
    h: 68,
    radius: 34,
    color: THEME.surface,
    alpha: 246
  })
  createWidget(widget.ARC, {
    x: 21,
    y: 271,
    w: 62,
    h: 62,
    start_angle: SPEED_ARC_START,
    end_angle: SPEED_ARC_START + SPEED_ARC_SPAN,
    line_width: 4,
    color: THEME.border
  })
  ctx.state.widgets.speedArc = createWidget(widget.ARC, {
    x: 21,
    y: 271,
    w: 62,
    h: 62,
    start_angle: SPEED_ARC_START,
    end_angle: SPEED_ARC_START + 4,
    line_width: 4,
    color: THEME.cyan
  })
  ctx.state.widgets.speedVal = createWidget(widget.TEXT, {
    x: 24,
    y: 277,
    w: 56,
    h: 36,
    color: THEME.textPrimary,
    text_size: 28,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: '0'
  })
  createWidget(widget.TEXT, {
    x: 24,
    y: 311,
    w: 56,
    h: 16,
    color: THEME.textMuted,
    text_size: 12,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: 'km/h'
  })

  // 7. Right Edge Curved Action Pods (hug the circular watch bezel: x = 412 / 418 / 412)
  ctx.state.widgets.styleRing = createWidget(widget.STROKE_RECT, {
    x: 410,
    y: 148,
    w: 56,
    h: 56,
    radius: 28,
    line_width: 2,
    color: THEME.border
  })
  ctx.state.widgets.styleBtn = createWidget(widget.BUTTON, {
    x: 412,
    y: 150,
    w: 52,
    h: 52,
    radius: 26,
    normal_color: THEME.surface,
    press_color: THEME.surfaceElevated,
    color: THEME.cyan,
    text_size: 14,
    text: STYLE_LABELS[ctx.currentStyle()],
    click_func: () => ctx.cycleMapStyle()
  })

  ctx.state.widgets.voiceRing = createWidget(widget.STROKE_RECT, {
    x: 416,
    y: 212,
    w: 56,
    h: 56,
    radius: 28,
    line_width: 2,
    color: ctx.state.voiceLang === 'off' ? THEME.border : THEME.emerald
  })
  ctx.state.widgets.voiceBtn = createWidget(widget.BUTTON, {
    x: 418,
    y: 214,
    w: 52,
    h: 52,
    radius: 26,
    normal_color: THEME.surface,
    press_color: THEME.emeraldDeep,
    color: ctx.state.voiceLang === 'off' ? THEME.textMuted : THEME.emeraldBright,
    text_size: 14,
    text: VOICE_LABELS[ctx.state.voiceLang] || 'TH',
    click_func: () => ctx.cycleVoiceLang()
  })

  // Mid-rail controls hidden cleanly whenever Half-Screen Turn Card opens (prevents half-sliced buttons under divider)
  ctx.state.widgets.halfObscuredGroup = [
    zoomBg,
    zoomStroke,
    zoomPlusBtn,
    zoomDiv,
    zoomMinusBtn,
    ctx.state.widgets.styleRing,
    ctx.state.widgets.styleBtn,
    ctx.state.widgets.voiceRing,
    ctx.state.widgets.voiceBtn
  ]

  ctx.state.widgets.orientRing = createWidget(widget.STROKE_RECT, {
    x: 410,
    y: 276,
    w: 56,
    h: 56,
    radius: 28,
    line_width: 2,
    color: ctx.state.tilt25d ? THEME.indigo : ctx.state.headingUp ? THEME.cyan : THEME.border
  })
  ctx.state.widgets.orientBtn = createWidget(widget.BUTTON, {
    x: 412,
    y: 278,
    w: 52,
    h: 52,
    radius: 26,
    normal_color: ctx.state.tilt25d ? THEME.indigoDeep : THEME.surface,
    press_color: THEME.surfaceElevated,
    color: ctx.state.tilt25d
      ? THEME.indigoBright
      : ctx.state.headingUp
        ? THEME.cyan
        : THEME.textPrimary,
    text_size: 14,
    text: ctx.state.tilt25d ? '2.5D' : ctx.state.headingUp ? 'HDG' : 'N-UP',
    click_func: () => ctx.toggleOrientation()
  })

  // 8. Quiet Docked Explore Pill (ALL / LIVE)
  ctx.state.widgets.exploreRing = createWidget(widget.STROKE_RECT, {
    x: 196,
    y: 342,
    w: 88,
    h: 30,
    radius: 15,
    line_width: 1,
    color: THEME.border
  })
  ctx.state.widgets.exploreBtn = createWidget(widget.BUTTON, {
    x: 197,
    y: 343,
    w: 86,
    h: 28,
    radius: 14,
    normal_color: THEME.surface,
    press_color: THEME.cyanAction,
    color: THEME.textSecondary,
    text_size: 14,
    text: 'ALL',
    click_func: () => ctx.toggleOverviewOrRecenter()
  })

  // 9. Bottom Telemetry Deck (bezel-safe stadium capsule: max R = 235.8px < 240px)
  ctx.state.widgets.bottomBg = createWidget(widget.FILL_RECT, {
    x: 104,
    y: 377,
    w: 272,
    h: 72,
    radius: 36,
    color: THEME.surface,
    alpha: 246
  })
  ctx.state.widgets.bottomStroke = createWidget(widget.STROKE_RECT, {
    x: 104,
    y: 377,
    w: 272,
    h: 72,
    radius: 36,
    line_width: 2,
    color: THEME.border
  })
  ctx.state.widgets.bottomMain = createWidget(widget.TEXT, {
    x: 120,
    y: 384,
    w: 240,
    h: 32,
    color: THEME.textPrimary,
    text_size: 24,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: '-- km · -- min'
  })
  ctx.state.widgets.bottomSub = createWidget(widget.TEXT, {
    x: 120,
    y: 417,
    w: 240,
    h: 22,
    color: THEME.textSecondary,
    text_size: 15,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: `● ${STYLE_LABELS[ctx.currentStyle()]} Z${ctx.activeTileZoom()} · LOAD`
  })

  // 10. Map Loading UI (center card on initial load + compact floating pill during pan/zoom refresh)
  const mapLoadCard = createWidget(widget.FILL_RECT, {
    x: 108,
    y: 152,
    w: 264,
    h: 154,
    radius: 28,
    color: THEME.surface,
    alpha: 246
  })
  const mapLoadStroke = createWidget(widget.STROKE_RECT, {
    x: 108,
    y: 152,
    w: 264,
    h: 154,
    radius: 28,
    line_width: 2,
    color: THEME.border
  })
  const mapLoadTrack = createWidget(widget.ARC, {
    x: 214,
    y: 166,
    w: 52,
    h: 52,
    start_angle: 0,
    end_angle: 360,
    line_width: 5,
    color: THEME.surfaceMuted
  })
  ctx.state.widgets.mapLoadSpin = createWidget(widget.ARC, {
    x: 214,
    y: 166,
    w: 52,
    h: 52,
    start_angle: 0,
    end_angle: 110,
    line_width: 5,
    color: THEME.cyan
  })
  ctx.state.widgets.mapLoadTitle = createWidget(widget.TEXT, {
    x: 120,
    y: 226,
    w: 240,
    h: 28,
    color: THEME.textPrimary,
    text_size: 20,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: 'Loading map...'
  })
  ctx.state.widgets.mapLoadSub = createWidget(widget.TEXT, {
    x: 120,
    y: 254,
    w: 240,
    h: 22,
    color: THEME.textMuted,
    text_size: 14,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: `${STYLE_LABELS[ctx.currentStyle()]} · Z${ctx.activeTileZoom()}`
  })
  const mapLoadBarTrack = createWidget(widget.FILL_RECT, {
    x: 148,
    y: 285,
    w: 184,
    h: 6,
    radius: 3,
    color: THEME.surfaceMuted
  })
  ctx.state.widgets.mapLoadBarFill = createWidget(widget.FILL_RECT, {
    x: 148,
    y: 285,
    w: 44,
    h: 6,
    radius: 3,
    color: THEME.cyan
  })
  ctx.state.widgets.mapLoadGroup = [
    mapLoadCard,
    mapLoadStroke,
    mapLoadTrack,
    ctx.state.widgets.mapLoadSpin,
    ctx.state.widgets.mapLoadTitle,
    ctx.state.widgets.mapLoadSub,
    mapLoadBarTrack,
    ctx.state.widgets.mapLoadBarFill
  ]
  for (let i = 0; i < ctx.state.widgets.mapLoadGroup.length; i++) {
    try {
      ctx.state.widgets.mapLoadGroup[i].setProperty(prop.VISIBLE, false)
    } catch (_) {}
  }

  const mapMiniBg = createWidget(widget.FILL_RECT, {
    x: 168,
    y: 114,
    w: 144,
    h: 28,
    radius: 14,
    color: THEME.surface,
    alpha: 240
  })
  const mapMiniStroke = createWidget(widget.STROKE_RECT, {
    x: 168,
    y: 114,
    w: 144,
    h: 28,
    radius: 14,
    line_width: 1,
    color: THEME.border
  })
  ctx.state.widgets.mapMiniText = createWidget(widget.TEXT, {
    x: 174,
    y: 114,
    w: 132,
    h: 28,
    color: THEME.cyan,
    text_size: 14,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: '◐ Syncing'
  })
  ctx.state.widgets.mapMiniLoadGroup = [mapMiniBg, mapMiniStroke, ctx.state.widgets.mapMiniText]
  for (let i = 0; i < ctx.state.widgets.mapMiniLoadGroup.length; i++) {
    try {
      ctx.state.widgets.mapMiniLoadGroup[i].setProperty(prop.VISIBLE, false)
    } catch (_) {}
  }

  // 11. Half-Screen Turn-Approach Takeover (strictly bezel-chord safe across every row; starts at y=18 below top bezel arc)
  ctx.state.widgets.halfBg = createWidget(widget.FILL_RECT, {
    x: 0,
    y: 18,
    w: SCREEN_W,
    h: 224,
    color: THEME.surface
  })
  ctx.state.widgets.halfDivider = createWidget(widget.FILL_RECT, {
    x: 0,
    y: 239,
    w: SCREEN_W,
    h: 3,
    color: THEME.cyan
  })
  ctx.state.widgets.halfArrowBg = createWidget(widget.FILL_RECT, {
    x: 202,
    y: 22,
    w: 76,
    h: 66,
    radius: 24,
    color: THEME.cyanDeep
  })
  ctx.state.widgets.halfArrowStroke = createWidget(widget.STROKE_RECT, {
    x: 202,
    y: 22,
    w: 76,
    h: 66,
    radius: 24,
    line_width: 2,
    color: THEME.cyan
  })
  ctx.state.widgets.halfArrow = createWidget(widget.TEXT, {
    x: 202,
    y: 22,
    w: 76,
    h: 66,
    color: THEME.cyan,
    text_size: 48,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: '↑'
  })
  ctx.state.widgets.halfTitle = createWidget(widget.TEXT, {
    x: 54,
    y: 92,
    w: 372,
    h: 42,
    color: THEME.textPrimary,
    text_size: 32,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: 'Continue'
  })
  ctx.state.widgets.halfRoad = createWidget(widget.TEXT, {
    x: 40,
    y: 136,
    w: 400,
    h: 30,
    color: THEME.textSecondary,
    text_size: 20,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: ctx.state.dest.name || ''
  })
  ctx.state.widgets.halfEtaMeta = createWidget(widget.TEXT, {
    x: 44,
    y: 170,
    w: 266,
    h: 22,
    color: THEME.textMuted,
    text_size: 15,
    align_h: align.LEFT,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: ''
  })
  ctx.state.widgets.halfProgTrack = createWidget(widget.FILL_RECT, {
    x: 44,
    y: 198,
    w: 266,
    h: 10,
    radius: 5,
    color: THEME.surfaceMuted
  })
  ctx.state.widgets.halfProgFill = createWidget(widget.FILL_RECT, {
    x: 44,
    y: 198,
    w: 24,
    h: 10,
    radius: 5,
    color: THEME.cyan
  })
  const halfTapArea = createWidget(widget.IMG, {
    x: 0,
    y: 0,
    w: SCREEN_W,
    h: 242,
    src: ''
  })
  halfTapArea.addEventListener(event.CLICK_UP, () => {
    ctx.toggleHudLayout()
  })
  ctx.state.widgets.halfActionBtn = createWidget(widget.BUTTON, {
    x: 320,
    y: 174,
    w: 116,
    h: 46,
    radius: 23,
    normal_color: THEME.surfaceElevated,
    press_color: THEME.cyanAction,
    color: THEME.textPrimary,
    text_size: 17,
    text: '▴ HIDE',
    click_func: () => ctx.toggleHudLayout()
  })

  ctx.state.widgets.halfTurnGroup = [
    ctx.state.widgets.halfTopRim,
    ctx.state.widgets.halfBg,
    ctx.state.widgets.halfDivider,
    ctx.state.widgets.halfArrowBg,
    ctx.state.widgets.halfArrowStroke,
    ctx.state.widgets.halfArrow,
    ctx.state.widgets.halfTitle,
    ctx.state.widgets.halfRoad,
    ctx.state.widgets.halfEtaMeta,
    ctx.state.widgets.halfProgTrack,
    ctx.state.widgets.halfProgFill,
    halfTapArea,
    ctx.state.widgets.halfActionBtn
  ]
  for (let i = 0; i < ctx.state.widgets.halfTurnGroup.length; i++) {
    try {
      ctx.state.widgets.halfTurnGroup[i].setProperty(prop.VISIBLE, false)
    } catch (_) {}
  }

  // 12. Exit Confirmation Overlay (prevents accidental swipe-back mid-ride)
  const exitBlocker = createWidget(widget.IMG, {
    x: 0,
    y: 0,
    w: SCREEN_W,
    h: SCREEN_H,
    src: ''
  })
  exitBlocker.addEventListener(event.CLICK_UP, () => {})

  const exitScrim = createWidget(widget.FILL_RECT, {
    x: 0,
    y: 0,
    w: SCREEN_W,
    h: SCREEN_H,
    color: 0x020617,
    alpha: 222
  })
  const exitCard = createWidget(widget.FILL_RECT, {
    x: 56,
    y: 136,
    w: 368,
    h: 208,
    radius: 34,
    color: THEME.surface
  })
  const exitCardStroke = createWidget(widget.STROKE_RECT, {
    x: 56,
    y: 136,
    w: 368,
    h: 208,
    radius: 34,
    line_width: 2,
    color: THEME.border
  })
  const exitTitle = createWidget(widget.TEXT, {
    x: 72,
    y: 156,
    w: 336,
    h: 40,
    color: THEME.textPrimary,
    text_size: 27,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: 'End navigation?'
  })
  const exitSub = createWidget(widget.TEXT, {
    x: 76,
    y: 196,
    w: 328,
    h: 32,
    color: THEME.textSecondary,
    text_size: 19,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: ctx.state.dest.name || 'Current route'
  })
  const exitStayBtn = createWidget(widget.BUTTON, {
    x: 76,
    y: 254,
    w: 154,
    h: 64,
    radius: 32,
    normal_color: THEME.surfaceElevated,
    press_color: THEME.border,
    color: THEME.textPrimary,
    text_size: 22,
    text: 'Resume',
    click_func: () => ctx.setExitConfirmVisible(false)
  })
  const exitLeaveBtn = createWidget(widget.BUTTON, {
    x: 250,
    y: 254,
    w: 154,
    h: 64,
    radius: 32,
    normal_color: THEME.crimsonDark,
    press_color: 0xb91c1c,
    color: 0xffffff,
    text_size: 22,
    text: 'End',
    click_func: () => {
      ctx.setExitConfirmVisible(false)
      back()
    }
  })

  ctx.state.widgets.exitModal = [
    exitBlocker,
    exitScrim,
    exitCard,
    exitCardStroke,
    exitTitle,
    exitSub,
    exitStayBtn,
    exitLeaveBtn
  ]
  ctx.setExitConfirmVisible(false)
}

export const hudMethods = {
  setExitConfirmVisible(visible) {
    this.state.exitConfirmOpen = Boolean(visible)
    const items = this.state.widgets.exitModal
    if (!Array.isArray(items)) return
    for (let i = 0; i < items.length; i++) {
      try {
        items[i].setProperty(prop.VISIBLE, this.state.exitConfirmOpen)
      } catch (_) {}
    }
  },

  isVectorLayerActive() {
    return this.currentStyle() === 'vec' || Boolean(this.state.offlineVectorFallback)
  },

  updateBezelArc() {
    const arc = this.state.widgets.bezelArcFill
    if (!arc || this.destroyed || this.state.dragActive) return
    let sweep = 10
    let color = THEME.cyan
    if (this.state.wrongWayAlert) {
      sweep = BEZEL_ARC_SPAN
      color = THEME.crimson
    } else if (this.state.arrivedNotified) {
      sweep = BEZEL_ARC_SPAN
      color = THEME.emerald
    } else if (this.state.offlineMode) {
      const distM = this.state.nextStepDistM
      sweep =
        this.state.nextStepActionable && distM <= HALF_TURN_TRIGGER_M
          ? Math.max(12, Math.round(BEZEL_ARC_SPAN * (1 - Math.max(0, distM) / HALF_TURN_TRIGGER_M)))
          : 28
      color = THEME.amber
    } else {
      const distM = this.state.nextStepDistM
      if (this.state.nextStepActionable && typeof distM === 'number' && distM <= HALF_TURN_TRIGGER_M) {
        sweep = Math.max(
          10,
          Math.round(BEZEL_ARC_SPAN * (1 - Math.max(0, distM) / HALF_TURN_TRIGGER_M))
        )
        color = distM <= 80 ? THEME.emerald : THEME.cyan
      } else {
        sweep = 14
        color = THEME.cyan
      }
    }
    // Quantize sweep to 2-deg steps to cut unnecessary IPC updates
    const qSweep = sweep >= BEZEL_ARC_SPAN - 2 ? BEZEL_ARC_SPAN : Math.max(8, Math.round(sweep / 2) * 2)
    const endAngle = BEZEL_ARC_START + qSweep
    const key = `${endAngle}|${color}`
    const c = this.uiCache || (this.uiCache = {})
    if (c.bezelArcKey === key) return
    c.bezelArcKey = key
    try {
      arc.setProperty(prop.MORE, {
        start_angle: BEZEL_ARC_START,
        end_angle: endAngle,
        color
      })
    } catch (_) {}
  },

  toggleHudLayout() {
    if (this.state.halfTurnVisible) {
      this.state.hudPinnedHalf = false
      this.state.halfDismissedStepKey = this.state.nextStepKey || '__none__'
      if (this.currentStyle() === 'txt') {
        this.state.mapStyleIdx = 0
        if (this.state.widgets.styleBtn) {
          this.state.widgets.styleBtn.setProperty(prop.TEXT, STYLE_LABELS[this.currentStyle()])
        }
        this.syncLayerVisibility()
        this.updateBottomSub()
        this.queueMapTile(false)
      }
      this.updateHalfScreenTurnHud()
      showToast({ content: 'Compact HUD' })
    } else {
      if (this.state.freePan || this.state.overviewMode) {
        this.recenterToLive()
      }
      this.state.hudPinnedHalf = true
      this.state.halfDismissedStepKey = ''
      this.updateHalfScreenTurnHud()
      showToast({ content: 'Turn focus HUD' })
    }
  },

  updateHalfScreenTurnHud() {
    this.updateBezelArc()
    const group = this.state.widgets.halfTurnGroup
    if (!Array.isArray(group)) return

    const isTxtMode = this.currentStyle() === 'txt'
    const nearThreshM = this.state.halfTurnVisible ? HALF_TURN_HIDE_M : HALF_TURN_TRIGGER_M
    const curStepKey = this.state.nextStepKey || '__none__'
    const isNearTurn =
      !this.state.arrivedNotified &&
      this.state.nextStepActionable &&
      this.state.nextStepDistM <= nearThreshM &&
      curStepKey !== this.state.halfDismissedStepKey
    const shouldShow =
      !this.destroyed &&
      !this.state.dragActive &&
      !this.state.freePan &&
      !this.state.overviewMode &&
      !this.state.wrongWayAlert &&
      (isTxtMode || this.state.hudPinnedHalf || isNearTurn)

    const changed = shouldShow !== this.state.halfTurnVisible
    this.state.halfTurnVisible = shouldShow
    if (changed) {
      const topGroup = this.state.widgets.topHudGroup
      if (Array.isArray(topGroup)) {
        for (let i = 0; i < topGroup.length; i++) {
          try {
            topGroup[i].setProperty(prop.VISIBLE, !shouldShow)
          } catch (_) {}
        }
      }
      const obscuredGroup = this.state.widgets.halfObscuredGroup
      if (Array.isArray(obscuredGroup)) {
        for (let i = 0; i < obscuredGroup.length; i++) {
          try {
            obscuredGroup[i].setProperty(prop.VISIBLE, !shouldShow)
          } catch (_) {}
        }
      }
      for (let i = 0; i < group.length; i++) {
        try {
          group[i].setProperty(prop.VISIBLE, shouldShow)
        } catch (_) {}
      }
      if (!shouldShow) {
        this.state.lastHalfRenderKey = ''
        this.state.halfUrgent = false
        if (!this.state.wrongWayAlert) {
          if (this.state.widgets.turnArrow) {
            this.state.widgets.turnArrow.setProperty(prop.TEXT, this.state.lastHudArrow || '↑')
          }
          if (this.state.widgets.turnDist) {
            this.state.widgets.turnDist.setProperty(prop.TEXT, this.state.lastHudDist || '')
          }
          if (this.state.widgets.turnRoad) {
            this.state.widgets.turnRoad.setProperty(prop.TEXT, this.state.lastHudRoad || '')
          }
        }
      }
      if (this.isVectorLayerActive()) {
        this.drawVectorMap()
      } else if (
        this.state.hasRealMapImg &&
        !this.state.dragActive &&
        !this.state.freePan &&
        !this.state.overviewMode &&
        !this.state.tilt25d
      ) {
        this.setMapImgOffset(0, shouldShow ? HALF_TURN_MAP_SHIFT_Y : 0)
      }
      this.updateMapLoadingUi()
    }

    if (!shouldShow) return

    const distM = this.state.nextStepDistM
    const action = this.state.nextStepAction || 'Continue'
    const urgentThreshM = this.state.halfUrgent ? 95 : 80
    const isUrgent =
      !this.state.arrivedNotified && this.state.nextStepActionable && distM <= urgentThreshM
    this.state.halfUrgent = isUrgent
    const bgColor = isUrgent ? 0x05261e : THEME.surface
    const badgeBg = isUrgent ? THEME.emeraldDeep : THEME.cyanDeep
    const accentColor = isUrgent ? THEME.emeraldBright : THEME.cyan

    let titleText = action
    if (this.state.arrivedNotified) {
      titleText = 'Arrived!'
    } else if (distM <= 25) {
      titleText = `${action} NOW`
    } else if (typeof distM === 'number' && distM < 9000) {
      titleText = `${action} in ${formatDistance(distM)}`
    }

    const roadText = this.state.nextStepRoad || (this.state.dest && this.state.dest.name) || ''
    const etaS =
      typeof this.state.lastLiveEtaS === 'number'
        ? this.state.lastLiveEtaS
        : this.state.lastSyncEtaS
    const remM =
      typeof this.state.lastLiveRemDistM === 'number'
        ? this.state.lastLiveRemDistM
        : this.state.lastSyncRemDistM
    const clock = formatArrivalClock(etaS)
    const etaMetaText = this.state.arrivedNotified
      ? 'Destination reached'
      : clock && typeof remM === 'number'
        ? `${formatDistance(remM)} left · ETA ${clock}`
        : this.state.offlineMode
          ? 'Offline cached route'
          : ''

    const rawProgW = this.state.arrivedNotified
      ? 266
      : distM <= HALF_TURN_TRIGGER_M
        ? Math.max(16, Math.round(266 * (1 - Math.max(0, distM) / HALF_TURN_TRIGGER_M)))
        : 24
    const progW = rawProgW >= 264 ? 266 : Math.max(16, Math.round(rawProgW / 4) * 4)
    const arrowText = this.state.lastHudArrow || '↑'
    const btnText = isTxtMode ? '▴ MAP' : '▴ HIDE'

    const renderKey = `${bgColor}|${badgeBg}|${accentColor}|${arrowText}|${titleText}|${roadText}|${etaMetaText}|${progW}|${btnText}`
    if (!changed && renderKey === this.state.lastHalfRenderKey) {
      return
    }
    this.state.lastHalfRenderKey = renderKey
    const c = this.uiCache || (this.uiCache = {})

    if (this.state.widgets.halfBg && (changed || c.halfBg !== bgColor)) {
      c.halfBg = bgColor
      this.state.widgets.halfBg.setProperty(prop.COLOR, bgColor)
      if (this.state.widgets.halfTopRim) {
        this.state.widgets.halfTopRim.setProperty(prop.COLOR, bgColor)
      }
    }
    if (this.state.widgets.halfDivider && (changed || c.halfAccent !== accentColor)) {
      this.state.widgets.halfDivider.setProperty(prop.COLOR, accentColor)
    }
    if (this.state.widgets.halfArrowBg && (changed || c.halfBadgeBg !== badgeBg)) {
      c.halfBadgeBg = badgeBg
      this.state.widgets.halfArrowBg.setProperty(prop.COLOR, badgeBg)
    }
    if (this.state.widgets.halfArrowStroke && (changed || c.halfAccent !== accentColor)) {
      this.state.widgets.halfArrowStroke.setProperty(prop.COLOR, accentColor)
    }
    c.halfAccent = accentColor
    const arrowKey = `${arrowText}|${accentColor}`
    if (this.state.widgets.halfArrow && (changed || c.halfArrow !== arrowKey)) {
      c.halfArrow = arrowKey
      this.state.widgets.halfArrow.setProperty(prop.MORE, {
        text: arrowText,
        color: accentColor
      })
    }
    if (this.state.widgets.halfTitle && (changed || c.halfTitle !== titleText)) {
      c.halfTitle = titleText
      this.state.widgets.halfTitle.setProperty(prop.TEXT, titleText)
    }
    if (this.state.widgets.halfRoad && (changed || c.halfRoad !== roadText)) {
      c.halfRoad = roadText
      this.state.widgets.halfRoad.setProperty(prop.TEXT, roadText)
    }
    if (this.state.widgets.halfEtaMeta && (changed || c.halfEtaMeta !== etaMetaText)) {
      c.halfEtaMeta = etaMetaText
      this.state.widgets.halfEtaMeta.setProperty(prop.TEXT, etaMetaText)
    }
    const progKey = `${progW}|${accentColor}`
    if (this.state.widgets.halfProgFill && (changed || c.halfProg !== progKey)) {
      c.halfProg = progKey
      this.state.widgets.halfProgFill.setProperty(prop.MORE, {
        w: progW,
        color: accentColor
      })
    }
    if (this.state.widgets.halfActionBtn && (changed || c.halfBtn !== btnText)) {
      c.halfBtn = btnText
      this.state.widgets.halfActionBtn.setProperty(prop.TEXT, btnText)
    }
  },

  setMapImgVisible(visible) {
    const v = Boolean(visible)
    const mapImg = this.state.widgets.mapImg
    if (!mapImg || this.mapImgVisible === v) return
    this.mapImgVisible = v
    try {
      mapImg.setProperty(prop.VISIBLE, v)
    } catch (_) {}
  },

  // Strictly enforce mutually exclusive map layers (real PNG vs vector radar canvas)
  syncLayerVisibility() {
    const isVec = this.isVectorLayerActive()
    const canvas = this.state.widgets.canvas

    if (isVec) {
      this.startCompass()
      this.setMapImgVisible(false)
      if (canvas) {
        this.canvasVisible = true
        canvas.setProperty(prop.VISIBLE, true)
        this.drawVectorMap()
      }
    } else {
      this.stopCompass()
      if (canvas && this.canvasVisible) {
        this.canvasVisible = false
        try {
          canvas.clear({ x: 0, y: 0, w: SCREEN_W, h: SCREEN_H })
          canvas.setProperty(prop.VISIBLE, false)
        } catch (_) {}
      }
      this.setMapImgVisible(this.state.hasRealMapImg)
    }
    this.updateMapLoadingUi()
  },

  stopMapLoadAnim() {
    if (this.mapLoadTimer) {
      clearInterval(this.mapLoadTimer)
      this.mapLoadTimer = null
    }
  },

  startMapLoadAnim() {
    if (this.mapLoadTimer || this.destroyed) return
    const spinChars = ['◐', '◓', '◑', '◒']
    this.mapLoadSpinDeg = this.mapLoadSpinDeg || 0
    this.mapLoadTick = this.mapLoadTick || 0
    this.mapLoadTimer = setInterval(() => {
      if (this.destroyed || (!this.mapLoadCardVisible && !this.mapMiniLoadVisible)) {
        this.stopMapLoadAnim()
        return
      }
      this.mapLoadTick = (this.mapLoadTick + 1) % 1000
      if (this.mapLoadCardVisible && this.state.widgets.mapLoadSpin) {
        this.mapLoadSpinDeg = (this.mapLoadSpinDeg + 45) % 360
        try {
          this.state.widgets.mapLoadSpin.setProperty(prop.MORE, {
            start_angle: this.mapLoadSpinDeg,
            end_angle: this.mapLoadSpinDeg + 110
          })
        } catch (_) {}
        if (this.mapLoadBarPct == null && this.state.widgets.mapLoadBarFill) {
          const pulseW = 36 + ((this.mapLoadTick * 22) % 132)
          try {
            this.state.widgets.mapLoadBarFill.setProperty(prop.W, pulseW)
          } catch (_) {}
        }
      }
      if (this.mapMiniLoadVisible && this.state.widgets.mapMiniText) {
        const ch = spinChars[this.mapLoadTick % spinChars.length]
        const label = this.mapMiniLabel || 'Syncing'
        try {
          this.state.widgets.mapMiniText.setProperty(prop.TEXT, `${ch} ${label}`)
        } catch (_) {}
      }
    }, 450)
  },

  updateMapLoadingUi() {
    const fullGroup = this.state.widgets.mapLoadGroup
    const miniGroup = this.state.widgets.mapMiniLoadGroup
    if (!Array.isArray(fullGroup) || !Array.isArray(miniGroup)) return

    const isVec = this.isVectorLayerActive()
    const tag = String(this.state.mapStatusTag || 'LOAD')
    const txMatch = /^TX\s+(\d+)%$/.exec(tag)
    const txPct = txMatch ? Math.max(0, Math.min(100, parseInt(txMatch[1], 10))) : null
    const isOfflineTag = tag === 'OFFLINE' || tag === 'OFF-TILE' || tag === 'OFF-VEC'
    const isError = tag === 'RETRY' || tag === 'TIMEOUT' || tag.indexOf('TX:') === 0
    const isBusy =
      !isOfflineTag &&
      (this.state.mapFetchInFlight ||
        tag === 'LOAD' ||
        tag === 'DL...' ||
        tag === 'TX...' ||
        tag === 'PAN...' ||
        txPct !== null ||
        isError)

    const showFull =
      !this.destroyed && !isVec && !this.state.hasRealMapImg && !this.state.halfTurnVisible
    const showMini =
      !this.destroyed &&
      !isVec &&
      this.state.hasRealMapImg &&
      !this.state.halfTurnVisible &&
      !this.state.dragActive &&
      isBusy

    if (showFull !== Boolean(this.mapLoadCardVisible)) {
      this.mapLoadCardVisible = showFull
      for (let i = 0; i < fullGroup.length; i++) {
        try {
          fullGroup[i].setProperty(prop.VISIBLE, showFull)
        } catch (_) {}
      }
    }
    if (showMini !== Boolean(this.mapMiniLoadVisible)) {
      this.mapMiniLoadVisible = showMini
      for (let i = 0; i < miniGroup.length; i++) {
        try {
          miniGroup[i].setProperty(prop.VISIBLE, showMini)
        } catch (_) {}
      }
    }

    this.mapLoadBarPct = txPct

    if (showFull) {
      const accent = isError || isOfflineTag ? THEME.amber : THEME.cyan
      let title = 'Loading map...'
      if (isOfflineTag) title = 'Offline · Waiting signal'
      else if (txPct !== null) title = `Syncing map ${txPct}%`
      else if (tag === 'TX...') title = 'Transferring tile...'
      else if (tag === 'DL...') title = 'Fetching map tile...'
      else if (tag === 'RETRY' || tag === 'TIMEOUT') title = 'Retrying map...'
      else if (!this.state.gpsFix) title = 'Locating GPS...'

      const sub = `${STYLE_LABELS[this.currentStyle()]} · Z${this.activeTileZoom()} · ${tag}`
      const barW = txPct !== null ? Math.max(18, Math.round((184 * txPct) / 100)) : null
      const fullKey = `${accent}|${title}|${sub}|${barW}`
      if (fullKey !== this.lastFullLoadKey) {
        this.lastFullLoadKey = fullKey
        if (this.state.widgets.mapLoadTitle) {
          this.state.widgets.mapLoadTitle.setProperty(prop.TEXT, title)
        }
        if (this.state.widgets.mapLoadSub) {
          this.state.widgets.mapLoadSub.setProperty(prop.TEXT, sub)
        }
        if (this.state.widgets.mapLoadSpin) {
          this.state.widgets.mapLoadSpin.setProperty(prop.COLOR, accent)
        }
        if (this.state.widgets.mapLoadBarFill) {
          const props = { color: accent }
          if (barW !== null) props.w = barW
          this.state.widgets.mapLoadBarFill.setProperty(prop.MORE, props)
        }
      }
    }

    if (showMini) {
      const miniLabel =
        txPct !== null
          ? `Sync ${txPct}%`
          : tag === 'PAN...'
            ? 'Updating'
            : isError
              ? 'Retrying'
              : 'Syncing'
      const miniColor = isError ? THEME.amber : THEME.cyan
      if (miniLabel !== this.mapMiniLabel || miniColor !== this.mapMiniColor) {
        this.mapMiniLabel = miniLabel
        this.mapMiniColor = miniColor
        if (this.state.widgets.mapMiniText) {
          this.state.widgets.mapMiniText.setProperty(prop.MORE, {
            text: `◐ ${miniLabel}`,
            color: miniColor
          })
        }
      }
    }

    if (showFull || showMini) {
      this.startMapLoadAnim()
    } else {
      this.stopMapLoadAnim()
    }
  },

  updateExploreBtn() {
    const btn = this.state.widgets.exploreBtn
    if (!btn) return
    const mode = this.state.freePan || this.state.overviewMode ? 'LIVE' : 'ALL'
    const c = this.uiCache || (this.uiCache = {})
    if (c.exploreMode === mode) return
    c.exploreMode = mode
    if (mode === 'LIVE') {
      if (this.state.widgets.exploreRing) {
        this.state.widgets.exploreRing.setProperty(prop.COLOR, THEME.amber)
      }
      btn.setProperty(prop.MORE, { normal_color: 0xd97706, color: 0xffffff })
      btn.setProperty(prop.TEXT, '● LIVE')
    } else {
      if (this.state.widgets.exploreRing) {
        this.state.widgets.exploreRing.setProperty(prop.COLOR, THEME.border)
      }
      btn.setProperty(prop.MORE, { normal_color: THEME.surface, color: THEME.textSecondary })
      btn.setProperty(prop.TEXT, 'ALL')
    }
  },

  setMapImgOffset(x, y) {
    const ix = Math.round(x)
    const iy = Math.round(y)
    const prevX = this.state.mapImgOffX
    const prevY = this.state.mapImgOffY
    this.state.mapImgOffX = ix
    this.state.mapImgOffY = iy
    const img = this.state.widgets.mapImg
    if (!img) return
    if (prevX === ix && prevY === iy) return
    try {
      if (prevX !== ix) img.setProperty(prop.X, ix)
      if (prevY !== iy) img.setProperty(prop.Y, iy)
    } catch (_) {}
  },

  refreshHud() {
    if (this.destroyed || this.state.dragActive) return
    this.updateSpeedBadge()
    this.updateExploreBtn()
    this.updateBottomSub()
    if (this.state.lastBottomMainText) {
      this.setBottomMain(this.state.lastBottomMainText)
    }
    if (!this.state.wrongWayAlert && !this.state.halfTurnVisible) {
      this.setTopHud(
        this.state.lastHudArrow || '↑',
        this.state.lastHudDist || '',
        this.state.lastHudRoad || ''
      )
    }
    this.updateHalfScreenTurnHud()
  },

  updateSpeedBadge() {
    if (this.state.dragActive || !this.state.widgets.speedVal) return
    const spd = Math.max(0, Math.round(this.state.speedKmh || 0))
    const arcColor = speedGaugeColor(spd)
    const textColor = spd >= 100 ? THEME.crimson : spd >= 80 ? THEME.amberSoft : THEME.textPrimary
    const sweepDeg = Math.max(4, Math.min(SPEED_ARC_SPAN, Math.round((Math.min(120, spd) / 120) * SPEED_ARC_SPAN)))
    const key = `${spd}|${arcColor}|${sweepDeg}`
    const c = this.uiCache || (this.uiCache = {})
    if (c.speedKey === key) return
    c.speedKey = key
    this.state.widgets.speedVal.setProperty(prop.MORE, {
      text: String(spd),
      color: textColor
    })
    if (this.state.widgets.speedArc) {
      try {
        this.state.widgets.speedArc.setProperty(prop.MORE, {
          start_angle: SPEED_ARC_START,
          end_angle: SPEED_ARC_START + sweepDeg,
          color: arcColor
        })
      } catch (_) {}
    }
  },

  updateOrientBtn() {
    const btn = this.state.widgets.orientBtn
    if (!btn) return
    const is25d = this.state.tilt25d && !this.isVectorLayerActive()
    const ringColor = is25d ? THEME.indigo : this.state.headingUp ? THEME.cyan : THEME.border
    if (this.state.widgets.orientRing) {
      this.state.widgets.orientRing.setProperty(prop.COLOR, ringColor)
    }
    btn.setProperty(prop.MORE, {
      normal_color: is25d ? THEME.indigoDeep : THEME.surface,
      color: is25d ? THEME.indigoBright : this.state.headingUp ? THEME.cyan : THEME.textPrimary
    })
    btn.setProperty(prop.TEXT, is25d ? '2.5D' : this.state.headingUp ? 'HDG' : 'N-UP')
  },

  updateBottomSub() {
    if (this.state.dragActive || !this.state.widgets.bottomSub) return
    const styleLbl = this.state.offlineVectorFallback ? 'VEC' : STYLE_LABELS[this.currentStyle()]
    const zLbl = this.isVectorLayerActive()
      ? formatDistance(ZOOM_SCALES[this.state.zoomIdx])
      : `Z${this.activeTileZoom()}`
    const etaS =
      typeof this.state.lastLiveEtaS === 'number'
        ? this.state.lastLiveEtaS
        : this.state.lastSyncEtaS
    const clock = !this.state.arrivedNotified ? formatArrivalClock(etaS) : ''

    let statusText = ''
    let subColor = THEME.textSecondary
    let borderColor = THEME.border

    if (this.state.offlineMode) {
      const offTag = this.state.offlineVectorFallback ? 'OFF-VEC' : 'OFFLINE'
      statusText = clock ? `● ${offTag} · ${clock}` : `● ${offTag} · ${styleLbl} ${zLbl}`
      subColor = THEME.amber
      borderColor = THEME.amber
    } else if (this.state.arrivedNotified) {
      statusText = `★ ARRIVED · ${styleLbl}`
      subColor = THEME.emeraldBright
      borderColor = THEME.emerald
    } else if (this.currentStyle() === 'vec') {
      const base = this.state.provider || this.state.travelMode.toUpperCase()
      statusText = clock ? `● ${clock} · VEC ${zLbl}` : `● VEC ${zLbl} · ${base}`
      subColor = THEME.cyan
    } else {
      const tag = this.state.mapStatusTag || 'LOAD'
      if (tag === 'LIVE' || tag === 'CACHE') {
        statusText = clock ? `● ${clock} · ${styleLbl} ${zLbl}` : `● ${styleLbl} ${zLbl} · ${tag}`
        subColor = THEME.emeraldBright
      } else {
        statusText = `● ${styleLbl} ${zLbl} · ${tag}`
        subColor = tag === 'RETRY' || tag === 'TIMEOUT' ? THEME.amber : THEME.cyan
      }
    }

    const subKey = `${statusText}|${subColor}|${borderColor}`
    const c = this.uiCache || (this.uiCache = {})
    if (c.bottomSubKey !== subKey) {
      c.bottomSubKey = subKey
      this.state.widgets.bottomSub.setProperty(prop.MORE, {
        text: statusText,
        color: subColor
      })
      if (this.state.widgets.bottomStroke) {
        this.state.widgets.bottomStroke.setProperty(prop.COLOR, borderColor)
      }
    }
    this.updateMapLoadingUi()
  },

  setTopHud(arrow, distText, roadText) {
    this.state.lastHudArrow = arrow
    this.state.lastHudDist = distText
    this.state.lastHudRoad = roadText
    this.updateBezelArc()
    if (this.state.wrongWayAlert || this.state.dragActive || this.state.halfTurnVisible) return
    const c = this.uiCache || (this.uiCache = {})
    const isUrgent =
      !this.state.arrivedNotified &&
      this.state.nextStepActionable &&
      typeof this.state.nextStepDistM === 'number' &&
      this.state.nextStepDistM <= 80
    const badgeBg = this.state.arrivedNotified || isUrgent ? THEME.emeraldDeep : THEME.cyanDeep
    const arrowColor = this.state.arrivedNotified || isUrgent ? THEME.emeraldBright : THEME.cyan
    const strokeColor = this.state.arrivedNotified || isUrgent ? THEME.emerald : THEME.border

    if (this.state.widgets.topHudStroke && c.topStroke !== strokeColor) {
      c.topStroke = strokeColor
      this.state.widgets.topHudStroke.setProperty(prop.COLOR, strokeColor)
    }
    if (this.state.widgets.turnArrowBg && c.topBadgeBg !== badgeBg) {
      c.topBadgeBg = badgeBg
      this.state.widgets.turnArrowBg.setProperty(prop.COLOR, badgeBg)
    }
    const arrowKey = `${arrow}|${arrowColor}`
    if (this.state.widgets.turnArrow && c.topArrow !== arrowKey) {
      c.topArrow = arrowKey
      this.state.widgets.turnArrow.setProperty(prop.MORE, { text: arrow, color: arrowColor })
    }
    if (this.state.widgets.turnDist && c.topDist !== distText) {
      c.topDist = distText
      this.state.widgets.turnDist.setProperty(prop.TEXT, distText)
    }
    if (this.state.widgets.turnRoad && c.topRoad !== roadText) {
      c.topRoad = roadText
      this.state.widgets.turnRoad.setProperty(prop.TEXT, roadText)
    }
  },

  setBottomMain(text) {
    this.state.lastBottomMainText = text
    if (!this.state.dragActive && this.state.widgets.bottomMain) {
      const c = this.uiCache || (this.uiCache = {})
      if (c.bottomMainText !== text) {
        c.bottomMainText = text
        this.state.widgets.bottomMain.setProperty(prop.TEXT, text)
      }
    }
  },

  clearTurnNotification() {
    if (this.lastNotifId) {
      try {
        cancelWatchNotify(this.lastNotifId)
      } catch (_) {}
      this.lastNotifId = 0
    }
  },

  formatNotifFooter(remDistM, remDurS) {
    if (typeof remDistM !== 'number' || typeof remDurS !== 'number') return ''
    return ` · ${formatDistance(remDistM)} (${formatEta(remDurS)})`
  },

  pushTurnNotification(title, content) {
    this.clearTurnNotification()
    try {
      const nid = sendWatchNotify({
        title: String(title || 'TG Nav').slice(0, 48),
        content: String(content || '').slice(0, 88),
        actions: [{ text: 'Map', file: 'page/map' }],
        vibrate: 0
      })
      if (nid) this.lastNotifId = nid
    } catch (_) {}
  },

  setWrongWayAlert(active, detailText, isUturn) {
    if (this.uiCache) {
      this.uiCache.topArrow = null
      this.uiCache.topDist = null
      this.uiCache.topRoad = null
      this.uiCache.topStroke = null
      this.uiCache.topBadgeBg = null
    }
    const on = Boolean(active)
    if (on) {
      const wasOn = this.state.wrongWayAlert
      this.state.wrongWayAlert = true
      this.updateHalfScreenTurnHud()
      if (this.state.widgets.topHudBg) {
        this.state.widgets.topHudBg.setProperty(prop.COLOR, THEME.crimsonDeep)
      }
      if (this.state.widgets.topHudStroke) {
        this.state.widgets.topHudStroke.setProperty(prop.COLOR, THEME.crimson)
      }
      if (this.state.widgets.turnArrowBg) {
        this.state.widgets.turnArrowBg.setProperty(prop.COLOR, 0x7f1d1d)
      }
      if (this.state.widgets.turnArrow) {
        this.state.widgets.turnArrow.setProperty(prop.MORE, {
          text: isUturn ? '↺' : '!',
          color: 0xfef08a
        })
      }
      if (this.state.widgets.turnDist) {
        this.state.widgets.turnDist.setProperty(prop.TEXT, 'WRONG WAY')
      }
      if (this.state.widgets.turnRoad) {
        this.state.widgets.turnRoad.setProperty(prop.TEXT, detailText || 'Turn onto route')
      }

      const now = Date.now()
      if (this.state.voiceLang !== 'off' && now - this.state.lastWrongWayVoiceTs >= 12000) {
        this.state.lastWrongWayVoiceTs = now
        const prefix = this.state.voiceLang === 'en' ? 'en' : 'th'
        this.playBundledVoice(`${prefix}_${isUturn ? 'uturn' : 'reroute'}.mp3`)
      }

      if (!wasOn) {
        this.pushTurnNotification('↺ WRONG WAY', detailText || 'Turn back onto route', 5)
        this.pulseVibrate()
      }
      if (!this.wrongWayVibTimer) {
        this.wrongWayVibTimer = setInterval(() => {
          if (this.destroyed || !this.state.wrongWayAlert) {
            if (this.wrongWayVibTimer) {
              clearInterval(this.wrongWayVibTimer)
              this.wrongWayVibTimer = null
            }
            return
          }
          if (this.state.speedKmh >= 3 || this.state.offRouteM >= 35) {
            this.pulseVibrate()
          }
        }, 2200)
      }
    } else {
      this.state.wrongWayAlert = false
      if (this.wrongWayVibTimer) {
        clearInterval(this.wrongWayVibTimer)
        this.wrongWayVibTimer = null
      }
      if (this.state.widgets.topHudBg) {
        this.state.widgets.topHudBg.setProperty(prop.COLOR, THEME.surface)
      }
      if (this.state.widgets.topHudStroke) {
        this.state.widgets.topHudStroke.setProperty(prop.COLOR, THEME.border)
      }
      if (this.state.widgets.turnArrowBg) {
        this.state.widgets.turnArrowBg.setProperty(prop.COLOR, THEME.cyanDeep)
      }
      if (this.state.widgets.turnArrow) {
        this.state.widgets.turnArrow.setProperty(prop.MORE, {
          text: this.state.lastHudArrow || '↑',
          color: THEME.cyan
        })
      }
      if (this.state.widgets.turnDist) {
        this.state.widgets.turnDist.setProperty(prop.TEXT, this.state.lastHudDist || '')
      }
      if (this.state.widgets.turnRoad) {
        this.state.widgets.turnRoad.setProperty(prop.TEXT, this.state.lastHudRoad || '')
      }
      this.updateHalfScreenTurnHud()
    }
  }
}
