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
  STYLE_ICONS,
  VOICE_LABELS,
  THEME,
  turnIconSrc,
  formatArrivalClock,
  speedGaugeColor
} from './constants'

const BEZEL_ARC_START = 228
const BEZEL_ARC_END = 312
const BEZEL_ARC_SPAN = BEZEL_ARC_END - BEZEL_ARC_START
const SPEED_ARC_START = 135
const SPEED_ARC_SPAN = 270

function attachTapFeedback(hitWidget, bgWidget, getNormalColor, pressColor, onClick) {
  let pressed = false
  let downX = 0
  let downY = 0
  const restore = () => {
    if (!pressed) return
    pressed = false
    if (bgWidget) {
      try {
        bgWidget.setProperty(prop.COLOR, getNormalColor())
      } catch (_) {}
    }
  }
  hitWidget.addEventListener(event.CLICK_DOWN, (info) => {
    pressed = true
    downX = info && typeof info.x === 'number' ? info.x : 0
    downY = info && typeof info.y === 'number' ? info.y : 0
    if (bgWidget) {
      try {
        bgWidget.setProperty(prop.COLOR, pressColor)
      } catch (_) {}
    }
  })
  hitWidget.addEventListener(event.MOVE, (info) => {
    if (!pressed || !info || typeof info.x !== 'number') return
    if (Math.abs(info.x - downX) > 18 || Math.abs(info.y - downY) > 18) {
      restore()
    }
  })
  if (event.MOVE_OUT !== undefined) {
    hitWidget.addEventListener(event.MOVE_OUT, () => restore())
  }
  hitWidget.addEventListener(event.CLICK_UP, () => {
    if (!pressed) return
    restore()
    if (typeof onClick === 'function') onClick()
  })
}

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
    alpha: 248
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
  ctx.state.widgets.turnArrowImg = createWidget(widget.IMG, {
    x: 114,
    y: 46,
    w: 48,
    h: 48,
    src: turnIconSrc('straight', 'cyan')
  })
  ctx.state.widgets.turnDist = createWidget(widget.TEXT, {
    x: 176,
    y: 37,
    w: 172,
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
    w: 172,
    h: 26,
    color: THEME.textSecondary,
    text_size: 17,
    align_h: align.LEFT,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: ctx.state.dest.name || 'Destination'
  })
  const topExpandIcon = createWidget(widget.IMG, {
    x: 353,
    y: 62,
    w: 16,
    h: 16,
    src: 'icons/ic_chev_down.png'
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
    ctx.state.widgets.turnArrowImg,
    ctx.state.widgets.turnDist,
    ctx.state.widgets.turnRoad,
    topExpandIcon,
    topHit
  ]

  // 5. Left Edge Rail: Sculpted Vector-Icon Zoom Rocker + 270-deg Circular Speedometer Gauge Pod
  const zoomBg = createWidget(widget.FILL_RECT, {
    x: 16,
    y: 146,
    w: 48,
    h: 108,
    radius: 24,
    color: THEME.surface,
    alpha: 244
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
  const zoomPlusBg = createWidget(widget.FILL_RECT, {
    x: 18,
    y: 148,
    w: 44,
    h: 50,
    radius: 22,
    color: THEME.surface
  })
  const zoomPlusIcon = createWidget(widget.IMG, {
    x: 31,
    y: 164,
    w: 18,
    h: 18,
    src: 'icons/ic_plus.png'
  })
  const zoomPlusHit = createWidget(widget.IMG, {
    x: 16,
    y: 146,
    w: 48,
    h: 53,
    src: ''
  })
  attachTapFeedback(
    zoomPlusHit,
    zoomPlusBg,
    () => THEME.surface,
    THEME.surfacePress,
    () => ctx.changeZoom(-1)
  )

  const zoomDiv = createWidget(widget.FILL_RECT, {
    x: 26,
    y: 199,
    w: 28,
    h: 2,
    color: THEME.border
  })

  const zoomMinusBg = createWidget(widget.FILL_RECT, {
    x: 18,
    y: 202,
    w: 44,
    h: 50,
    radius: 22,
    color: THEME.surface
  })
  const zoomMinusIcon = createWidget(widget.IMG, {
    x: 31,
    y: 218,
    w: 18,
    h: 18,
    src: 'icons/ic_minus.png'
  })
  const zoomMinusHit = createWidget(widget.IMG, {
    x: 16,
    y: 201,
    w: 48,
    h: 53,
    src: ''
  })
  attachTapFeedback(
    zoomMinusHit,
    zoomMinusBg,
    () => THEME.surface,
    THEME.surfacePress,
    () => ctx.changeZoom(1)
  )

  // Circular Speedometer Pod with 270-deg live arc ring (max R = 232.0px < 240px)
  createWidget(widget.FILL_RECT, {
    x: 18,
    y: 268,
    w: 68,
    h: 68,
    radius: 34,
    color: THEME.surface,
    alpha: 248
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
    h: 35,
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
    h: 15,
    color: THEME.textMuted,
    text_size: 11,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: 'KM/H'
  })

  // 6. Right Edge Curved Instrument Pods (icon + crisp micro-label hugging circular bezel)
  // 6a. Map Style Pod (x=410, y=148, 56x56)
  const initStyle = ctx.currentStyle()
  ctx.state.widgets.styleBg = createWidget(widget.FILL_RECT, {
    x: 412,
    y: 150,
    w: 52,
    h: 52,
    radius: 26,
    color: THEME.surface,
    alpha: 244
  })
  ctx.state.widgets.styleRing = createWidget(widget.STROKE_RECT, {
    x: 410,
    y: 148,
    w: 56,
    h: 56,
    radius: 28,
    line_width: 2,
    color: initStyle === 'street' ? THEME.amber : THEME.border
  })
  ctx.state.widgets.styleIcon = createWidget(widget.IMG, {
    x: 427,
    y: 155,
    w: 22,
    h: 22,
    src: STYLE_ICONS[initStyle] || STYLE_ICONS.dark
  })
  ctx.state.widgets.styleLabel = createWidget(widget.TEXT, {
    x: 412,
    y: 179,
    w: 52,
    h: 16,
    color: initStyle === 'street' ? THEME.amberSoft : THEME.cyan,
    text_size: 11,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: STYLE_LABELS[initStyle] || 'DARK'
  })
  const styleHit = createWidget(widget.IMG, {
    x: 410,
    y: 148,
    w: 56,
    h: 56,
    src: ''
  })
  attachTapFeedback(
    styleHit,
    ctx.state.widgets.styleBg,
    () => THEME.surface,
    THEME.surfacePress,
    () => ctx.cycleMapStyle()
  )

  // 6b. Voice Pod (x=416, y=212, 56x56)
  const voiceOff = ctx.state.voiceLang === 'off'
  ctx.state.widgets.voiceBg = createWidget(widget.FILL_RECT, {
    x: 418,
    y: 214,
    w: 52,
    h: 52,
    radius: 26,
    color: THEME.surface,
    alpha: 244
  })
  ctx.state.widgets.voiceRing = createWidget(widget.STROKE_RECT, {
    x: 416,
    y: 212,
    w: 56,
    h: 56,
    radius: 28,
    line_width: 2,
    color: voiceOff ? THEME.border : THEME.emerald
  })
  ctx.state.widgets.voiceIcon = createWidget(widget.IMG, {
    x: 433,
    y: 219,
    w: 22,
    h: 22,
    src: voiceOff ? 'icons/ic_voice_muted.png' : 'icons/ic_voice_emerald.png'
  })
  ctx.state.widgets.voiceLabel = createWidget(widget.TEXT, {
    x: 418,
    y: 243,
    w: 52,
    h: 16,
    color: voiceOff ? THEME.textMuted : THEME.emeraldBright,
    text_size: 11,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: VOICE_LABELS[ctx.state.voiceLang] || 'TH'
  })
  const voiceHit = createWidget(widget.IMG, {
    x: 416,
    y: 212,
    w: 56,
    h: 56,
    src: ''
  })
  attachTapFeedback(
    voiceHit,
    ctx.state.widgets.voiceBg,
    () => THEME.surface,
    THEME.emeraldDeep,
    () => ctx.cycleVoiceLang()
  )

  // Mid-rail controls hidden cleanly whenever Half-Screen Turn Card opens (prevents half-sliced buttons under divider)
  ctx.state.widgets.halfObscuredGroup = [
    zoomBg,
    zoomStroke,
    zoomPlusBg,
    zoomPlusIcon,
    zoomPlusHit,
    zoomDiv,
    zoomMinusBg,
    zoomMinusIcon,
    zoomMinusHit,
    ctx.state.widgets.styleBg,
    ctx.state.widgets.styleRing,
    ctx.state.widgets.styleIcon,
    ctx.state.widgets.styleLabel,
    styleHit,
    ctx.state.widgets.voiceBg,
    ctx.state.widgets.voiceRing,
    ctx.state.widgets.voiceIcon,
    ctx.state.widgets.voiceLabel,
    voiceHit
  ]

  // 6c. Orientation Pod (x=410, y=276, 56x56)
  const init25d = ctx.state.tilt25d && !ctx.isVectorLayerActive()
  ctx.state.widgets.orientBg = createWidget(widget.FILL_RECT, {
    x: 412,
    y: 278,
    w: 52,
    h: 52,
    radius: 26,
    color: init25d ? THEME.indigoDeep : THEME.surface,
    alpha: 244
  })
  ctx.state.widgets.orientRing = createWidget(widget.STROKE_RECT, {
    x: 410,
    y: 276,
    w: 56,
    h: 56,
    radius: 28,
    line_width: 2,
    color: init25d ? THEME.indigo : ctx.state.headingUp ? THEME.cyan : THEME.border
  })
  ctx.state.widgets.orientIcon = createWidget(widget.IMG, {
    x: 427,
    y: 283,
    w: 22,
    h: 22,
    src: init25d
      ? 'icons/ic_tilt3d_indigo.png'
      : ctx.state.headingUp
        ? 'icons/ic_heading_cyan.png'
        : 'icons/ic_compass_white.png'
  })
  ctx.state.widgets.orientLabel = createWidget(widget.TEXT, {
    x: 412,
    y: 307,
    w: 52,
    h: 16,
    color: init25d
      ? THEME.indigoBright
      : ctx.state.headingUp
        ? THEME.cyan
        : THEME.textPrimary,
    text_size: 11,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: init25d ? '2.5D' : ctx.state.headingUp ? 'HDG' : 'N-UP'
  })
  const orientHit = createWidget(widget.IMG, {
    x: 410,
    y: 276,
    w: 56,
    h: 56,
    src: ''
  })
  attachTapFeedback(
    orientHit,
    ctx.state.widgets.orientBg,
    () => (ctx.state.tilt25d && !ctx.isVectorLayerActive() ? THEME.indigoDeep : THEME.surface),
    THEME.surfacePress,
    () => ctx.toggleOrientation()
  )

  // 7. Quiet Docked Explore / Recenter Pill (icon + crisp label, zero Unicode dots)
  ctx.state.widgets.exploreBg = createWidget(widget.FILL_RECT, {
    x: 192,
    y: 341,
    w: 96,
    h: 30,
    radius: 15,
    color: THEME.surface,
    alpha: 244
  })
  ctx.state.widgets.exploreRing = createWidget(widget.STROKE_RECT, {
    x: 192,
    y: 341,
    w: 96,
    h: 30,
    radius: 15,
    line_width: 1,
    color: THEME.border
  })
  ctx.state.widgets.exploreIcon = createWidget(widget.IMG, {
    x: 213,
    y: 348,
    w: 16,
    h: 16,
    src: 'icons/ic_overview_slate.png'
  })
  ctx.state.widgets.exploreLabel = createWidget(widget.TEXT, {
    x: 233,
    y: 341,
    w: 48,
    h: 30,
    color: THEME.textSecondary,
    text_size: 14,
    align_h: align.LEFT,
    align_v: align.CENTER_V,
    text: 'ALL'
  })
  const exploreHit = createWidget(widget.IMG, {
    x: 188,
    y: 338,
    w: 104,
    h: 36,
    src: ''
  })
  attachTapFeedback(
    exploreHit,
    ctx.state.widgets.exploreBg,
    () => (ctx.state.freePan || ctx.state.overviewMode ? 0xd97706 : THEME.surface),
    THEME.cyanAction,
    () => ctx.toggleOverviewOrRecenter()
  )

  // 8. Bottom Telemetry Deck (bezel-safe stadium capsule: max R = 235.8px < 240px)
  ctx.state.widgets.bottomBg = createWidget(widget.FILL_RECT, {
    x: 104,
    y: 377,
    w: 272,
    h: 72,
    radius: 36,
    color: THEME.surface,
    alpha: 248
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
    y: 383,
    w: 240,
    h: 32,
    color: THEME.textPrimary,
    text_size: 24,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: '-- km · -- min'
  })
  // Real geometric status LED dot (hidden when offline/arrived icon is shown)
  ctx.state.widgets.bottomLed = createWidget(widget.FILL_RECT, {
    x: 162,
    y: 424,
    w: 8,
    h: 8,
    radius: 4,
    color: THEME.cyan
  })
  ctx.state.widgets.bottomStatusIcon = createWidget(widget.IMG, {
    x: 158,
    y: 420,
    w: 16,
    h: 16,
    src: 'icons/ic_offline_amber.png'
  })
  ctx.state.widgets.bottomStatusIcon.setProperty(prop.VISIBLE, false)
  ctx.state.widgets.bottomSub = createWidget(widget.TEXT, {
    x: 178,
    y: 417,
    w: 184,
    h: 22,
    color: THEME.textSecondary,
    text_size: 15,
    align_h: align.LEFT,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: `${STYLE_LABELS[initStyle]} Z${ctx.activeTileZoom()} · LOAD`
  })

  // 9. Map Loading UI (center card on initial load + compact floating pill with real ARC spinner)
  const mapLoadCard = createWidget(widget.FILL_RECT, {
    x: 108,
    y: 152,
    w: 264,
    h: 154,
    radius: 28,
    color: THEME.surface,
    alpha: 248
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
    text: `${STYLE_LABELS[initStyle]} · Z${ctx.activeTileZoom()}`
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

  // Compact Mini Sync Pill (real rotating 14x14 ARC spinner, zero Unicode pie chars)
  const mapMiniBg = createWidget(widget.FILL_RECT, {
    x: 170,
    y: 114,
    w: 140,
    h: 28,
    radius: 14,
    color: THEME.surface,
    alpha: 244
  })
  const mapMiniStroke = createWidget(widget.STROKE_RECT, {
    x: 170,
    y: 114,
    w: 140,
    h: 28,
    radius: 14,
    line_width: 1,
    color: THEME.border
  })
  const mapMiniSpinTrack = createWidget(widget.ARC, {
    x: 182,
    y: 121,
    w: 14,
    h: 14,
    start_angle: 0,
    end_angle: 360,
    line_width: 2,
    color: THEME.surfaceMuted
  })
  ctx.state.widgets.mapMiniSpin = createWidget(widget.ARC, {
    x: 182,
    y: 121,
    w: 14,
    h: 14,
    start_angle: 0,
    end_angle: 115,
    line_width: 2,
    color: THEME.cyan
  })
  ctx.state.widgets.mapMiniText = createWidget(widget.TEXT, {
    x: 202,
    y: 114,
    w: 98,
    h: 28,
    color: THEME.cyan,
    text_size: 14,
    align_h: align.LEFT,
    align_v: align.CENTER_V,
    text: 'Syncing'
  })
  ctx.state.widgets.mapMiniLoadGroup = [
    mapMiniBg,
    mapMiniStroke,
    mapMiniSpinTrack,
    ctx.state.widgets.mapMiniSpin,
    ctx.state.widgets.mapMiniText
  ]
  for (let i = 0; i < ctx.state.widgets.mapMiniLoadGroup.length; i++) {
    try {
      ctx.state.widgets.mapMiniLoadGroup[i].setProperty(prop.VISIBLE, false)
    } catch (_) {}
  }

  // 10. Half-Screen Turn-Approach Takeover (strictly bezel-chord safe across every row; starts at y=18 below top bezel arc)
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
    x: 201,
    y: 22,
    w: 78,
    h: 66,
    radius: 24,
    color: THEME.cyanDeep
  })
  ctx.state.widgets.halfArrowStroke = createWidget(widget.STROKE_RECT, {
    x: 201,
    y: 22,
    w: 78,
    h: 66,
    radius: 24,
    line_width: 2,
    color: THEME.cyan
  })
  ctx.state.widgets.halfArrowImg = createWidget(widget.IMG, {
    x: 216,
    y: 31,
    w: 48,
    h: 48,
    src: turnIconSrc('straight', 'cyan')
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
    w: 264,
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
    w: 264,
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

  // Sculpted HIDE / MAP button with crisp upward chevron PNG (sits ABOVE halfTapArea so touch always registers!)
  const halfActionBg = createWidget(widget.FILL_RECT, {
    x: 318,
    y: 174,
    w: 118,
    h: 46,
    radius: 23,
    color: THEME.surfaceElevated
  })
  const halfActionStroke = createWidget(widget.STROKE_RECT, {
    x: 318,
    y: 174,
    w: 118,
    h: 46,
    radius: 23,
    line_width: 1,
    color: THEME.border
  })
  const halfActionIcon = createWidget(widget.IMG, {
    x: 339,
    y: 189,
    w: 16,
    h: 16,
    src: 'icons/ic_chev_up.png'
  })
  ctx.state.widgets.halfActionLabel = createWidget(widget.TEXT, {
    x: 360,
    y: 174,
    w: 68,
    h: 46,
    color: THEME.textPrimary,
    text_size: 17,
    align_h: align.LEFT,
    align_v: align.CENTER_V,
    text: 'HIDE'
  })
  const halfActionHit = createWidget(widget.IMG, {
    x: 314,
    y: 170,
    w: 126,
    h: 54,
    src: ''
  })
  attachTapFeedback(
    halfActionHit,
    halfActionBg,
    () => THEME.surfaceElevated,
    THEME.cyanAction,
    () => ctx.toggleHudLayout()
  )

  ctx.state.widgets.halfTurnGroup = [
    ctx.state.widgets.halfTopRim,
    ctx.state.widgets.halfBg,
    ctx.state.widgets.halfDivider,
    ctx.state.widgets.halfArrowBg,
    ctx.state.widgets.halfArrowStroke,
    ctx.state.widgets.halfArrowImg,
    ctx.state.widgets.halfTitle,
    ctx.state.widgets.halfRoad,
    ctx.state.widgets.halfEtaMeta,
    ctx.state.widgets.halfProgTrack,
    ctx.state.widgets.halfProgFill,
    halfTapArea,
    halfActionBg,
    halfActionStroke,
    halfActionIcon,
    ctx.state.widgets.halfActionLabel,
    halfActionHit
  ]
  for (let i = 0; i < ctx.state.widgets.halfTurnGroup.length; i++) {
    try {
      ctx.state.widgets.halfTurnGroup[i].setProperty(prop.VISIBLE, false)
    } catch (_) {}
  }

  // 11. Exit Confirmation Overlay (with crisp crimson stop medallion)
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
    alpha: 226
  })
  const exitCard = createWidget(widget.FILL_RECT, {
    x: 56,
    y: 126,
    w: 368,
    h: 228,
    radius: 34,
    color: THEME.surface
  })
  const exitCardStroke = createWidget(widget.STROKE_RECT, {
    x: 56,
    y: 126,
    w: 368,
    h: 228,
    radius: 34,
    line_width: 2,
    color: THEME.border
  })
  const exitIcon = createWidget(widget.IMG, {
    x: 224,
    y: 142,
    w: 32,
    h: 32,
    src: 'icons/ic_exit_red.png'
  })
  const exitTitle = createWidget(widget.TEXT, {
    x: 72,
    y: 180,
    w: 336,
    h: 36,
    color: THEME.textPrimary,
    text_size: 26,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: 'End navigation?'
  })
  const exitSub = createWidget(widget.TEXT, {
    x: 76,
    y: 218,
    w: 328,
    h: 28,
    color: THEME.textSecondary,
    text_size: 18,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: ctx.state.dest.name || 'Current route'
  })
  const exitStayBtn = createWidget(widget.BUTTON, {
    x: 76,
    y: 274,
    w: 154,
    h: 60,
    radius: 30,
    normal_color: THEME.surfaceElevated,
    press_color: THEME.border,
    color: THEME.textPrimary,
    text_size: 21,
    text: 'Resume',
    click_func: () => ctx.setExitConfirmVisible(false)
  })
  const exitLeaveBtn = createWidget(widget.BUTTON, {
    x: 250,
    y: 274,
    w: 154,
    h: 60,
    radius: 30,
    normal_color: THEME.crimsonDark,
    press_color: 0xb91c1c,
    color: 0xffffff,
    text_size: 21,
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
    exitIcon,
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

  updateStylePod() {
    const style = this.currentStyle()
    const isDay = style === 'street'
    const iconSrc = STYLE_ICONS[style] || STYLE_ICONS.dark
    const lbl = STYLE_LABELS[style] || 'DARK'
    const ringColor = isDay ? THEME.amber : style === 'vec' || style === 'txt' ? THEME.cyan : THEME.border
    const textColor = isDay ? THEME.amberSoft : THEME.cyan

    const c = this.uiCache || (this.uiCache = {})
    const key = `${style}|${ringColor}`
    if (c.stylePodKey === key) return
    c.stylePodKey = key

    if (this.state.widgets.styleRing) {
      this.state.widgets.styleRing.setProperty(prop.COLOR, ringColor)
    }
    if (this.state.widgets.styleIcon) {
      this.state.widgets.styleIcon.setProperty(prop.SRC, iconSrc)
    }
    if (this.state.widgets.styleLabel) {
      this.state.widgets.styleLabel.setProperty(prop.MORE, {
        text: lbl,
        color: textColor
      })
    }
  },

  updateVoicePod() {
    const lang = this.state.voiceLang
    const isOff = lang === 'off'
    const ringColor = isOff ? THEME.border : THEME.emerald
    const iconSrc = isOff ? 'icons/ic_voice_muted.png' : 'icons/ic_voice_emerald.png'
    const lbl = VOICE_LABELS[lang] || 'TH'
    const textColor = isOff ? THEME.textMuted : THEME.emeraldBright

    const c = this.uiCache || (this.uiCache = {})
    if (c.voicePodKey === lang) return
    c.voicePodKey = lang

    if (this.state.widgets.voiceRing) {
      this.state.widgets.voiceRing.setProperty(prop.COLOR, ringColor)
    }
    if (this.state.widgets.voiceIcon) {
      this.state.widgets.voiceIcon.setProperty(prop.SRC, iconSrc)
    }
    if (this.state.widgets.voiceLabel) {
      this.state.widgets.voiceLabel.setProperty(prop.MORE, {
        text: lbl,
        color: textColor
      })
    }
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
        this.updateStylePod()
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
          this.setTopHud(
            this.state.lastHudArrow || 'straight',
            this.state.lastHudDist || '',
            this.state.lastHudRoad || ''
          )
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
    const tone = this.state.arrivedNotified || isUrgent ? 'emerald' : 'cyan'
    const bgColor = isUrgent ? 0x05261e : THEME.surface
    const badgeBg = this.state.arrivedNotified || isUrgent ? THEME.emeraldDeep : THEME.cyanDeep
    const accentColor = this.state.arrivedNotified || isUrgent ? THEME.emeraldBright : THEME.cyan

    let titleText = action
    if (this.state.arrivedNotified) {
      titleText = 'Arrived'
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
      ? 264
      : distM <= HALF_TURN_TRIGGER_M
        ? Math.max(16, Math.round(264 * (1 - Math.max(0, distM) / HALF_TURN_TRIGGER_M)))
        : 24
    const progW = rawProgW >= 262 ? 264 : Math.max(16, Math.round(rawProgW / 4) * 4)
    const arrowSrc = turnIconSrc(this.state.lastHudArrow || 'straight', tone)
    const btnText = isTxtMode ? 'MAP' : 'HIDE'

    const renderKey = `${bgColor}|${badgeBg}|${accentColor}|${arrowSrc}|${titleText}|${roadText}|${etaMetaText}|${progW}|${btnText}`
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
    if (this.state.widgets.halfArrowImg && (changed || c.halfArrowSrc !== arrowSrc)) {
      c.halfArrowSrc = arrowSrc
      this.state.widgets.halfArrowImg.setProperty(prop.SRC, arrowSrc)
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
    if (this.state.widgets.halfActionLabel && (changed || c.halfBtn !== btnText)) {
      c.halfBtn = btnText
      this.state.widgets.halfActionLabel.setProperty(prop.TEXT, btnText)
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
    this.mapLoadSpinDeg = this.mapLoadSpinDeg || 0
    this.mapLoadTick = this.mapLoadTick || 0
    this.mapLoadTimer = setInterval(() => {
      if (this.destroyed || (!this.mapLoadCardVisible && !this.mapMiniLoadVisible)) {
        this.stopMapLoadAnim()
        return
      }
      this.mapLoadTick = (this.mapLoadTick + 1) % 1000
      this.mapLoadSpinDeg = (this.mapLoadSpinDeg + 45) % 360
      if (this.mapLoadCardVisible && this.state.widgets.mapLoadSpin) {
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
      if (this.mapMiniLoadVisible && this.state.widgets.mapMiniSpin) {
        try {
          this.state.widgets.mapMiniSpin.setProperty(prop.MORE, {
            start_angle: this.mapLoadSpinDeg,
            end_angle: this.mapLoadSpinDeg + 115
          })
        } catch (_) {}
      }
    }, 400)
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
        if (this.state.widgets.mapMiniSpin) {
          this.state.widgets.mapMiniSpin.setProperty(prop.COLOR, miniColor)
        }
        if (this.state.widgets.mapMiniText) {
          this.state.widgets.mapMiniText.setProperty(prop.MORE, {
            text: miniLabel,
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
    const bg = this.state.widgets.exploreBg
    if (!bg) return
    const mode = this.state.freePan || this.state.overviewMode ? 'LIVE' : 'ALL'
    const c = this.uiCache || (this.uiCache = {})
    if (c.exploreMode === mode) return
    c.exploreMode = mode
    if (mode === 'LIVE') {
      bg.setProperty(prop.COLOR, 0xd97706)
      if (this.state.widgets.exploreRing) {
        this.state.widgets.exploreRing.setProperty(prop.COLOR, THEME.amberSoft)
      }
      if (this.state.widgets.exploreIcon) {
        this.state.widgets.exploreIcon.setProperty(prop.SRC, 'icons/ic_recenter_white.png')
      }
      if (this.state.widgets.exploreLabel) {
        this.state.widgets.exploreLabel.setProperty(prop.MORE, {
          text: 'LIVE',
          color: 0xffffff
        })
      }
    } else {
      bg.setProperty(prop.COLOR, THEME.surface)
      if (this.state.widgets.exploreRing) {
        this.state.widgets.exploreRing.setProperty(prop.COLOR, THEME.border)
      }
      if (this.state.widgets.exploreIcon) {
        this.state.widgets.exploreIcon.setProperty(prop.SRC, 'icons/ic_overview_slate.png')
      }
      if (this.state.widgets.exploreLabel) {
        this.state.widgets.exploreLabel.setProperty(prop.MORE, {
          text: 'ALL',
          color: THEME.textSecondary
        })
      }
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
    this.updateStylePod()
    this.updateVoicePod()
    this.updateOrientBtn()
    this.updateExploreBtn()
    this.updateBottomSub()
    if (this.state.lastBottomMainText) {
      this.setBottomMain(this.state.lastBottomMainText)
    }
    if (!this.state.wrongWayAlert && !this.state.halfTurnVisible) {
      this.setTopHud(
        this.state.lastHudArrow || 'straight',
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
    const bg = this.state.widgets.orientBg
    if (!bg) return
    const is25d = this.state.tilt25d && !this.isVectorLayerActive()
    const mode = is25d ? '25d' : this.state.headingUp ? 'hdg' : 'nup'
    const c = this.uiCache || (this.uiCache = {})
    if (c.orientMode === mode) return
    c.orientMode = mode

    const ringColor = is25d ? THEME.indigo : this.state.headingUp ? THEME.cyan : THEME.border
    const fillColor = is25d ? THEME.indigoDeep : THEME.surface
    const iconSrc = is25d
      ? 'icons/ic_tilt3d_indigo.png'
      : this.state.headingUp
        ? 'icons/ic_heading_cyan.png'
        : 'icons/ic_compass_white.png'
    const textColor = is25d
      ? THEME.indigoBright
      : this.state.headingUp
        ? THEME.cyan
        : THEME.textPrimary
    const label = is25d ? '2.5D' : this.state.headingUp ? 'HDG' : 'N-UP'

    bg.setProperty(prop.COLOR, fillColor)
    if (this.state.widgets.orientRing) {
      this.state.widgets.orientRing.setProperty(prop.COLOR, ringColor)
    }
    if (this.state.widgets.orientIcon) {
      this.state.widgets.orientIcon.setProperty(prop.SRC, iconSrc)
    }
    if (this.state.widgets.orientLabel) {
      this.state.widgets.orientLabel.setProperty(prop.MORE, {
        text: label,
        color: textColor
      })
    }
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
    let iconSrc = ''
    let ledColor = THEME.cyan

    if (this.state.offlineMode) {
      const offTag = this.state.offlineVectorFallback ? 'OFF-VEC' : 'OFFLINE'
      statusText = clock ? `${offTag} · ${clock}` : `${offTag} · ${styleLbl} ${zLbl}`
      subColor = THEME.amberSoft
      borderColor = THEME.amber
      iconSrc = 'icons/ic_offline_amber.png'
    } else if (this.state.arrivedNotified) {
      statusText = `ARRIVED · ${styleLbl}`
      subColor = THEME.emeraldBright
      borderColor = THEME.emerald
      iconSrc = 'icons/ic_flag_emerald.png'
    } else if (this.currentStyle() === 'vec') {
      const base = this.state.provider || this.state.travelMode.toUpperCase()
      statusText = clock ? `${clock} · VEC ${zLbl}` : `VEC ${zLbl} · ${base}`
      subColor = THEME.cyan
      ledColor = THEME.cyan
    } else {
      const tag = this.state.mapStatusTag || 'LOAD'
      if (tag === 'LIVE' || tag === 'CACHE') {
        statusText = clock ? `${clock} · ${styleLbl} ${zLbl}` : `${styleLbl} ${zLbl} · ${tag}`
        subColor = THEME.emeraldBright
        ledColor = THEME.emeraldBright
      } else {
        statusText = `${styleLbl} ${zLbl} · ${tag}`
        subColor = tag === 'RETRY' || tag === 'TIMEOUT' ? THEME.amberSoft : THEME.cyan
        ledColor = subColor
      }
    }

    const subKey = `${statusText}|${subColor}|${borderColor}|${iconSrc}|${ledColor}`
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
      if (iconSrc) {
        if (this.state.widgets.bottomLed) {
          this.state.widgets.bottomLed.setProperty(prop.VISIBLE, false)
        }
        if (this.state.widgets.bottomStatusIcon) {
          this.state.widgets.bottomStatusIcon.setProperty(prop.SRC, iconSrc)
          this.state.widgets.bottomStatusIcon.setProperty(prop.VISIBLE, true)
        }
      } else {
        if (this.state.widgets.bottomStatusIcon) {
          this.state.widgets.bottomStatusIcon.setProperty(prop.VISIBLE, false)
        }
        if (this.state.widgets.bottomLed) {
          this.state.widgets.bottomLed.setProperty(prop.COLOR, ledColor)
          this.state.widgets.bottomLed.setProperty(prop.VISIBLE, true)
        }
      }
    }
    this.updateMapLoadingUi()
  },

  setTopHud(arrow, distText, roadText) {
    this.state.lastHudArrow = arrow || 'straight'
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
    const tone = this.state.arrivedNotified || isUrgent ? 'emerald' : 'cyan'
    const badgeBg = tone === 'emerald' ? THEME.emeraldDeep : THEME.cyanDeep
    const strokeColor = tone === 'emerald' ? THEME.emerald : THEME.border
    const iconSrc = turnIconSrc(this.state.lastHudArrow, tone)

    if (this.state.widgets.topHudStroke && c.topStroke !== strokeColor) {
      c.topStroke = strokeColor
      this.state.widgets.topHudStroke.setProperty(prop.COLOR, strokeColor)
    }
    if (this.state.widgets.turnArrowBg && c.topBadgeBg !== badgeBg) {
      c.topBadgeBg = badgeBg
      this.state.widgets.turnArrowBg.setProperty(prop.COLOR, badgeBg)
    }
    if (this.state.widgets.turnArrowImg && c.topArrowSrc !== iconSrc) {
      c.topArrowSrc = iconSrc
      this.state.widgets.turnArrowImg.setProperty(prop.SRC, iconSrc)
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
      this.uiCache.topArrowSrc = null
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
      if (this.state.widgets.turnArrowImg) {
        this.state.widgets.turnArrowImg.setProperty(
          prop.SRC,
          turnIconSrc(isUturn ? 'uturn' : 'warn', 'amber')
        )
      }
      if (this.state.widgets.turnDist) {
        this.state.widgets.turnDist.setProperty(prop.MORE, {
          text: 'WRONG WAY',
          text_size: 24,
          color: 0xfef08a
        })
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
        this.pushTurnNotification('WRONG WAY', detailText || 'Turn back onto route', 5)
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
      if (this.state.widgets.turnDist) {
        this.state.widgets.turnDist.setProperty(prop.MORE, {
          text_size: 30,
          color: THEME.textPrimary
        })
      }
      this.setTopHud(
        this.state.lastHudArrow || 'straight',
        this.state.lastHudDist || '',
        this.state.lastHudRoad || ''
      )
      this.updateHalfScreenTurnHud()
    }
  }
}
