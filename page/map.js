import { prop } from '@zos/ui'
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
import { LocalStorage } from '@zos/storage'
import {
  resetPageBrightTime,
  resetDropWristScreenOff,
  resetPalmScreenOff,
  setWakeUpRelaunch
} from '@zos/display'
import { BasePage } from '@zeppos/zml/base-page'
import {
  MAP_IMG_SIZE,
  VOICE_MODES,
  MAX_CACHED_TILE_AGE_MS,
  MAX_TILE_CACHE_ENTRIES,
  isFreshFix,
  createInitialMapState
} from '../utils/map/constants'
import { buildMapWidgets, hudMethods } from '../utils/map/hud'
import { tileMethods } from '../utils/map/tiles'
import { navMethods } from '../utils/map/nav'
import { vectorMethods } from '../utils/map/vector'

const storage = new LocalStorage()

Page(
  BasePage(
    Object.assign(
      {
        state: createInitialMapState(),

        onInit() {
          this.state = createInitialMapState()
          this.storage = storage
          this.destroyed = false
          this.mapRetryCount = 0
          this.pageToken = String(Date.now())
          this.tileCacheDirty = false
          this.lastTileCacheSaveTs = 0
          this.routeCacheDirty = false
          this.lastRouteCacheSaveTs = 0
          this.mapLoadCardVisible = false
          this.mapMiniLoadVisible = false
          this.navSyncSeq = 0
          this.pendingBypassMapCache = false
          this.canvasVisible = false
          this.mapImgVisible = false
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
          let restoredMode = gd.travelMode
          if (restoredMode !== 'moto' && restoredMode !== 'driving' && restoredMode !== 'foot') {
            try {
              const savedMode = storage.getItem('tg_nav_mode')
              if (savedMode === 'moto' || savedMode === 'driving' || savedMode === 'foot') {
                restoredMode = savedMode
              }
            } catch (_) {}
          }
          this.state.travelMode = restoredMode || 'moto'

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
              for (
                let i = 0;
                i < savedTiles.length && restoredTiles.length < MAX_TILE_CACHE_ENTRIES;
                i++
              ) {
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
                    userFix: it.userFix || null,
                    zoom: it.zoom,
                    style: it.style || 'dark',
                    heading: it.heading || 0,
                    tilt: Boolean(it.tilt),
                    size: it.size || MAP_IMG_SIZE,
                    routeVer: 0,
                    destId: it.destId || '',
                    restoredFromDisk: true,
                    ts: it.ts
                  })
                }
              }
              this.state.mapTileCache = restoredTiles
            }
          } catch (_) {}

          // Hydrate cached active route + turn steps for instant dead-zone/garage startup
          this.restoreCachedRoute()
          this.startDisplayKeepAlive()
          this.player = null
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

          buildMapWidgets(this)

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

          if (
            this.currentStyle() !== 'vec' &&
            this.state.mapTileCache.length > 0 &&
            this.state.gpsFix
          ) {
            const initCenter = this.state.gpsFix
            const initHit = this.findCachedMapTile(
              initCenter,
              this.activeTileZoom(),
              this.effectiveTileStyle(),
              0,
              false,
              false
            )
            const curDestId = this.currentDestKey()
            if (
              initHit &&
              initHit.distPx <= 120 &&
              (!initHit.entry.destId || !curDestId || initHit.entry.destId === curDestId)
            ) {
              this.state.hasRealMapImg = true
              this.state.tileCenterFix = { lat: initHit.entry.lat, lng: initHit.entry.lng }
              this.state.tileZoom = initHit.entry.zoom
              this.state.tileHeading = initHit.entry.heading || 0
              this.state.tileImgSize = initHit.entry.size || MAP_IMG_SIZE
              this.state.lastMapUserFix = initHit.entry.userFix
                ? { lat: initHit.entry.userFix.lat, lng: initHit.entry.userFix.lng }
                : { lat: initHit.entry.lat, lng: initHit.entry.lng }
              this.state.mapStatusTag = 'CACHE'
              if (this.state.widgets.mapImg) {
                const initX = Math.max(-120, Math.min(120, initHit.offX || 0))
                const initY = Math.max(-120, Math.min(120, initHit.offY || 0))
                this.setMapImgOffset(initX, initY)
                this.activeMapFilePath = initHit.entry.filePath
                this.setMapImgVisible(true)
                try {
                  this.state.widgets.mapImg.setProperty(prop.SRC, initHit.entry.filePath)
                } catch (_) {}
              }
            }
          }

          if (this.state.gpsFix && this.state.routePoints.length >= 2) {
            this.updateLocalRouteProgress(this.state.gpsFix.lat, this.state.gpsFix.lng, Date.now())
          }

          this.syncLayerVisibility()
          this.initSensors()
          this.startHousekeeping()
          if (this.state.gpsFix && !this.state.syncInFlight) {
            // Compute route session first so the initial map PNG includes the full cyan route
            this.syncNavUpdate(true)
          }
        },

        onDestroy() {
          this.destroyed = true
          this.persistMapTileCache(true)
          this.persistActiveRoute(true)
          this.stopMapLoadAnim()
          this.clearTurnNotification()
          this.clearMapWatchdog()
          this.clearMapRetry()
          if (this.keepAliveTimer) {
            clearInterval(this.keepAliveTimer)
            this.keepAliveTimer = null
          }
          if (this.housekeepingTimer) {
            clearInterval(this.housekeepingTimer)
            this.housekeepingTimer = null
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
          this.stopCompass()
          try {
            if (this.vibrator) this.vibrator.stop()
          } catch (_) {}
          this.vibrator = null
          this.uiCache = {}
          this.state.widgets = {}
          this.state.routePoints = []
          this.state.routeRemDist = []
          this.state.routeSteps = []
          this.state.mapReqMeta = {}
        }
      },
      hudMethods,
      tileMethods,
      navMethods,
      vectorMethods
    )
  )
)
