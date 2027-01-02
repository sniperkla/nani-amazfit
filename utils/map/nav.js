import { prop } from '@zos/ui'
import { showToast } from '@zos/interaction'
import { Geolocation, Compass, Vibrator } from '@zos/sensor'
import { create as createMedia, id as mediaId } from '@zos/media'
import {
  setPageBrightTime,
  pauseDropWristScreenOff,
  pausePalmScreenOff,
  setWakeUpRelaunch
} from '@zos/display'
import {
  haversineDistance,
  bearingDegrees,
  smoothAngleDeg,
  buildRouteCumDist,
  snapToPolyline,
  formatDistance,
  formatEta,
  maneuverArrow,
  maneuverActionText,
  maneuverLabel
} from '../geo'
import {
  VOICE_MODES,
  VOICE_LABELS,
  MAX_CACHED_ROUTE_AGE_MS,
  THEME,
  isValidCoord,
  angleDiffDeg,
  round5,
  destKeyFor,
  isActionableTurn,
  pickOfflineNextStep,
  offlineBundledClip
} from './constants'

export const navMethods = {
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

  // Lightweight 5s housekeeping: decays frozen speed at red lights, keeps arrival clock fresh,
  // and probes server recovery while offline even when stationary/indoors without fresh GPS ticks.
  startHousekeeping() {
    if (this.housekeepingTimer) clearInterval(this.housekeepingTimer)
    this.lastClockRefreshTs = Date.now()
    this.housekeepingTimer = setInterval(() => {
      if (this.destroyed) return
      const now = Date.now()
      if (this.state.speedKmh > 0 && this.state.prevGpsTs > 0 && now - this.state.prevGpsTs >= 6000) {
        this.state.speedKmh = 0
        this.updateSpeedBadge()
      }
      if (now - (this.lastClockRefreshTs || 0) >= 30000) {
        this.lastClockRefreshTs = now
        if (!this.state.dragActive) {
          this.updateBottomSub()
          if (this.state.halfTurnVisible) {
            this.updateHalfScreenTurnHud()
          }
        }
      }
      if (
        this.state.offlineMode &&
        !this.state.syncInFlight &&
        this.state.gpsFix &&
        this.state.dest &&
        now - (this.state.lastNavSyncTs || 0) >= 10000
      ) {
        this.syncNavUpdate(Boolean(!this.state.sessionId), false)
      }
    }, 5000)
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
      rawPath && String(rawPath).startsWith('data://') ? rawPath : `data://${fileName || rawPath}`
    try {
      try {
        player.stop()
      } catch (_) {}
      player.setSource(player.source.FILE, { file: audioPath })
      player.prepare()
    } catch (_) {}
  },

  // On-demand TTS (only invoked when user explicitly requests it so it never clogs map BLE transfers)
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

  cycleVoiceLang() {
    const idx = VOICE_MODES.indexOf(this.state.voiceLang)
    const next = VOICE_MODES[(idx + 1) % VOICE_MODES.length]
    this.state.voiceLang = next
    this.state.lastVoiceCueKey = ''

    try {
      if (this.storage) this.storage.setItem('tg_nav_voice_lang', next)
      const app = getApp()
      if (app && app.globalData) app.globalData.voiceLang = next
    } catch (_) {}

    if (this.state.widgets.voiceRing) {
      this.state.widgets.voiceRing.setProperty(
        prop.COLOR,
        next === 'off' ? THEME.border : THEME.emerald
      )
    }
    if (this.state.widgets.voiceBtn) {
      this.state.widgets.voiceBtn.setProperty(prop.MORE, {
        normal_color: THEME.surface,
        color: next === 'off' ? THEME.textMuted : THEME.emeraldBright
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

  // Restore last active route from LocalStorage so tunnels/garages have instant turn-by-turn
  restoreCachedRoute() {
    if (!this.storage || !this.state.dest) return false
    try {
      const saved = this.storage.getItem('tg_nav_cached_route')
      if (!saved || !Array.isArray(saved.points) || saved.points.length < 2) return false
      if (typeof saved.ts !== 'number' || Date.now() - saved.ts > MAX_CACHED_ROUTE_AGE_MS) {
        return false
      }
      // Allow reusing cached moto <-> driving routes offline (same road network); only block foot <-> vehicle mismatch
      if (saved.mode && saved.mode !== this.state.travelMode) {
        const savedFoot = saved.mode === 'foot'
        const curFoot = this.state.travelMode === 'foot'
        if (savedFoot !== curFoot) return false
      }

      const curKey = destKeyFor(this.state.dest)
      const sameKey = Boolean(curKey && saved.destKey && saved.destKey === curKey)
      const sameCoords =
        typeof saved.destLat === 'number' &&
        typeof saved.destLng === 'number' &&
        haversineDistance(saved.destLat, saved.destLng, this.state.dest.lat, this.state.dest.lng) <=
          120
      if (!sameKey && !sameCoords) return false

      this.state.routePoints = saved.points
      this.state.routeRemDist = buildRouteCumDist(saved.points)
      this.state.routeSteps = Array.isArray(saved.steps) ? saved.steps : []
      this.state.routeTotalDistM =
        typeof saved.totalDistM === 'number' && saved.totalDistM > 0
          ? saved.totalDistM
          : this.state.routeRemDist[0] || 0
      this.state.routeTotalDurS =
        typeof saved.totalDurS === 'number' && saved.totalDurS > 0 ? saved.totalDurS : 0
      this.state.routeRemScale =
        typeof saved.remScale === 'number' && saved.remScale >= 0.9 && saved.remScale <= 1.15
          ? saved.remScale
          : 1
      this.state.provider = saved.provider || 'cached'
      this.state.lastSyncRemDistM = this.state.routeTotalDistM || null
      this.state.lastSyncEtaS = this.state.routeTotalDurS || null
      this.state.routeVer = Math.max(1, this.state.routeVer)
      return true
    } catch (_) {
      return false
    }
  },

  persistActiveRoute(force) {
    if (!this.storage || !this.state.dest) return
    if (!Array.isArray(this.state.routePoints) || this.state.routePoints.length < 2) return
    if (!force && !this.routeCacheDirty) return
    const now = Date.now()
    // routeCacheDirty is only flagged on route init/reroute — persist immediately so reroutes right after launch are never lost!
    this.routeCacheDirty = false
    this.lastRouteCacheSaveTs = now
    try {
      this.storage.setItem('tg_nav_cached_route', {
        destKey: destKeyFor(this.state.dest),
        destLat: round5(this.state.dest.lat),
        destLng: round5(this.state.dest.lng),
        mode: this.state.travelMode,
        provider: this.state.provider || '',
        points: this.state.routePoints,
        steps: Array.isArray(this.state.routeSteps) ? this.state.routeSteps.slice(0, 40) : [],
        totalDistM: this.state.routeTotalDistM || 0,
        totalDurS: this.state.routeTotalDurS || 0,
        remScale: this.state.routeRemScale || 1,
        ts: now
      })
    } catch (_) {}
  },

  enterOfflineMode() {
    if (this.destroyed) return
    const wasOffline = this.state.offlineMode
    this.state.offlineMode = true
    if (!wasOffline) {
      // Remember 2.5D preference so we can restore it cleanly once back online
      if (this.state.tilt25d) {
        this.savedTiltBeforeOffline = true
      }
      this.updateBottomSub()
      if (this.state.gpsFix) {
        this.updateLocalRouteProgress(this.state.gpsFix.lat, this.state.gpsFix.lng, Date.now())
      }
      if (this.currentStyle() !== 'vec') {
        this.applyOfflineTileOrVector(this.state.snappedFix || this.state.gpsFix)
      } else {
        showToast({
          content:
            this.state.routePoints.length >= 2 ? 'Offline · Cached route' : 'Offline · Direct radar'
        })
      }
    }
  },

  exitOfflineMode() {
    if (!this.state.offlineMode && !this.state.offlineVectorFallback) return
    const wasOffline = this.state.offlineMode
    const wasVecFallback = this.state.offlineVectorFallback
    this.state.offlineMode = false
    this.state.offlineVectorFallback = false
    this.state.consecutiveSyncFails = 0
    this.state.consecutiveTileFails = 0
    if (this.savedTiltBeforeOffline) {
      this.state.tilt25d = true
      this.savedTiltBeforeOffline = false
    }
    if (wasVecFallback) {
      this.syncLayerVisibility()
      this.updateOrientBtn()
    }
    this.updateBottomSub()
    if (wasOffline) {
      showToast({ content: 'Back online' })
    }
  },

  // Autonomous local turn-by-turn engine when cellular drops (uses cached polyline + CompactSteps + 0ms voice clips)
  updateOfflineTurnGuidance(lat, lng, liveRemM, liveEtaS) {
    if (this.destroyed || this.state.arrivedNotified || !this.state.dest) return

    const directDestM = haversineDistance(lat, lng, this.state.dest.lat, this.state.dest.lng)
    if (liveRemM <= 35 || directDestM <= 35) {
      this.setWrongWayAlert(false)
      this.state.nextStepDistM = 0
      this.state.lastSyncStepDistM = 0
      this.state.nextStepAction = 'Arrived'
      this.state.nextStepRoad = this.state.dest.name || ''
      this.state.nextStepActionable = false
      this.state.arrivedNotified = true
      this.pushTurnNotification('★ Arrived', this.state.dest.name || 'Destination reached', 3)
      this.pulseVibrate()
      showToast({ content: `Arrived: ${this.state.dest.name}` })
      if (this.state.voiceLang !== 'off') {
        const prefix = this.state.voiceLang === 'en' ? 'en' : 'th'
        this.playBundledVoice(`${prefix}_arrived.mp3`)
      }
      this.setTopHud('★', 'Arrived!', this.state.dest.name || 'Destination')
      this.setBottomMain('0 m · Arrived')
      this.updateHalfScreenTurnHud()
      return
    }

    const ns = pickOfflineNextStep(this.state.routeSteps, liveRemM)
    if (ns) {
      this.state.nextStepDistM = ns.distance_m
      this.state.lastSyncStepDistM = ns.distance_m
      const arrow = maneuverArrow(ns.type, ns.mod)
      const actionText = maneuverActionText(ns.type, ns.mod)
      const label = maneuverLabel(ns.type, ns.mod, ns.name)
      const stepKey = `${ns.step_idx}_${ns.type}_${ns.mod}_${ns.name}`
      const isTurnAction = isActionableTurn(ns.type, ns.mod)

      if (stepKey !== this.state.nextStepKey) {
        this.state.halfDismissedStepKey = ''
      }
      this.state.nextStepKey = stepKey
      this.state.nextStepAction = actionText
      this.state.nextStepRoad = ns.name || this.state.dest.name || ''
      this.state.nextStepActionable = isTurnAction
      this.setTopHud(arrow, formatDistance(ns.distance_m), label)

      const roadName = ns.name || this.state.dest.name || 'Next road'
      const etaTail = this.formatNotifFooter(liveRemM, liveEtaS)
      if (isTurnAction && ns.distance_m <= 220 && ns.distance_m > 70) {
        if (stepKey !== this.state.lastTurn200Key) {
          this.state.lastTurn200Key = stepKey
          this.pushTurnNotification(
            `${arrow} ${actionText} in ${formatDistance(ns.distance_m)}`,
            `${roadName}${etaTail}`,
            5
          )
          this.pulseVibrate()
        }
      } else if (ns.distance_m <= 60) {
        if (stepKey !== this.state.lastTurnAlertKey) {
          this.state.lastTurnAlertKey = stepKey
          this.pushTurnNotification(
            `${arrow} ${actionText.toUpperCase()} NOW (${formatDistance(ns.distance_m)})`,
            roadName,
            3
          )
          this.pulseVibrate()
        }
      }

      const cue = offlineBundledClip(this.state.voiceLang, ns.type, ns.mod, ns.distance_m, stepKey)
      if (cue && cue.key && cue.key !== this.state.lastVoiceCueKey) {
        this.state.lastVoiceCueKey = cue.key
        this.playBundledVoice(cue.clip)
      }
    } else {
      this.state.nextStepDistM = liveRemM
      this.state.lastSyncStepDistM = liveRemM
      this.state.nextStepAction = 'Continue'
      this.state.nextStepRoad = this.state.dest.name || ''
      this.state.nextStepActionable = false
      const brg = Math.round(bearingDegrees(lat, lng, this.state.dest.lat, this.state.dest.lng))
      this.setTopHud('↑', formatDistance(liveRemM), `${this.state.dest.name || 'Dest'} (${brg}°)`)
    }
    this.updateHalfScreenTurnHud()
  },

  updateLocalRouteProgress(lat, lng, now) {
    if (this.state.arrivedNotified || !this.state.dest) return

    // Direct offline guidance fallback when no cached polyline exists yet (never stuck on "Routing..." / "-- km")
    if (this.state.routePoints.length < 2) {
      if (!this.state.offlineMode) return
      const directM = Math.max(
        0,
        haversineDistance(lat, lng, this.state.dest.lat, this.state.dest.lng)
      )
      const fallbackMps =
        this.state.speedKmh >= 6
          ? this.state.speedKmh / 3.6
          : this.state.travelMode === 'foot'
            ? 1.4
            : 9.5
      const directEtaS = Math.round(directM / fallbackMps)
      this.state.lastLiveRemDistM = directM
      this.state.lastLiveEtaS = directEtaS
      const nextBottomTxt = `${formatDistance(directM)} · ${formatEta(directEtaS)}`
      if (nextBottomTxt !== this.state.lastBottomMainText) {
        this.setBottomMain(nextBottomTxt)
      }
      this.updateOfflineTurnGuidance(lat, lng, directM, directEtaS)
      this.updateBottomSub()
      return
    }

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

    const scale = this.state.routeRemScale || 1
    const liveRemM = Math.max(0, snap.remainingDistM * scale)

    // Estimate ETA smoothly from last server sync, cached route average speed, or live speed
    let liveEtaS = null
    if (
      typeof this.state.lastSyncEtaS === 'number' &&
      typeof this.state.lastSyncRemDistM === 'number' &&
      this.state.lastSyncRemDistM > 0
    ) {
      liveEtaS = Math.max(
        0,
        Math.round(
          this.state.lastSyncEtaS * Math.min(1.25, liveRemM / Math.max(1, this.state.lastSyncRemDistM))
        )
      )
    } else if (this.state.routeTotalDurS > 0 && this.state.routeTotalDistM > 0) {
      liveEtaS = Math.max(
        0,
        Math.round(this.state.routeTotalDurS * (liveRemM / Math.max(1, this.state.routeTotalDistM)))
      )
    } else if (liveRemM > 0) {
      const fallbackMps =
        this.state.speedKmh >= 6
          ? this.state.speedKmh / 3.6
          : this.state.travelMode === 'foot'
            ? 1.4
            : 9.5
      liveEtaS = Math.round(liveRemM / fallbackMps)
    }

    const runOfflineEngine =
      this.state.offlineMode || (!this.state.sessionId && this.state.routeSteps.length > 0)

    this.state.lastLiveRemDistM = liveRemM
    this.state.lastLiveEtaS = liveEtaS

    if (runOfflineEngine) {
      // Even if rider detours off the cached polyline (>85m) while offline, keep distance, ETA, and arrival live!
      const effRemM =
        snap.offRouteM < 85
          ? liveRemM
          : Math.max(0, haversineDistance(lat, lng, this.state.dest.lat, this.state.dest.lng))
      const effEtaS =
        snap.offRouteM < 85
          ? liveEtaS
          : Math.round(
              effRemM /
                (this.state.speedKmh >= 6
                  ? this.state.speedKmh / 3.6
                  : this.state.travelMode === 'foot'
                    ? 1.4
                    : 9.5)
            )
      this.state.lastLiveRemDistM = effRemM
      this.state.lastLiveEtaS = effEtaS
      const nextBottomTxt = `${formatDistance(effRemM)} · ${formatEta(effEtaS)}`
      if (nextBottomTxt !== this.state.lastBottomMainText) {
        this.setBottomMain(nextBottomTxt)
      }
      if (snap.offRouteM < 85) {
        this.updateOfflineTurnGuidance(lat, lng, effRemM, effEtaS)
      } else {
        // Detoured off cached route while offline: show direct bearing + still check arrival
        if (effRemM <= 35) {
          this.updateOfflineTurnGuidance(lat, lng, effRemM, effEtaS)
        } else {
          const brg = Math.round(bearingDegrees(lat, lng, this.state.dest.lat, this.state.dest.lng))
          this.state.nextStepDistM = effRemM
          this.state.nextStepActionable = false
          this.setTopHud('↑', formatDistance(effRemM), `Direct · ${brg}°`)
          this.updateHalfScreenTurnHud()
        }
      }
      this.updateBottomSub()
      return
    }

    if (
      typeof this.state.lastSyncRemDistM === 'number' &&
      this.state.lastSyncRemDistM > 0 &&
      snap.offRouteM < 45
    ) {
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
          if (this.uiCache) this.uiCache.topDist = nextDistTxt
          this.state.widgets.turnDist.setProperty(prop.TEXT, nextDistTxt)
        }
      }

      const nextBottomTxt = `${formatDistance(liveRemM)} · ${formatEta(liveEtaS)}`
      if (nextBottomTxt !== this.state.lastBottomMainText) {
        this.setBottomMain(nextBottomTxt)
      }
      this.updateHalfScreenTurnHud()
      this.updateBottomSub()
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

  initSensors() {
    try {
      this.vibrator = new Vibrator()
    } catch (_) {}

    try {
      this.geo = new Geolocation()
      this.geoCallback = () => {
        if (this.destroyed || !this.geo) return
        try {
          if (this.geo.getStatus() === 'A') {
            const lat = this.geo.getLatitude()
            const lng = this.geo.getLongitude()
            if (isValidCoord(lat, lng)) {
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
              // Preserve restored cached route if the live GPS fix still lies along it (e.g. restarting mid-ride in a tunnel)
              let keepCached = false
              if (this.state.routePoints.length >= 2) {
                const testSnap = snapToPolyline(
                  lat,
                  lng,
                  this.state.routePoints,
                  0,
                  this.state.routeRemDist
                )
                if (testSnap && testSnap.offRouteM <= 120) {
                  keepCached = true
                  this.state.traveledIdx = testSnap.segmentIndex
                }
              }
              if (!keepCached) {
                this.state.routePoints = []
                this.state.routeRemDist = []
                this.state.routeSteps = []
                this.state.traveledIdx = 0
                this.state.snappedFix = { lat, lng }
              }
            } else if (this.state.routePoints.length < 2) {
              this.state.snappedFix = { lat, lng }
            }

            // 0ms local route projection, live turn distance & smooth map glide
            this.updateLocalRouteProgress(lat, lng, now)
            this.updateLiveMapShift(now)

            if (firstLiveFix || now - (this.lastSavedFixTs || 0) > 60000) {
              this.lastSavedFixTs = now
              try {
                if (this.storage) this.storage.setItem('tg_nav_last_fix', this.state.gpsFix)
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
            const navInterval = this.state.offlineMode
              ? 8000
              : isStationary
                ? 6500
                : this.state.nextStepDistM <= 350 || this.state.offRouteM >= 25
                  ? 1200
                  : 2500
            const urgentSync =
              !this.state.offlineMode &&
              ((this.state.offRouteM >= 40 && now - this.state.lastNavSyncTs >= 1000) ||
                (this.state.nextStepDistM <= 12 && now - this.state.lastNavSyncTs >= 800))
            const needsRouteInit = Boolean(
              jumpedFromCache || (firstLiveFix && !this.state.sessionId)
            )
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
                  const holdMs =
                    targetIdx === 0 && this.state.nextStepDistM <= 250 ? 1000 : 4000
                  if (now - this.state.autoZoomTargetSince >= holdMs) {
                    this.state.zoomIdx = targetIdx
                    this.state.autoZoomTargetIdx = -1
                    this.updateBottomSub()
                    if (!this.isVectorLayerActive()) {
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
        } catch (_) {}
      }
      this.geo.start()
      this.geo.onChange(this.geoCallback)
      if (this.geo.getStatus() === 'A') this.geoCallback()
    } catch (_) {}

    if (this.isVectorLayerActive()) {
      this.startCompass()
    }
  },

  startCompass() {
    if (this.destroyed || this.compass) return
    try {
      this.compass = new Compass()
      this.compassCallback = () => {
        if (
          this.destroyed ||
          !this.compass ||
          this.state.speedKmh >= 3 ||
          !this.isVectorLayerActive()
        ) {
          return
        }
        try {
          const now = Date.now()
          if (now - (this.lastCompassTs || 0) < 500) return
          this.lastCompassTs = now
          if (this.compass.getStatus()) {
            const angle = this.compass.getDirectionAngle()
            if (typeof angle === 'number' && isFinite(angle)) {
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
        } catch (_) {}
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

    const navParams = {
      session_id: this.state.sessionId || undefined,
      dest_id: this.state.dest.id,
      to_lat: round5(this.state.dest.lat),
      to_lng: round5(this.state.dest.lng),
      to_name: this.state.dest.name,
      lat: round5(this.state.gpsFix.lat),
      lng: round5(this.state.gpsFix.lng),
      mode: this.state.travelMode,
      lang: this.state.voiceLang === 'en' ? 'en' : 'th',
      force_reroute: Boolean(forceReroute),
      speed_kmh: Math.round(this.state.speedKmh || 0)
    }
    if (
      typeof this.state.gpsMoveBearing === 'number' &&
      (this.state.speedKmh >= 4 || now - this.state.lastGpsMoveTs <= 15000)
    ) {
      navParams.heading = Math.round(((this.state.gpsMoveBearing % 360) + 360) % 360) % 360
    }

    this.request(
      {
        method: 'NAV_UPDATE',
        params: navParams
      },
      { timeout: 8000 }
    )
      .then((res) => {
        if (this.destroyed || reqSeq < this.navSyncSeq) return
        this.state.syncInFlight = false

        // Phone-side offline route seed (watch had no route yet while cellular is down)
        if (res && res.ok && res.offline) {
          this.state.consecutiveSyncFails += 1
          if (
            Array.isArray(res.points) &&
            res.points.length >= 2 &&
            this.state.routePoints.length < 2
          ) {
            this.state.routePoints = res.points
            this.state.routeRemDist = buildRouteCumDist(res.points)
            if (Array.isArray(res.steps)) this.state.routeSteps = res.steps
            this.state.routeTotalDistM =
              typeof res.remaining_distance_m === 'number' && res.remaining_distance_m > 0
                ? res.remaining_distance_m
                : this.state.routeRemDist[0] || 0
            this.state.routeTotalDurS =
              typeof res.remaining_duration_s === 'number' ? res.remaining_duration_s : 0
            this.state.provider = res.provider || 'offline'
            this.state.routeVer += 1
            this.routeCacheDirty = true
            this.persistActiveRoute(false)
          }
          this.enterOfflineMode()
          this.applyOfflineTileOrVector(this.state.snappedFix || this.state.gpsFix)
          this.pendingBypassMapCache = false
          return
        }

        if (!res || !res.ok) {
          this.state.consecutiveSyncFails = (this.state.consecutiveSyncFails || 0) + 1
          const bypass = Boolean(this.pendingBypassMapCache)
          this.pendingBypassMapCache = false
          // Cold start offline (no sessionId yet) -> activate offline map IMMEDIATELY on first failure;
          // mid-ride -> require 2 consecutive failures (or explicit offline + tile fail) to avoid tower-handoff flapping.
          const coldOffline = !this.state.sessionId && Boolean(res && res.offline)
          if (coldOffline || this.state.consecutiveSyncFails >= 2) {
            this.enterOfflineMode()
            return
          }
          if ((!this.state.hasRealMapImg || bypass) && this.currentStyle() !== 'vec') {
            this.queueMapTile(true, bypass)
          }
          return
        }

        // Healthy online sync from server!
        const recoveredFromOffline = this.state.offlineMode
        this.state.lastOnlineSyncTs = Date.now()
        this.state.consecutiveSyncFails = 0
        this.exitOfflineMode()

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

        if (
          Array.isArray(res.points) &&
          res.points.length >= 2 &&
          Array.isArray(res.points[0]) &&
          isValidCoord(res.points[0][0], res.points[0][1])
        ) {
          this.state.routePoints = res.points
          this.state.routeRemDist = buildRouteCumDist(res.points)
          if (Array.isArray(res.steps)) {
            this.state.routeSteps = res.steps
          }
          if (typeof res.remaining_distance_m === 'number' && res.remaining_distance_m > 0) {
            this.state.routeTotalDistM = res.remaining_distance_m
            const polyTotal = this.state.routeRemDist[0] || 0
            if (polyTotal > 50) {
              const ratio = res.remaining_distance_m / polyTotal
              this.state.routeRemScale = Math.max(0.95, Math.min(1.15, ratio))
            } else {
              this.state.routeRemScale = 1
            }
          }
          if (typeof res.remaining_duration_s === 'number' && res.remaining_duration_s > 0) {
            this.state.routeTotalDurS = res.remaining_duration_s
          }
          if (!hadSession || res.rerouted) {
            this.state.routeVer += 1
          }
          this.routeCacheDirty = true
          this.persistActiveRoute(false)
          if (res.rerouted) {
            this.state.lastRerouteTs = Date.now()
            this.state.wrongWayStreak = 0
            this.state.wrongWaySince = 0
            this.state.offRouteStreak = 0
            this.state.offRouteSince = 0
            if (hadSession && !forceReroute) {
              const reason = res.route_reason || ''
              const toastMsg =
                reason === 'alt_switch'
                  ? 'Alternate route active'
                  : reason === 'traffic_avoid'
                    ? 'Faster route · Less traffic'
                    : reason === 'forward_reroute'
                      ? 'Rerouted · Continuing ahead'
                      : 'Rerouting...'
              showToast({ content: toastMsg })
            } else if (!hadSession && res.route_reason === 'traffic_avoid') {
              showToast({ content: 'Faster route · Avoiding traffic' })
            } else if (!hadSession && res.route_reason === 'faster_alt') {
              showToast({ content: 'Best route · Faster ETA' })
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
        this.state.lastLiveRemDistM = this.state.lastSyncRemDistM
        this.state.lastLiveEtaS = this.state.lastSyncEtaS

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
            this.state.nextStepDistM = typeof ns.distance_m === 'number' ? ns.distance_m : 9999
            this.state.lastSyncStepDistM =
              typeof ns.distance_m === 'number' ? ns.distance_m : this.state.lastSyncRemDistM
            const arrow = maneuverArrow(ns.type, ns.mod)
            const actionText = maneuverActionText(ns.type, ns.mod)
            const label = maneuverLabel(ns.type, ns.mod, ns.name)
            const stepKey =
              typeof ns.step_idx === 'number'
                ? `${ns.step_idx}_${ns.type}_${ns.mod}_${ns.name}`
                : `${ns.type}_${ns.mod}_${ns.name}`
            const isTurnAction = isActionableTurn(ns.type, ns.mod)
            if (stepKey !== this.state.nextStepKey) {
              this.state.halfDismissedStepKey = ''
            }
            this.state.nextStepKey = stepKey
            this.state.nextStepAction = actionText
            this.state.nextStepRoad = ns.name || this.state.dest.name || ''
            this.state.nextStepActionable = isTurnAction
            this.setTopHud(arrow, formatDistance(ns.distance_m), label)

            const roadName = ns.name || this.state.dest.name || 'Next road'
            const etaTail = this.formatNotifFooter(
              res.remaining_distance_m,
              res.remaining_duration_s
            )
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
              typeof res.remaining_distance_m === 'number' ? res.remaining_distance_m : 9999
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
          recoveredFromOffline ||
          (!this.state.freePan &&
            !this.state.overviewMode &&
            (!this.state.hasRealMapImg || !hadSession || res.rerouted || bypass))
        ) {
          this.queueMapTile(true, bypass || recoveredFromOffline)
        }
      })
      .catch(() => {
        if (this.destroyed || reqSeq < this.navSyncSeq) return
        this.state.syncInFlight = false
        this.state.consecutiveSyncFails = (this.state.consecutiveSyncFails || 0) + 1
        const bypass = Boolean(this.pendingBypassMapCache)
        this.pendingBypassMapCache = false
        // BLE completely disconnected or timed out: enter offline immediately on cold start or after 2 failures mid-ride
        if (!this.state.sessionId || this.state.consecutiveSyncFails >= 2) {
          this.enterOfflineMode()
          return
        }
        if ((!this.state.hasRealMapImg || bypass) && this.currentStyle() !== 'vec') {
          this.queueMapTile(true, bypass)
        }
      })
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
    return isActionableTurn(type, mod)
  }
}
