import { createWidget, deleteWidget, widget, prop, align, text_style, event } from '@zos/ui'
import { push } from '@zos/router'
import { showToast } from '@zos/interaction'
import { Geolocation, Vibrator } from '@zos/sensor'
import { LocalStorage } from '@zos/storage'
import { BasePage } from '@zeppos/zml/base-page'
import { haversineDistance, formatDistance, formatEta } from '../utils/geo'
import {
  SCREEN_W,
  SCREEN_H,
  MAX_CACHED_FIX_AGE_MS,
  THEME,
  isValidCoord
} from '../utils/map/constants'

const MODES = ['moto', 'driving', 'foot']
const MODE_META = {
  moto: {
    label: 'MOTO',
    icon: 'icons/ic_moto_cyan.png',
    bg: THEME.cyanDeep,
    border: THEME.cyan,
    text: THEME.cyan
  },
  driving: {
    label: 'DRIVE',
    icon: 'icons/ic_car_indigo.png',
    bg: THEME.indigoDeep,
    border: THEME.indigo,
    text: THEME.indigoBright
  },
  foot: {
    label: 'WALK',
    icon: 'icons/ic_walk_emerald.png',
    bg: THEME.emeraldDeep,
    border: THEME.emerald,
    text: THEME.emeraldBright
  }
}
const storage = new LocalStorage()

function isFreshFix(fix) {
  return Boolean(
    fix &&
      isValidCoord(fix.lat, fix.lng) &&
      typeof fix.ts === 'number' &&
      Date.now() - fix.ts <= MAX_CACHED_FIX_AGE_MS
  )
}

function attachHomeTap(hitWidget, bgWidget, getNormalColor, pressColor, onClick) {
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
    if (Math.abs(info.x - downX) > 16 || Math.abs(info.y - downY) > 16) {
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

function createInitialHomeState() {
  return {
    destinations: [],
    travelMode: 'moto',
    voiceLang: 'th',
    syncing: false,
    gpsFix: null,
    hasLiveGps: false,
    lastSyncedFix: null,
    selectedDeleteId: null,
    statusText: 'Syncing with server...',
    widgets: {
      gpsPillBg: null,
      gpsPillStroke: null,
      gpsIcon: null,
      gpsBadge: null,
      syncBg: null,
      syncLabel: null,
      modeBg: null,
      modeRing: null,
      modeIcon: null,
      modeLabel: null,
      statusLed: null,
      statusLabel: null,
      listWidgets: []
    }
  }
}

Page(
  BasePage({
    state: createInitialHomeState(),

    onInit() {
      this.state = createInitialHomeState()
      this.destroyed = false
      this.gpsPaused = false
      this.holdTimer = null
      this.modeTimer = null
      this.syncWatchdog = null
      this.syncSeq = 0
      this.lastListRenderKey = ''
      try {
        this.vibrator = new Vibrator()
      } catch (_) {
        this.vibrator = null
      }
      this.loadCachedDestinations()
    },

    build() {
      // Deep AMOLED obsidian canvas
      createWidget(widget.FILL_RECT, {
        x: 0,
        y: 0,
        w: SCREEN_W,
        h: SCREEN_H,
        color: THEME.bg
      })

      // Top bezel-safe GPS telemetry pill (x=146, y=22, w=188, h=30, r=15 -> maxR = 232.8px < 240px)
      this.state.widgets.gpsPillBg = createWidget(widget.FILL_RECT, {
        x: 146,
        y: 22,
        w: 188,
        h: 30,
        radius: 15,
        color: THEME.surface
      })
      this.state.widgets.gpsPillStroke = createWidget(widget.STROKE_RECT, {
        x: 146,
        y: 22,
        w: 188,
        h: 30,
        radius: 15,
        line_width: 1,
        color: THEME.amber
      })
      this.state.widgets.gpsIcon = createWidget(widget.IMG, {
        x: 162,
        y: 29,
        w: 16,
        h: 16,
        src: 'icons/ic_gps_amber.png'
      })
      this.state.widgets.gpsBadge = createWidget(widget.TEXT, {
        x: 184,
        y: 22,
        w: 144,
        h: 30,
        color: THEME.amberSoft,
        text_size: 14,
        align_h: align.LEFT,
        align_v: align.CENTER_V,
        text: 'GPS SEARCHING'
      })

      // Flagship brand lockup: custom obsidian-cyan compass badge + TG NAV wordmark
      createWidget(widget.IMG, {
        x: 166,
        y: 61,
        w: 26,
        h: 26,
        src: 'icons/ic_brand_nav.png'
      })
      createWidget(widget.TEXT, {
        x: 199,
        y: 56,
        w: 126,
        h: 36,
        color: THEME.textPrimary,
        text_size: 27,
        align_h: align.LEFT,
        align_v: align.CENTER_V,
        text: 'TG NAV'
      })

      // Sculpted Primary Action Dock (maxR = 232.2px < 240px)
      // Left: Sync Places capsule with bespoke refresh vector icon
      this.state.widgets.syncBg = createWidget(widget.FILL_RECT, {
        x: 44,
        y: 98,
        w: 216,
        h: 56,
        radius: 28,
        color: THEME.cyanAction
      })
      createWidget(widget.STROKE_RECT, {
        x: 44,
        y: 98,
        w: 216,
        h: 56,
        radius: 28,
        line_width: 1,
        color: 0x38bdf8
      })
      createWidget(widget.IMG, {
        x: 74,
        y: 116,
        w: 20,
        h: 20,
        src: 'icons/ic_sync_white.png'
      })
      this.state.widgets.syncLabel = createWidget(widget.TEXT, {
        x: 102,
        y: 98,
        w: 144,
        h: 56,
        color: 0xffffff,
        text_size: 20,
        align_h: align.LEFT,
        align_v: align.CENTER_V,
        text: 'Sync Places'
      })
      const syncHit = createWidget(widget.IMG, {
        x: 44,
        y: 98,
        w: 216,
        h: 56,
        src: ''
      })
      attachHomeTap(
        syncHit,
        this.state.widgets.syncBg,
        () => THEME.cyanAction,
        THEME.cyanPress,
        () => this.syncNow(true)
      )

      // Right: Semantic Vehicle Mode Pod with bespoke Moto/Car/Walk silhouette icon
      const curMode = MODE_META[this.state.travelMode] || MODE_META.moto
      this.state.widgets.modeBg = createWidget(widget.FILL_RECT, {
        x: 270,
        y: 98,
        w: 166,
        h: 56,
        radius: 28,
        color: curMode.bg
      })
      this.state.widgets.modeRing = createWidget(widget.STROKE_RECT, {
        x: 270,
        y: 98,
        w: 166,
        h: 56,
        radius: 28,
        line_width: 2,
        color: curMode.border
      })
      this.state.widgets.modeIcon = createWidget(widget.IMG, {
        x: 302,
        y: 114,
        w: 24,
        h: 24,
        src: curMode.icon
      })
      this.state.widgets.modeLabel = createWidget(widget.TEXT, {
        x: 334,
        y: 98,
        w: 92,
        h: 56,
        color: curMode.text,
        text_size: 19,
        align_h: align.LEFT,
        align_v: align.CENTER_V,
        text: curMode.label
      })
      const modeHit = createWidget(widget.IMG, {
        x: 270,
        y: 98,
        w: 166,
        h: 56,
        src: ''
      })
      attachHomeTap(
        modeHit,
        this.state.widgets.modeBg,
        () => (MODE_META[this.state.travelMode] || MODE_META.moto).bg,
        THEME.surfaceElevated,
        () => this.cycleTravelMode()
      )

      // Subtle telemetry status strip with real geometric LED dot (optically centered)
      this.state.widgets.statusLed = createWidget(widget.FILL_RECT, {
        x: 162,
        y: 170,
        w: 8,
        h: 8,
        radius: 4,
        color: THEME.cyan
      })
      this.state.widgets.statusLabel = createWidget(widget.TEXT, {
        x: 178,
        y: 162,
        w: 230,
        h: 24,
        color: THEME.textSecondary,
        text_size: 16,
        align_h: align.LEFT,
        align_v: align.CENTER_V,
        text_style: text_style.ELLIPSIS,
        text: this.state.statusText
      })

      this.renderList()
      this.initGps()
      this.syncNow(false)
    },

    onResume() {
      if (this.destroyed) return
      this.gpsPaused = false
      if (!this.geo) this.initGps()
    },

    loadCachedDestinations() {
      try {
        const cached = storage.getItem('tg_nav_destinations')
        if (Array.isArray(cached)) this.state.destinations = cached
        const mode = storage.getItem('tg_nav_mode')
        if (MODES.includes(mode)) this.state.travelMode = mode
        const vLang = storage.getItem('tg_nav_voice_lang')
        if (vLang === 'th' || vLang === 'en' || vLang === 'off') this.state.voiceLang = vLang
        const savedFix = storage.getItem('tg_nav_last_fix')
        if (isFreshFix(savedFix)) {
          this.state.gpsFix = { lat: savedFix.lat, lng: savedFix.lng, ts: savedFix.ts }
          const app = getApp()
          if (app && app.globalData && !isFreshFix(app.globalData.lastFix)) {
            app.globalData.lastFix = this.state.gpsFix
          }
        }
      } catch (_) {}
    },

    saveCachedDestinations() {
      try {
        storage.setItem('tg_nav_destinations', this.state.destinations)
        storage.setItem('tg_nav_mode', this.state.travelMode)
        storage.setItem('tg_nav_voice_lang', this.state.voiceLang)
      } catch (_) {}
    },

    stopGps() {
      try {
        if (this.geo && this.geoCallback) {
          this.geo.offChange(this.geoCallback)
          this.geo.stop()
        }
      } catch (_) {}
      this.geo = null
      this.geoCallback = null
    },

    initGps() {
      if (this.destroyed || this.gpsPaused || this.geo) return
      try {
        this.geo = new Geolocation()
        this.geoCallback = () => {
          if (this.destroyed || this.gpsPaused || !this.geo) return
          try {
            if (this.geo.getStatus() === 'A') {
              const lat = this.geo.getLatitude()
              const lng = this.geo.getLongitude()
              if (isValidCoord(lat, lng)) {
                const firstLiveFix = !this.state.hasLiveGps
                const now = Date.now()
                const prevSynced = this.state.lastSyncedFix
                const movedFar =
                  !prevSynced || haversineDistance(prevSynced.lat, prevSynced.lng, lat, lng) >= 100
                this.state.hasLiveGps = true
                this.state.gpsFix = { lat, lng, ts: now }
                if (firstLiveFix || now - (this.lastSavedFixTs || 0) >= 60000) {
                  this.lastSavedFixTs = now
                  try {
                    storage.setItem('tg_nav_last_fix', this.state.gpsFix)
                  } catch (_) {}
                }
                const app = getApp()
                if (app && app.globalData) app.globalData.lastFix = this.state.gpsFix
                if (firstLiveFix) {
                  if (this.state.widgets.gpsPillStroke) {
                    this.state.widgets.gpsPillStroke.setProperty(prop.COLOR, THEME.emerald)
                  }
                  if (this.state.widgets.gpsIcon) {
                    this.state.widgets.gpsIcon.setProperty(prop.MORE, {
                      x: 176,
                      src: 'icons/ic_gps_emerald.png'
                    })
                  }
                  if (this.state.widgets.gpsBadge) {
                    this.state.widgets.gpsBadge.setProperty(prop.MORE, {
                      x: 198,
                      text: 'GPS LOCKED',
                      color: THEME.emeraldBright
                    })
                  }
                }
                if (firstLiveFix || movedFar) {
                  this.state.lastSyncedFix = { lat, lng }
                  this.renderList()
                  this.syncNow(false)
                }
              }
            }
          } catch (_) {}
        }
        this.geo.start()
        this.geo.onChange(this.geoCallback)
        if (this.geo.getStatus() === 'A') this.geoCallback()
      } catch (_) {}
    },

    setStatus(msg, color) {
      this.state.statusText = msg
      const col = color || THEME.textSecondary
      if (this.state.widgets.statusLed) {
        this.state.widgets.statusLed.setProperty(prop.COLOR, col)
      }
      if (this.state.widgets.statusLabel) {
        this.state.widgets.statusLabel.setProperty(prop.MORE, {
          text: msg,
          color: col
        })
      }
    },

    clearSyncWatchdog() {
      if (this.syncWatchdog) {
        clearTimeout(this.syncWatchdog)
        this.syncWatchdog = null
      }
    },

    syncNow(showFeedback) {
      if (this.state.syncing) {
        if (showFeedback) showToast({ content: 'Syncing...' })
        return
      }
      this.syncSeq = (this.syncSeq || 0) + 1
      const reqSeq = this.syncSeq
      this.state.syncing = true
      if (this.state.widgets.syncLabel) {
        this.state.widgets.syncLabel.setProperty(prop.TEXT, 'Syncing...')
      }
      this.clearSyncWatchdog()
      this.syncWatchdog = setTimeout(() => {
        this.syncWatchdog = null
        if (this.destroyed || reqSeq !== this.syncSeq) return
        if (this.state.syncing) {
          this.state.syncing = false
          if (this.state.widgets.syncLabel) {
            this.state.widgets.syncLabel.setProperty(prop.TEXT, 'Sync Places')
          }
        }
      }, 12000)

      const syncParams = { mode: this.state.travelMode }
      if (this.state.gpsFix) {
        syncParams.lat = Math.round(this.state.gpsFix.lat * 1e5) / 1e5
        syncParams.lng = Math.round(this.state.gpsFix.lng * 1e5) / 1e5
      }
      this.request({ method: 'SYNC_TELEGRAM', params: syncParams }, { timeout: 10000 })
        .then((res) => {
          if (this.destroyed || reqSeq < this.syncSeq) return
          this.clearSyncWatchdog()
          this.state.syncing = false
          if (this.state.widgets.syncLabel) {
            this.state.widgets.syncLabel.setProperty(prop.TEXT, 'Sync Places')
          }

          if (!res || !res.ok) {
            const msg = (res && res.message) || 'Check Rust Server URL in Settings'
            this.setStatus(msg, THEME.amber)
            if (showFeedback) showToast({ content: msg })
            return
          }

          this.state.destinations = Array.isArray(res.destinations) ? res.destinations : []
          if (!this.modeTimer && res.travelMode && MODES.includes(res.travelMode)) {
            this.state.travelMode = res.travelMode
            this.updateModeButton()
          }
          if (res.voiceLang === 'th' || res.voiceLang === 'en' || res.voiceLang === 'off') {
            this.state.voiceLang = res.voiceLang
          }
          this.saveCachedDestinations()

          if (this.gpsPaused) return
          const tag = res.backend === 'rust' ? 'Live' : 'Local'
          const count = this.state.destinations.length
          const msg = `${tag} · ${count} ${count === 1 ? 'place' : 'places'}`
          this.setStatus(msg, THEME.emeraldBright)
          if (showFeedback) showToast({ content: msg })
          this.renderList()
        })
        .catch(() => {
          if (this.destroyed || reqSeq < this.syncSeq) return
          this.clearSyncWatchdog()
          this.state.syncing = false
          if (this.gpsPaused) return
          if (this.state.widgets.syncLabel) {
            this.state.widgets.syncLabel.setProperty(prop.TEXT, 'Sync Places')
          }
          this.setStatus(`Offline cache · ${this.state.destinations.length} places`, THEME.amber)
          if (showFeedback) showToast({ content: 'Open Zepp app on phone' })
        })
    },

    cycleTravelMode() {
      const idx = MODES.indexOf(this.state.travelMode)
      this.state.travelMode = MODES[(idx + 1) % MODES.length]
      this.updateModeButton()
      this.saveCachedDestinations()
      const app = getApp()
      if (app && app.globalData) app.globalData.travelMode = this.state.travelMode
      if (this.modeTimer) {
        clearTimeout(this.modeTimer)
        this.modeTimer = null
      }
      const chosenMode = this.state.travelMode
      this.modeTimer = setTimeout(() => {
        this.modeTimer = null
        if (this.destroyed) return
        this.request({
          method: 'SET_MODE',
          params: { mode: chosenMode }
        })
          .then(() => {
            if (!this.destroyed && !this.gpsPaused) {
              this.state.syncing = false
              this.syncNow(false)
            }
          })
          .catch(() => {})
      }, 350)
    },

    updateModeButton() {
      const meta = MODE_META[this.state.travelMode] || MODE_META.moto
      if (this.state.widgets.modeBg) {
        this.state.widgets.modeBg.setProperty(prop.COLOR, meta.bg)
      }
      if (this.state.widgets.modeRing) {
        this.state.widgets.modeRing.setProperty(prop.COLOR, meta.border)
      }
      if (this.state.widgets.modeIcon) {
        this.state.widgets.modeIcon.setProperty(prop.SRC, meta.icon)
      }
      if (this.state.widgets.modeLabel) {
        this.state.widgets.modeLabel.setProperty(prop.MORE, {
          text: meta.label,
          color: meta.text
        })
      }
    },

    clearHoldTimer() {
      if (this.holdTimer) {
        clearTimeout(this.holdTimer)
        this.holdTimer = null
      }
    },

    pulseVibrate() {
      try {
        if (this.vibrator) {
          this.vibrator.stop()
          this.vibrator.start()
        }
      } catch (_) {}
    },

    openDestination(dest) {
      if (this.state.selectedDeleteId) {
        this.state.selectedDeleteId = null
        this.renderList()
        return
      }
      const app = getApp()
      if (app && app.globalData) {
        app.globalData.selectedDestination = dest
        app.globalData.travelMode = this.state.travelMode
        app.globalData.voiceLang = this.state.voiceLang
        if (this.state.gpsFix && (this.state.hasLiveGps || isFreshFix(this.state.gpsFix))) {
          app.globalData.lastFix = this.state.gpsFix
        } else {
          app.globalData.lastFix = null
        }
      }
      this.gpsPaused = true
      this.stopGps()
      push({ url: 'page/map' })
    },

    deleteDestination(dest) {
      if (!dest || !dest.id) return
      const targetId = String(dest.id)
      const targetName = dest.name || 'place'
      this.state.selectedDeleteId = null
      this.state.destinations = this.state.destinations.filter(
        (d) => d && String(d.id) !== targetId
      )
      this.saveCachedDestinations()
      this.setStatus(`Deleted · ${this.state.destinations.length} places`, THEME.textSecondary)
      this.renderList()
      showToast({ content: `Deleted ${targetName}` })

      this.request({ method: 'DELETE_DESTINATION', params: { id: targetId } }, { timeout: 8000 })
        .then((res) => {
          if (res && !res.ok) {
            showToast({ content: 'Delete sync failed' })
            this.syncNow(false)
          }
        })
        .catch(() => {
          showToast({ content: 'Offline: deleted locally' })
        })
    },

    clearListWidgets() {
      const list = this.state.widgets.listWidgets
      for (let i = 0; i < list.length; i++) {
        try {
          deleteWidget(list[i])
        } catch (_) {}
      }
      this.state.widgets.listWidgets = []
    },

    renderList() {
      if (this.destroyed || this.gpsPaused) return
      const list = this.state.destinations
      const fixKey = this.state.gpsFix
        ? `${Math.round(this.state.gpsFix.lat * 1e3)},${Math.round(this.state.gpsFix.lng * 1e3)}`
        : ''
      const renderKey = `${this.state.selectedDeleteId || ''}|${fixKey}|${
        Array.isArray(list)
          ? list
              .map(
                (d) =>
                  `${d.id}:${d.name}:${d.favorite ? 1 : 0}:${
                    d.road_distance_m != null ? d.road_distance_m : ''
                  }:${d.road_duration_s != null ? d.road_duration_s : ''}`
              )
              .join(';')
          : ''
      }`
      if (renderKey === this.lastListRenderKey && this.state.widgets.listWidgets.length > 0) {
        return
      }
      this.lastListRenderKey = renderKey

      this.clearListWidgets()
      const added = []

      if (!list || list.length === 0) {
        added.push(
          createWidget(widget.FILL_RECT, {
            x: 40,
            y: 196,
            w: 400,
            h: 192,
            radius: 26,
            color: THEME.surface
          }),
          createWidget(widget.STROKE_RECT, {
            x: 40,
            y: 196,
            w: 400,
            h: 192,
            radius: 26,
            line_width: 2,
            color: THEME.border
          }),
          createWidget(widget.IMG, {
            x: 220,
            y: 212,
            w: 40,
            h: 40,
            src: 'icons/ic_empty_compass.png'
          }),
          createWidget(widget.TEXT, {
            x: 64,
            y: 258,
            w: 352,
            h: 32,
            color: THEME.textPrimary,
            text_size: 22,
            align_h: align.CENTER_H,
            align_v: align.CENTER_V,
            text: 'No Saved Places'
          }),
          createWidget(widget.TEXT, {
            x: 64,
            y: 294,
            w: 352,
            h: 80,
            color: THEME.textSecondary,
            text_size: 17,
            align_h: align.CENTER_H,
            align_v: align.CENTER_V,
            text_style: text_style.WRAP,
            text: 'Send a pin or Google Maps link to your Telegram bot, then tap Sync.'
          })
        )
        this.state.widgets.listWidgets = added
        return
      }

      const startY = 194
      const cardX = 34
      const cardW = SCREEN_W - 68
      const cardH = 94
      const gap = 12

      for (let i = 0; i < list.length; i++) {
        const dest = list[i]
        const y = startY + i * (cardH + gap)
        const isDeleteSelected =
          this.state.selectedDeleteId !== null &&
          String(this.state.selectedDeleteId) === String(dest.id)

        if (isDeleteSelected) {
          const bg = createWidget(widget.FILL_RECT, {
            x: cardX,
            y,
            w: cardW,
            h: cardH,
            radius: 24,
            color: THEME.crimsonDeep
          })
          const stroke = createWidget(widget.STROKE_RECT, {
            x: cardX,
            y,
            w: cardW,
            h: cardH,
            radius: 24,
            line_width: 2,
            color: THEME.crimson
          })
          const trashIcon = createWidget(widget.IMG, {
            x: cardX + 20,
            y: y + 13,
            w: 20,
            h: 20,
            src: 'icons/ic_trash_red.png'
          })
          const prompt = createWidget(widget.TEXT, {
            x: cardX + 46,
            y: y + 8,
            w: cardW - 66,
            h: 30,
            color: 0xfef08a,
            text_size: 19,
            align_h: align.LEFT,
            align_v: align.CENTER_V,
            text_style: text_style.ELLIPSIS,
            text: `Remove ${dest.name || 'place'}?`
          })
          const cancelBtn = createWidget(widget.BUTTON, {
            x: cardX + 16,
            y: y + 44,
            w: 184,
            h: 40,
            radius: 20,
            normal_color: THEME.surfaceElevated,
            press_color: THEME.border,
            color: THEME.textPrimary,
            text_size: 18,
            text: 'Keep',
            click_func: () => {
              this.state.selectedDeleteId = null
              this.renderList()
            }
          })
          const delBtn = createWidget(widget.BUTTON, {
            x: cardX + cardW - 200,
            y: y + 44,
            w: 184,
            h: 40,
            radius: 20,
            normal_color: THEME.crimsonDark,
            press_color: 0xb91c1c,
            color: 0xffffff,
            text_size: 18,
            text: 'Delete',
            click_func: () => this.deleteDestination(dest)
          })

          added.push(bg, stroke, trashIcon, prompt, cancelBtn, delBtn)
          continue
        }

        const hasRoad = typeof dest.road_distance_m === 'number' && dest.road_distance_m >= 0
        let subText = `${dest.lat.toFixed(4)}, ${dest.lng.toFixed(4)}`
        if (hasRoad) {
          const etaPart =
            typeof dest.road_duration_s === 'number' && dest.road_duration_s > 0
              ? ` · ${formatEta(dest.road_duration_s)}`
              : ''
          subText = `${formatDistance(dest.road_distance_m)}${etaPart}`
        } else if (this.state.gpsFix) {
          const dist = haversineDistance(
            this.state.gpsFix.lat,
            this.state.gpsFix.lng,
            dest.lat,
            dest.lng
          )
          subText = `~${formatDistance(dist)} air · ${dest.source || 'TG'}`
        }

        const isFav = Boolean(dest.favorite)

        const bg = createWidget(widget.FILL_RECT, {
          x: cardX,
          y,
          w: cardW,
          h: cardH,
          radius: 24,
          color: THEME.surface
        })
        const stroke = createWidget(widget.STROKE_RECT, {
          x: cardX,
          y,
          w: cardW,
          h: cardH,
          radius: 24,
          line_width: 2,
          color: isFav ? 0x78440a : THEME.border
        })
        // Sculpted icon medallion (star for favorite, pin for saved destination)
        const medallionBg = createWidget(widget.FILL_RECT, {
          x: cardX + 14,
          y: y + 25,
          w: 44,
          h: 44,
          radius: 15,
          color: isFav ? THEME.amberDeep : THEME.cyanDeep
        })
        const medallionStroke = createWidget(widget.STROKE_RECT, {
          x: cardX + 14,
          y: y + 25,
          w: 44,
          h: 44,
          radius: 15,
          line_width: 1,
          color: isFav ? 0x92400e : 0x164e63
        })
        const cardIcon = createWidget(widget.IMG, {
          x: cardX + 25,
          y: y + 36,
          w: 22,
          h: 22,
          src: isFav ? 'icons/ic_star_amber.png' : 'icons/ic_pin_cyan.png'
        })
        const title = createWidget(widget.TEXT, {
          x: cardX + 70,
          y: y + 14,
          w: cardW - 110,
          h: 34,
          color: isFav ? 0xfef3c7 : THEME.textPrimary,
          text_size: 23,
          align_h: align.LEFT,
          align_v: align.CENTER_V,
          text_style: text_style.ELLIPSIS,
          text: dest.name || 'Destination'
        })
        const subtitle = createWidget(widget.TEXT, {
          x: cardX + 70,
          y: y + 52,
          w: cardW - 110,
          h: 26,
          color: hasRoad ? THEME.cyan : THEME.textSecondary,
          text_size: 17,
          align_h: align.LEFT,
          align_v: align.CENTER_V,
          text_style: text_style.ELLIPSIS,
          text: subText
        })
        const chevronIcon = createWidget(widget.IMG, {
          x: cardX + cardW - 34,
          y: y + 38,
          w: 18,
          h: 18,
          src: 'icons/ic_chevron_right.png'
        })
        const hit = createWidget(widget.IMG, {
          x: cardX,
          y,
          w: cardW,
          h: cardH,
          src: ''
        })
        let pressStartX = 0
        let pressStartY = 0
        let moved = false
        let longPressed = false
        hit.addEventListener(event.CLICK_DOWN, (info) => {
          moved = false
          longPressed = false
          pressStartX = info && typeof info.x === 'number' ? info.x : 0
          pressStartY = info && typeof info.y === 'number' ? info.y : 0
          try {
            bg.setProperty(prop.COLOR, THEME.surfaceElevated)
          } catch (_) {}
          this.clearHoldTimer()
          this.holdTimer = setTimeout(() => {
            this.holdTimer = null
            if (moved) return
            longPressed = true
            this.pulseVibrate()
            this.state.selectedDeleteId = dest.id
            this.renderList()
          }, 500)
        })
        hit.addEventListener(event.MOVE, (info) => {
          if (!info || typeof info.x !== 'number') return
          if (Math.abs(info.x - pressStartX) > 16 || Math.abs(info.y - pressStartY) > 16) {
            moved = true
            this.clearHoldTimer()
            try {
              bg.setProperty(prop.COLOR, THEME.surface)
            } catch (_) {}
          }
        })
        if (event.MOVE_OUT !== undefined) {
          hit.addEventListener(event.MOVE_OUT, () => {
            this.clearHoldTimer()
            try {
              bg.setProperty(prop.COLOR, THEME.surface)
            } catch (_) {}
          })
        }
        hit.addEventListener(event.CLICK_UP, () => {
          this.clearHoldTimer()
          try {
            bg.setProperty(prop.COLOR, THEME.surface)
          } catch (_) {}
          if (longPressed || moved) return
          this.openDestination(dest)
        })

        added.push(bg, stroke, medallionBg, medallionStroke, cardIcon, title, subtitle, chevronIcon, hit)
      }

      const bottomY = startY + list.length * (cardH + gap) + 12
      added.push(
        createWidget(widget.FILL_RECT, {
          x: 0,
          y: bottomY,
          w: SCREEN_W,
          h: 84,
          color: THEME.bg
        })
      )

      this.state.widgets.listWidgets = added
    },

    onDestroy() {
      this.destroyed = true
      this.gpsPaused = true
      this.clearHoldTimer()
      this.clearSyncWatchdog()
      if (this.modeTimer) {
        clearTimeout(this.modeTimer)
        this.modeTimer = null
      }
      if (this.state.hasLiveGps && this.state.gpsFix) {
        try {
          storage.setItem('tg_nav_last_fix', this.state.gpsFix)
        } catch (_) {}
      }
      try {
        if (this.vibrator) this.vibrator.stop()
      } catch (_) {}
      this.vibrator = null
      this.stopGps()
      this.state.widgets.listWidgets = []
    }
  })
)
