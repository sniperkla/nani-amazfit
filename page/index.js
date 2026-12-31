import { createWidget, deleteWidget, widget, prop, align, text_style, event } from '@zos/ui'
import { push } from '@zos/router'
import { showToast } from '@zos/interaction'
import { Geolocation, Vibrator } from '@zos/sensor'
import { LocalStorage } from '@zos/storage'
import { BasePage } from '@zeppos/zml/base-page'
import { haversineDistance, formatDistance, formatEta } from '../utils/geo'

const SCREEN_W = 480
const MODES = ['moto', 'driving', 'foot']
const MODE_LABELS = { moto: 'MOTO', driving: 'DRIVE', foot: 'WALK' }
const MAX_CACHED_FIX_AGE_MS = 30 * 24 * 60 * 60 * 1000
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

Page(
  BasePage({
    state: {
      destinations: [],
      travelMode: 'moto',
      voiceLang: 'th',
      syncing: false,
      gpsFix: null,
      hasLiveGps: false,
      lastSyncedFix: null,
      selectedDeleteId: null,
      statusText: 'Syncing with Rust server...',
      widgets: {
        gpsBadge: null,
        syncBtn: null,
        modeBtn: null,
        statusLabel: null,
        listWidgets: []
      }
    },

    onInit() {
      this.destroyed = false
      this.gpsPaused = false
      this.holdTimer = null
      try {
        this.vibrator = new Vibrator()
      } catch (_) {
        this.vibrator = null
      }
      this.loadCachedDestinations()
    },

    build() {
      createWidget(widget.TEXT, {
        x: 90,
        y: 28,
        w: 300,
        h: 42,
        color: 0xffffff,
        text_size: 32,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text: 'TG NAV'
      })

      this.state.widgets.gpsBadge = createWidget(widget.TEXT, {
        x: 90,
        y: 68,
        w: 300,
        h: 26,
        color: 0xf59e0b,
        text_size: 18,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text: 'GPS: Searching...'
      })

      this.state.widgets.syncBtn = createWidget(widget.BUTTON, {
        x: 56,
        y: 104,
        w: 224,
        h: 58,
        radius: 29,
        normal_color: 0x0284c7,
        press_color: 0x0369a1,
        color: 0xffffff,
        text_size: 22,
        text: 'Refresh List',
        click_func: () => this.syncNow(true)
      })

      this.state.widgets.modeBtn = createWidget(widget.BUTTON, {
        x: 292,
        y: 104,
        w: 132,
        h: 58,
        radius: 29,
        normal_color: 0x1e293b,
        press_color: 0x334155,
        color: 0x38bdf8,
        text_size: 22,
        text: MODE_LABELS[this.state.travelMode] || 'MOTO',
        click_func: () => this.cycleTravelMode()
      })

      this.state.widgets.statusLabel = createWidget(widget.TEXT, {
        x: 48,
        y: 170,
        w: 384,
        h: 28,
        color: 0x94a3b8,
        text_size: 18,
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
          if (this.geo.getStatus() === 'A') {
            const lat = this.geo.getLatitude()
            const lng = this.geo.getLongitude()
            if (typeof lat === 'number' && typeof lng === 'number' && !isNaN(lat) && !isNaN(lng)) {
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
              if (firstLiveFix && this.state.widgets.gpsBadge) {
                this.state.widgets.gpsBadge.setProperty(prop.MORE, {
                  text: 'GPS: Locked',
                  color: 0x22c55e
                })
              }
              if (firstLiveFix || movedFar) {
                this.state.lastSyncedFix = { lat, lng }
                this.renderList()
                this.syncNow(false)
              }
            }
          }
        }
        this.geo.start()
        this.geo.onChange(this.geoCallback)
        if (this.geo.getStatus() === 'A') this.geoCallback()
      } catch (_) {}
    },

    setStatus(msg) {
      this.state.statusText = msg
      if (this.state.widgets.statusLabel) {
        this.state.widgets.statusLabel.setProperty(prop.TEXT, msg)
      }
    },

    syncNow(showFeedback) {
      if (this.state.syncing) return
      this.state.syncing = true
      if (this.state.widgets.syncBtn) {
        this.state.widgets.syncBtn.setProperty(prop.TEXT, 'Syncing...')
      }

      const syncParams = { mode: this.state.travelMode }
      if (this.state.gpsFix) {
        syncParams.lat = Math.round(this.state.gpsFix.lat * 1e5) / 1e5
        syncParams.lng = Math.round(this.state.gpsFix.lng * 1e5) / 1e5
      }
      this.request({ method: 'SYNC_TELEGRAM', params: syncParams }, { timeout: 10000 })
        .then((res) => {
          this.state.syncing = false
          if (this.destroyed) return
          if (this.state.widgets.syncBtn) {
            this.state.widgets.syncBtn.setProperty(prop.TEXT, 'Refresh List')
          }

          if (!res || !res.ok) {
            const msg = (res && res.message) || 'Check Rust Server URL in Settings'
            this.setStatus(msg)
            if (showFeedback) showToast({ content: msg })
            return
          }

          this.state.destinations = Array.isArray(res.destinations) ? res.destinations : []
          if (res.travelMode && MODES.includes(res.travelMode)) {
            this.state.travelMode = res.travelMode
            this.updateModeButton()
          }
          if (res.voiceLang === 'th' || res.voiceLang === 'en' || res.voiceLang === 'off') {
            this.state.voiceLang = res.voiceLang
          }
          this.saveCachedDestinations()

          if (this.gpsPaused) return
          const tag = res.backend === 'rust' ? 'Rust OK' : 'Local'
          const msg = `${tag} · ${this.state.destinations.length} places`
          this.setStatus(msg)
          if (showFeedback) showToast({ content: msg })
          this.renderList()
        })
        .catch(() => {
          this.state.syncing = false
          if (this.destroyed || this.gpsPaused) return
          if (this.state.widgets.syncBtn) {
            this.state.widgets.syncBtn.setProperty(prop.TEXT, 'Refresh List')
          }
          this.setStatus(`Offline cache (${this.state.destinations.length})`)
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
      this.request({
        method: 'SET_MODE',
        params: { mode: this.state.travelMode }
      })
        .then(() => this.syncNow(false))
        .catch(() => {})
    },

    updateModeButton() {
      if (this.state.widgets.modeBtn) {
        this.state.widgets.modeBtn.setProperty(
          prop.TEXT,
          MODE_LABELS[this.state.travelMode] || 'MOTO'
        )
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
      this.setStatus(`Deleted · ${this.state.destinations.length} places`)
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
            x: 48,
            y: 212,
            w: 384,
            h: 150,
            radius: 20,
            color: 0x111827
          })
        )
        added.push(
          createWidget(widget.TEXT, {
            x: 68,
            y: 230,
            w: 344,
            h: 114,
            color: 0x94a3b8,
            text_size: 20,
            align_h: align.CENTER_H,
            align_v: align.CENTER_V,
            text_style: text_style.WRAP,
            text: 'Send a pin, Google Maps link, or "lat, lng" to your Telegram bot, then tap Refresh.'
          })
        )
        this.state.widgets.listWidgets = added
        return
      }

      const startY = 208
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
            x: 44,
            y,
            w: SCREEN_W - 88,
            h: cardH,
            radius: 22,
            color: 0x450a0a
          })

          const prompt = createWidget(widget.TEXT, {
            x: 62,
            y: y + 8,
            w: SCREEN_W - 124,
            h: 30,
            color: 0xfef08a,
            text_size: 20,
            align_h: align.CENTER_H,
            align_v: align.CENTER_V,
            text_style: text_style.ELLIPSIS,
            text: `Remove ${dest.name || 'place'}?`
          })

          const cancelBtn = createWidget(widget.BUTTON, {
            x: 60,
            y: y + 42,
            w: 170,
            h: 44,
            radius: 22,
            normal_color: 0x334155,
            press_color: 0x475569,
            color: 0xffffff,
            text_size: 20,
            text: 'Cancel',
            click_func: () => {
              this.state.selectedDeleteId = null
              this.renderList()
            }
          })

          const delBtn = createWidget(widget.BUTTON, {
            x: 250,
            y: y + 42,
            w: 170,
            h: 44,
            radius: 22,
            normal_color: 0xdc2626,
            press_color: 0xb91c1c,
            color: 0xffffff,
            text_size: 20,
            text: 'Delete',
            click_func: () => this.deleteDestination(dest)
          })

          added.push(bg, prompt, cancelBtn, delBtn)
          continue
        }

        let subText = `${dest.lat.toFixed(4)}, ${dest.lng.toFixed(4)}`
        if (typeof dest.road_distance_m === 'number' && dest.road_distance_m >= 0) {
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

        const displayName = dest.favorite ? `★ ${dest.name}` : dest.name

        const bg = createWidget(widget.FILL_RECT, {
          x: 44,
          y,
          w: SCREEN_W - 88,
          h: cardH,
          radius: 22,
          color: 0x1e293b
        })

        const title = createWidget(widget.TEXT, {
          x: 66,
          y: y + 14,
          w: SCREEN_W - 156,
          h: 36,
          color: dest.favorite ? 0xfbbf24 : 0xffffff,
          text_size: 26,
          align_h: align.LEFT,
          align_v: align.CENTER_V,
          text_style: text_style.ELLIPSIS,
          text: displayName || 'Destination'
        })

        const subtitle = createWidget(widget.TEXT, {
          x: 66,
          y: y + 54,
          w: SCREEN_W - 156,
          h: 28,
          color: 0x38bdf8,
          text_size: 20,
          align_h: align.LEFT,
          align_v: align.CENTER_V,
          text_style: text_style.ELLIPSIS,
          text: subText
        })

        const arrow = createWidget(widget.TEXT, {
          x: SCREEN_W - 88,
          y: y + 26,
          w: 32,
          h: 42,
          color: 0x64748b,
          text_size: 30,
          align_h: align.CENTER_H,
          align_v: align.CENTER_V,
          text: '>'
        })

        const hit = createWidget(widget.IMG, {
          x: 44,
          y,
          w: SCREEN_W - 88,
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

        added.push(bg, title, subtitle, arrow, hit)
      }

      const bottomY = startY + list.length * (cardH + gap) + 12
      added.push(
        createWidget(widget.FILL_RECT, {
          x: 0,
          y: bottomY,
          w: SCREEN_W,
          h: 72,
          color: 0x000000
        })
      )

      this.state.widgets.listWidgets = added
    },

    onDestroy() {
      this.destroyed = true
      this.gpsPaused = true
      this.clearHoldTimer()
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
