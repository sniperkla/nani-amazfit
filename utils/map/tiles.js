import { prop } from '@zos/ui'
import { showToast } from '@zos/interaction'
import { haversineDistance } from '../geo'
import {
  SCREEN_W,
  MAP_IMG_SIZE,
  ZOOM_SCALES,
  TILE_ZOOMS,
  RING_RADIUS_PX,
  MAP_WATCHDOG_MS,
  DRAG_MIN_PX,
  PAN_DEBOUNCE_MS,
  ZOOM_DEBOUNCE_MS,
  HALF_TURN_MAP_SHIFT_Y,
  MAP_STYLES,
  STYLE_LABELS,
  MAX_TILE_CACHE_ENTRIES,
  tileMetersPerPx,
  angleDiffDeg,
  round5,
  offsetCoord,
  destKeyFor
} from './constants'

export const tileMethods = {
  currentStyle() {
    return MAP_STYLES[this.state.mapStyleIdx] || 'dark'
  },

  effectiveTileStyle() {
    const s = this.currentStyle()
    return s === 'txt' ? 'dark' : s
  },

  liveMapBaseY() {
    return this.state.halfTurnVisible &&
      !this.state.tilt25d &&
      !this.state.freePan &&
      !this.state.overviewMode
      ? HALF_TURN_MAP_SHIFT_Y
      : 0
  },

  activeTileZoom() {
    if (typeof this.state.customZoom === 'number') {
      return Math.max(3, Math.min(18, this.state.customZoom))
    }
    return TILE_ZOOMS[this.state.zoomIdx] || 16
  },

  currentDestKey() {
    return destKeyFor(this.state.dest)
  },

  persistMapTileCache(force) {
    if (!this.tileCacheDirty || !this.storage) return
    const now = Date.now()
    if (!force) {
      if (this.state.mapFetchInFlight || this.state.syncInFlight) return
      if (now - (this.lastTileCacheSaveTs || 0) < 60000) return
    }
    this.tileCacheDirty = false
    this.lastTileCacheSaveTs = now
    try {
      this.storage.setItem('tg_nav_tile_cache', this.state.mapTileCache)
    } catch (_) {}
  },

  cacheMapTile(entry) {
    if (!entry || !entry.filePath) return
    const list = Array.isArray(this.state.mapTileCache) ? this.state.mapTileCache : []
    const filtered = list.filter((it) => it && it.filePath !== entry.filePath)
    filtered.unshift(entry)
    if (filtered.length > MAX_TILE_CACHE_ENTRIES) filtered.length = MAX_TILE_CACHE_ENTRIES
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
        (this.state.freePan &&
          it.routeVer === 0 &&
          Boolean(curDestId && it.destId && it.destId === curDestId))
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

  // Relaxed search across surrounding cached 2D tiles (only flat 2D tiles from this session or fresh non-tilted tiles)
  findBestOfflineTile(centerFix, preferredStyle) {
    const list = this.state.mapTileCache
    if (!Array.isArray(list) || list.length === 0 || !centerFix) return null
    const curDestId = this.currentDestKey()
    const targetZoom = this.activeTileZoom()
    let best = null
    let bestScore = Infinity
    for (let i = 0; i < list.length; i++) {
      const it = list[i]
      // Never shift a 2.5D perspective tile in 2D offset math or trust unverified cross-session disk slots offline
      if (!it || !it.filePath || it.tilt || it.restoredFromDisk) continue
      const off = this.calcTileScreenOffset(it, centerFix)
      if (!off || off.distPx > 140) continue
      // Only reuse tile if its baked orientation closely matches current view (avoids backwards arrow!)
      const wantHeading = this.state.headingUp ? this.state.headingDeg || 0 : 0
      if (angleDiffDeg(it.heading || 0, wantHeading) > 25) continue
      const stylePenalty = it.style === preferredStyle ? 0 : 35
      const zoomPenalty = Math.abs((it.zoom || 16) - targetZoom) * 28
      const destPenalty = curDestId && it.destId && it.destId !== curDestId ? 90 : 0
      const score = off.distPx + stylePenalty + zoomPenalty + destPenalty
      if (score < bestScore) {
        bestScore = score
        best = { entry: it, offX: off.offX, offY: off.offY, distPx: off.distPx }
      }
    }
    return best
  },

  // Falls back cleanly to a verified nearby 2D tile or real-time Vector Radar (works with cached route OR direct bearing!)
  applyOfflineTileOrVector(centerFix) {
    if (this.destroyed || this.currentStyle() === 'vec') return false
    const fix = centerFix || this.state.snappedFix || this.state.gpsFix
    if (!fix && !this.state.dest) return false

    // Cancel any in-flight raster tile retry loop while offline; 8s syncNavUpdate handles recovery cleanly
    this.state.mapReqSeq += 1
    this.clearMapWatchdog()
    this.clearMapRetry()
    this.state.mapFetchInFlight = false
    this.state.pendingMapReload = false

    // Only keep a static PNG if we are in 2D mode, nearly stationary on a verified session tile, and not moving fast
    const canUseStaticTile =
      Boolean(fix) &&
      !this.state.tilt25d &&
      !this.state.offlineVectorFallback &&
      this.state.speedKmh < 8 &&
      this.state.widgets.mapImg &&
      !this.state.dragActive

    const hit = canUseStaticTile ? this.findBestOfflineTile(fix, this.effectiveTileStyle()) : null
    if (hit && hit.distPx <= 55) {
      this.state.offlineVectorFallback = false
      this.state.hasRealMapImg = true
      this.state.tileCenterFix = { lat: hit.entry.lat, lng: hit.entry.lng }
      this.state.tileZoom = hit.entry.zoom
      this.state.tileHeading = hit.entry.heading || 0
      this.state.tileImgSize = hit.entry.size || MAP_IMG_SIZE
      this.state.lastMapUserFix = hit.entry.userFix
        ? { lat: hit.entry.userFix.lat, lng: hit.entry.userFix.lng }
        : { lat: hit.entry.lat, lng: hit.entry.lng }
      this.state.mapStatusTag = 'OFF-TILE'
      this.syncLayerVisibility()
      const ox = Math.max(-90, Math.min(90, hit.offX))
      const oy = Math.max(-90, Math.min(140, hit.offY + this.liveMapBaseY()))
      this.setMapImgOffset(ox, oy)
      this.activeMapFilePath = hit.entry.filePath
      this.setMapImgVisible(true)
      try {
        this.state.widgets.mapImg.setProperty(prop.SRC, hit.entry.filePath)
      } catch (_) {}
      this.updateBottomSub()
      return true
    }

    // Engage smooth live Vector Radar fallback (works with cached route polyline OR direct bearing when no route cached)
    const wasVec = this.state.offlineVectorFallback
    this.state.offlineVectorFallback = true
    this.state.mapStatusTag = 'OFF-VEC'
    this.syncLayerVisibility()
    this.updateOrientBtn()
    this.updateBottomSub()
    this.drawVectorMap()
    if (!wasVec) {
      showToast({
        content:
          this.state.routePoints.length >= 2 ? 'Offline · Vector route' : 'Offline · Direct radar'
      })
    }
    return true
  },

  clearDragIdleTimer() {
    if (this.dragIdleTimer) {
      clearTimeout(this.dragIdleTimer)
      this.dragIdleTimer = null
    }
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
      if (!this.isVectorLayerActive() && this.state.hasRealMapImg) {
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
      if (this.destroyed || this.isVectorLayerActive()) return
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
    const isVec = this.isVectorLayerActive()
    const wasFreePan = Boolean(this.state.freePan || this.state.overviewMode)
    const baseCenter =
      (wasFreePan && this.state.panCenter) ||
      this.state.tileCenterFix ||
      this.state.snappedFix ||
      this.state.gpsFix
    if (!baseCenter) return

    const z = this.activeTileZoom()
    const mpp = isVec
      ? typeof this.state.customZoom === 'number'
        ? tileMetersPerPx(baseCenter.lat, this.state.customZoom)
        : ZOOM_SCALES[this.state.zoomIdx] / RING_RADIUS_PX
      : tileMetersPerPx(baseCenter.lat, z)
    if (!mpp || mpp <= 0) return

    const hdg = isVec
      ? this.state.headingUp && !this.state.freePan && !this.state.overviewMode
        ? this.state.headingDeg
        : 0
      : this.state.tileHeading || 0

    // When entering freePan from LIVE mode, fold any existing live-shift/half-screen offset into the initial delta
    const effDx = !wasFreePan && !isVec ? dx + (this.state.dragBaseOffX || 0) : dx
    const effDy = !wasFreePan && !isVec ? dy + (this.state.dragBaseOffY || 0) : dy

    // Dragging finger by (+dx, +dy) moves viewport center by (-dx, -dy)
    const activeTileSize = this.state.tileImgSize || MAP_IMG_SIZE
    const pxScale = isVec ? 1 : activeTileSize / SCREEN_W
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
    const newLat = Math.max(-85, Math.min(85, baseCenter.lat + (-worldDyPx * mpp) / 110540))

    this.state.freePan = true
    this.state.overviewMode = false
    this.state.panCenter = { lat: newLat, lng: newLng }
    this.state.panHeading = hdg
    this.state.lastExploreTs = Date.now()
    if (!isVec) {
      this.state.mapStatusTag = 'PAN...'
    }
    this.updateExploreBtn()
    this.updateBottomSub()
    this.updateHalfScreenTurnHud()

    if (isVec) {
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
      if (!this.isVectorLayerActive()) {
        this.state.hasRealMapImg = false
        this.state.mapStatusTag = 'LOAD'
        this.syncLayerVisibility()
      }
      this.updateExploreBtn()
      this.updateBottomSub()
      if (toastText) showToast({ content: 'Waiting GPS...' })
      if (this.isVectorLayerActive()) {
        this.drawVectorMap()
      }
      return
    }

    this.updateExploreBtn()
    this.updateBottomSub()
    if (toastText) showToast({ content: toastText })

    if (this.isVectorLayerActive()) {
      this.drawVectorMap()
    } else {
      this.queueMapTile(true)
    }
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

    if (this.isVectorLayerActive()) {
      this.drawVectorMap()
    } else {
      this.queueMapTile(true)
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
        this.state.consecutiveTileFails = (this.state.consecutiveTileFails || 0) + 1
        this.state.mapStatusTag = this.state.offlineMode ? 'OFFLINE' : 'RETRY'
        if (this.state.offlineMode || this.state.consecutiveTileFails >= 2) {
          this.applyOfflineTileOrVector(this.state.lastMapFetchFix)
        }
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
    if (this.destroyed || this.currentStyle() === 'vec' || this.state.offlineMode) return
    if (this.mapRetryCount >= 3 && this.state.hasRealMapImg) return
    this.clearMapRetry()
    const delays = [2500, 4500, 7000, 12000]
    const idx = Math.min(this.mapRetryCount, delays.length - 1)
    const waitMs = delays[idx]
    this.mapRetryCount = Math.min(this.mapRetryCount + 1, 10)
    this.mapRetryTimer = setTimeout(() => {
      this.mapRetryTimer = null
      if (this.destroyed || this.currentStyle() === 'vec' || this.state.offlineMode) return
      if (!this.state.mapFetchInFlight) {
        this.sendMapTileRequest()
      }
    }, waitMs)
  },

  flushPendingMapReload() {
    if (this.destroyed || this.state.offlineMode) return
    if (this.state.pendingMapReload && this.currentStyle() !== 'vec') {
      this.state.pendingMapReload = false
      this.sendMapTileRequest()
    }
  },

  sendMapTileRequest() {
    if (this.destroyed) return
    if (this.currentStyle() === 'vec') return
    // While offline, stay on verified cached tile / smooth Vector Radar without spamming BLE tile downloads;
    // syncNavUpdate() probes every 8s and calls exitOfflineMode() + queueMapTile(true) as soon as signal returns.
    if (this.state.offlineMode) {
      this.applyOfflineTileOrVector(this.state.snappedFix || this.state.gpsFix)
      return
    }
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

    const rawNavHeading = this.getNavHeading(lookBrg)
    const navHeading = (Math.round(rawNavHeading / 5) * 5) % 360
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
      // Bump reqSeq + cancel timers so any delayed preempted BLE tile cannot hijack this cached view
      this.state.mapReqSeq += 1
      this.clearMapWatchdog()
      this.clearMapRetry()
      this.state.mapFetchInFlight = false
      this.state.offlineVectorFallback = false
      this.state.hasRealMapImg = true
      this.state.tileCenterFix = { lat: cachedHit.entry.lat, lng: cachedHit.entry.lng }
      this.state.tileZoom = cachedHit.entry.zoom
      this.state.tileHeading = cachedHit.entry.heading || 0
      this.state.tileImgSize = cachedHit.entry.size || MAP_IMG_SIZE
      this.state.lastMapFetchFix = { lat: cachedHit.entry.lat, lng: cachedHit.entry.lng }
      this.state.lastMapUserFix = cachedHit.entry.userFix
        ? { lat: cachedHit.entry.userFix.lat, lng: cachedHit.entry.userFix.lng }
        : { lat: cachedHit.entry.lat, lng: cachedHit.entry.lng }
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
        const hitY = this.state.freePan
          ? Math.max(-220, Math.min(220, cachedHit.offY + this.liveMapBaseY()))
          : this.liveMapBaseY()
        this.setMapImgOffset(hitX, hitY)
        this.activeMapFilePath = cachedHit.entry.filePath
        this.setMapImgVisible(true)
        try {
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
    if (
      previewHit &&
      previewHit.distPx <= 220 &&
      this.state.freePan &&
      this.state.widgets.mapImg &&
      !this.state.dragActive
    ) {
      const preX = Math.max(-220, Math.min(220, previewHit.offX))
      const preY = Math.max(-220, Math.min(220, previewHit.offY))
      this.state.tileCenterFix = { lat: previewHit.entry.lat, lng: previewHit.entry.lng }
      this.state.tileZoom = previewHit.entry.zoom
      this.state.tileHeading = previewHit.entry.heading || 0
      this.state.tileImgSize = previewHit.entry.size || MAP_IMG_SIZE
      this.setMapImgOffset(preX, preY)
      this.activeMapFilePath = previewHit.entry.filePath
      this.setMapImgVisible(true)
      try {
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
        this.state.mapStatusTag = this.state.overviewMode
          ? 'ALL'
          : this.state.freePan
            ? 'PAN'
            : 'LIVE'
        this.updateBottomSub()
        return
      }
    }

    this.state.mapReqSeq += 1
    const reqSeq = this.state.mapReqSeq

    this.state.mapFetchInFlight = true
    this.state.pendingMapReload = false
    this.state.mapStatusTag = this.state.offlineMode ? 'OFFLINE' : 'DL...'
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
      userFix: liveFix ? { lat: liveFix.lat, lng: liveFix.lng } : null,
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
      lat: round5(centerFix.lat),
      lng: round5(centerFix.lng),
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
      reqParams.user_lat = round5(liveFix.lat)
      reqParams.user_lng = round5(liveFix.lng)
      reqParams.user_heading = navHeading
    }
    if (destObj) {
      reqParams.dest_lat = round5(destObj.lat)
      reqParams.dest_lng = round5(destObj.lng)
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
          this.state.consecutiveTileFails = (this.state.consecutiveTileFails || 0) + 1
          if ((res && res.offline) || this.state.consecutiveTileFails >= 2) {
            this.enterOfflineMode()
            this.applyOfflineTileOrVector(centerFix)
            return
          } else {
            this.state.mapStatusTag = errMsg.slice(0, 12)
            this.updateBottomSub()
          }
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
        this.state.consecutiveTileFails = (this.state.consecutiveTileFails || 0) + 1
        if (this.state.offlineMode || this.state.consecutiveTileFails >= 2 || !this.state.hasRealMapImg) {
          this.enterOfflineMode()
          this.applyOfflineTileOrVector(centerFix)
          return
        } else {
          this.state.mapStatusTag = 'TIMEOUT'
          this.updateBottomSub()
        }
        if (this.state.pendingMapReload) {
          this.flushPendingMapReload()
        } else {
          this.scheduleMapRetry()
        }
      })
  },

  onReceivedFile(file) {
    if (!file || typeof file.on !== 'function') return
    file.on('progress', (prog) => {
      if (this.destroyed) return
      try {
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
      } catch (_) {}
    })

    file.on('change', (ev) => {
      if (this.destroyed) return
      try {
        this._handleReceivedFileChange(file, ev)
      } catch (_) {}
    })
  },

  _handleReceivedFileChange(file, ev) {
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
          const tileLat = meta
            ? meta.lat
            : this.state.lastMapFetchFix && this.state.lastMapFetchFix.lat
          const tileLng = meta
            ? meta.lng
            : this.state.lastMapFetchFix && this.state.lastMapFetchFix.lng
          const rxZoom = (meta && meta.zoom) || parseInt(params.zoom, 10) || this.activeTileZoom()
          const rxHeading = meta ? meta.heading : this.state.lastMapFetchHeading || 0
          const rxStyle =
            (meta && meta.style) || this.state.lastMapFetchStyle || this.effectiveTileStyle()
          const rxTilt = meta ? Boolean(meta.tilt) : Boolean(this.state.lastMapFetchTilt)
          const rxSize = (meta && meta.size) || this.state.lastMapImgSize || MAP_IMG_SIZE
          const rxRouteVer = meta ? meta.routeVer : this.state.routeVer

          // Always cache every completed tile so panning & tunnel recovery stay instant
          if (typeof tileLat === 'number' && typeof tileLng === 'number') {
            this.cacheMapTile({
              filePath: file.filePath,
              lat: tileLat,
              lng: tileLng,
              userFix: meta && meta.userFix ? meta.userFix : null,
              zoom: rxZoom,
              style: rxStyle,
              heading: rxHeading,
              tilt: rxTilt,
              size: rxSize,
              routeVer: rxRouteVer,
              destId: this.currentDestKey(),
              restoredFromDisk: false,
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
          this.state.consecutiveTileFails = 0
          this.state.mapFetchInFlight = false

          // Never swap image or reset offset while user's finger is actively dragging
          if (this.state.dragActive) {
            this.state.pendingMapReload = true
            return
          }

          if (this.currentStyle() !== 'vec') {
            const firstLoad = !this.state.hasRealMapImg
            this.state.offlineVectorFallback = false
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
            this.updateOrientBtn()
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
              this.setMapImgVisible(true)
              try {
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
  },

  shouldAutoRefreshMap(now, lat, lng, firstFix) {
    if (this.currentStyle() === 'vec' || this.state.offlineMode) return false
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

  updateLiveMapShift(now) {
    if (
      this.isVectorLayerActive() ||
      !this.state.hasRealMapImg ||
      this.state.freePan ||
      this.state.overviewMode ||
      this.state.dragActive
    ) {
      return
    }
    // While offline in 2.5D mode or moving, never freeze on a static PNG — switch smoothly to live Vector Radar
    if (this.state.offlineMode && (this.state.tilt25d || this.state.speedKmh >= 8)) {
      this.applyOfflineTileOrVector(this.state.snappedFix || this.state.gpsFix)
      return
    }
    if (this.state.tilt25d) return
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

    // If rider moves past the verified tile center while offline, engage live Vector Radar immediately
    if (this.state.offlineMode && off.distPx > 65) {
      this.applyOfflineTileOrVector(this.state.snappedFix)
      return
    }

    const baseY = this.liveMapBaseY()
    const sx = Math.max(-85, Math.min(85, off.offX))
    const sy = Math.max(-85, Math.min(baseY ? 160 : 85, off.offY + baseY))
    if (Math.abs(sx - this.state.mapImgOffX) >= 3 || Math.abs(sy - this.state.mapImgOffY) >= 3) {
      this.setMapImgOffset(sx, sy)
    }
  },

  cycleMapStyle() {
    this.state.mapStyleIdx = (this.state.mapStyleIdx + 1) % MAP_STYLES.length
    const style = this.currentStyle()
    if (!this.state.offlineMode || style === 'vec') {
      this.state.offlineVectorFallback = false
    }
    if (this.state.widgets.styleBtn) {
      this.state.widgets.styleBtn.setProperty(prop.TEXT, STYLE_LABELS[style])
    }
    this.syncLayerVisibility()
    this.updateOrientBtn()
    this.updateHalfScreenTurnHud()
    this.updateBottomSub()

    if (style === 'vec') {
      this.state.mapReqSeq += 1
      this.clearMapWatchdog()
      this.clearMapRetry()
      this.state.mapFetchInFlight = false
      this.state.pendingMapReload = false
      showToast({ content: 'Vector map' })
    } else if (style === 'txt') {
      showToast({ content: 'Half-screen text mode' })
      if (this.state.offlineMode) {
        this.applyOfflineTileOrVector(this.state.snappedFix || this.state.gpsFix)
      } else {
        this.queueMapTile(false)
      }
    } else if (this.state.offlineMode) {
      showToast({ content: 'Offline · Using vector map' })
      this.applyOfflineTileOrVector(this.state.snappedFix || this.state.gpsFix)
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
    const isVec = this.isVectorLayerActive()
    if (typeof this.state.customZoom === 'number') {
      const nextZ = Math.max(3, Math.min(18, this.state.customZoom - delta))
      if (nextZ !== this.state.customZoom) {
        this.state.customZoom = nextZ
        this.updateBottomSub()
        if (isVec) {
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
      if (isVec) {
        this.drawVectorMap()
      } else {
        this.scheduleZoomTileFetch()
      }
      showToast({ content: `Zoom Z${TILE_ZOOMS[next]}` })
    }
  },

  toggleOrientation() {
    if (this.isVectorLayerActive()) {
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
  }
}
