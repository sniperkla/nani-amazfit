import { createWidget, widget, prop, align, text_style, event } from '@zos/ui'
import { back } from '@zos/router'
import { setScrollLock } from '@zos/page'
import {
  showToast,
  onDigitalCrown,
  offDigitalCrown,
  onGesture,
  offGesture,
  GESTURE_RIGHT,
  GESTURE_UP,
  GESTURE_DOWN
} from '@zos/interaction'
import { Geolocation, Compass, Vibrator } from '@zos/sensor'
import { create as createMedia, id as mediaId } from '@zos/media'
import { LocalStorage } from '@zos/storage'
import { notify as sendWatchNotify, cancel as cancelWatchNotify } from '@zos/notification'
import {
  setPageBrightTime,
  resetPageBrightTime,
  pauseDropWristScreenOff,
  resetDropWristScreenOff,
  pausePalmScreenOff,
  resetPalmScreenOff,
  setWakeUpRelaunch
} from '@zos/display'
import { BasePage } from '@zeppos/zml/base-page'
import {
  haversineDistance,
  bearingDegrees,
  smoothAngleDeg,
  buildRouteCumDist,
  snapToPolyline,
  formatDistance,
  formatEta,
  projectToScreen,
  maneuverArrow,
  maneuverActionText,
  maneuverLabel
} from '../utils/geo'

const SCREEN_W = 480
const SCREEN_H = 480
// 256x256 upscaled by watch GPU (auto_scale) -> 3.5x faster BLE transfer & bigger readable labels
const MAP_IMG_SIZE = 256
const MAP_CX = 240
const MAP_CY = 240
const ZOOM_SCALES = [150, 350, 800, 2000, 5000, 15000]
const TILE_ZOOMS = [17, 16, 15, 14, 13, 12]
const RING_RADIUS_PX = 180
const MAP_WATCHDOG_MS = 8500
const DRAG_MIN_PX = 18
const DRAG_IDLE_COMMIT_MS = 380
const PAN_DEBOUNCE_MS = 60
const ZOOM_DEBOUNCE_MS = 350

const HALF_TURN_TRIGGER_M = 300
const HALF_TURN_HIDE_M = 340
const HALF_TURN_MAP_SHIFT_Y = 80
const MAP_STYLES = ['dark', 'street', 'sat', 'vec', 'txt']
const STYLE_LABELS = { dark: 'DARK', street: 'DAY', sat: 'SAT', vec: 'VEC', txt: 'TXT' }

const VOICE_MODES = ['th', 'en', 'off']
const VOICE_LABELS = { th: 'TH', en: 'EN', off: 'MUTE' }
const MAX_CACHED_FIX_AGE_MS = 30 * 24 * 60 * 60 * 1000
const MAX_CACHED_TILE_AGE_MS = 24 * 60 * 60 * 1000

const storage = new LocalStorage()

function isFreshFix(fix) {
  return Boolean(
    fix &&
      typeof fix.lat === 'number' &&
      typeof fix.lng === 'number' &&
      typeof fix.ts === 'number' &&
      Date.now() - fix.ts <= MAX_CACHED_FIX_AGE_MS
  )
}

function tileMetersPerPx(lat, zoom) {
  return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom)
}

function angleDiffDeg(a, b) {
  return Math.abs((((a - b) % 360) + 540) % 360 - 180)
}

function offsetCoord(lat, lng, distM, brgDeg) {
  const rad = (brgDeg * Math.PI) / 180
  const dLat = (Math.cos(rad) * distM) / 110540
  const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180))
  const dLng = (Math.sin(rad) * distM) / (111320 * cosLat)
  return {
    lat: Math.max(-85, Math.min(85, lat + dLat)),
    lng: Math.max(-180, Math.min(180, lng + dLng))
  }
}

function createInitialMapState() {
  return {
    dest: null,
    travelMode: 'moto',
    voiceLang: 'th',
    sessionId: '',
    gpsFix: null,
    hasLiveGps: false,
    snappedFix: null,
    prevGpsTs: 0,
    speedKmh: 0,
    headingDeg: 0,
    compassReady: false,
    // Orientation modes: N-UP -> HDG -> 2.5D perspective driving view
    headingUp: false,
    tilt25d: false,
    zoomIdx: 1,
    customZoom: null,
    mapStyleIdx: 0,
    // Single-flight map transfer state
    hasRealMapImg: false,
    mapFetchInFlight: false,
    pendingMapReload: false,
    mapStatusTag: 'LOAD',
    mapReqSeq: 0,
    lastMapFetchTs: 0,
    lastMapFetchFix: null,
    lastMapUserFix: null,
    lastMapFetchHeading: 0,
    lastMapFetchStyle: 'dark',
    lastMapFetchTilt: false,
    bypassMapCacheOnce: false,
    mapTileCache: [],
    routeVer: 0,
    lastBottomMainText: '-- km · -- min',
    tileCenterFix: null,
    tileZoom: 16,
    tileHeading: 0,
    // Pan, Whole-Route & Driving Auto-Focus state
    freePan: false,
    overviewMode: false,
    panCenter: null,
    panHeading: 0,
    lastExploreTs: 0,
    manualZoomUntil: 0,
    autoZoomTargetIdx: -1,
    autoZoomTargetSince: 0,
    dragActive: false,
    dragStartX: 0,
    dragStartY: 0,
    dragLastX: 0,
    dragLastY: 0,
    dragBaseOffX: 0,
    dragBaseOffY: 0,
    mapImgOffX: 0,
    mapImgOffY: 0,
    lastDragRenderTs: 0,
    tileImgSize: MAP_IMG_SIZE,
    lastMapImgSize: MAP_IMG_SIZE,
    mapReqMeta: {},
    suppressSwipeBack: false,
    exitConfirmOpen: false,
    // Route, Wrong-Way & Voice state
    nextStepDistM: 9999,
    offRouteM: 0,
    gpsMoveBearing: null,
    courseAnchorFix: null,
    lastGpsMoveTs: 0,
    wrongWayAlert: false,
    wrongWayStreak: 0,
    wrongWaySince: 0,
    offRouteStreak: 0,
    offRouteSince: 0,
    wrongWayMutedUntil: 0,
    lastWrongWayVoiceTs: 0,
    lastRerouteTs: 0,
    lastLiveShiftTs: 0,
    lastSyncRemDistM: null,
    lastSyncStepDistM: null,
    lastSyncEtaS: null,
    lastHudArrow: '↑',
    lastHudDist: 'Routing...',
    lastHudRoad: '',
    nextStepAction: 'Continue',
    nextStepRoad: '',
    nextStepKey: '',
    nextStepActionable: false,
    halfTurnVisible: false,
    hudPinnedHalf: false,
    halfUrgent: false,
    lastHalfRenderKey: '',
    halfDismissedStepKey: '',
    routePoints: [],
    routeRemDist: [],
    traveledIdx: 0,
    provider: '',
    syncInFlight: false,
    lastNavSyncTs: 0,
    lastNavSyncFix: null,
    arrivedNotified: false,
    lastTurn200Key: '',
    lastTurnAlertKey: '',
    lastVoiceCueKey: '',
    currentVoicePrompt: '',
    voiceInFlight: false,
    pendingFallbackClip: '',
    lastDrawTs: 0,
    widgets: {}
  }
}

Page(
  BasePage({
    state: createInitialMapState(),

    onInit() {
      this.state = createInitialMapState()
      this.destroyed = false
      this.mapRetryCount = 0
      this.pageToken = String(Date.now())
      this.tileCacheDirty = false
      this.lastTileCacheSaveTs = 0
      this.mapLoadCardVisible = false
      this.mapMiniLoadVisible = false
      this.navSyncSeq = 0
      this.pendingBypassMapCache = false
      this.canvasVisible = false
      this.activeMapFilePath = ''
      this.lastProgressUiTs = 0
      this.lastCompassTs = 0
      this.lastVibrateTs = 0
      this.voiceInFlightSince = 0
      this.uiCache = {}
      const app = getApp()
      const gd = (app && app.globalData) || {}
      if (gd.selectedDestination) {
        this.state.dest = gd.selectedDestination
        try {
          storage.setItem('tg_nav_active_dest', gd.selectedDestination)
        } catch (_) {}
      } else {
        try {
          const restored = storage.getItem('tg_nav_active_dest')
          if (restored && typeof restored.lat === 'number') this.state.dest = restored
        } catch (_) {}
      }
      this.state.travelMode = gd.travelMode || 'moto'

      if (gd.voiceLang && VOICE_MODES.includes(gd.voiceLang)) {
        this.state.voiceLang = gd.voiceLang
      } else {
        try {
          const saved = storage.getItem('tg_nav_voice_lang')
          if (VOICE_MODES.includes(saved)) this.state.voiceLang = saved
        } catch (_) {}
      }

      if (isFreshFix(gd.lastFix)) {
        this.state.gpsFix = { lat: gd.lastFix.lat, lng: gd.lastFix.lng, ts: gd.lastFix.ts }
      } else {
        try {
          const savedFix = storage.getItem('tg_nav_last_fix')
          if (isFreshFix(savedFix)) {
            this.state.gpsFix = { lat: savedFix.lat, lng: savedFix.lng, ts: savedFix.ts }
          }
        } catch (_) {}
      }

      try {
        const savedTiles = storage.getItem('tg_nav_tile_cache')
        if (Array.isArray(savedTiles) && savedTiles.length > 0) {
          const now = Date.now()
          const restoredTiles = []
          for (let i = 0; i < savedTiles.length && restoredTiles.length < 12; i++) {
            const it = savedTiles[i]
            if (
              it &&
              typeof it.filePath === 'string' &&
              typeof it.lat === 'number' &&
              typeof it.lng === 'number' &&
              typeof it.zoom === 'number' &&
              typeof it.ts === 'number' &&
              now - it.ts <= MAX_CACHED_TILE_AGE_MS
            ) {
              restoredTiles.push({
                filePath: it.filePath,
                lat: it.lat,
                lng: it.lng,
                zoom: it.zoom,
                style: it.style || 'dark',
                heading: it.heading || 0,
                tilt: Boolean(it.tilt),
                size: it.size || MAP_IMG_SIZE,
                routeVer: 0,
                destId: it.destId || '',
                ts: it.ts
              })
            }
          }
          this.state.mapTileCache = restoredTiles
        }
      } catch (_) {}

      this.startDisplayKeepAlive()
      this.player = null
    },

    applyDisplayKeepAlive() {
      try {
        setPageBrightTime({ brightTime: 300000 })
      } catch (_) {}
      try {
        pauseDropWristScreenOff({ duration: 0 })
      } catch (_) {}
      try {
        pausePalmScreenOff({ duration: 0 })
      } catch (_) {}
      try {
        setWakeUpRelaunch({ relaunch: true })
      } catch (_) {}
    },

    startDisplayKeepAlive() {
      this.applyDisplayKeepAlive()
      if (this.keepAliveTimer) clearInterval(this.keepAliveTimer)
      // Renew 5-min bright time every 2 minutes so Zepp OS never sleeps & disconnects mid-ride
      this.keepAliveTimer = setInterval(() => {
        if (this.destroyed) return
        this.applyDisplayKeepAlive()
      }, 120000)
    },

    initMediaPlayer() {
      if (this.player || this.destroyed) return this.player
      try {
        this.player = createMedia(mediaId.PLAYER)
        this.player.addEventListener(this.player.event.PREPARE, (result) => {
          if (this.destroyed || !this.player) return
          if (result) {
            try {
              this.player.start()
            } catch (_) {}
          }
        })
        this.player.addEventListener(this.player.event.COMPLETE, () => {
          if (this.destroyed || !this.player) return
          try {
            this.player.stop()
          } catch (_) {}
        })
      } catch (_) {
        this.player = null
      }
      return this.player
    },

    // 0ms offline playback from assets/balance/voice/<clip> (zero BLE interference)
    playBundledVoice(clipName) {
      if (this.destroyed || !clipName || this.state.voiceLang === 'off') return
      const player = this.initMediaPlayer()
      if (!player) return
      try {
        try {
          player.stop()
        } catch (_) {}
        player.setSource(player.source.FILE, { file: `voice/${clipName}` })
        player.prepare()
      } catch (_) {}
    },

    playVoiceFile(rawPath, fileName) {
      if (this.destroyed || this.state.voiceLang === 'off') return
      const player = this.initMediaPlayer()
      if (!player) return
      const audioPath =
        rawPath && String(rawPath).startsWith('data://')
          ? rawPath
          : `data://${fileName || rawPath}`
      try {
        try {
          player.stop()
        } catch (_) {}
        player.setSource(player.source.FILE, { file: audioPath })
        player.prepare()
      } catch (_) {}
    },

    // On-demand TTS (only invoked when user taps Top HUD so it never clogs map BLE transfers)
    requestVoiceSpeak(text, lang, fallbackClip) {
      if (this.destroyed || !text || this.state.voiceLang === 'off') return
      if (this.state.voiceInFlight && Date.now() - (this.voiceInFlightSince || 0) > 10000) {
        this.state.voiceInFlight = false
      }
      if (this.state.voiceInFlight || this.state.mapFetchInFlight) {
        if (fallbackClip) this.playBundledVoice(fallbackClip)
        return
      }
      this.state.voiceInFlight = true
      this.voiceInFlightSince = Date.now()
      this.state.pendingFallbackClip = fallbackClip || ''
      const useLang = lang === 'en' || lang === 'th' ? lang : this.state.voiceLang

      this.request(
        {
          method: 'FETCH_VOICE_AUDIO',
          params: { text, lang: useLang }
        },
        { timeout: 6000 }
      )
        .then((res) => {
          if (this.destroyed) return
          if (!res || !res.ok) {
            this.state.voiceInFlight = false
            if (this.state.pendingFallbackClip) {
              this.playBundledVoice(this.state.pendingFallbackClip)
              this.state.pendingFallbackClip = ''
            }
          }
        })
        .catch(() => {
          if (this.destroyed) return
          this.state.voiceInFlight = false
          if (this.state.pendingFallbackClip) {
            this.playBundledVoice(this.state.pendingFallbackClip)
            this.state.pendingFallbackClip = ''
          }
        })
    },

    build() {
      if (!this.state.dest) {
        showToast({ content: 'No destination selected' })
        back()
        return
      }

      try {
        setScrollLock({ lock: true })
      } catch (_) {}

      // 0. Dark backdrop (kept to 1 widget to preserve Zepp OS UI heap)
      createWidget(widget.FILL_RECT, {
        x: 0,
        y: 0,
        w: SCREEN_W,
        h: SCREEN_H,
        color: 0x060b16
      })

      // 1. Vector Canvas Layer (ONLY visible & drawn when style === 'vec')
      this.state.widgets.canvas = createWidget(widget.CANVAS, {
        x: 0,
        y: 0,
        w: SCREEN_W,
        h: SCREEN_H
      })
      this.state.widgets.canvas.setProperty(prop.VISIBLE, false)

      // 2. Real Map Image Layer (256x256 PNG hardware-upscaled to 480x480 via auto_scale)
      this.state.widgets.mapImg = createWidget(widget.IMG, {
        x: 0,
        y: 0,
        w: SCREEN_W,
        h: SCREEN_H,
        auto_scale: true,
        auto_scale_obj_fit: true,
        src: ''
      })
      this.state.widgets.mapImg.setProperty(prop.VISIBLE, false)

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
        if (this.panTimer) {
          clearTimeout(this.panTimer)
          this.panTimer = null
        }
        this.clearDragIdleTimer()
        this.state.dragActive = true
        this.state.dragStartX = info.x
        this.state.dragStartY = info.y
        this.state.dragLastX = info.x
        this.state.dragLastY = info.y
        this.state.dragBaseOffX = this.state.mapImgOffX || 0
        this.state.dragBaseOffY = this.state.mapImgOffY || 0
        this.state.lastDragRenderTs = 0
        // Keep left-bezel swipe-right-to-exit working; block it when dragging inside the map
        this.state.suppressSwipeBack = info.x >= 28
      })
      touchLayer.addEventListener(event.MOVE, (info) => {
        if (!this.state.dragActive || !info || typeof info.x !== 'number') return
        this.state.dragLastX = info.x
        this.state.dragLastY = info.y
        // Zepp OS often suppresses CLICK_UP after a drag; commit automatically once MOVE stops
        this.clearDragIdleTimer()
        this.dragIdleTimer = setTimeout(() => {
          this.dragIdleTimer = null
          if (this.destroyed || !this.state.dragActive) return
          this.finishMapDrag(this.state.dragLastX, this.state.dragLastY, true)
        }, DRAG_IDLE_COMMIT_MS)
        const now = Date.now()
        if (now - this.state.lastDragRenderTs < 32) return
        this.state.lastDragRenderTs = now
        if (this.currentStyle() !== 'vec' && this.state.hasRealMapImg) {
          const nx = Math.max(-220, Math.min(220, Math.round(this.state.dragBaseOffX + (info.x - this.state.dragStartX))))
          const ny = Math.max(-220, Math.min(220, Math.round(this.state.dragBaseOffY + (info.y - this.state.dragStartY))))
          if (Math.abs(nx - this.state.mapImgOffX) >= 2 || Math.abs(ny - this.state.mapImgOffY) >= 2) {
            this.setMapImgOffset(nx, ny)
          }
        }
      })
      touchLayer.addEventListener(event.CLICK_UP, (info) => {
        if (!this.state.dragActive) return
        const endX = info && typeof info.x === 'number' ? info.x : this.state.dragLastX
        const endY = info && typeof info.y === 'number' ? info.y : this.state.dragLastY
        this.finishMapDrag(endX, endY, false)
      })
      if (event.MOVE_OUT !== undefined) {
        touchLayer.addEventListener(event.MOVE_OUT, (info) => {
          if (!this.state.dragActive) return
          const endX = info && typeof info.x === 'number' ? info.x : this.state.dragLastX
          const endY = info && typeof info.y === 'number' ? info.y : this.state.dragLastY
          this.finishMapDrag(endX, endY, false)
        })
      }

      // 4. Top Turn-by-Turn Cockpit Card (tap to toggle Compact <-> Half-Screen HUD)
      this.state.widgets.topHudBg = createWidget(widget.FILL_RECT, {
        x: 88,
        y: 22,
        w: 304,
        h: 86,
        radius: 34,
        color: 0x0b1220,
        alpha: 244
      })

      this.state.widgets.topHudStroke = createWidget(widget.STROKE_RECT, {
        x: 88,
        y: 22,
        w: 304,
        h: 86,
        radius: 34,
        line_width: 2,
        color: 0x24344d
      })

      this.state.widgets.turnArrowBg = createWidget(widget.FILL_RECT, {
        x: 98,
        y: 31,
        w: 64,
        h: 68,
        radius: 22,
        color: 0x13263d
      })

      this.state.widgets.turnArrow = createWidget(widget.TEXT, {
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

      this.state.widgets.turnDist = createWidget(widget.TEXT, {
        x: 172,
        y: 29,
        w: 186,
        h: 40,
        color: 0xf8fafc,
        text_size: 30,
        align_h: align.LEFT,
        align_v: align.CENTER_V,
        text_style: text_style.ELLIPSIS,
        text: this.state.gpsFix ? 'Routing...' : 'Waiting GPS'
      })

      this.state.widgets.turnRoad = createWidget(widget.TEXT, {
        x: 172,
        y: 69,
        w: 186,
        h: 28,
        color: 0x94a3b8,
        text_size: 19,
        align_h: align.LEFT,
        align_v: align.CENTER_V,
        text_style: text_style.ELLIPSIS,
        text: this.state.dest.name || 'Destination'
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
        if (this.state.wrongWayAlert) {
          this.state.wrongWayMutedUntil = Date.now() + 12000
          this.setWrongWayAlert(false)
          return
        }
        this.toggleHudLayout()
      })

      this.state.widgets.topHudGroup = [
        this.state.widgets.topHudBg,
        this.state.widgets.topHudStroke,
        this.state.widgets.turnArrowBg,
        this.state.widgets.turnArrow,
        this.state.widgets.turnDist,
        this.state.widgets.turnRoad,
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
        click_func: () => this.changeZoom(-1)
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
        click_func: () => this.changeZoom(1)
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

      this.state.widgets.speedVal = createWidget(widget.TEXT, {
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
      this.state.widgets.styleBtn = createWidget(widget.BUTTON, {
        x: 402,
        y: 144,
        w: 62,
        h: 52,
        radius: 26,
        normal_color: 0x0b1220,
        press_color: 0x1e3a5f,
        color: 0x38bdf8,
        text_size: 16,
        text: STYLE_LABELS[this.currentStyle()],
        click_func: () => this.cycleMapStyle()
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
      this.state.widgets.voiceBtn = createWidget(widget.BUTTON, {
        x: 402,
        y: 208,
        w: 62,
        h: 52,
        radius: 26,
        normal_color: 0x0b1220,
        press_color: 0x064e3b,
        color: this.state.voiceLang === 'off' ? 0x64748b : 0x34d399,
        text_size: 16,
        text: VOICE_LABELS[this.state.voiceLang] || 'TH',
        click_func: () => this.cycleVoiceLang()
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
      this.state.widgets.orientBtn = createWidget(widget.BUTTON, {
        x: 402,
        y: 272,
        w: 62,
        h: 52,
        radius: 26,
        normal_color: this.state.tilt25d ? 0x312e81 : 0x0b1220,
        press_color: 0x1e293b,
        color: this.state.tilt25d ? 0xc7d2fe : this.state.headingUp ? 0x00d4ff : 0xe2e8f0,
        text_size: 16,
        text: this.state.tilt25d ? '2.5D' : this.state.headingUp ? 'HDG' : 'N-UP',
        click_func: () => this.toggleOrientation()
      })

      // 6b. Whole-Route Overview (ALL) / Recenter (LIVE) floating chip
      this.state.widgets.exploreBtn = createWidget(widget.BUTTON, {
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
        click_func: () => this.toggleOverviewOrRecenter()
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

      this.state.widgets.bottomMain = createWidget(widget.TEXT, {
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

      this.state.widgets.bottomSub = createWidget(widget.TEXT, {
        x: 108,
        y: 426,
        w: 264,
        h: 24,
        color: 0x64748b,
        text_size: 15,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text: `${STYLE_LABELS[this.currentStyle()]} · Z${this.activeTileZoom()} · LOAD`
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
      this.state.widgets.mapLoadSpin = createWidget(widget.ARC, {
        x: 214,
        y: 164,
        w: 52,
        h: 52,
        start_angle: 0,
        end_angle: 110,
        line_width: 5,
        color: 0x00d4ff
      })
      this.state.widgets.mapLoadTitle = createWidget(widget.TEXT, {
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
      this.state.widgets.mapLoadSub = createWidget(widget.TEXT, {
        x: 120,
        y: 254,
        w: 240,
        h: 24,
        color: 0x64748b,
        text_size: 15,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text_style: text_style.ELLIPSIS,
        text: `${STYLE_LABELS[this.currentStyle()]} · Z${this.activeTileZoom()}`
      })
      const mapLoadBarTrack = createWidget(widget.FILL_RECT, {
        x: 148,
        y: 286,
        w: 184,
        h: 6,
        radius: 3,
        color: 0x1e293b
      })
      this.state.widgets.mapLoadBarFill = createWidget(widget.FILL_RECT, {
        x: 148,
        y: 286,
        w: 44,
        h: 6,
        radius: 3,
        color: 0x00d4ff
      })
      this.state.widgets.mapLoadGroup = [
        mapLoadCard,
        mapLoadStroke,
        mapLoadTrack,
        this.state.widgets.mapLoadSpin,
        this.state.widgets.mapLoadTitle,
        this.state.widgets.mapLoadSub,
        mapLoadBarTrack,
        this.state.widgets.mapLoadBarFill
      ]
      for (let i = 0; i < this.state.widgets.mapLoadGroup.length; i++) {
        try {
          this.state.widgets.mapLoadGroup[i].setProperty(prop.VISIBLE, false)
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
      this.state.widgets.mapMiniText = createWidget(widget.TEXT, {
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
      this.state.widgets.mapMiniLoadGroup = [mapMiniBg, mapMiniStroke, this.state.widgets.mapMiniText]
      for (let i = 0; i < this.state.widgets.mapMiniLoadGroup.length; i++) {
        try {
          this.state.widgets.mapMiniLoadGroup[i].setProperty(prop.VISIBLE, false)
        } catch (_) {}
      }

      // 7b. Half-Screen Cockpit Turn Card (auto pops up within 300m of turn, or tap HUD to toggle)
      this.state.widgets.halfBg = createWidget(widget.FILL_RECT, {
        x: 0,
        y: 0,
        w: SCREEN_W,
        h: 244,
        color: 0x09101d
      })

      this.state.widgets.halfDivider = createWidget(widget.FILL_RECT, {
        x: 0,
        y: 241,
        w: SCREEN_W,
        h: 3,
        color: 0x00d4ff
      })

      this.state.widgets.halfArrowBg = createWidget(widget.FILL_RECT, {
        x: 198,
        y: 16,
        w: 84,
        h: 72,
        radius: 22,
        color: 0x13263d
      })

      this.state.widgets.halfArrowStroke = createWidget(widget.STROKE_RECT, {
        x: 198,
        y: 16,
        w: 84,
        h: 72,
        radius: 22,
        line_width: 2,
        color: 0x00d4ff
      })

      this.state.widgets.halfArrow = createWidget(widget.TEXT, {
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

      this.state.widgets.halfTitle = createWidget(widget.TEXT, {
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

      this.state.widgets.halfRoad = createWidget(widget.TEXT, {
        x: 40,
        y: 142,
        w: 400,
        h: 32,
        color: 0x94a3b8,
        text_size: 21,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text_style: text_style.ELLIPSIS,
        text: this.state.dest.name || ''
      })

      this.state.widgets.halfProgTrack = createWidget(widget.FILL_RECT, {
        x: 44,
        y: 200,
        w: 274,
        h: 10,
        radius: 5,
        color: 0x1e293b
      })

      this.state.widgets.halfProgFill = createWidget(widget.FILL_RECT, {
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
        this.toggleHudLayout()
      })

      this.state.widgets.halfActionBtn = createWidget(widget.BUTTON, {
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
        click_func: () => this.toggleHudLayout()
      })

      this.state.widgets.halfTurnGroup = [
        this.state.widgets.halfBg,
        this.state.widgets.halfDivider,
        this.state.widgets.halfArrowBg,
        this.state.widgets.halfArrowStroke,
        this.state.widgets.halfArrow,
        this.state.widgets.halfTitle,
        this.state.widgets.halfRoad,
        this.state.widgets.halfProgTrack,
        this.state.widgets.halfProgFill,
        halfTapArea,
        this.state.widgets.halfActionBtn
      ]
      for (let i = 0; i < this.state.widgets.halfTurnGroup.length; i++) {
        try {
          this.state.widgets.halfTurnGroup[i].setProperty(prop.VISIBLE, false)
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
        text: this.state.dest.name || 'Current route'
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
        click_func: () => this.setExitConfirmVisible(false)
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
          this.setExitConfirmVisible(false)
          back()
        }
      })

      this.state.widgets.exitModal = [
        exitBlocker,
        exitScrim,
        exitCard,
        exitCardStroke,
        exitTitle,
        exitSub,
        exitStayBtn,
        exitLeaveBtn
      ]
      this.setExitConfirmVisible(false)

      try {
        this.crownCb = (key, degree) => {
          if (this.state.exitConfirmOpen) return
          if (degree > 0) this.changeZoom(-1)
          else if (degree < 0) this.changeZoom(1)
        }
        onDigitalCrown({ callback: this.crownCb })
      } catch (_) {}

      try {
        onGesture({
          callback: (ev) => {
            if (ev === GESTURE_UP || ev === GESTURE_DOWN) {
              return true
            }
            if (ev === GESTURE_RIGHT) {
              if (this.state.suppressSwipeBack) {
                return true
              }
              if (!this.state.exitConfirmOpen) {
                this.setExitConfirmVisible(true)
              }
              return true
            }
            return false
          }
        })
      } catch (_) {}

      if (this.currentStyle() !== 'vec' && this.state.mapTileCache.length > 0 && this.state.gpsFix) {
        const initCenter = this.state.gpsFix
        const initHit = this.findCachedMapTile(
          initCenter,
          this.activeTileZoom(),
          this.effectiveTileStyle(),
          0,
          false,
          true
        )
        const curDestId = this.currentDestKey()
        if (
          initHit &&
          initHit.distPx <= 135 &&
          (!initHit.entry.destId || !curDestId || initHit.entry.destId === curDestId)
        ) {
          this.state.hasRealMapImg = true
          this.state.tileCenterFix = { lat: initHit.entry.lat, lng: initHit.entry.lng }
          this.state.tileZoom = initHit.entry.zoom
          this.state.tileHeading = initHit.entry.heading || 0
          this.state.tileImgSize = initHit.entry.size || MAP_IMG_SIZE
          this.state.mapStatusTag = 'CACHE'
          if (this.state.widgets.mapImg) {
            this.setMapImgOffset(0, 0)
            this.activeMapFilePath = initHit.entry.filePath
            try {
              this.state.widgets.mapImg.setProperty(prop.VISIBLE, true)
              this.state.widgets.mapImg.setProperty(prop.SRC, initHit.entry.filePath)
            } catch (_) {}
          }
        }
      }

      this.syncLayerVisibility()
      this.initSensors()
      if (this.state.gpsFix && !this.state.syncInFlight) {
        // Compute route session first so the initial map PNG includes the full cyan route
        this.syncNavUpdate(true)
      }
    },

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

    currentStyle() {
      return MAP_STYLES[this.state.mapStyleIdx] || 'dark'
    },

    effectiveTileStyle() {
      const s = this.currentStyle()
      return s === 'txt' ? 'dark' : s
    },

    liveMapBaseY() {
      return this.state.halfTurnVisible && !this.state.tilt25d && !this.state.freePan && !this.state.overviewMode
        ? HALF_TURN_MAP_SHIFT_Y
        : 0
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
          this.currentStyle() !== 'vec' &&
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
      const isUrgent = !this.state.arrivedNotified && this.state.nextStepActionable && distM <= urgentThreshM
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
      const rawProgW =
        this.state.arrivedNotified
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

    activeTileZoom() {
      if (typeof this.state.customZoom === 'number') {
        return Math.max(3, Math.min(18, this.state.customZoom))
      }
      return TILE_ZOOMS[this.state.zoomIdx] || 16
    },

    // Strictly enforce mutually exclusive map layers (real PNG vs vector canvas)
    syncLayerVisibility() {
      const isVec = this.currentStyle() === 'vec'
      const canvas = this.state.widgets.canvas
      const mapImg = this.state.widgets.mapImg

      if (isVec) {
        this.startCompass()
        if (mapImg) mapImg.setProperty(prop.VISIBLE, false)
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
        if (mapImg) {
          mapImg.setProperty(prop.VISIBLE, this.state.hasRealMapImg)
        }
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

      const isVec = this.currentStyle() === 'vec'
      const tag = String(this.state.mapStatusTag || 'LOAD')
      const txMatch = /^TX\s+(\d+)%$/.exec(tag)
      const txPct = txMatch ? Math.max(0, Math.min(100, parseInt(txMatch[1], 10))) : null
      const isError = tag === 'RETRY' || tag === 'TIMEOUT' || tag.indexOf('TX:') === 0
      const isBusy =
        this.state.mapFetchInFlight ||
        tag === 'LOAD' ||
        tag === 'DL...' ||
        tag === 'TX...' ||
        tag === 'PAN...' ||
        txPct !== null ||
        isError

      const showFull = !this.destroyed && !isVec && !this.state.hasRealMapImg && !this.state.halfTurnVisible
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
        const accent = isError ? 0xf59e0b : 0x00d4ff
        let title = 'Loading map...'
        if (txPct !== null) title = `Syncing map ${txPct}%`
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

    clearDragIdleTimer() {
      if (this.dragIdleTimer) {
        clearTimeout(this.dragIdleTimer)
        this.dragIdleTimer = null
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
      if (this.state.widgets.bottomMain && this.state.lastBottomMainText) {
        this.state.widgets.bottomMain.setProperty(prop.TEXT, this.state.lastBottomMainText)
      }
      if (!this.state.wrongWayAlert && !this.state.halfTurnVisible) {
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
      this.updateHalfScreenTurnHud()
    },

    currentDestKey() {
      const d = this.state.dest
      if (!d) return ''
      if (d.id) return String(d.id)
      if (typeof d.lat === 'number' && typeof d.lng === 'number') {
        return `${d.lat.toFixed(4)},${d.lng.toFixed(4)}`
      }
      return ''
    },

    persistMapTileCache(force) {
      if (!this.tileCacheDirty) return
      const now = Date.now()
      if (!force) {
        if (this.state.mapFetchInFlight || this.state.syncInFlight) return
        if (now - (this.lastTileCacheSaveTs || 0) < 60000) return
      }
      this.tileCacheDirty = false
      this.lastTileCacheSaveTs = now
      try {
        storage.setItem('tg_nav_tile_cache', this.state.mapTileCache)
      } catch (_) {}
    },

    cacheMapTile(entry) {
      if (!entry || !entry.filePath) return
      const list = Array.isArray(this.state.mapTileCache) ? this.state.mapTileCache : []
      const filtered = list.filter((it) => it && it.filePath !== entry.filePath)
      filtered.unshift(entry)
      if (filtered.length > 12) filtered.length = 12
      this.state.mapTileCache = filtered
      this.tileCacheDirty = true
      this.persistMapTileCache(false)
    },

    calcTileScreenOffset(tileEntry, targetFix) {
      const mpp = tileMetersPerPx(tileEntry.lat, tileEntry.zoom)
      if (!mpp || mpp <= 0) return null
      const dLatM = (targetFix.lat - tileEntry.lat) * 110540
      const cosLat = Math.max(0.1, Math.cos((tileEntry.lat * Math.PI) / 180))
      const dLngM = (targetFix.lng - tileEntry.lng) * 111320 * cosLat
      const worldDxPx = dLngM / mpp
      const worldDyPx = -dLatM / mpp
      const rad = ((tileEntry.heading || 0) * Math.PI) / 180
      const cosH = Math.cos(rad)
      const sinH = Math.sin(rad)
      const rx = worldDxPx * cosH + worldDyPx * sinH
      const ry = -worldDxPx * sinH + worldDyPx * cosH
      const pxScale = (tileEntry.size || MAP_IMG_SIZE) / SCREEN_W
      const offX = Math.round(-rx / pxScale)
      const offY = Math.round(-ry / pxScale)
      return { offX, offY, distPx: Math.sqrt(offX * offX + offY * offY) }
    },

    findCachedMapTile(centerFix, zoom, style, heading, tilt, allowTiltFallback) {
      const list = this.state.mapTileCache
      if (!Array.isArray(list) || list.length === 0 || !centerFix) return null
      const maxHeadingDiff = this.state.freePan ? 22 : 8
      const curDestId = this.currentDestKey()
      let best = null
      for (let i = 0; i < list.length; i++) {
        const it = list[i]
        if (!it || it.style !== style || it.zoom !== zoom) continue
        if (!allowTiltFallback && Boolean(it.tilt) !== Boolean(tilt)) continue
        const verMatch =
          it.routeVer === this.state.routeVer ||
          (this.state.freePan && it.routeVer === 0 && Boolean(curDestId && it.destId && it.destId === curDestId))
        if (!verMatch) continue
        if (angleDiffDeg(it.heading || 0, heading || 0) > maxHeadingDiff) continue
        const off = this.calcTileScreenOffset(it, centerFix)
        if (!off) continue
        if (!best || off.distPx < best.distPx) {
          best = { entry: it, offX: off.offX, offY: off.offY, distPx: off.distPx }
        }
      }
      return best
    },

    finishMapDrag(endX, endY, immediate) {
      if (!this.state.dragActive) return
      this.clearDragIdleTimer()
      const dx = endX - this.state.dragStartX
      const dy = endY - this.state.dragStartY
      this.state.dragActive = false
      this.state.suppressSwipeBack = false
      if (Math.sqrt(dx * dx + dy * dy) >= DRAG_MIN_PX) {
        this.commitMapDrag(dx, dy, Boolean(immediate))
      } else {
        if (this.currentStyle() !== 'vec' && this.state.hasRealMapImg) {
          this.setMapImgOffset(this.state.dragBaseOffX, this.state.dragBaseOffY)
        }
        if (this.state.pendingMapReload && !this.state.mapFetchInFlight) {
          this.flushPendingMapReload()
        }
      }
      this.refreshHud()
    },

    schedulePanTileFetch(immediate) {
      if (this.panTimer) {
        clearTimeout(this.panTimer)
        this.panTimer = null
      }
      const runFetch = () => {
        this.panTimer = null
        if (this.destroyed || this.currentStyle() === 'vec') return
        // Only preempt a stalled transfer (>1.2s); active BLE transfers finish cleanly then flush pendingMapReload
        if (this.state.mapFetchInFlight && Date.now() - this.state.lastMapFetchTs >= 1200) {
          this.state.mapFetchInFlight = false
          this.clearMapWatchdog()
        }
        this.queueMapTile(true)
      }
      if (immediate) {
        runFetch()
      } else {
        this.panTimer = setTimeout(runFetch, PAN_DEBOUNCE_MS)
      }
    },

    commitMapDrag(dx, dy, immediate) {
      const wasFreePan = Boolean(this.state.freePan || this.state.overviewMode)
      const baseCenter =
        (wasFreePan && this.state.panCenter) ||
        this.state.tileCenterFix ||
        this.state.snappedFix ||
        this.state.gpsFix
      if (!baseCenter) return

      const z = this.activeTileZoom()
      const mpp =
        this.currentStyle() === 'vec'
          ? typeof this.state.customZoom === 'number'
            ? tileMetersPerPx(baseCenter.lat, this.state.customZoom)
            : ZOOM_SCALES[this.state.zoomIdx] / RING_RADIUS_PX
          : tileMetersPerPx(baseCenter.lat, z)
      if (!mpp || mpp <= 0) return

      const hdg =
        this.currentStyle() === 'vec'
          ? this.state.headingUp && !this.state.freePan && !this.state.overviewMode
            ? this.state.headingDeg
            : 0
          : this.state.tileHeading || 0

      // When entering freePan from LIVE mode, fold any existing live-shift/half-screen offset into the initial delta
      const effDx = !wasFreePan && this.currentStyle() !== 'vec' ? dx + (this.state.dragBaseOffX || 0) : dx
      const effDy = !wasFreePan && this.currentStyle() !== 'vec' ? dy + (this.state.dragBaseOffY || 0) : dy

      // Dragging finger by (+dx, +dy) moves viewport center by (-dx, -dy)
      // Scale screen pixels using the currently displayed tile's pixel size
      const activeTileSize = this.state.tileImgSize || MAP_IMG_SIZE
      const pxScale = this.currentStyle() === 'vec' ? 1 : activeTileSize / SCREEN_W
      const rad = (hdg * Math.PI) / 180
      const cosH = Math.cos(rad)
      const sinH = Math.sin(rad)
      const rx = -effDx * pxScale
      const ry = -effDy * pxScale
      const worldDxPx = rx * cosH - ry * sinH
      const worldDyPx = rx * sinH + ry * cosH

      const cosLat = Math.max(0.1, Math.cos((baseCenter.lat * Math.PI) / 180))
      const newLng = Math.max(
        -180,
        Math.min(180, baseCenter.lng + (worldDxPx * mpp) / (111320 * cosLat))
      )
      const newLat = Math.max(
        -85,
        Math.min(85, baseCenter.lat + (-worldDyPx * mpp) / 110540)
      )

      this.state.freePan = true
      this.state.overviewMode = false
      this.state.panCenter = { lat: newLat, lng: newLng }
      this.state.panHeading = hdg
      this.state.lastExploreTs = Date.now()
      if (this.currentStyle() !== 'vec') {
        this.state.mapStatusTag = 'PAN...'
      }
      this.updateExploreBtn()
      this.updateBottomSub()
      this.updateHalfScreenTurnHud()

      if (this.currentStyle() === 'vec') {
        this.drawVectorMap()
      } else {
        const nx = Math.max(-220, Math.min(220, Math.round(this.state.dragBaseOffX + dx)))
        const ny = Math.max(-220, Math.min(220, Math.round(this.state.dragBaseOffY + dy)))
        if (this.state.hasRealMapImg) {
          this.setMapImgOffset(nx, ny)
        }
        this.schedulePanTileFetch(Boolean(immediate))
      }
    },

    recenterToLive(toastText) {
      if (this.panTimer) {
        clearTimeout(this.panTimer)
        this.panTimer = null
      }
      this.clearDragIdleTimer()
      this.state.dragActive = false
      this.state.freePan = false
      this.state.overviewMode = false
      this.state.panCenter = null
      this.state.panHeading = 0
      this.state.customZoom = null
      this.updateHalfScreenTurnHud()
      this.setMapImgOffset(0, this.liveMapBaseY())

      const liveFix = this.state.snappedFix || this.state.gpsFix
      if (!liveFix) {
        if (this.currentStyle() !== 'vec') {
          this.state.hasRealMapImg = false
          this.state.mapStatusTag = 'LOAD'
          this.syncLayerVisibility()
        }
        this.updateExploreBtn()
        this.updateBottomSub()
        if (toastText) showToast({ content: 'Waiting GPS...' })
        if (this.currentStyle() === 'vec') {
          this.drawVectorMap()
        }
        return
      }

      this.updateExploreBtn()
      this.updateBottomSub()
      if (toastText) showToast({ content: toastText })

      if (this.currentStyle() === 'vec') {
        this.drawVectorMap()
      } else {
        this.queueMapTile(true)
      }
    },

    getRouteLookAheadBearing(fix) {
      const pts = this.state.routePoints
      if (pts && pts.length >= 2) {
        // traveledIdx is the start vertex of the current segment (behind the user);
        // always look ahead starting from traveledIdx + 1 so bearing never flips 180 deg backward.
        const start = Math.max(1, Math.min((this.state.traveledIdx || 0) + 1, pts.length - 1))
        for (let i = start; i < pts.length; i++) {
          const d = haversineDistance(fix.lat, fix.lng, pts[i][0], pts[i][1])
          if (d >= 35) {
            return bearingDegrees(fix.lat, fix.lng, pts[i][0], pts[i][1])
          }
        }
        const lastPt = pts[pts.length - 1]
        if (haversineDistance(fix.lat, fix.lng, lastPt[0], lastPt[1]) >= 3) {
          return bearingDegrees(fix.lat, fix.lng, lastPt[0], lastPt[1])
        }
      }
      if (this.state.dest && typeof this.state.dest.lat === 'number') {
        return bearingDegrees(fix.lat, fix.lng, this.state.dest.lat, this.state.dest.lng)
      }
      return this.state.headingDeg || 0
    },

    getNavHeading(lookBrg) {
      const now = Date.now()
      if (
        typeof this.state.gpsMoveBearing === 'number' &&
        (this.state.speedKmh >= 4 || now - this.state.lastGpsMoveTs <= 25000)
      ) {
        return this.state.gpsMoveBearing
      }
      if (
        this.state.routePoints.length >= 2 &&
        this.state.offRouteM < 25 &&
        typeof lookBrg === 'number'
      ) {
        return lookBrg
      }
      if (this.state.compassReady) {
        return this.state.headingDeg || 0
      }
      return typeof lookBrg === 'number' ? lookBrg : this.state.headingDeg || 0
    },

    computeAutoDriveZoomIdx() {
      if (this.state.nextStepDistM <= 250) return 0 // Z17: crisp intersection view
      if (this.state.speedKmh >= 75) return 3 // Z14: highway look-ahead
      if (this.state.speedKmh >= 45) return 2 // Z15: main road
      return 1 // Z16: city street
    },

    toggleOverviewOrRecenter() {
      if (this.state.freePan || this.state.overviewMode) {
        this.recenterToLive('Live GPS')
        return
      }

      const fix = this.state.snappedFix || this.state.gpsFix
      const dest = this.state.dest
      if (!fix && !dest) return

      const pts =
        this.state.routePoints.length >= 2
          ? this.state.routePoints
          : fix && dest
            ? [
                [fix.lat, fix.lng],
                [dest.lat, dest.lng]
              ]
            : dest
              ? [[dest.lat, dest.lng]]
              : [[fix.lat, fix.lng]]

      let minLat = 90
      let maxLat = -90
      let minLng = 180
      let maxLng = -180
      for (let i = 0; i < pts.length; i++) {
        const la = pts[i][0]
        const ln = pts[i][1]
        if (la < minLat) minLat = la
        if (la > maxLat) maxLat = la
        if (ln < minLng) minLng = ln
        if (ln > maxLng) maxLng = ln
      }
      if (fix) {
        if (fix.lat < minLat) minLat = fix.lat
        if (fix.lat > maxLat) maxLat = fix.lat
        if (fix.lng < minLng) minLng = fix.lng
        if (fix.lng > maxLng) maxLng = fix.lng
      }
      if (dest) {
        if (dest.lat < minLat) minLat = dest.lat
        if (dest.lat > maxLat) maxLat = dest.lat
        if (dest.lng < minLng) minLng = dest.lng
        if (dest.lng > maxLng) maxLng = dest.lng
      }

      const midLat = (minLat + maxLat) / 2
      const midLng = (minLng + maxLng) / 2
      const cosLat = Math.max(0.1, Math.cos((midLat * Math.PI) / 180))
      const spanLatM = Math.max(150, (maxLat - minLat) * 110540)
      const spanLngM = Math.max(150, (maxLng - minLng) * 111320 * cosLat)
      const fitPx = Math.round(250 * (MAP_IMG_SIZE / SCREEN_W))
      const neededMpp = Math.max(spanLatM, spanLngM) / fitPx
      const rawZ = Math.floor(Math.log2((156543.03392 * cosLat) / neededMpp))
      const fitZoom = Math.max(3, Math.min(17, rawZ))

      this.state.overviewMode = true
      this.state.freePan = true
      this.state.panCenter = { lat: midLat, lng: midLng }
      this.state.panHeading = 0
      this.state.customZoom = fitZoom
      this.state.lastExploreTs = Date.now()

      this.updateExploreBtn()
      this.updateBottomSub()
      this.updateHalfScreenTurnHud()
      showToast({ content: `Whole route (Z${fitZoom})` })

      if (this.currentStyle() === 'vec') {
        this.drawVectorMap()
      } else {
        this.queueMapTile(true)
      }
    },

    cycleVoiceLang() {
      const idx = VOICE_MODES.indexOf(this.state.voiceLang)
      const next = VOICE_MODES[(idx + 1) % VOICE_MODES.length]
      this.state.voiceLang = next
      this.state.lastVoiceCueKey = ''

      try {
        storage.setItem('tg_nav_voice_lang', next)
        const app = getApp()
        if (app && app.globalData) app.globalData.voiceLang = next
      } catch (_) {}

      if (this.state.widgets.voiceBtn) {
        this.state.widgets.voiceBtn.setProperty(prop.MORE, {
          normal_color: 0x0b1220,
          color: next === 'off' ? 0x64748b : 0x34d399
        })
        this.state.widgets.voiceBtn.setProperty(prop.TEXT, VOICE_LABELS[next])
      }

      this.request({
        method: 'SET_VOICE_LANG',
        params: { voiceLang: next }
      }).catch(() => {})

      if (next === 'off') {
        showToast({ content: 'Voice muted' })
      } else {
        showToast({ content: next === 'th' ? 'Voice: ไทย' : 'Voice: English' })
        this.playBundledVoice(next === 'th' ? 'th_straight.mp3' : 'en_straight.mp3')
      }
    },

    // Single-flight queue: at most 1 BLE map transfer runs at a time; newer requests wait cleanly
    queueMapTile(force, bypassCache) {
      if (this.currentStyle() === 'vec') return
      if (bypassCache) this.state.bypassMapCacheOnce = true
      const now = Date.now()
      if (this.state.mapFetchInFlight) {
        if (now - this.state.lastMapFetchTs > MAP_WATCHDOG_MS) {
          this.state.mapFetchInFlight = false
        } else {
          if (force) this.state.pendingMapReload = true
          return
        }
      }
      this.sendMapTileRequest()
    },

    clearMapWatchdog() {
      if (this.mapWatchdogTimer) {
        clearTimeout(this.mapWatchdogTimer)
        this.mapWatchdogTimer = null
      }
    },

    clearMapRetry() {
      if (this.mapRetryTimer) {
        clearTimeout(this.mapRetryTimer)
        this.mapRetryTimer = null
      }
    },

    startMapWatchdog(reqSeq) {
      this.clearMapWatchdog()
      this.mapWatchdogTimer = setTimeout(() => {
        this.mapWatchdogTimer = null
        if (this.destroyed) return
        if (this.state.mapFetchInFlight && this.state.mapReqSeq === reqSeq) {
          this.state.mapFetchInFlight = false
          this.state.mapStatusTag = 'RETRY'
          this.updateBottomSub()
          if (this.state.pendingMapReload) {
            this.flushPendingMapReload()
          } else {
            this.scheduleMapRetry()
          }
        }
      }, MAP_WATCHDOG_MS + 1000)
    },

    scheduleMapRetry() {
      if (this.destroyed || this.currentStyle() === 'vec') return
      if (this.mapRetryCount >= 3 && this.state.hasRealMapImg) return
      this.clearMapRetry()
      const delays = [2500, 4500, 7000, 12000]
      const idx = Math.min(this.mapRetryCount, delays.length - 1)
      const waitMs = delays[idx]
      this.mapRetryCount = Math.min(this.mapRetryCount + 1, 10)
      this.mapRetryTimer = setTimeout(() => {
        this.mapRetryTimer = null
        if (this.destroyed || this.currentStyle() === 'vec') return
        if (!this.state.mapFetchInFlight) {
          this.sendMapTileRequest()
        }
      }, waitMs)
    },

    flushPendingMapReload() {
      if (this.destroyed) return
      if (this.state.pendingMapReload && this.currentStyle() !== 'vec') {
        this.state.pendingMapReload = false
        this.sendMapTileRequest()
      }
    },

    sendMapTileRequest() {
      if (this.destroyed) return
      if (this.currentStyle() === 'vec') return
      const style = this.effectiveTileStyle()
      this.clearMapRetry()

      const liveFix = this.state.snappedFix || this.state.gpsFix
      const destObj =
        this.state.dest && typeof this.state.dest.lat === 'number'
          ? { lat: this.state.dest.lat, lng: this.state.dest.lng }
          : null
      const reqZoom = this.activeTileZoom()
      const lookBrg = liveFix ? this.getRouteLookAheadBearing(liveFix) : this.state.headingDeg || 0

      let centerFix =
        (this.state.freePan || this.state.overviewMode) && this.state.panCenter
          ? this.state.panCenter
          : liveFix
      if (!centerFix) return

      const useTilt = this.state.tilt25d && !this.state.overviewMode && !this.state.freePan

      // Route-forward look-ahead in 2D LIVE mode (2.5D already places user at y=61% looking ahead)
      if (
        !useTilt &&
        !this.state.freePan &&
        !this.state.overviewMode &&
        liveFix &&
        (this.state.routePoints.length >= 2 || this.state.speedKmh >= 5)
      ) {
        const lookAheadM = 28 * tileMetersPerPx(liveFix.lat, reqZoom)
        centerFix = offsetCoord(liveFix.lat, liveFix.lng, lookAheadM, lookBrg)
      }

      const navHeading = Math.round(this.getNavHeading(lookBrg))
      const reqHeading = this.state.overviewMode
        ? 0
        : this.state.freePan
          ? Math.round(this.state.panHeading || 0)
          : this.state.headingUp || useTilt
            ? navHeading
            : 0
      const reqSize = this.state.freePan ? 240 : MAP_IMG_SIZE
      const bypassCache = Boolean(this.state.bypassMapCacheOnce)
      this.state.bypassMapCacheOnce = false

      // Reuse already-transferred watch tile immediately when panning back to a visited area
      const cachedHit = !bypassCache
        ? this.findCachedMapTile(centerFix, reqZoom, style, reqHeading, useTilt, false)
        : null
      const instantHitPx = this.state.freePan ? 135 : 72
      if (cachedHit && cachedHit.distPx <= instantHitPx) {
        this.state.hasRealMapImg = true
        this.state.tileCenterFix = { lat: cachedHit.entry.lat, lng: cachedHit.entry.lng }
        this.state.tileZoom = cachedHit.entry.zoom
        this.state.tileHeading = cachedHit.entry.heading || 0
        this.state.tileImgSize = cachedHit.entry.size || MAP_IMG_SIZE
        this.state.lastMapFetchFix = { lat: cachedHit.entry.lat, lng: cachedHit.entry.lng }
        this.state.lastMapFetchHeading = cachedHit.entry.heading || 0
        this.state.lastMapFetchStyle = cachedHit.entry.style
        this.state.lastMapFetchTilt = Boolean(cachedHit.entry.tilt)
        this.state.lastMapImgSize = cachedHit.entry.size || MAP_IMG_SIZE
        this.state.mapStatusTag = this.state.overviewMode
          ? 'ALL'
          : this.state.freePan
            ? 'CACHE'
            : 'LIVE'
        this.syncLayerVisibility()
        if (this.state.widgets.mapImg && !this.state.dragActive) {
          const hitX = this.state.freePan ? Math.max(-220, Math.min(220, cachedHit.offX)) : 0
          const hitY = this.state.freePan ? Math.max(-220, Math.min(220, cachedHit.offY)) : this.liveMapBaseY()
          this.setMapImgOffset(hitX, hitY)
          this.activeMapFilePath = cachedHit.entry.filePath
          try {
            this.state.widgets.mapImg.setProperty(prop.VISIBLE, true)
            this.state.widgets.mapImg.setProperty(prop.SRC, cachedHit.entry.filePath)
          } catch (_) {}
        }
        this.refreshHud()
        return
      }
      // When panning (including from 2.5D mode), pre-show a nearby cached tile while the crisp 2D tile transfers
      const previewHit =
        cachedHit ||
        (!bypassCache && this.state.freePan
          ? this.findCachedMapTile(centerFix, reqZoom, style, reqHeading, useTilt, true)
          : null)
      if (previewHit && previewHit.distPx <= 220 && this.state.freePan && this.state.widgets.mapImg && !this.state.dragActive) {
        const preX = Math.max(-220, Math.min(220, previewHit.offX))
        const preY = Math.max(-220, Math.min(220, previewHit.offY))
        this.state.tileCenterFix = { lat: previewHit.entry.lat, lng: previewHit.entry.lng }
        this.state.tileZoom = previewHit.entry.zoom
        this.state.tileHeading = previewHit.entry.heading || 0
        this.state.tileImgSize = previewHit.entry.size || MAP_IMG_SIZE
        this.setMapImgOffset(preX, preY)
        this.activeMapFilePath = previewHit.entry.filePath
        try {
          this.state.widgets.mapImg.setProperty(prop.VISIBLE, true)
          this.state.widgets.mapImg.setProperty(prop.SRC, previewHit.entry.filePath)
        } catch (_) {}
      }

      // Skip duplicate back-to-back request for the exact same pan/view target
      if (
        !bypassCache &&
        this.state.hasRealMapImg &&
        this.state.lastMapFetchFix &&
        Date.now() - this.state.lastMapFetchTs < 4000 &&
        this.state.lastMapFetchStyle === style &&
        Boolean(this.state.lastMapFetchTilt) === Boolean(useTilt) &&
        this.state.tileZoom === reqZoom &&
        angleDiffDeg(this.state.lastMapFetchHeading || 0, reqHeading || 0) <= 5
      ) {
        const dupOff = this.calcTileScreenOffset(
          {
            lat: this.state.lastMapFetchFix.lat,
            lng: this.state.lastMapFetchFix.lng,
            zoom: reqZoom,
            heading: reqHeading,
            size: reqSize
          },
          centerFix
        )
        if (dupOff && dupOff.distPx <= 12) {
          this.state.pendingMapReload = false
          this.state.mapStatusTag = this.state.overviewMode ? 'ALL' : this.state.freePan ? 'PAN' : 'LIVE'
          this.updateBottomSub()
          return
        }
      }

      this.state.mapReqSeq += 1
      const reqSeq = this.state.mapReqSeq

      this.state.mapFetchInFlight = true
      this.state.pendingMapReload = false
      this.state.mapStatusTag = 'DL...'
      this.state.lastMapFetchTs = Date.now()
      this.state.lastMapFetchFix = { lat: centerFix.lat, lng: centerFix.lng }
      this.state.lastMapUserFix = liveFix ? { lat: liveFix.lat, lng: liveFix.lng } : null
      this.state.lastMapFetchHeading = reqHeading
      this.state.lastMapFetchStyle = style
      this.state.lastMapFetchTilt = Boolean(useTilt)
      this.state.lastMapImgSize = reqSize
      this.state.mapReqMeta[reqSeq] = {
        lat: centerFix.lat,
        lng: centerFix.lng,
        zoom: reqZoom,
        style,
        heading: reqHeading,
        tilt: Boolean(useTilt),
        size: reqSize,
        routeVer: this.state.routeVer
      }
      const metaKeys = Object.keys(this.state.mapReqMeta)
      if (metaKeys.length > 8) {
        delete this.state.mapReqMeta[metaKeys[0]]
      }
      this.updateBottomSub()
      this.startMapWatchdog(reqSeq)

      const reqParams = {
        session_id: this.state.sessionId || '',
        lat: centerFix.lat,
        lng: centerFix.lng,
        zoom: reqZoom,
        style,
        heading: reqHeading,
        size: reqSize,
        req_seq: reqSeq,
        page_token: this.pageToken || '',
        active_tile: this.activeMapFilePath ? String(this.activeMapFilePath).split('/').pop() : '',
        tilt: useTilt ? 1 : 0
      }
      if (liveFix) {
        reqParams.user_lat = liveFix.lat
        reqParams.user_lng = liveFix.lng
        reqParams.user_heading = navHeading
      }
      if (destObj) {
        reqParams.dest_lat = destObj.lat
        reqParams.dest_lng = destObj.lng
      }

      this.request(
        {
          method: 'FETCH_MAP_TILE',
          params: reqParams
        },
        { timeout: 11000 }
      )
        .then((res) => {
          if (this.destroyed) return
          if (reqSeq < this.state.mapReqSeq) return
          if (!res || !res.ok) {
            const errMsg = (res && res.error) || 'err'
            if (errMsg === 'superseded') return
            this.clearMapWatchdog()
            this.state.mapFetchInFlight = false
            this.state.mapStatusTag = errMsg.slice(0, 12)
            this.updateBottomSub()
            if (this.state.pendingMapReload) {
              this.flushPendingMapReload()
            } else {
              this.scheduleMapRetry()
            }
          } else {
            this.state.mapStatusTag = 'TX...'
            this.updateBottomSub()
          }
        })
        .catch(() => {
          if (this.destroyed) return
          if (reqSeq < this.state.mapReqSeq) return
          this.clearMapWatchdog()
          this.state.mapFetchInFlight = false
          this.state.mapStatusTag = 'TIMEOUT'
          this.updateBottomSub()
          if (this.state.pendingMapReload) {
            this.flushPendingMapReload()
          } else {
            this.scheduleMapRetry()
          }
        })
    },

    onReceivedFile(file) {
      file.on('progress', (prog) => {
        if (this.destroyed) return
        const params = file.params || {}
        if (params.type === 'map' && prog && prog.data && prog.data.fileSize > 0) {
          const rxSeq = parseInt(params.req_seq, 10) || 0
          if (rxSeq > 0 && rxSeq < this.state.mapReqSeq) return
          const pct = Math.round((prog.data.loadedSize / prog.data.fileSize) * 100)
          const now = Date.now()
          if (pct < 100 && now - (this.lastProgressUiTs || 0) < 500) return
          this.lastProgressUiTs = now
          this.state.mapStatusTag = `TX ${pct}%`
          this.updateBottomSub()
        }
      })

      file.on('change', (ev) => {
        if (this.destroyed) return
        const st = ev && ev.data && ev.data.readyState
        const params = file.params || {}
        if (st === 'transferred') {
          if (params.type === 'voice') {
            this.state.voiceInFlight = false
            this.state.pendingFallbackClip = ''
            this.playVoiceFile(file.filePath, file.fileName)
            return
          }

          if (params.type === 'map') {
            const rxSeq = parseInt(params.req_seq, 10) || 0
            const meta = (rxSeq && this.state.mapReqMeta && this.state.mapReqMeta[rxSeq]) || null
            if (rxSeq && this.state.mapReqMeta) {
              delete this.state.mapReqMeta[rxSeq]
            }
            const tileLat = meta ? meta.lat : this.state.lastMapFetchFix && this.state.lastMapFetchFix.lat
            const tileLng = meta ? meta.lng : this.state.lastMapFetchFix && this.state.lastMapFetchFix.lng
            const rxZoom = (meta && meta.zoom) || parseInt(params.zoom, 10) || this.activeTileZoom()
            const rxHeading = meta ? meta.heading : this.state.lastMapFetchHeading || 0
            const rxStyle = (meta && meta.style) || this.state.lastMapFetchStyle || this.effectiveTileStyle()
            const rxTilt = meta ? Boolean(meta.tilt) : Boolean(this.state.lastMapFetchTilt)
            const rxSize = (meta && meta.size) || this.state.lastMapImgSize || MAP_IMG_SIZE
            const rxRouteVer = meta ? meta.routeVer : this.state.routeVer

            // Always cache every completed tile so panning back stays instant
            if (typeof tileLat === 'number' && typeof tileLng === 'number') {
              this.cacheMapTile({
                filePath: file.filePath,
                lat: tileLat,
                lng: tileLng,
                zoom: rxZoom,
                style: rxStyle,
                heading: rxHeading,
                tilt: rxTilt,
                size: rxSize,
                routeVer: rxRouteVer,
                destId: this.currentDestKey(),
                ts: Date.now()
              })
            }

            if (rxSeq > 0 && rxSeq < this.state.mapReqSeq) {
              // Ignore stale delayed tile from an older request (already cached above)
              return
            }

            this.clearMapWatchdog()
            this.clearMapRetry()
            this.mapRetryCount = 0
            this.state.mapFetchInFlight = false

            // Never swap image or reset offset while user's finger is actively dragging
            if (this.state.dragActive) {
              this.state.pendingMapReload = true
              return
            }

            if (this.currentStyle() !== 'vec') {
              const firstLoad = !this.state.hasRealMapImg
              this.state.hasRealMapImg = true
              this.state.mapStatusTag = this.state.overviewMode
                ? 'ALL'
                : this.state.freePan
                  ? 'PAN'
                  : 'LIVE'
              if (typeof tileLat === 'number' && typeof tileLng === 'number') {
                this.state.tileCenterFix = { lat: tileLat, lng: tileLng }
                this.state.tileZoom = rxZoom
                this.state.tileHeading = rxHeading
                this.state.tileImgSize = rxSize
              }
              this.syncLayerVisibility()
              if (this.state.widgets.mapImg) {
                let offX = 0
                let offY = this.liveMapBaseY()
                if (this.state.freePan && this.state.panCenter && typeof tileLat === 'number') {
                  const off = this.calcTileScreenOffset(
                    { lat: tileLat, lng: tileLng, zoom: rxZoom, heading: rxHeading, size: rxSize },
                    this.state.panCenter
                  )
                  if (off) {
                    offX = Math.max(-220, Math.min(220, off.offX))
                    offY = Math.max(-220, Math.min(220, off.offY))
                  }
                }
                this.setMapImgOffset(offX, offY)
                this.activeMapFilePath = file.filePath
                try {
                  this.state.widgets.mapImg.setProperty(prop.VISIBLE, true)
                  this.state.widgets.mapImg.setProperty(prop.SRC, file.filePath)
                } catch (_) {}
              }
              this.refreshHud()
              if (firstLoad) {
                showToast({ content: 'Map live' })
              }
            }
            this.flushPendingMapReload()
          }
        } else if (st === 'error' || st === 'canceled') {
          if (params.type === 'voice') {
            this.state.voiceInFlight = false
            if (this.state.pendingFallbackClip) {
              this.playBundledVoice(this.state.pendingFallbackClip)
              this.state.pendingFallbackClip = ''
            }
          } else if (params.type === 'map') {
            if (file.filePath && Array.isArray(this.state.mapTileCache)) {
              this.state.mapTileCache = this.state.mapTileCache.filter(
                (it) => it && it.filePath !== file.filePath
              )
            }
            const rxSeq = parseInt(params.req_seq, 10) || 0
            if (rxSeq > 0 && rxSeq < this.state.mapReqSeq) return
            this.clearMapWatchdog()
            this.state.mapFetchInFlight = false
            this.state.mapStatusTag = `TX:${st}`
            this.updateBottomSub()
            if (this.state.pendingMapReload) {
              this.flushPendingMapReload()
            } else if (st === 'error') {
              this.scheduleMapRetry()
            }
          }
        }
      })
    },

    shouldAutoRefreshMap(now, lat, lng, firstFix) {
      if (this.currentStyle() === 'vec') return false
      if (this.state.freePan || this.state.overviewMode || this.state.dragActive) return false
      if (firstFix || !this.state.hasRealMapImg) return true

      const elapsed = now - this.state.lastMapFetchTs
      const refFix = this.state.lastMapUserFix || this.state.lastMapFetchFix
      const movedM = refFix ? haversineDistance(refFix.lat, refFix.lng, lat, lng) : 9999

      if (
        this.state.headingUp &&
        elapsed >= 2000 &&
        angleDiffDeg(this.state.headingDeg, this.state.tileHeading) >= 28
      ) {
        return true
      }

      const dTurn = this.state.nextStepDistM
      if (dTurn <= 300) return elapsed >= 2200 && movedM >= 18
      if (dTurn <= 800 || this.state.speedKmh >= 30) return elapsed >= 3500 && movedM >= 35
      return elapsed >= 5000 && movedM >= 55
    },

    updateLocalRouteProgress(lat, lng, now) {
      if (this.state.arrivedNotified || this.state.routePoints.length < 2) return
      const snap = snapToPolyline(
        lat,
        lng,
        this.state.routePoints,
        this.state.traveledIdx,
        this.state.routeRemDist
      )
      if (!snap) return

      this.state.offRouteM = snap.offRouteM
      this.state.snappedFix =
        snap.offRouteM <= 45 ? { lat: snap.snappedLat, lng: snap.snappedLng } : { lat, lng }

      if (snap.offRouteM < 35) {
        if (
          snap.segmentIndex >= this.state.traveledIdx ||
          (snap.segmentIndex < this.state.traveledIdx - 3 && this.state.speedKmh >= 6)
        ) {
          this.state.traveledIdx = snap.segmentIndex
        }
      } else if (snap.segmentIndex > this.state.traveledIdx) {
        this.state.traveledIdx = snap.segmentIndex
      }

      if (
        typeof this.state.lastSyncRemDistM === 'number' &&
        this.state.lastSyncRemDistM > 0 &&
        snap.offRouteM < 45
      ) {
        const liveRemM = Math.max(0, snap.remainingDistM)
        const progressedM = Math.max(0, this.state.lastSyncRemDistM - liveRemM)
        const liveStepM =
          typeof this.state.lastSyncStepDistM === 'number'
            ? Math.max(0, this.state.lastSyncStepDistM - progressedM)
            : liveRemM
        this.state.nextStepDistM = liveStepM

        const nextDistTxt = formatDistance(liveStepM)
        if (nextDistTxt !== this.state.lastHudDist) {
          this.state.lastHudDist = nextDistTxt
          if (
            !this.state.wrongWayAlert &&
            !this.state.dragActive &&
            !this.state.halfTurnVisible &&
            this.state.widgets.turnDist
          ) {
            this.state.widgets.turnDist.setProperty(prop.TEXT, nextDistTxt)
          }
        }

        const liveEtaS =
          typeof this.state.lastSyncEtaS === 'number'
            ? Math.max(
                0,
                Math.round(
                  this.state.lastSyncEtaS *
                    Math.min(1.2, liveRemM / Math.max(1, this.state.lastSyncRemDistM))
                )
              )
            : null
        const nextBottomTxt = `${formatDistance(liveRemM)} · ${formatEta(liveEtaS)}`
        if (nextBottomTxt !== this.state.lastBottomMainText) {
          this.setBottomMain(nextBottomTxt)
        }
        this.updateHalfScreenTurnHud()
      }
    },

    updateLiveMapShift(now) {
      if (
        this.currentStyle() === 'vec' ||
        !this.state.hasRealMapImg ||
        this.state.freePan ||
        this.state.overviewMode ||
        this.state.dragActive ||
        this.state.tilt25d
      ) {
        return
      }
      if (!this.state.lastMapUserFix || !this.state.snappedFix) return
      if (now - this.state.lastLiveShiftTs < 400) return
      this.state.lastLiveShiftTs = now

      const off = this.calcTileScreenOffset(
        {
          lat: this.state.lastMapUserFix.lat,
          lng: this.state.lastMapUserFix.lng,
          zoom: this.state.tileZoom || this.activeTileZoom(),
          heading: this.state.tileHeading || 0,
          size: this.state.lastMapImgSize || MAP_IMG_SIZE
        },
        this.state.snappedFix
      )
      if (!off) return
      const baseY = this.liveMapBaseY()
      const sx = Math.max(-85, Math.min(85, off.offX))
      const sy = Math.max(-85, Math.min(baseY ? 160 : 85, off.offY + baseY))
      if (Math.abs(sx - this.state.mapImgOffX) >= 3 || Math.abs(sy - this.state.mapImgOffY) >= 3) {
        this.setMapImgOffset(sx, sy)
      }
    },

    initSensors() {
      try {
        this.vibrator = new Vibrator()
      } catch (_) {}

      try {
        this.geo = new Geolocation()
        this.geoCallback = () => {
          if (this.destroyed) return
          if (this.geo.getStatus() === 'A') {
            const lat = this.geo.getLatitude()
            const lng = this.geo.getLongitude()
            if (typeof lat === 'number' && typeof lng === 'number' && !isNaN(lat) && !isNaN(lng)) {
              const now = Date.now()
              const firstLiveFix = !this.state.hasLiveGps
              const jumpedFromCache =
                firstLiveFix &&
                this.state.gpsFix &&
                haversineDistance(this.state.gpsFix.lat, this.state.gpsFix.lng, lat, lng) >= 40

              if (!firstLiveFix && this.state.gpsFix && this.state.prevGpsTs > 0) {
                const dtSec = (now - this.state.prevGpsTs) / 1000
                const movedM = haversineDistance(
                  this.state.gpsFix.lat,
                  this.state.gpsFix.lng,
                  lat,
                  lng
                )
                // Reject impossible single-tick GPS multipath teleports (> 80m in < 1.5s)
                if (dtSec > 0 && dtSec < 1.5 && movedM > 80) {
                  return
                }
                if (dtSec >= 0.4 && dtSec <= 15) {
                  const instKmh = (movedM / dtSec) * 3.6
                  if (instKmh <= 180) {
                    const smoothed =
                      instKmh < 1.8 ? 0 : this.state.speedKmh * 0.4 + instKmh * 0.6
                    this.state.speedKmh = Math.round(smoothed)
                    this.updateSpeedBadge()
                  }
                }
              }

              // Track GPS course-over-ground with circular EMA smoothing to prevent multipath flips
              if (firstLiveFix || !this.state.courseAnchorFix) {
                this.state.courseAnchorFix = { lat, lng }
              } else {
                const courseDistM = haversineDistance(
                  this.state.courseAnchorFix.lat,
                  this.state.courseAnchorFix.lng,
                  lat,
                  lng
                )
                const minStepM = this.state.speedKmh >= 12 ? 7 : 9
                if (courseDistM >= minStepM) {
                  const rawBrg = bearingDegrees(
                    this.state.courseAnchorFix.lat,
                    this.state.courseAnchorFix.lng,
                    lat,
                    lng
                  )
                  const moveBrg =
                    typeof this.state.gpsMoveBearing === 'number' &&
                    now - this.state.lastGpsMoveTs <= 12000
                      ? smoothAngleDeg(this.state.gpsMoveBearing, rawBrg, 0.45)
                      : rawBrg
                  this.state.gpsMoveBearing = moveBrg
                  this.state.lastGpsMoveTs = now
                  this.state.courseAnchorFix = { lat, lng }
                  // While moving, GPS travel bearing is far more accurate than wrist compass
                  this.state.headingDeg = moveBrg
                }
              }

              this.state.hasLiveGps = true
              this.state.prevGpsTs = now
              this.state.gpsFix = { lat, lng, ts: now }
              if (jumpedFromCache) {
                this.state.sessionId = ''
                this.state.routePoints = []
                this.state.routeRemDist = []
                this.state.traveledIdx = 0
                this.state.snappedFix = { lat, lng }
              } else if (this.state.routePoints.length < 2) {
                this.state.snappedFix = { lat, lng }
              }

              // 0ms local route projection, live turn distance & smooth map glide
              this.updateLocalRouteProgress(lat, lng, now)
              this.updateLiveMapShift(now)

              if (firstLiveFix || now - (this.lastSavedFixTs || 0) > 60000) {
                this.lastSavedFixTs = now
                try {
                  storage.setItem('tg_nav_last_fix', this.state.gpsFix)
                } catch (_) {}
                try {
                  const app = getApp()
                  if (app && app.globalData) app.globalData.lastFix = this.state.gpsFix
                } catch (_) {}
              }

              const movedSinceSyncM = this.state.lastNavSyncFix
                ? haversineDistance(
                    this.state.lastNavSyncFix.lat,
                    this.state.lastNavSyncFix.lng,
                    lat,
                    lng
                  )
                : 9999
              const isStationary =
                !firstLiveFix &&
                Boolean(this.state.sessionId) &&
                this.state.speedKmh < 2 &&
                movedSinceSyncM < 5 &&
                this.state.offRouteM < 20 &&
                this.state.nextStepDistM > 60
              const navInterval = isStationary
                ? 6500
                : this.state.nextStepDistM <= 350 || this.state.offRouteM >= 25
                  ? 1200
                  : 2500
              const urgentSync =
                (this.state.offRouteM >= 40 && now - this.state.lastNavSyncTs >= 1000) ||
                (this.state.nextStepDistM <= 12 && now - this.state.lastNavSyncTs >= 800)
              const needsRouteInit = Boolean(jumpedFromCache || (firstLiveFix && !this.state.sessionId))
              if (firstLiveFix || urgentSync || now - this.state.lastNavSyncTs >= navInterval) {
                this.syncNavUpdate(needsRouteInit, Boolean(jumpedFromCache))
              }

              // Auto-recenter to LIVE route focus after 10s of driving if user panned or viewed ALL
              if (
                (this.state.freePan || this.state.overviewMode) &&
                !this.state.dragActive &&
                this.state.speedKmh >= 8 &&
                now - this.state.lastExploreTs >= 10000
              ) {
                this.recenterToLive('Auto-focused route')
              }

              // Speed & turn-aware auto-zoom while driving (paused 25s after manual zoom)
              if (
                !this.state.freePan &&
                !this.state.overviewMode &&
                typeof this.state.customZoom !== 'number' &&
                now >= this.state.manualZoomUntil &&
                (this.state.speedKmh >= 5 || this.state.nextStepDistM <= 250)
              ) {
                const targetIdx = this.computeAutoDriveZoomIdx()
                if (targetIdx !== this.state.zoomIdx) {
                  if (targetIdx !== this.state.autoZoomTargetIdx) {
                    this.state.autoZoomTargetIdx = targetIdx
                    this.state.autoZoomTargetSince = now
                  } else {
                    const holdMs = targetIdx === 0 && this.state.nextStepDistM <= 250 ? 1000 : 4000
                    if (now - this.state.autoZoomTargetSince >= holdMs) {
                      this.state.zoomIdx = targetIdx
                      this.state.autoZoomTargetIdx = -1
                      this.updateBottomSub()
                      if (this.currentStyle() !== 'vec') {
                        this.queueMapTile(false)
                      }
                    }
                  }
                } else {
                  this.state.autoZoomTargetIdx = -1
                }
              }

              this.evaluateWrongWay(now)

              if (!needsRouteInit && this.shouldAutoRefreshMap(now, lat, lng, false)) {
                this.queueMapTile(false, false)
              }

              this.throttledVectorDraw()
            }
          }
        }
        this.geo.start()
        this.geo.onChange(this.geoCallback)
        if (this.geo.getStatus() === 'A') this.geoCallback()
      } catch (_) {}

      if (this.currentStyle() === 'vec') {
        this.startCompass()
      }
    },

    startCompass() {
      if (this.destroyed || this.compass) return
      try {
        this.compass = new Compass()
        this.compassCallback = () => {
          if (this.destroyed || !this.compass || this.state.speedKmh >= 3 || this.currentStyle() !== 'vec') return
          const now = Date.now()
          if (now - (this.lastCompassTs || 0) < 500) return
          this.lastCompassTs = now
          if (this.compass.getStatus()) {
            const angle = this.compass.getDirectionAngle()
            if (typeof angle === 'number' && !isNaN(angle)) {
              this.state.compassReady = true
              // Keep on-route heading locked to GPS/route at stops so noisy wrist magnetometer never flips the arrow
              const allowCompass =
                this.state.speedKmh < 3 &&
                now - this.state.lastGpsMoveTs > 20000 &&
                (this.state.routePoints.length < 2 || this.state.offRouteM >= 25)
              if (allowCompass) {
                this.state.headingDeg = angle
                this.throttledVectorDraw()
              }
            }
          }
        }
        this.compass.start()
        this.compass.onChange(this.compassCallback)
      } catch (_) {
        this.compass = null
        this.compassCallback = null
      }
    },

    stopCompass() {
      try {
        if (this.compass && this.compassCallback) {
          this.compass.offChange(this.compassCallback)
          this.compass.stop()
        }
      } catch (_) {}
      this.compass = null
      this.compassCallback = null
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

    pulseVibrate() {
      const now = Date.now()
      if (now - (this.lastVibrateTs || 0) < 1500) return
      this.lastVibrateTs = now
      try {
        if (this.vibrator) {
          this.vibrator.stop()
          this.vibrator.start()
        }
      } catch (_) {}
    },

    cycleMapStyle() {
      this.state.mapStyleIdx = (this.state.mapStyleIdx + 1) % MAP_STYLES.length
      const style = this.currentStyle()
      if (this.state.widgets.styleBtn) {
        this.state.widgets.styleBtn.setProperty(prop.TEXT, STYLE_LABELS[style])
      }
      this.syncLayerVisibility()
      this.updateHalfScreenTurnHud()
      this.updateBottomSub()

      if (style === 'vec') {
        showToast({ content: 'Vector map' })
      } else if (style === 'txt') {
        showToast({ content: 'Half-screen text mode' })
        this.queueMapTile(false)
      } else {
        showToast({ content: `Loading ${STYLE_LABELS[style]}...` })
        this.queueMapTile(true)
      }
    },

    scheduleZoomTileFetch() {
      if (this.zoomTimer) {
        clearTimeout(this.zoomTimer)
        this.zoomTimer = null
      }
      this.zoomTimer = setTimeout(() => {
        this.zoomTimer = null
        this.queueMapTile(true)
      }, ZOOM_DEBOUNCE_MS)
    },

    changeZoom(delta) {
      this.state.manualZoomUntil = Date.now() + 25000
      if (typeof this.state.customZoom === 'number') {
        const nextZ = Math.max(3, Math.min(18, this.state.customZoom - delta))
        if (nextZ !== this.state.customZoom) {
          this.state.customZoom = nextZ
          this.updateBottomSub()
          if (this.currentStyle() === 'vec') {
            this.drawVectorMap()
          } else {
            this.scheduleZoomTileFetch()
          }
          showToast({ content: `Zoom Z${nextZ}` })
        }
        return
      }

      const next = Math.max(0, Math.min(ZOOM_SCALES.length - 1, this.state.zoomIdx + delta))
      if (next !== this.state.zoomIdx) {
        this.state.zoomIdx = next
        this.updateBottomSub()
        if (this.currentStyle() === 'vec') {
          this.drawVectorMap()
        } else {
          this.scheduleZoomTileFetch()
        }
        showToast({ content: `Zoom Z${TILE_ZOOMS[next]}` })
      }
    },

    updateOrientBtn() {
      const btn = this.state.widgets.orientBtn
      if (!btn) return
      const is25d = this.state.tilt25d && this.currentStyle() !== 'vec'
      btn.setProperty(prop.MORE, {
        normal_color: is25d ? 0x312e81 : 0x0b1220,
        color: is25d ? 0xc7d2fe : this.state.headingUp ? 0x00d4ff : 0xe2e8f0
      })
      btn.setProperty(prop.TEXT, is25d ? '2.5D' : this.state.headingUp ? 'HDG' : 'N-UP')
    },

    toggleOrientation() {
      if (this.currentStyle() === 'vec') {
        this.state.tilt25d = false
        this.state.headingUp = !this.state.headingUp
        this.updateOrientBtn()
        this.drawVectorMap()
        return
      }

      if (!this.state.headingUp && !this.state.tilt25d) {
        this.state.headingUp = true
        this.state.tilt25d = false
        showToast({ content: 'Heading-Up' })
      } else if (this.state.headingUp && !this.state.tilt25d) {
        this.state.headingUp = true
        this.state.tilt25d = true
        showToast({ content: '2.5D Driving View' })
      } else {
        this.state.headingUp = false
        this.state.tilt25d = false
        showToast({ content: 'North-Up' })
      }
      this.updateOrientBtn()
      this.queueMapTile(true)
    },

    updateBottomSub() {
      if (this.state.dragActive || !this.state.widgets.bottomSub) return
      const styleLbl = STYLE_LABELS[this.currentStyle()]
      const zLbl =
        this.currentStyle() === 'vec'
          ? formatDistance(ZOOM_SCALES[this.state.zoomIdx])
          : `Z${this.activeTileZoom()}`
      const tag =
        this.currentStyle() === 'vec'
          ? this.state.provider || this.state.travelMode.toUpperCase()
          : this.state.mapStatusTag
      const nextText = `${styleLbl} · ${zLbl} · ${tag}`
      const c = this.uiCache || (this.uiCache = {})
      if (c.bottomSubText !== nextText) {
        c.bottomSubText = nextText
        this.state.widgets.bottomSub.setProperty(prop.TEXT, nextText)
      }
      this.updateMapLoadingUi()
    },

    syncNavUpdate(forceReroute, bypassMapCache) {
      if (this.destroyed || !this.state.gpsFix || !this.state.dest) return
      const now = Date.now()
      if (bypassMapCache) this.pendingBypassMapCache = true
      if (this.state.syncInFlight && !forceReroute) {
        if (now - this.state.lastNavSyncTs > 10000) {
          this.state.syncInFlight = false
        } else {
          return
        }
      }
      this.navSyncSeq = (this.navSyncSeq || 0) + 1
      const reqSeq = this.navSyncSeq
      this.state.syncInFlight = true
      this.state.lastNavSyncTs = now
      this.state.lastNavSyncFix = { lat: this.state.gpsFix.lat, lng: this.state.gpsFix.lng }

      this.request(
        {
          method: 'NAV_UPDATE',
          params: {
            session_id: this.state.sessionId || undefined,
            dest_id: this.state.dest.id,
            to_lat: this.state.dest.lat,
            to_lng: this.state.dest.lng,
            to_name: this.state.dest.name,
            lat: this.state.gpsFix.lat,
            lng: this.state.gpsFix.lng,
            mode: this.state.travelMode,
            lang: this.state.voiceLang === 'en' ? 'en' : 'th',
            force_reroute: Boolean(forceReroute)
          }
        },
        { timeout: 8000 }
      )
        .then((res) => {
          if (this.destroyed || reqSeq < this.navSyncSeq) return
          this.state.syncInFlight = false
          if (!res || !res.ok) {
            const bypass = Boolean(this.pendingBypassMapCache)
            this.pendingBypassMapCache = false
            if ((!this.state.hasRealMapImg || bypass) && this.currentStyle() !== 'vec') {
              this.queueMapTile(true, bypass)
            }
            return
          }

          const hadSession = Boolean(this.state.sessionId)
          if (res.session_id) this.state.sessionId = res.session_id
          if (res.provider) this.state.provider = res.provider
          if (res.voice_prompt) this.state.currentVoicePrompt = res.voice_prompt

          if (typeof res.snapped_lat === 'number' && typeof res.snapped_lng === 'number') {
            this.state.snappedFix = { lat: res.snapped_lat, lng: res.snapped_lng }
          }
          if (typeof res.off_route_m === 'number') {
            this.state.offRouteM = res.off_route_m
          }

          if (Array.isArray(res.points) && res.points.length >= 2) {
            this.state.routePoints = res.points
            this.state.routeRemDist = buildRouteCumDist(res.points)
            if (!hadSession || res.rerouted) {
              this.state.routeVer += 1
            }
            if (res.rerouted) {
              this.state.lastRerouteTs = Date.now()
              this.state.wrongWayStreak = 0
              this.state.wrongWaySince = 0
              this.state.offRouteStreak = 0
              this.state.offRouteSince = 0
              if (hadSession && !forceReroute) {
                showToast({ content: 'Missed turn · Rerouting' })
              }
            }
            if (this.state.lastGpsMoveTs === 0 && this.state.gpsFix) {
              this.state.headingDeg = this.getRouteLookAheadBearing(this.state.gpsFix)
            }
          }
          if (typeof res.traveled_idx === 'number') {
            this.state.traveledIdx = res.traveled_idx
          }
          this.state.lastSyncRemDistM =
            typeof res.remaining_distance_m === 'number' ? res.remaining_distance_m : null
          this.state.lastSyncEtaS =
            typeof res.remaining_duration_s === 'number' ? res.remaining_duration_s : null

          if (res.arrived) {
            this.setWrongWayAlert(false)
            this.state.nextStepDistM = 0
            this.state.lastSyncStepDistM = 0
            this.state.nextStepAction = 'Arrived'
            this.state.nextStepRoad = this.state.dest.name || ''
            this.state.nextStepActionable = false
            if (!this.state.arrivedNotified) {
              this.state.arrivedNotified = true
              this.pushTurnNotification('★ Arrived', this.state.dest.name || 'Destination reached', 3)
              this.pulseVibrate()
              showToast({ content: `Arrived: ${this.state.dest.name}` })
            }
            this.setTopHud('★', 'Arrived!', this.state.dest.name)
            this.setBottomMain('0 m · Arrived')
          } else {
            if (res.next_step) {
              const ns = res.next_step
              this.state.nextStepDistM =
                typeof ns.distance_m === 'number' ? ns.distance_m : 9999
              this.state.lastSyncStepDistM =
                typeof ns.distance_m === 'number' ? ns.distance_m : this.state.lastSyncRemDistM
              const arrow = maneuverArrow(ns.type, ns.mod)
              const actionText = maneuverActionText(ns.type, ns.mod)
              const label = maneuverLabel(ns.type, ns.mod, ns.name)
              const stepKey = `${ns.type}_${ns.mod}_${ns.name}`
              const isTurnAction = this.isActionableTurn(ns.type, ns.mod)
              if (stepKey !== this.state.nextStepKey) {
                this.state.halfDismissedStepKey = ''
              }
              this.state.nextStepKey = stepKey
              this.state.nextStepAction = actionText
              this.state.nextStepRoad = ns.name || this.state.dest.name || ''
              this.state.nextStepActionable = isTurnAction
              this.setTopHud(arrow, formatDistance(ns.distance_m), label)

              const roadName = ns.name || this.state.dest.name || 'Next road'
              const etaTail = this.formatNotifFooter(res.remaining_distance_m, res.remaining_duration_s)
              if (isTurnAction && ns.distance_m <= 220 && ns.distance_m > 70) {
                if (stepKey !== this.state.lastTurn200Key) {
                  this.state.lastTurn200Key = stepKey
                  const distTxt = formatDistance(ns.distance_m)
                  this.pushTurnNotification(
                    `${arrow} ${actionText} in ${distTxt}`,
                    `${roadName}${etaTail}`,
                    5
                  )
                  this.pulseVibrate()
                }
              } else if (ns.distance_m <= 60) {
                if (stepKey !== this.state.lastTurnAlertKey) {
                  this.state.lastTurnAlertKey = stepKey
                  const distTxt = formatDistance(ns.distance_m)
                  this.pushTurnNotification(
                    `${arrow} ${actionText.toUpperCase()} NOW (${distTxt})`,
                    roadName,
                    3
                  )
                  this.pulseVibrate()
                }
              }
            } else {
              this.state.nextStepDistM =
                typeof res.remaining_distance_m === 'number'
                  ? res.remaining_distance_m
                  : 9999
              this.state.lastSyncStepDistM = this.state.lastSyncRemDistM
              this.state.nextStepAction = 'Continue'
              this.state.nextStepRoad = this.state.dest.name || ''
              this.state.nextStepActionable = false
              this.setTopHud(
                '↑',
                formatDistance(res.remaining_distance_m),
                `${this.state.dest.name} (${res.bearing_deg || 0}°)`
              )
            }
            this.setBottomMain(
              `${formatDistance(res.remaining_distance_m)} · ${formatEta(res.remaining_duration_s)}`
            )
          }
          this.updateHalfScreenTurnHud()

          // Use 0ms offline bundled clips for automatic cues so BLE stays 100% free for map tiles
          if (
            this.state.voiceLang !== 'off' &&
            res.voice_cue &&
            res.voice_cue.key &&
            res.voice_cue.key !== this.state.lastVoiceCueKey
          ) {
            this.state.lastVoiceCueKey = res.voice_cue.key
            if (res.voice_cue.clip) {
              this.playBundledVoice(res.voice_cue.clip)
            }
          }

          this.updateBottomSub()
          const bypass = Boolean(this.pendingBypassMapCache)
          this.pendingBypassMapCache = false
          if (this.currentStyle() === 'vec') {
            this.drawVectorMap()
          } else if (
            !this.state.freePan &&
            !this.state.overviewMode &&
            (!this.state.hasRealMapImg || !hadSession || res.rerouted || bypass)
          ) {
            this.queueMapTile(true, bypass)
          }
        })
        .catch(() => {
          if (this.destroyed || reqSeq < this.navSyncSeq) return
          this.state.syncInFlight = false
          const bypass = Boolean(this.pendingBypassMapCache)
          this.pendingBypassMapCache = false
          if ((!this.state.hasRealMapImg || bypass) && this.currentStyle() !== 'vec') {
            this.queueMapTile(true, bypass)
          }
        })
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

    evaluateWrongWay(now) {
      if (this.state.arrivedNotified || !this.state.gpsFix || this.state.routePoints.length < 2) {
        return
      }
      if (now < this.state.wrongWayMutedUntil) return

      const fix = this.state.gpsFix
      const routeBrg = this.getRouteLookAheadBearing(fix)
      const hasFreshGpsBrg =
        typeof this.state.gpsMoveBearing === 'number' && now - this.state.lastGpsMoveTs <= 10000
      const err = hasFreshGpsBrg ? angleDiffDeg(this.state.gpsMoveBearing, routeBrg) : 0
      const inTurnOrReroute =
        this.state.nextStepDistM <= 45 || now - this.state.lastRerouteTs < 6000

      // Off-route check with persistence hysteresis (prevents single-tick GPS spike flashes)
      if (this.state.offRouteM >= 45 && (!inTurnOrReroute || this.state.offRouteM >= 75)) {
        this.state.offRouteStreak += 1
        if (!this.state.offRouteSince) this.state.offRouteSince = now
        if (this.state.offRouteStreak >= 3 && now - this.state.offRouteSince >= 2500) {
          this.setWrongWayAlert(true, 'Off route · Turn back', hasFreshGpsBrg && err >= 125)
        }
        return
      } else {
        this.state.offRouteStreak = 0
        this.state.offRouteSince = 0
      }

      // Reverse-direction check gated by speed, turn suppression, streak & minimum duration
      if (!inTurnOrReroute && this.state.speedKmh >= 10 && hasFreshGpsBrg && err >= 115) {
        this.state.wrongWayStreak += 1
        if (!this.state.wrongWaySince) this.state.wrongWaySince = now
        if (this.state.wrongWayStreak >= 3 && now - this.state.wrongWaySince >= 3000) {
          this.setWrongWayAlert(
            true,
            err >= 140 ? 'Turn around (U-turn)' : 'Turn onto route',
            err >= 140
          )
        }
        return
      }

      this.state.wrongWayStreak = 0
      this.state.wrongWaySince = 0
      if (this.state.wrongWayAlert && this.state.offRouteM < 25 && (!hasFreshGpsBrg || err <= 65)) {
        this.setWrongWayAlert(false)
        showToast({ content: 'Back on route' })
      }
    },

    isActionableTurn(type, mod) {
      const t = String(type || '').toLowerCase()
      const m = String(mod || '').toLowerCase()
      if (t === 'depart') return false
      if (m === 'straight' && (t === 'continue' || t === 'new name' || t === '')) return false
      return true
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

    throttledVectorDraw() {
      if (this.currentStyle() !== 'vec') return
      const now = Date.now()
      if (now - this.state.lastDrawTs < 120) return
      this.state.lastDrawTs = now
      this.drawVectorMap()
    },

    drawVectorMap() {
      if (this.currentStyle() !== 'vec') return
      const canvas = this.state.widgets.canvas
      if (!canvas) return

      canvas.clear({ x: 0, y: 0, w: SCREEN_W, h: SCREEN_H })
      canvas.drawRect({ x1: 0, y1: 0, x2: SCREEN_W, y2: SCREEN_H, color: 0x060b16 })

      canvas.setPaint({ color: 0x1e293b, line_width: 2 })
      canvas.strokeCircle({ center_x: MAP_CX, center_y: MAP_CY, radius: RING_RADIUS_PX })
      canvas.strokeCircle({
        center_x: MAP_CX,
        center_y: MAP_CY,
        radius: Math.round(RING_RADIUS_PX / 2)
      })

      const mapHeading =
        this.state.headingUp && !this.state.freePan && !this.state.overviewMode
          ? this.state.headingDeg
          : 0

      const northRad = (-mapHeading - 90) * (Math.PI / 180)
      const nx = Math.round(MAP_CX + Math.cos(northRad) * (RING_RADIUS_PX - 12))
      const ny = Math.round(MAP_CY + Math.sin(northRad) * (RING_RADIUS_PX - 12))
      canvas.drawCircle({ center_x: nx, center_y: ny, radius: 10, color: 0xef4444 })

      const fix = this.state.snappedFix || this.state.gpsFix
      if (!fix || !this.state.dest) {
        canvas.drawCircle({ center_x: MAP_CX, center_y: MAP_CY, radius: 12, color: 0xf59e0b })
        return
      }

      let centerObj =
        (this.state.freePan || this.state.overviewMode) && this.state.panCenter
          ? this.state.panCenter
          : fix
      const metersPerPx =
        typeof this.state.customZoom === 'number'
          ? tileMetersPerPx(centerObj.lat, this.state.customZoom)
          : ZOOM_SCALES[this.state.zoomIdx] / RING_RADIUS_PX
      if (
        !this.state.freePan &&
        !this.state.overviewMode &&
        (this.state.routePoints.length >= 2 || this.state.speedKmh >= 5)
      ) {
        const lookBrg = this.getRouteLookAheadBearing(fix)
        centerObj = offsetCoord(fix.lat, fix.lng, 55 * metersPerPx, lookBrg)
      }
      const centerLat = centerObj.lat
      const centerLng = centerObj.lng

      const pts =
        this.state.routePoints.length >= 2
          ? this.state.routePoints
          : [
              [fix.lat, fix.lng],
              [this.state.dest.lat, this.state.dest.lng]
            ]

      const splitIdx = Math.min(this.state.traveledIdx || 0, pts.length - 1)

      if (splitIdx > 0) {
        canvas.setPaint({ color: 0x475569, line_width: 5 })
        let prev = null
        for (let i = 0; i <= splitIdx; i++) {
          const sp = projectToScreen(
            pts[i][0],
            pts[i][1],
            centerLat,
            centerLng,
            metersPerPx,
            mapHeading,
            MAP_CX,
            MAP_CY
          )
          if (prev) {
            canvas.drawLine({ x1: prev.x, y1: prev.y, x2: sp.x, y2: sp.y, color: 0x475569 })
          }
          prev = sp
        }
      }

      canvas.setPaint({ color: 0x00e5ff, line_width: 7 })
      let prevRem = null
      for (let i = splitIdx; i < pts.length; i++) {
        const sp = projectToScreen(
          pts[i][0],
          pts[i][1],
          centerLat,
          centerLng,
          metersPerPx,
          mapHeading,
          MAP_CX,
          MAP_CY
        )
        if (prevRem) {
          const inBounds =
            (prevRem.x >= -140 && prevRem.x <= SCREEN_W + 140 && prevRem.y >= -140 && prevRem.y <= SCREEN_H + 140) ||
            (sp.x >= -140 && sp.x <= SCREEN_W + 140 && sp.y >= -140 && sp.y <= SCREEN_H + 140)
          if (inBounds) {
            canvas.drawLine({ x1: prevRem.x, y1: prevRem.y, x2: sp.x, y2: sp.y, color: 0x00e5ff })
          }
        }
        prevRem = sp
      }

      const destScreen = projectToScreen(
        this.state.dest.lat,
        this.state.dest.lng,
        centerLat,
        centerLng,
        metersPerPx,
        mapHeading,
        MAP_CX,
        MAP_CY
      )
      if (
        destScreen.x >= -30 &&
        destScreen.x <= SCREEN_W + 30 &&
        destScreen.y >= -30 &&
        destScreen.y <= SCREEN_H + 30
      ) {
        canvas.drawCircle({ center_x: destScreen.x, center_y: destScreen.y, radius: 14, color: 0xef4444 })
        canvas.drawCircle({ center_x: destScreen.x, center_y: destScreen.y, radius: 6, color: 0xffffff })
      } else {
        const dx = destScreen.x - MAP_CX
        const dy = destScreen.y - MAP_CY
        const len = Math.sqrt(dx * dx + dy * dy) || 1
        const ex = Math.round(MAP_CX + (dx / len) * RING_RADIUS_PX)
        const ey = Math.round(MAP_CY + (dy / len) * RING_RADIUS_PX)
        canvas.drawCircle({ center_x: ex, center_y: ey, radius: 9, color: 0xef4444 })
      }

      const userScreen = projectToScreen(
        fix.lat,
        fix.lng,
        centerLat,
        centerLng,
        metersPerPx,
        mapHeading,
        MAP_CX,
        MAP_CY
      )
      const arrowDeg =
        this.state.headingUp && !this.state.freePan && !this.state.overviewMode
          ? 0
          : this.state.headingDeg
      const rad = (arrowDeg - 90) * (Math.PI / 180)
      const tipX = Math.round(userScreen.x + Math.cos(rad) * 20)
      const tipY = Math.round(userScreen.y + Math.sin(rad) * 20)
      const lx = Math.round(userScreen.x + Math.cos(rad + 2.45) * 16)
      const ly = Math.round(userScreen.y + Math.sin(rad + 2.45) * 16)
      const rx = Math.round(userScreen.x + Math.cos(rad - 2.45) * 16)
      const ry = Math.round(userScreen.y + Math.sin(rad - 2.45) * 16)

      canvas.drawCircle({ center_x: userScreen.x, center_y: userScreen.y, radius: 22, color: 0x0c4a6e })
      canvas.drawPoly({
        data_array: [
          { x: tipX, y: tipY },
          { x: lx, y: ly },
          { x: userScreen.x, y: userScreen.y },
          { x: rx, y: ry }
        ],
        color: 0x22c55e
      })
    },

    onDestroy() {
      this.destroyed = true
      this.persistMapTileCache(true)
      this.stopMapLoadAnim()
      this.clearTurnNotification()
      this.clearMapWatchdog()
      this.clearMapRetry()
      if (this.keepAliveTimer) {
        clearInterval(this.keepAliveTimer)
        this.keepAliveTimer = null
      }
      if (this.wrongWayVibTimer) {
        clearInterval(this.wrongWayVibTimer)
        this.wrongWayVibTimer = null
      }
      if (this.zoomTimer) {
        clearTimeout(this.zoomTimer)
        this.zoomTimer = null
      }
      if (this.panTimer) {
        clearTimeout(this.panTimer)
        this.panTimer = null
      }
      this.clearDragIdleTimer()
      try {
        offDigitalCrown()
      } catch (_) {}
      try {
        offGesture()
      } catch (_) {}
      try {
        setScrollLock({ lock: false })
      } catch (_) {}
      try {
        setWakeUpRelaunch({ relaunch: false })
        resetPalmScreenOff()
        resetPageBrightTime()
        resetDropWristScreenOff()
      } catch (_) {}
      try {
        if (this.player) {
          this.player.stop()
          if (typeof this.player.release === 'function') this.player.release()
        }
      } catch (_) {}
      this.player = null
      try {
        if (this.geo && this.geoCallback) {
          this.geo.offChange(this.geoCallback)
          this.geo.stop()
        }
      } catch (_) {}
      this.geo = null
      this.geoCallback = null
      try {
        if (this.compass && this.compassCallback) {
          this.compass.offChange(this.compassCallback)
          this.compass.stop()
        }
      } catch (_) {}
      this.compass = null
      this.compassCallback = null
      try {
        if (this.vibrator) this.vibrator.stop()
      } catch (_) {}
      this.vibrator = null
      this.state.widgets = {}
      this.state.routePoints = []
      this.state.routeRemDist = []
      this.state.mapReqMeta = {}
    }
  })
)
