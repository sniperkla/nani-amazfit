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
  VOICE_LABELS
} from './constants'

export function buildMapWidgets(ctx) {
  // 0. Dark backdrop (kept to 1 widget to preserve Zepp OS UI heap)
  createWidget(widget.FILL_RECT, {
    x: 0,
    y: 0,
    w: SCREEN_W,
    h: SCREEN_H,
    color: 0x060b16
  })

  // 1. Vector Canvas Layer (ONLY visible & drawn when vector style or offline vector fallback is active)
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

  // 3. Full-screen transparent drag layer (sits below all HUD buttons)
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
    // Zepp OS often suppresses CLICK_UP after a drag; commit automatically once MOVE stops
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

  // 4. Top Turn-by-Turn Cockpit Card (tap to toggle Compact <-> Half-Screen HUD)
  ctx.state.widgets.topHudBg = createWidget(widget.FILL_RECT, {
    x: 88,
    y: 22,
    w: 304,
    h: 86,
    radius: 34,
    color: 0x0b1220,
    alpha: 244
  })

  ctx.state.widgets.topHudStroke = createWidget(widget.STROKE_RECT, {
    x: 88,
    y: 22,
    w: 304,
    h: 86,
    radius: 34,
    line_width: 2,
    color: 0x24344d
  })

  ctx.state.widgets.turnArrowBg = createWidget(widget.FILL_RECT, {
    x: 98,
    y: 31,
    w: 64,
    h: 68,
    radius: 22,
    color: 0x13263d
  })

  ctx.state.widgets.turnArrow = createWidget(widget.TEXT, {
    x: 98,
    y: 31,
    w: 64,
    h: 68,
    color: 0x00d4ff,
    text_size: 42,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: '↑'
  })

  ctx.state.widgets.turnDist = createWidget(widget.TEXT, {
    x: 172,
    y: 29,
    w: 186,
    h: 40,
    color: 0xf8fafc,
    text_size: 30,
    align_h: align.LEFT,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: ctx.state.gpsFix ? 'Routing...' : 'Waiting GPS'
  })

  ctx.state.widgets.turnRoad = createWidget(widget.TEXT, {
    x: 172,
    y: 69,
    w: 186,
    h: 28,
    color: 0x94a3b8,
    text_size: 19,
    align_h: align.LEFT,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: ctx.state.dest.name || 'Destination'
  })

  const topExpandHint = createWidget(widget.TEXT, {
    x: 360,
    y: 46,
    w: 22,
    h: 36,
    color: 0x64748b,
    text_size: 20,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: '▾'
  })

  const topHit = createWidget(widget.IMG, {
    x: 88,
    y: 22,
    w: 304,
    h: 86,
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

  // 5. Left Control Rail: Unified Zoom Rocker + Speedometer Pod
  createWidget(widget.FILL_RECT, {
    x: 16,
    y: 138,
    w: 58,
    h: 124,
    radius: 29,
    color: 0x0b1220,
    alpha: 238
  })
  createWidget(widget.STROKE_RECT, {
    x: 16,
    y: 138,
    w: 58,
    h: 124,
    radius: 29,
    line_width: 2,
    color: 0x24344d
  })

  createWidget(widget.BUTTON, {
    x: 18,
    y: 140,
    w: 54,
    h: 58,
    radius: 27,
    normal_color: 0x0b1220,
    press_color: 0x1e3a5f,
    color: 0xe2e8f0,
    text_size: 32,
    text: '+',
    click_func: () => ctx.changeZoom(-1)
  })

  createWidget(widget.FILL_RECT, {
    x: 28,
    y: 199,
    w: 34,
    h: 2,
    color: 0x1e293b
  })

  createWidget(widget.BUTTON, {
    x: 18,
    y: 202,
    w: 54,
    h: 58,
    radius: 27,
    normal_color: 0x0b1220,
    press_color: 0x1e3a5f,
    color: 0xe2e8f0,
    text_size: 32,
    text: '−',
    click_func: () => ctx.changeZoom(1)
  })

  createWidget(widget.FILL_RECT, {
    x: 18,
    y: 276,
    w: 72,
    h: 72,
    radius: 24,
    color: 0x0b1220,
    alpha: 242
  })
  createWidget(widget.STROKE_RECT, {
    x: 18,
    y: 276,
    w: 72,
    h: 72,
    radius: 24,
    line_width: 2,
    color: 0x24344d
  })

  ctx.state.widgets.speedVal = createWidget(widget.TEXT, {
    x: 20,
    y: 281,
    w: 68,
    h: 40,
    color: 0xf8fafc,
    text_size: 32,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: '0'
  })

  createWidget(widget.TEXT, {
    x: 20,
    y: 320,
    w: 68,
    h: 20,
    color: 0x64748b,
    text_size: 14,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: 'km/h'
  })

  // 6. Right Control Rail: Glass Action Pills (Style, Voice, Orientation)
  createWidget(widget.STROKE_RECT, {
    x: 400,
    y: 142,
    w: 66,
    h: 56,
    radius: 28,
    line_width: 2,
    color: 0x24344d
  })
  ctx.state.widgets.styleBtn = createWidget(widget.BUTTON, {
    x: 402,
    y: 144,
    w: 62,
    h: 52,
    radius: 26,
    normal_color: 0x0b1220,
    press_color: 0x1e3a5f,
    color: 0x38bdf8,
    text_size: 16,
    text: STYLE_LABELS[ctx.currentStyle()],
    click_func: () => ctx.cycleMapStyle()
  })

  createWidget(widget.STROKE_RECT, {
    x: 400,
    y: 206,
    w: 66,
    h: 56,
    radius: 28,
    line_width: 2,
    color: 0x24344d
  })
  ctx.state.widgets.voiceBtn = createWidget(widget.BUTTON, {
    x: 402,
    y: 208,
    w: 62,
    h: 52,
    radius: 26,
    normal_color: 0x0b1220,
    press_color: 0x064e3b,
    color: ctx.state.voiceLang === 'off' ? 0x64748b : 0x34d399,
    text_size: 16,
    text: VOICE_LABELS[ctx.state.voiceLang] || 'TH',
    click_func: () => ctx.cycleVoiceLang()
  })

  createWidget(widget.STROKE_RECT, {
    x: 400,
    y: 270,
    w: 66,
    h: 56,
    radius: 28,
    line_width: 2,
    color: 0x24344d
  })
  ctx.state.widgets.orientBtn = createWidget(widget.BUTTON, {
    x: 402,
    y: 272,
    w: 62,
    h: 52,
    radius: 26,
    normal_color: ctx.state.tilt25d ? 0x312e81 : 0x0b1220,
    press_color: 0x1e293b,
    color: ctx.state.tilt25d ? 0xc7d2fe : ctx.state.headingUp ? 0x00d4ff : 0xe2e8f0,
    text_size: 16,
    text: ctx.state.tilt25d ? '2.5D' : ctx.state.headingUp ? 'HDG' : 'N-UP',
    click_func: () => ctx.toggleOrientation()
  })

  // 6b. Whole-Route Overview (ALL) / Recenter (LIVE) floating chip
  ctx.state.widgets.exploreBtn = createWidget(widget.BUTTON, {
    x: 190,
    y: 340,
    w: 100,
    h: 36,
    radius: 18,
    normal_color: 0x111c30,
    press_color: 0x0284c7,
    color: 0x38bdf8,
    text_size: 16,
    text: 'ALL',
    click_func: () => ctx.toggleOverviewOrRecenter()
  })

  // 7. Bottom Telemetry Cockpit Bar
  createWidget(widget.FILL_RECT, {
    x: 92,
    y: 386,
    w: 296,
    h: 72,
    radius: 36,
    color: 0x0b1220,
    alpha: 244
  })
  createWidget(widget.STROKE_RECT, {
    x: 92,
    y: 386,
    w: 296,
    h: 72,
    radius: 36,
    line_width: 2,
    color: 0x24344d
  })

  ctx.state.widgets.bottomMain = createWidget(widget.TEXT, {
    x: 108,
    y: 392,
    w: 264,
    h: 34,
    color: 0xf8fafc,
    text_size: 25,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: '-- km · -- min'
  })

  ctx.state.widgets.bottomSub = createWidget(widget.TEXT, {
    x: 108,
    y: 426,
    w: 264,
    h: 24,
    color: 0x64748b,
    text_size: 15,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: `${STYLE_LABELS[ctx.currentStyle()]} · Z${ctx.activeTileZoom()} · LOAD`
  })

  // 7a. Map Loading UI (center card on initial load + compact floating pill during pan/zoom refresh)
  const mapLoadCard = createWidget(widget.FILL_RECT, {
    x: 108,
    y: 150,
    w: 264,
    h: 156,
    radius: 28,
    color: 0x0b1220,
    alpha: 242
  })
  const mapLoadStroke = createWidget(widget.STROKE_RECT, {
    x: 108,
    y: 150,
    w: 264,
    h: 156,
    radius: 28,
    line_width: 2,
    color: 0x24344d
  })
  const mapLoadTrack = createWidget(widget.ARC, {
    x: 214,
    y: 164,
    w: 52,
    h: 52,
    start_angle: 0,
    end_angle: 360,
    line_width: 5,
    color: 0x1e293b
  })
  ctx.state.widgets.mapLoadSpin = createWidget(widget.ARC, {
    x: 214,
    y: 164,
    w: 52,
    h: 52,
    start_angle: 0,
    end_angle: 110,
    line_width: 5,
    color: 0x00d4ff
  })
  ctx.state.widgets.mapLoadTitle = createWidget(widget.TEXT, {
    x: 120,
    y: 224,
    w: 240,
    h: 30,
    color: 0xf8fafc,
    text_size: 21,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: 'Loading map...'
  })
  ctx.state.widgets.mapLoadSub = createWidget(widget.TEXT, {
    x: 120,
    y: 254,
    w: 240,
    h: 24,
    color: 0x64748b,
    text_size: 15,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: `${STYLE_LABELS[ctx.currentStyle()]} · Z${ctx.activeTileZoom()}`
  })
  const mapLoadBarTrack = createWidget(widget.FILL_RECT, {
    x: 148,
    y: 286,
    w: 184,
    h: 6,
    radius: 3,
    color: 0x1e293b
  })
  ctx.state.widgets.mapLoadBarFill = createWidget(widget.FILL_RECT, {
    x: 148,
    y: 286,
    w: 44,
    h: 6,
    radius: 3,
    color: 0x00d4ff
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
    x: 164,
    y: 116,
    w: 152,
    h: 30,
    radius: 15,
    color: 0x0b1220,
    alpha: 236
  })
  const mapMiniStroke = createWidget(widget.STROKE_RECT, {
    x: 164,
    y: 116,
    w: 152,
    h: 30,
    radius: 15,
    line_width: 1,
    color: 0x24344d
  })
  ctx.state.widgets.mapMiniText = createWidget(widget.TEXT, {
    x: 172,
    y: 116,
    w: 136,
    h: 30,
    color: 0x00d4ff,
    text_size: 15,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: 'Loading...'
  })
  ctx.state.widgets.mapMiniLoadGroup = [mapMiniBg, mapMiniStroke, ctx.state.widgets.mapMiniText]
  for (let i = 0; i < ctx.state.widgets.mapMiniLoadGroup.length; i++) {
    try {
      ctx.state.widgets.mapMiniLoadGroup[i].setProperty(prop.VISIBLE, false)
    } catch (_) {}
  }

  // 7b. Half-Screen Cockpit Turn Card (auto pops up within 300m of turn, or tap HUD to toggle)
  ctx.state.widgets.halfBg = createWidget(widget.FILL_RECT, {
    x: 0,
    y: 0,
    w: SCREEN_W,
    h: 244,
    color: 0x09101d
  })

  ctx.state.widgets.halfDivider = createWidget(widget.FILL_RECT, {
    x: 0,
    y: 241,
    w: SCREEN_W,
    h: 3,
    color: 0x00d4ff
  })

  ctx.state.widgets.halfArrowBg = createWidget(widget.FILL_RECT, {
    x: 198,
    y: 16,
    w: 84,
    h: 72,
    radius: 22,
    color: 0x13263d
  })

  ctx.state.widgets.halfArrowStroke = createWidget(widget.STROKE_RECT, {
    x: 198,
    y: 16,
    w: 84,
    h: 72,
    radius: 22,
    line_width: 2,
    color: 0x00d4ff
  })

  ctx.state.widgets.halfArrow = createWidget(widget.TEXT, {
    x: 198,
    y: 16,
    w: 84,
    h: 72,
    color: 0x00d4ff,
    text_size: 54,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: '↑'
  })

  ctx.state.widgets.halfTitle = createWidget(widget.TEXT, {
    x: 32,
    y: 94,
    w: 416,
    h: 46,
    color: 0xf8fafc,
    text_size: 34,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: 'Continue'
  })

  ctx.state.widgets.halfRoad = createWidget(widget.TEXT, {
    x: 40,
    y: 142,
    w: 400,
    h: 32,
    color: 0x94a3b8,
    text_size: 21,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: ctx.state.dest.name || ''
  })

  ctx.state.widgets.halfProgTrack = createWidget(widget.FILL_RECT, {
    x: 44,
    y: 200,
    w: 274,
    h: 10,
    radius: 5,
    color: 0x1e293b
  })

  ctx.state.widgets.halfProgFill = createWidget(widget.FILL_RECT, {
    x: 44,
    y: 200,
    w: 24,
    h: 10,
    radius: 5,
    color: 0x00d4ff
  })

  const halfTapArea = createWidget(widget.IMG, {
    x: 0,
    y: 0,
    w: 328,
    h: 240,
    src: ''
  })
  halfTapArea.addEventListener(event.CLICK_UP, () => {
    ctx.toggleHudLayout()
  })

  ctx.state.widgets.halfActionBtn = createWidget(widget.BUTTON, {
    x: 332,
    y: 185,
    w: 104,
    h: 38,
    radius: 19,
    normal_color: 0x162235,
    press_color: 0x0284c7,
    color: 0x94a3b8,
    text_size: 17,
    text: '▴ HIDE',
    click_func: () => ctx.toggleHudLayout()
  })

  ctx.state.widgets.halfTurnGroup = [
    ctx.state.widgets.halfBg,
    ctx.state.widgets.halfDivider,
    ctx.state.widgets.halfArrowBg,
    ctx.state.widgets.halfArrowStroke,
    ctx.state.widgets.halfArrow,
    ctx.state.widgets.halfTitle,
    ctx.state.widgets.halfRoad,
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

  // 8. Exit Confirmation Overlay (prevents accidental swipe-back while navigating)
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
    alpha: 215
  })

  const exitCard = createWidget(widget.FILL_RECT, {
    x: 56,
    y: 136,
    w: 368,
    h: 208,
    radius: 34,
    color: 0x0b1220
  })

  const exitCardStroke = createWidget(widget.STROKE_RECT, {
    x: 56,
    y: 136,
    w: 368,
    h: 208,
    radius: 34,
    line_width: 2,
    color: 0x24344d
  })

  const exitTitle = createWidget(widget.TEXT, {
    x: 72,
    y: 156,
    w: 336,
    h: 40,
    color: 0xf8fafc,
    text_size: 28,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text: 'Exit navigation?'
  })

  const exitSub = createWidget(widget.TEXT, {
    x: 76,
    y: 198,
    w: 328,
    h: 32,
    color: 0x94a3b8,
    text_size: 20,
    align_h: align.CENTER_H,
    align_v: align.CENTER_V,
    text_style: text_style.ELLIPSIS,
    text: ctx.state.dest.name || 'Current route'
  })

  const exitStayBtn = createWidget(widget.BUTTON, {
    x: 76,
    y: 254,
    w: 154,
    h: 66,
    radius: 33,
    normal_color: 0x162235,
    press_color: 0x24344d,
    color: 0xe2e8f0,
    text_size: 24,
    text: 'Stay',
    click_func: () => ctx.setExitConfirmVisible(false)
  })

  const exitLeaveBtn = createWidget(widget.BUTTON, {
    x: 250,
    y: 254,
    w: 154,
    h: 66,
    radius: 33,
    normal_color: 0xdc2626,
    press_color: 0xb91c1c,
    color: 0xffffff,
    text_size: 24,
    text: 'Exit',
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

  toggleHudLayout() {
    if (this.state.halfTurnVisible) {
      this.state.hudPinnedHalf = false
      this.state.halfDismissedStepKey = this.state.nextStepKey || '__dismissed__'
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
      showToast({ content: 'Half-screen HUD' })
    }
  },

  updateHalfScreenTurnHud() {
    const group = this.state.widgets.halfTurnGroup
    if (!Array.isArray(group)) return

    const isTxtMode = this.currentStyle() === 'txt'
    const nearThreshM = this.state.halfTurnVisible ? HALF_TURN_HIDE_M : HALF_TURN_TRIGGER_M
    const isNearTurn =
      !this.state.arrivedNotified &&
      this.state.nextStepActionable &&
      this.state.nextStepDistM <= nearThreshM &&
      this.state.nextStepKey !== this.state.halfDismissedStepKey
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
      if (
        !this.isVectorLayerActive() &&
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
    const bgColor = isUrgent ? 0x052e23 : 0x09101d
    const badgeBg = isUrgent ? 0x064e3b : 0x13263d
    const accentColor = isUrgent ? 0x34d399 : 0x00d4ff

    let titleText = action
    if (this.state.arrivedNotified) {
      titleText = 'Arrived!'
    } else if (distM <= 25) {
      titleText = `${action} NOW`
    } else if (typeof distM === 'number' && distM < 9000) {
      titleText = `${action} in ${formatDistance(distM)}`
    }

    const roadText = this.state.nextStepRoad || (this.state.dest && this.state.dest.name) || ''
    const rawProgW = this.state.arrivedNotified
      ? 274
      : distM <= HALF_TURN_TRIGGER_M
        ? Math.max(16, Math.round(274 * (1 - Math.max(0, distM) / HALF_TURN_TRIGGER_M)))
        : 24
    const progW = rawProgW >= 272 ? 274 : Math.max(16, Math.round(rawProgW / 4) * 4)
    const arrowText = this.state.lastHudArrow || '↑'
    const btnText = isTxtMode ? '▴ MAP' : '▴ HIDE'

    const renderKey = `${bgColor}|${badgeBg}|${accentColor}|${arrowText}|${titleText}|${roadText}|${progW}|${btnText}`
    if (!changed && renderKey === this.state.lastHalfRenderKey) {
      return
    }
    this.state.lastHalfRenderKey = renderKey
    const c = this.uiCache || (this.uiCache = {})

    if (this.state.widgets.halfBg && (changed || c.halfBg !== bgColor)) {
      c.halfBg = bgColor
      this.state.widgets.halfBg.setProperty(prop.COLOR, bgColor)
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

  // Strictly enforce mutually exclusive map layers (real PNG vs vector canvas)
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
        const label = this.mapMiniLabel || 'Loading...'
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
      const accent = isError || isOfflineTag ? 0xf59e0b : 0x00d4ff
      let title = 'Loading map...'
      if (isOfflineTag) title = 'Offline · Waiting signal'
      else if (txPct !== null) title = `Syncing map ${txPct}%`
      else if (tag === 'TX...') title = 'Transferring map...'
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
            ? 'Updating...'
            : isError
              ? 'Retrying...'
              : 'Loading...'
      const miniColor = isError ? 0xf59e0b : 0x00d4ff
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
      btn.setProperty(prop.MORE, { normal_color: 0xd97706, color: 0xffffff })
      btn.setProperty(prop.TEXT, 'LIVE')
    } else {
      btn.setProperty(prop.MORE, { normal_color: 0x111c30, color: 0x38bdf8 })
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
    const spd = this.state.speedKmh
    let color = 0xffffff
    if (spd >= 100) color = 0xef4444
    else if (spd >= 80) color = 0xf59e0b
    const key = `${spd}|${color}`
    const c = this.uiCache || (this.uiCache = {})
    if (c.speedKey === key) return
    c.speedKey = key
    this.state.widgets.speedVal.setProperty(prop.MORE, {
      text: String(spd),
      color
    })
  },

  updateOrientBtn() {
    const btn = this.state.widgets.orientBtn
    if (!btn) return
    const is25d = this.state.tilt25d && !this.isVectorLayerActive()
    btn.setProperty(prop.MORE, {
      normal_color: is25d ? 0x312e81 : 0x0b1220,
      color: is25d ? 0xc7d2fe : this.state.headingUp ? 0x00d4ff : 0xe2e8f0
    })
    btn.setProperty(prop.TEXT, is25d ? '2.5D' : this.state.headingUp ? 'HDG' : 'N-UP')
  },

  updateBottomSub() {
    if (this.state.dragActive || !this.state.widgets.bottomSub) return
    const styleLbl = this.state.offlineVectorFallback ? 'VEC' : STYLE_LABELS[this.currentStyle()]
    const zLbl =
      this.isVectorLayerActive()
        ? formatDistance(ZOOM_SCALES[this.state.zoomIdx])
        : `Z${this.activeTileZoom()}`
    let tag = ''
    if (this.state.offlineMode) {
      tag = this.state.offlineVectorFallback ? 'OFF-VEC' : 'OFFLINE'
    } else if (this.currentStyle() === 'vec') {
      tag = this.state.provider || this.state.travelMode.toUpperCase()
    } else {
      tag = this.state.mapStatusTag
    }
    const nextText = `${styleLbl} · ${zLbl} · ${tag}`
    const subColor = this.state.offlineMode ? 0xf59e0b : 0x64748b
    const subKey = `${nextText}|${subColor}`
    const c = this.uiCache || (this.uiCache = {})
    if (c.bottomSubKey !== subKey) {
      c.bottomSubKey = subKey
      this.state.widgets.bottomSub.setProperty(prop.MORE, {
        text: nextText,
        color: subColor
      })
    }
    this.updateMapLoadingUi()
  },

  setTopHud(arrow, distText, roadText) {
    this.state.lastHudArrow = arrow
    this.state.lastHudDist = distText
    this.state.lastHudRoad = roadText
    if (this.state.wrongWayAlert || this.state.dragActive || this.state.halfTurnVisible) return
    const c = this.uiCache || (this.uiCache = {})
    if (this.state.widgets.turnArrow && c.topArrow !== arrow) {
      c.topArrow = arrow
      this.state.widgets.turnArrow.setProperty(prop.TEXT, arrow)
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
    }
    const on = Boolean(active)
    if (on) {
      const wasOn = this.state.wrongWayAlert
      this.state.wrongWayAlert = true
      this.updateHalfScreenTurnHud()
      if (this.state.widgets.topHudBg) {
        this.state.widgets.topHudBg.setProperty(prop.COLOR, 0x450a0a)
      }
      if (this.state.widgets.topHudStroke) {
        this.state.widgets.topHudStroke.setProperty(prop.COLOR, 0xef4444)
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
          // Vibrate continuously every 2.2s while moving until heading matches the route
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
        this.state.widgets.topHudBg.setProperty(prop.COLOR, 0x0b1220)
      }
      if (this.state.widgets.topHudStroke) {
        this.state.widgets.topHudStroke.setProperty(prop.COLOR, 0x24344d)
      }
      if (this.state.widgets.turnArrowBg) {
        this.state.widgets.turnArrowBg.setProperty(prop.COLOR, 0x13263d)
      }
      if (this.state.widgets.turnArrow) {
        this.state.widgets.turnArrow.setProperty(prop.MORE, {
          text: this.state.lastHudArrow || '↑',
          color: 0x00d4ff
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
