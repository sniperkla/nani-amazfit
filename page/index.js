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
  moto: { label: 'MOTO', bg: THEME.cyanDeep, border: THEME.cyan, text: THEME.cyan },
  driving: { label: 'DRIVE', bg: THEME.indigoDeep, border: THEME.indigo, text: THEME.indigoBright },
  foot: { label: 'WALK', bg: THEME.emeraldDeep, border: THEME.emerald, text: THEME.emeraldBright }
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
      gpsBadge: null,
      syncBtn: null,
      modeRing: null,
      modeBtn: null,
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

      // Top circular-safe GPS status capsule (max corner R = 232.8px < 240px)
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
      this.state.widgets.gpsBadge = createWidget(widget.TEXT, {
        x: 152,
        y: 22,
        w: 176,
        h: 30,
        color: THEME.amberSoft,
        text_size: 15,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text: '● GPS SEARCHING'
      })

      // Clean brand headline
      createWidget(widget.TEXT, {
        x: 90,
        y: 56,
        w: 300,
        h: 36,
        color: THEME.textPrimary,
        text_size: 28,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text: 'TG NAV'
      })

      // Primary action dock: Sync button + semantic travel mode pill
      this.state.widgets.syncBtn = createWidget(widget.BUTTON, {
        x: 48,
        y: 100,
        w: 226,
        h: 56,
        radius: 28,
        normal_color: THEME.cyanAction,
        press_color: THEME.cyanPress,
        color: 0xffffff,
        text_size: 20,
        text: '↻ Sync Places',
        click_func: () => this.syncNow(true)
      })

      const curMode = MODE_META[this.state.travelMode] || MODE_META.moto
      this.state.widgets.modeRing = createWidget(widget.STROKE_RECT, {
        x: 284,
        y: 98,
        w: 150,
        h: 60,
        radius: 30,
        line_width: 2,
        color: curMode.border
      })
      this.state.widgets.modeBtn = createWidget(widget.BUTTON, {
        x: 286,
        y: 100,
        w: 146,
        h: 56,
        radius: 28,
        normal_color: curMode.bg,
        press_color: THEME.surfaceElevated,
        color: curMode.text,
        text_size: 20,
        text: curMode.label,
        click_func: () => this.cycleTravelMode()
      })

      // Subtle server / cache telemetry bar
      this.state.widgets.statusLabel = createWidget(widget.TEXT, {
        x: 48,
        y: 164,
        w: 384,
        h: 24,
        color: THEME.textSecondary,
        text_size: 16,
        align_h: align.CENTER_H,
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
                  if (this.state.widgets.gpsBadge) {
                    this.state.widgets.gpsBadge.setProperty(prop.MORE, {
                      text: '● GPS LOCKED',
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
      if (this.state.widgets.statusLabel) {
        this.state.widgets.statusLabel.setProperty(prop.MORE, {
          text: msg,
          color: color || THEME.textSecondary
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
      if (this.state.widgets.syncBtn) {
        this.state.widgets.syncBtn.setProperty(prop.TEXT, 'Syncing...')
      }
      this.clearSyncWatchdog()
      this.syncWatchdog = setTimeout(() => {
        this.syncWatchdog = null
        if (this.destroyed || reqSeq !== this.syncSeq) return
        if (this.state.syncing) {
          this.state.syncing = false
          if (this.state.widgets.syncBtn) {
            this.state.widgets.syncBtn.setProperty(prop.TEXT, '↻ Sync Places')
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
          if (this.state.widgets.syncBtn) {
            this.state.widgets.syncBtn.setProperty(prop.TEXT, '↻ Sync Places')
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
          const msg = `● ${tag} · ${count} ${count === 1 ? 'place' : 'places'}`
          this.setStatus(msg, THEME.emeraldBright)
          if (showFeedback) showToast({ content: msg })
          this.renderList()
        })
        .catch(() => {
          if (this.destroyed || reqSeq < this.syncSeq) return
          this.clearSyncWatchdog()
          this.state.syncing = false
          if (this.gpsPaused) return
          if (this.state.widgets.syncBtn) {
            this.state.widgets.syncBtn.setProperty(prop.TEXT, '↻ Sync Places')
          }
          this.setStatus(`● Offline cache · ${this.state.destinations.length} places`, THEME.amber)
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
      if (this.state.widgets.modeRing) {
        this.state.widgets.modeRing.setProperty(prop.COLOR, meta.border)
      }
      if (this.state.widgets.modeBtn) {
        this.state.widgets.modeBtn.setProperty(prop.MORE, {
          normal_color: meta.bg,
          color: meta.text
        })
        this.state.widgets.modeBtn.setProperty(prop.TEXT, meta.label)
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
            x: 42,
            y: 202,
            w: 396,
            h: 164,
            radius: 26,
            color: THEME.surface
          }),
          createWidget(widget.STROKE_RECT, {
            x: 42,
            y: 202,
            w: 396,
            h: 164,
            radius: 26,
            line_width: 2,
            color: THEME.border
          }),
          createWidget(widget.TEXT, {
            x: 64,
            y: 218,
            w: 352,
            h: 32,
            color: THEME.textPrimary,
            text_size: 22,
            align_h: align.CENTER_H,
            align_v: align.CENTER_V,
            text: 'No destinations yet'
          }),
          createWidget(widget.TEXT, {
            x: 64,
            y: 254,
            w: 352,
            h: 96,
            color: THEME.textSecondary,
            text_size: 18,
            align_h: align.CENTER_H,
            align_v: align.CENTER_V,
            text_style: text_style.WRAP,
            text: 'Send a pin, Google Maps link, or place name to your Telegram bot, then tap Sync.'
          })
        )
        this.state.widgets.listWidgets = added
        return
      }

      const startY = 198
      const cardX = 36
      const cardW = SCREEN_W - 72
      const cardH = 96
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
          const prompt = createWidget(widget.TEXT, {
            x: cardX + 18,
            y: y + 8,
            w: cardW - 36,
            h: 30,
            color: 0xfef08a,
            text_size: 19,
            align_h: align.CENTER_H,
            align_v: align.CENTER_V,
            text_style: text_style.ELLIPSIS,
            text: `Remove ${dest.name || 'place'}?`
          })
          const cancelBtn = createWidget(widget.BUTTON, {
            x: cardX + 16,
            y: y + 44,
            w: 180,
            h: 42,
            radius: 21,
            normal_color: THEME.surfaceElevated,
            press_color: THEME.border,
            color: THEME.textPrimary,
            text_size: 19,
            text: 'Keep',
            click_func: () => {
              this.state.selectedDeleteId = null
              this.renderList()
            }
          })
          const delBtn = createWidget(widget.BUTTON, {
            x: cardX + cardW - 196,
            y: y + 44,
            w: 180,
            h: 42,
            radius: 21,
            normal_color: THEME.crimsonDark,
            press_color: 0xb91c1c,
            color: 0xffffff,
            text_size: 19,
            text: 'Delete',
            click_func: () => this.deleteDestination(dest)
          })

          added.push(bg, stroke, prompt, cancelBtn, delBtn)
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
        const displayName = isFav ? `★ ${dest.name}` : dest.name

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
          color: isFav ? 0x78350f : THEME.border
        })
        const accent = createWidget(widget.FILL_RECT, {
          x: cardX + 12,
          y: y + 20,
          w: 5,
          h: 56,
          radius: 3,
          color: isFav ? THEME.amberSoft : THEME.cyan
        })
        const title = createWidget(widget.TEXT, {
          x: cardX + 28,
          y: y + 14,
          w: cardW - 76,
          h: 36,
          color: isFav ? 0xfef3c7 : THEME.textPrimary,
          text_size: 24,
          align_h: align.LEFT,
          align_v: align.CENTER_V,
          text_style: text_style.ELLIPSIS,
          text: displayName || 'Destination'
        })
        const subtitle = createWidget(widget.TEXT, {
          x: cardX + 28,
          y: y + 54,
          w: cardW - 76,
          h: 26,
          color: hasRoad ? THEME.cyan : THEME.textSecondary,
          text_size: 18,
          align_h: align.LEFT,
          align_v: align.CENTER_V,
          text_style: text_style.ELLIPSIS,
          text: subText
        })
        const chevron = createWidget(widget.TEXT, {
          x: cardX + cardW - 42,
          y: y + 26,
          w: 28,
          h: 44,
          color: THEME.textMuted,
          text_size: 30,
          align_h: align.CENTER_H,
          align_v: align.CENTER_V,
          text: '›'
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
          }
        })
        hit.addEventListener(event.CLICK_UP, () => {
          this.clearHoldTimer()
          if (longPressed || moved) return
          this.openDestination(dest)
        })

        added.push(bg, stroke, accent, title, subtitle, chevron, hit)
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
