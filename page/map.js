import { createWidget, widget, prop, align, text_style, event } from '@zos/ui'
import { back } from '@zos/router'
import { showToast, onDigitalCrown, offDigitalCrown } from '@zos/interaction'
import { Geolocation, Compass, Vibrator } from '@zos/sensor'
import { create as createMedia, id as mediaId } from '@zos/media'
import { LocalStorage } from '@zos/storage'
import {
  setPageBrightTime,
  resetPageBrightTime,
  pauseDropWristScreenOff,
  resetDropWristScreenOff
} from '@zos/display'
import { BasePage } from '@zeppos/zml/base-page'
import {
  haversineDistance,
  bearingDegrees,
  formatDistance,
  formatEta,
  projectToScreen,
  maneuverArrow,
  maneuverLabel
} from '../utils/geo'

const SCREEN_W = 480
const SCREEN_H = 480
const MAP_CX = 240
const MAP_CY = 240
const ZOOM_SCALES = [150, 350, 800, 2000, 5000, 15000]
const TILE_ZOOMS = [17, 16, 15, 14, 13, 12]
const RING_RADIUS_PX = 180

const MAP_STYLES = ['dark', 'street', 'sat', 'vec']
const STYLE_LABELS = { dark: 'DARK', street: 'DAY', sat: 'SAT', vec: 'VEC' }

const VOICE_MODES = ['th', 'en', 'off']
const VOICE_LABELS = { th: 'TH', en: 'EN', off: 'MUTE' }

const storage = new LocalStorage()

function tileMetersPerPx(lat, zoom) {
  return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom)
}

function angleDiffDeg(a, b) {
  const d = Math.abs((((a - b) % 360) + 540) % 360 - 180)
  return d
}

Page(
  BasePage({
    state: {
      dest: null,
      travelMode: 'moto',
      voiceLang: 'th', // 'th' | 'en' | 'off'
      sessionId: '',
      gpsFix: null,
      prevGpsTs: 0,
      speedKmh: 0,
      snappedFix: null,
      headingDeg: 0,
      compassReady: false,
      headingUp: true,
      zoomIdx: 1,
      mapStyleIdx: 0,
      hasRealMapImg: false,
      mapFetchInFlight: false,
      mapStatusTag: 'WAIT',
      lastMapFetchTs: 0,
      lastMapFetchFix: null,
      lastMapFetchHeading: 0,
      tileCenterFix: null,
      tileZoom: 16,
      tileHeading: 0,
      nextStepDistM: 9999,
      routePoints: [],
      traveledIdx: 0,
      isDirect: true,
      provider: '',
      syncInFlight: false,
      lastNavSyncTs: 0,
      arrivedNotified: false,
      lastTurnAlertKey: '',
      lastVoiceCueKey: '',
      currentVoicePrompt: '',
      voiceInFlight: false,
      pendingFallbackClip: '',
      lastDrawTs: 0,
      lastArrowDrawTs: 0,
      widgets: {}
    },

    onInit() {
      const app = getApp()
      const gd = (app && app.globalData) || {}
      this.state.dest = gd.selectedDestination || null
      this.state.travelMode = gd.travelMode || 'moto'
      if (gd.voiceLang && VOICE_MODES.includes(gd.voiceLang)) {
        this.state.voiceLang = gd.voiceLang
      } else {
        try {
          const saved = storage.getItem('tg_nav_voice_lang')
          if (VOICE_MODES.includes(saved)) this.state.voiceLang = saved
        } catch (_) {}
      }
      if (gd.lastFix) {
        this.state.gpsFix = gd.lastFix
        this.state.snappedFix = gd.lastFix
      }

      try {
        setPageBrightTime({ brightTime: 300000 })
        pauseDropWristScreenOff({ duration: 300000 })
      } catch (_) {}

      this.initMediaPlayer()
      this.initSensors()
    },

    initMediaPlayer() {
      try {
        this.player = createMedia(mediaId.PLAYER)
        this.player.addEventListener(this.player.event.PREPARE, (result) => {
          if (result) {
            try {
              this.player.start()
            } catch (_) {}
          }
        })
        this.player.addEventListener(this.player.event.COMPLETE, () => {
          try {
            this.player.stop()
          } catch (_) {}
        })
      } catch (_) {
        this.player = null
      }
    },

    // 0ms offline playback from assets/balance/voice/<clip>
    playBundledVoice(clipName) {
      if (!this.player || !clipName || this.state.voiceLang === 'off') return
      try {
        try {
          this.player.stop()
        } catch (_) {}
        this.player.setSource(this.player.source.FILE, { file: `voice/${clipName}` })
        this.player.prepare()
      } catch (_) {}
    },

    playVoiceFile(rawPath, fileName) {
      if (!this.player || this.state.voiceLang === 'off') return
      const audioPath =
        rawPath && String(rawPath).startsWith('data://')
          ? rawPath
          : `data://${fileName || rawPath}`
      try {
        try {
          this.player.stop()
        } catch (_) {}
        this.player.setSource(this.player.source.FILE, { file: audioPath })
        this.player.prepare()
      } catch (_) {}
    },

    requestVoiceSpeak(text, lang, force, fallbackClip) {
      if (!text || this.state.voiceLang === 'off') return
      if (this.state.voiceInFlight && !force) return
      this.state.voiceInFlight = true
      this.state.pendingFallbackClip = fallbackClip || ''
      const useLang = lang === 'en' || lang === 'th' ? lang : this.state.voiceLang

      this.request(
        {
          method: 'FETCH_VOICE_AUDIO',
          params: {
            text,
            lang: useLang
          }
        },
        { timeout: 6000 }
      )
        .then((res) => {
          if (!res || !res.ok) {
            this.state.voiceInFlight = false
            if (this.state.pendingFallbackClip) {
              this.playBundledVoice(this.state.pendingFallbackClip)
              this.state.pendingFallbackClip = ''
            }
          }
        })
        .catch(() => {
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

      // 1. Vector Canvas Layer
      this.state.widgets.canvas = createWidget(widget.CANVAS, {
        x: 0,
        y: 0,
        w: SCREEN_W,
        h: SCREEN_H
      })

      // 2. Real Map Image Layer (true Heading-Up or North-Up, panned live at 1Hz)
      this.state.widgets.mapImg = createWidget(widget.IMG, {
        x: 0,
        y: 0,
        w: SCREEN_W,
        h: SCREEN_H,
        src: ''
      })
      this.state.widgets.mapImg.setProperty(prop.VISIBLE, false)

      // 3. Live 4Hz Compass Arrow Overlay
      this.state.widgets.arrowCanvas = createWidget(widget.CANVAS, {
        x: MAP_CX - 28,
        y: MAP_CY - 28,
        w: 56,
        h: 56
      })
      this.state.widgets.arrowCanvas.setProperty(prop.VISIBLE, false)

      // 4. Top Turn-by-Turn HUD (tap to speak current instruction + refresh)
      createWidget(widget.FILL_RECT, {
        x: 74,
        y: 18,
        w: 332,
        h: 90,
        radius: 26,
        color: 0x0f172a
      })

      this.state.widgets.turnArrow = createWidget(widget.TEXT, {
        x: 86,
        y: 26,
        w: 62,
        h: 74,
        color: 0x00e5ff,
        text_size: 46,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text: '↑'
      })

      this.state.widgets.turnDist = createWidget(widget.TEXT, {
        x: 152,
        y: 26,
        w: 238,
        h: 40,
        color: 0xffffff,
        text_size: 30,
        align_h: align.LEFT,
        align_v: align.CENTER_V,
        text_style: text_style.ELLIPSIS,
        text: this.state.gpsFix ? 'Routing...' : 'Waiting GPS'
      })

      this.state.widgets.turnRoad = createWidget(widget.TEXT, {
        x: 152,
        y: 66,
        w: 238,
        h: 32,
        color: 0x94a3b8,
        text_size: 20,
        align_h: align.LEFT,
        align_v: align.CENTER_V,
        text_style: text_style.ELLIPSIS,
        text: this.state.dest.name || 'Destination'
      })

      const topHit = createWidget(widget.IMG, {
        x: 74,
        y: 18,
        w: 332,
        h: 90,
        src: ''
      })
      topHit.addEventListener(event.CLICK_UP, () => {
        if (this.state.voiceLang !== 'off' && this.state.currentVoicePrompt) {
          this.requestVoiceSpeak(this.state.currentVoicePrompt, this.state.voiceLang, true, '')
        }
        this.syncNavUpdate(true)
        this.requestMapTile(true)
      })

      // 5. Left Controls: Zoom + / - (shifted inward away from swipe-back bezel) & Speedometer
      createWidget(widget.BUTTON, {
        x: 28,
        y: 144,
        w: 64,
        h: 60,
        radius: 30,
        normal_color: 0x1e293b,
        press_color: 0x0284c7,
        color: 0x38bdf8,
        text_size: 36,
        text: '+',
        click_func: () => this.changeZoom(-1)
      })

      createWidget(widget.BUTTON, {
        x: 28,
        y: 212,
        w: 64,
        h: 60,
        radius: 30,
        normal_color: 0x1e293b,
        press_color: 0x0284c7,
        color: 0x38bdf8,
        text_size: 36,
        text: '-',
        click_func: () => this.changeZoom(1)
      })

      createWidget(widget.FILL_RECT, {
        x: 12,
        y: 284,
        w: 84,
        h: 78,
        radius: 22,
        color: 0x0f172a
      })

      this.state.widgets.speedVal = createWidget(widget.TEXT, {
        x: 14,
        y: 288,
        w: 80,
        h: 44,
        color: 0xffffff,
        text_size: 34,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text: '0'
      })

      createWidget(widget.TEXT, {
        x: 14,
        y: 332,
        w: 80,
        h: 22,
        color: 0x38bdf8,
        text_size: 16,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text: 'km/h'
      })

      // 6. Right Controls: Map Style, Voice Language (TH/EN/MUTE), Orientation
      this.state.widgets.styleBtn = createWidget(widget.BUTTON, {
        x: 398,
        y: 148,
        w: 68,
        h: 56,
        radius: 28,
        normal_color: 0x0284c7,
        press_color: 0x0369a1,
        color: 0xffffff,
        text_size: 18,
        text: STYLE_LABELS[this.currentStyle()],
        click_func: () => this.cycleMapStyle()
      })

      this.state.widgets.voiceBtn = createWidget(widget.BUTTON, {
        x: 398,
        y: 214,
        w: 68,
        h: 56,
        radius: 28,
        normal_color: this.state.voiceLang === 'off' ? 0x334155 : 0x059669,
        press_color: 0x047857,
        color: 0xffffff,
        text_size: 18,
        text: VOICE_LABELS[this.state.voiceLang] || 'TH',
        click_func: () => this.cycleVoiceLang()
      })

      this.state.widgets.orientBtn = createWidget(widget.BUTTON, {
        x: 398,
        y: 280,
        w: 68,
        h: 56,
        radius: 28,
        normal_color: 0x0f172a,
        press_color: 0x334155,
        color: 0x38bdf8,
        text_size: 18,
        text: 'HDG',
        click_func: () => this.toggleOrientation()
      })

      // 7. Bottom Telemetry Pill
      createWidget(widget.FILL_RECT, {
        x: 92,
        y: 388,
        w: 296,
        h: 70,
        radius: 35,
        color: 0x0f172a
      })

      this.state.widgets.bottomMain = createWidget(widget.TEXT, {
        x: 106,
        y: 393,
        w: 268,
        h: 34,
        color: 0xffffff,
        text_size: 24,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text: '-- km · -- min'
      })

      this.state.widgets.bottomSub = createWidget(widget.TEXT, {
        x: 106,
        y: 427,
        w: 268,
        h: 24,
        color: 0x94a3b8,
        text_size: 16,
        align_h: align.CENTER_H,
        align_v: align.CENTER_V,
        text: `${STYLE_LABELS[this.currentStyle()]} · Z${TILE_ZOOMS[this.state.zoomIdx]} · ${this.state.travelMode.toUpperCase()}`
      })

      try {
        this.crownCb = (key, degree) => {
          if (degree > 0) this.changeZoom(-1)
          else if (degree < 0) this.changeZoom(1)
        }
        onDigitalCrown({ callback: this.crownCb })
      } catch (_) {}

      this.drawMap()
      if (this.state.gpsFix) {
        this.syncNavUpdate(true)
      }
    },

    currentStyle() {
      return MAP_STYLES[this.state.mapStyleIdx] || 'dark'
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
          text: VOICE_LABELS[next],
          normal_color: next === 'off' ? 0x334155 : 0x059669
        })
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
        this.syncNavUpdate(false)
      }
    },

    onReceivedFile(file) {
      file.on('progress', (prog) => {
        const params = file.params || {}
        if (params.type === 'map' && prog && prog.data && prog.data.fileSize > 0) {
          const pct = Math.round((prog.data.loadedSize / prog.data.fileSize) * 100)
          this.state.mapStatusTag = `TX ${pct}%`
          this.updateBottomSub()
        }
      })

      file.on('change', (ev) => {
        const st = ev && ev.data && ev.data.readyState
        const params = file.params || {}
        if (st === 'transferred') {
          if (params.type === 'voice') {
            this.state.voiceInFlight = false
            this.state.pendingFallbackClip = ''
            this.playVoiceFile(file.filePath, file.fileName)
            return
          }

          this.state.mapFetchInFlight = false
          if (params.type === 'map' && this.currentStyle() !== 'vec') {
            const firstLoad = !this.state.hasRealMapImg
            this.state.hasRealMapImg = true
            this.state.mapStatusTag = 'LIVE'
            if (this.state.lastMapFetchFix) {
              this.state.tileCenterFix = { ...this.state.lastMapFetchFix }
              this.state.tileZoom = parseInt(params.zoom, 10) || TILE_ZOOMS[this.state.zoomIdx]
              this.state.tileHeading = this.state.lastMapFetchHeading || 0
            }
            if (this.state.widgets.canvas) {
              this.state.widgets.canvas.setProperty(prop.VISIBLE, false)
            }
            if (this.state.widgets.mapImg) {
              this.state.widgets.mapImg.setProperty(prop.VISIBLE, true)
              this.state.widgets.mapImg.setProperty(prop.MORE, {
                x: 0,
                y: 0,
                src: file.filePath
              })
            }
            if (this.state.widgets.arrowCanvas) {
              this.state.widgets.arrowCanvas.setProperty(prop.VISIBLE, true)
              this.drawLiveArrow()
            }
            this.updateBottomSub()
            if (firstLoad) {
              showToast({ content: 'Map live' })
            }
          }
        } else if (st === 'error' || st === 'canceled') {
          if (params.type === 'voice') {
            this.state.voiceInFlight = false
            if (this.state.pendingFallbackClip) {
              this.playBundledVoice(this.state.pendingFallbackClip)
              this.state.pendingFallbackClip = ''
            }
          } else {
            this.state.mapFetchInFlight = false
            this.state.mapStatusTag = `TX:${st}`
            this.updateBottomSub()
          }
        }
      })
    },

    // Live 1Hz panning that respects both Heading-Up (rotated) and North-Up real map tiles
    panRealMapLive() {
      if (
        this.currentStyle() === 'vec' ||
        !this.state.hasRealMapImg ||
        !this.state.tileCenterFix ||
        !this.state.widgets.mapImg
      ) {
        return
      }
      const fix = this.state.snappedFix || this.state.gpsFix
      if (!fix) return
      const mpp = tileMetersPerPx(this.state.tileCenterFix.lat, this.state.tileZoom)
      if (!mpp || mpp <= 0) return

      const cosLat = Math.cos((this.state.tileCenterFix.lat * Math.PI) / 180)
      // Screen-space delta of user relative to tile center (x right = east, y down = south)
      const dxPx = ((fix.lng - this.state.tileCenterFix.lng) * 111320 * cosLat) / mpp
      const dyPx = (-(fix.lat - this.state.tileCenterFix.lat) * 110540) / mpp

      const rad = ((this.state.tileHeading || 0) * Math.PI) / 180
      const cosH = Math.cos(rad)
      const sinH = Math.sin(rad)
      const rx = dxPx * cosH + dyPx * sinH
      const ry = -dxPx * sinH + dyPx * cosH

      // Shift map opposite to user movement so user stays centered under live arrow
      const ox = Math.max(-140, Math.min(140, Math.round(-rx)))
      const oy = Math.max(-140, Math.min(140, Math.round(-ry)))
      this.state.widgets.mapImg.setProperty(prop.MORE, { x: ox, y: oy })
    },

    drawLiveArrow() {
      const ac = this.state.widgets.arrowCanvas
      if (!ac || this.currentStyle() === 'vec' || !this.state.hasRealMapImg) return
      const now = Date.now()
      if (now - this.state.lastArrowDrawTs < 200) return
      this.state.lastArrowDrawTs = now

      ac.clear({ x: 0, y: 0, w: 56, h: 56 })
      const cx = 28
      const cy = 28
      ac.drawCircle({ center_x: cx, center_y: cy, radius: 22, color: 0x0f172a })

      // Relative to tile rotation: points straight up in HDG mode, smoothly tracks turns between refreshes
      const relDeg = this.state.headingDeg - (this.state.tileHeading || 0)
      const rad = (relDeg - 90) * (Math.PI / 180)
      const tipX = Math.round(cx + Math.cos(rad) * 18)
      const tipY = Math.round(cy + Math.sin(rad) * 18)
      const lx = Math.round(cx + Math.cos(rad + 2.45) * 14)
      const ly = Math.round(cy + Math.sin(rad + 2.45) * 14)
      const rx = Math.round(cx + Math.cos(rad - 2.45) * 14)
      const ry = Math.round(cy + Math.sin(rad - 2.45) * 14)

      ac.drawPoly({
        data_array: [
          { x: tipX, y: tipY },
          { x: lx, y: ly },
          { x: cx, y: cy },
          { x: rx, y: ry }
        ],
        color: 0x22c55e
      })
    },

    // Adaptive map tile refresh: fast near turns, battery-saving on long straight roads
    shouldRefreshMapTile(now, lat, lng, firstFix) {
      if (this.currentStyle() === 'vec') return false
      if (this.state.voiceInFlight) return false // Give BLE priority to voice audio!
      if (firstFix || !this.state.hasRealMapImg) return true

      const elapsed = now - this.state.lastMapFetchTs
      const movedM = this.state.lastMapFetchFix
        ? haversineDistance(
            this.state.lastMapFetchFix.lat,
            this.state.lastMapFetchFix.lng,
            lat,
            lng
          )
        : 9999

      // If in Heading-Up mode and rider turned >= 35°, refresh tile quickly so map aligns ahead
      if (
        this.state.headingUp &&
        elapsed >= 2500 &&
        angleDiffDeg(this.state.headingDeg, this.state.tileHeading) >= 35
      ) {
        return true
      }

      const dTurn = this.state.nextStepDistM
      if (dTurn <= 300) {
        return elapsed >= 2500 && movedM >= 15
      }
      if (dTurn <= 800) {
        return elapsed >= 5000 && movedM >= 40
      }
      return elapsed >= 9000 && movedM >= 80
    },

    initSensors() {
      try {
        this.vibrator = new Vibrator()
      } catch (_) {}

      try {
        this.geo = new Geolocation()
        this.geoCallback = () => {
          if (this.geo.getStatus() === 'A') {
            const lat = this.geo.getLatitude()
            const lng = this.geo.getLongitude()
            if (typeof lat === 'number' && typeof lng === 'number' && !isNaN(lat) && !isNaN(lng)) {
              const now = Date.now()
              const firstFix = !this.state.gpsFix

              if (this.state.gpsFix && this.state.prevGpsTs > 0) {
                const dtSec = (now - this.state.prevGpsTs) / 1000
                const movedM = haversineDistance(
                  this.state.gpsFix.lat,
                  this.state.gpsFix.lng,
                  lat,
                  lng
                )
                if (dtSec >= 0.4 && dtSec <= 15) {
                  const instKmh = (movedM / dtSec) * 3.6
                  if (instKmh <= 180) {
                    const smoothed =
                      instKmh < 1.8 ? 0 : this.state.speedKmh * 0.4 + instKmh * 0.6
                    this.state.speedKmh = Math.round(smoothed)
                    this.updateSpeedBadge()
                  }
                }
                if (movedM > 2.5 && !this.state.compassReady) {
                  this.state.headingDeg = bearingDegrees(
                    this.state.gpsFix.lat,
                    this.state.gpsFix.lng,
                    lat,
                    lng
                  )
                }
              }

              this.state.prevGpsTs = now
              this.state.gpsFix = { lat, lng }
              if (!this.state.snappedFix) this.state.snappedFix = { lat, lng }

              this.panRealMapLive()
              this.drawLiveArrow()

              // Adaptive telemetry sync: 1.5s near turns, 3s on long straights
              const navInterval = this.state.nextStepDistM <= 400 ? 1500 : 3000
              if (firstFix || now - this.state.lastNavSyncTs >= navInterval) {
                this.syncNavUpdate(false)
              }

              if (this.shouldRefreshMapTile(now, lat, lng, firstFix)) {
                this.requestMapTile(false)
              }

              this.throttledDraw()
            }
          }
        }
        this.geo.start()
        this.geo.onChange(this.geoCallback)
      } catch (_) {}

      try {
        this.compass = new Compass()
        this.compassCallback = () => {
          if (this.compass.getStatus()) {
            const angle = this.compass.getDirectionAngle()
            if (typeof angle === 'number' && !isNaN(angle)) {
              this.state.compassReady = true
              this.state.headingDeg = angle
              this.drawLiveArrow()
              this.throttledDraw()
            }
          }
        }
        this.compass.start()
        this.compass.onChange(this.compassCallback)
      } catch (_) {}
    },

    updateSpeedBadge() {
      if (!this.state.widgets.speedVal) return
      const spd = this.state.speedKmh
      let color = 0xffffff
      if (spd >= 100) color = 0xef4444
      else if (spd >= 80) color = 0xf59e0b
      this.state.widgets.speedVal.setProperty(prop.MORE, {
        text: String(spd),
        color
      })
    },

    pulseVibrate() {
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
      this.updateBottomSub()

      if (style === 'vec') {
        if (this.state.widgets.mapImg) {
          this.state.widgets.mapImg.setProperty(prop.VISIBLE, false)
        }
        if (this.state.widgets.arrowCanvas) {
          this.state.widgets.arrowCanvas.setProperty(prop.VISIBLE, false)
        }
        if (this.state.widgets.canvas) {
          this.state.widgets.canvas.setProperty(prop.VISIBLE, true)
        }
        this.drawMap()
        showToast({ content: 'Vector map' })
      } else {
        showToast({ content: `Loading ${STYLE_LABELS[style]}...` })
        this.requestMapTile(true)
      }
    },

    changeZoom(delta) {
      const next = Math.max(0, Math.min(ZOOM_SCALES.length - 1, this.state.zoomIdx + delta))
      if (next !== this.state.zoomIdx) {
        this.state.zoomIdx = next
        this.updateBottomSub()
        this.drawMap()
        showToast({ content: `Zoom Z${TILE_ZOOMS[next]} (${formatDistance(ZOOM_SCALES[next])})` })
        if (this.currentStyle() !== 'vec') {
          this.requestMapTile(true)
        }
      }
    },

    toggleOrientation() {
      this.state.headingUp = !this.state.headingUp
      if (this.state.widgets.orientBtn) {
        this.state.widgets.orientBtn.setProperty(prop.TEXT, this.state.headingUp ? 'HDG' : 'N-UP')
      }
      this.drawMap()
      if (this.currentStyle() !== 'vec') {
        this.requestMapTile(true)
      }
    },

    updateBottomSub() {
      if (this.state.widgets.bottomSub) {
        const styleLbl = STYLE_LABELS[this.currentStyle()]
        const zLbl =
          this.currentStyle() === 'vec'
            ? formatDistance(ZOOM_SCALES[this.state.zoomIdx])
            : `Z${TILE_ZOOMS[this.state.zoomIdx]}`
        const tag =
          this.currentStyle() === 'vec'
            ? this.state.provider || this.state.travelMode.toUpperCase()
            : this.state.mapStatusTag
        this.state.widgets.bottomSub.setProperty(prop.TEXT, `${styleLbl} · ${zLbl} · ${tag}`)
      }
    },

    requestMapTile(force) {
      const style = this.currentStyle()
      if (style === 'vec') return
      if (this.state.voiceInFlight && !force) return
      const fix = this.state.snappedFix || this.state.gpsFix
      if (!fix) return

      const now = Date.now()
      if (this.state.mapFetchInFlight && now - this.state.lastMapFetchTs > 12000) {
        this.state.mapFetchInFlight = false
      }
      if (this.state.mapFetchInFlight && !force) return

      const reqHeading = this.state.headingUp ? Math.round(this.state.headingDeg || 0) : 0
      this.state.mapFetchInFlight = true
      this.state.mapStatusTag = 'DL...'
      this.state.lastMapFetchTs = now
      this.state.lastMapFetchFix = { lat: fix.lat, lng: fix.lng }
      this.state.lastMapFetchHeading = reqHeading
      this.updateBottomSub()

      this.request(
        {
          method: 'FETCH_MAP_TILE',
          params: {
            session_id: this.state.sessionId || '',
            lat: fix.lat,
            lng: fix.lng,
            zoom: TILE_ZOOMS[this.state.zoomIdx],
            style,
            heading: reqHeading
          }
        },
        { timeout: 12000 }
      )
        .then((res) => {
          if (!res || !res.ok) {
            this.state.mapFetchInFlight = false
            const errMsg = (res && res.error) || 'err'
            this.state.mapStatusTag = errMsg.slice(0, 14)
            this.updateBottomSub()
            showToast({ content: `Map: ${errMsg}` })
          } else {
            this.state.mapStatusTag = 'TX...'
            this.updateBottomSub()
          }
        })
        .catch(() => {
          this.state.mapFetchInFlight = false
          this.state.mapStatusTag = 'TIMEOUT'
          this.updateBottomSub()
        })
    },

    syncNavUpdate(forceReroute) {
      if (!this.state.gpsFix || !this.state.dest || this.state.syncInFlight) return
      this.state.syncInFlight = true
      this.state.lastNavSyncTs = Date.now()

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
          this.state.syncInFlight = false
          if (!res || !res.ok) return

          const hadSession = Boolean(this.state.sessionId)
          if (res.session_id) this.state.sessionId = res.session_id
          if (res.provider) this.state.provider = res.provider
          this.state.isDirect = Boolean(res.is_direct)

          if (res.voice_prompt) {
            this.state.currentVoicePrompt = res.voice_prompt
          }

          if (typeof res.snapped_lat === 'number' && typeof res.snapped_lng === 'number') {
            this.state.snappedFix = { lat: res.snapped_lat, lng: res.snapped_lng }
            this.panRealMapLive()
          }

          if (Array.isArray(res.points) && res.points.length >= 2) {
            this.state.routePoints = res.points
            if (res.rerouted && hadSession && !forceReroute) {
              this.pulseVibrate()
              showToast({ content: 'Auto-rerouted' })
            }
          }
          if (typeof res.traveled_idx === 'number') {
            this.state.traveledIdx = res.traveled_idx
          }

          if (res.arrived) {
            this.state.nextStepDistM = 0
            if (!this.state.arrivedNotified) {
              this.state.arrivedNotified = true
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
              const arrow = maneuverArrow(ns.type, ns.mod)
              const label = maneuverLabel(ns.type, ns.mod, ns.name)
              this.setTopHud(arrow, formatDistance(ns.distance_m), label)
              if (ns.distance_m <= 50) {
                const key = `${ns.type}_${ns.mod}_${ns.name}`
                if (key !== this.state.lastTurnAlertKey) {
                  this.state.lastTurnAlertKey = key
                  this.pulseVibrate()
                }
              }
            } else {
              this.state.nextStepDistM =
                typeof res.remaining_distance_m === 'number'
                  ? res.remaining_distance_m
                  : 9999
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

          // Hybrid zero-latency voice:
          // - Urgent cues (now, 100m, reroute, arrived) -> 0ms bundled watch MP3!
          // - Advance road-name cues (300m, 500m, 1km, start) -> stream full MP3 with bundled fallback!
          if (
            this.state.voiceLang !== 'off' &&
            res.voice_cue &&
            res.voice_cue.key &&
            res.voice_cue.key !== this.state.lastVoiceCueKey
          ) {
            this.state.lastVoiceCueKey = res.voice_cue.key
            const vc = res.voice_cue
            if (vc.clip && !vc.prefer_stream) {
              this.playBundledVoice(vc.clip)
            } else if (vc.text) {
              this.requestVoiceSpeak(vc.text, vc.lang, false, vc.clip || '')
            }
          }

          this.updateBottomSub()
          this.drawMap()

          if (
            this.currentStyle() !== 'vec' &&
            !this.state.voiceInFlight &&
            (!this.state.hasRealMapImg || res.rerouted)
          ) {
            this.requestMapTile(true)
          }
        })
        .catch(() => {
          this.state.syncInFlight = false
        })
    },

    setTopHud(arrow, distText, roadText) {
      if (this.state.widgets.turnArrow) this.state.widgets.turnArrow.setProperty(prop.TEXT, arrow)
      if (this.state.widgets.turnDist) this.state.widgets.turnDist.setProperty(prop.TEXT, distText)
      if (this.state.widgets.turnRoad) this.state.widgets.turnRoad.setProperty(prop.TEXT, roadText)
    },

    setBottomMain(text) {
      if (this.state.widgets.bottomMain) this.state.widgets.bottomMain.setProperty(prop.TEXT, text)
    },

    throttledDraw() {
      if (this.currentStyle() !== 'vec' && this.state.hasRealMapImg) return
      const now = Date.now()
      if (now - this.state.lastDrawTs < 200) return
      this.state.lastDrawTs = now
      this.drawMap()
    },

    drawMap() {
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

      const mapHeading = this.state.headingUp ? this.state.headingDeg : 0

      const northRad = (-mapHeading - 90) * (Math.PI / 180)
      const nx = Math.round(MAP_CX + Math.cos(northRad) * (RING_RADIUS_PX - 12))
      const ny = Math.round(MAP_CY + Math.sin(northRad) * (RING_RADIUS_PX - 12))
      canvas.drawCircle({ center_x: nx, center_y: ny, radius: 10, color: 0xef4444 })

      const fix = this.state.snappedFix || this.state.gpsFix
      if (!fix || !this.state.dest) {
        canvas.drawCircle({ center_x: MAP_CX, center_y: MAP_CY, radius: 12, color: 0xf59e0b })
        return
      }

      const centerLat = fix.lat
      const centerLng = fix.lng
      const metersPerPx = ZOOM_SCALES[this.state.zoomIdx] / RING_RADIUS_PX

      const pts =
        this.state.routePoints.length >= 2
          ? this.state.routePoints
          : [
              [centerLat, centerLng],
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

      const arrowDeg = this.state.headingUp ? 0 : this.state.headingDeg
      const rad = (arrowDeg - 90) * (Math.PI / 180)
      const tipX = Math.round(MAP_CX + Math.cos(rad) * 20)
      const tipY = Math.round(MAP_CY + Math.sin(rad) * 20)
      const lx = Math.round(MAP_CX + Math.cos(rad + 2.45) * 16)
      const ly = Math.round(MAP_CY + Math.sin(rad + 2.45) * 16)
      const rx = Math.round(MAP_CX + Math.cos(rad - 2.45) * 16)
      const ry = Math.round(MAP_CY + Math.sin(rad - 2.45) * 16)

      canvas.drawCircle({ center_x: MAP_CX, center_y: MAP_CY, radius: 22, color: 0x0c4a6e })
      canvas.drawPoly({
        data_array: [
          { x: tipX, y: tipY },
          { x: lx, y: ly },
          { x: MAP_CX, y: MAP_CY },
          { x: rx, y: ry }
        ],
        color: 0x22c55e
      })
    },

    onDestroy() {
      try {
        resetPageBrightTime()
        resetDropWristScreenOff()
      } catch (_) {}
      try {
        if (this.player) {
          this.player.stop()
          if (typeof this.player.release === 'function') this.player.release()
        }
      } catch (_) {}
      try {
        if (this.geo && this.geoCallback) {
          this.geo.offChange(this.geoCallback)
          this.geo.stop()
        }
      } catch (_) {}
      try {
        if (this.compass && this.compassCallback) {
          this.compass.offChange(this.compassCallback)
          this.compass.stop()
        }
      } catch (_) {}
      try {
        if (this.vibrator) this.vibrator.stop()
      } catch (_) {}
    }
  })
)
