export const SCREEN_W = 480
export const SCREEN_H = 480
// 256x256 upscaled by watch GPU (auto_scale) -> 3.5x faster BLE transfer & bigger readable labels
export const MAP_IMG_SIZE = 256
export const MAP_CX = 240
export const MAP_CY = 240
export const ZOOM_SCALES = [150, 350, 800, 2000, 5000, 15000]
export const TILE_ZOOMS = [17, 16, 15, 14, 13, 12]
export const RING_RADIUS_PX = 180
export const MAP_WATCHDOG_MS = 8500
export const DRAG_MIN_PX = 18
export const DRAG_IDLE_COMMIT_MS = 380
export const PAN_DEBOUNCE_MS = 60
export const ZOOM_DEBOUNCE_MS = 350

export const HALF_TURN_TRIGGER_M = 300
export const HALF_TURN_HIDE_M = 340
export const HALF_TURN_MAP_SHIFT_Y = 80

export const MAP_STYLES = ['dark', 'street', 'sat', 'vec', 'txt']
export const STYLE_LABELS = { dark: 'DARK', street: 'DAY', sat: 'SAT', vec: 'VEC', txt: 'HUD' }
export const STYLE_ICONS = {
  dark: 'icons/ic_layers_cyan.png',
  street: 'icons/ic_sun_cyan.png',
  sat: 'icons/ic_sat_cyan.png',
  vec: 'icons/ic_radar_cyan.png',
  txt: 'icons/ic_hud_cyan.png'
}

export const VOICE_MODES = ['th', 'en', 'off']
export const VOICE_LABELS = { th: 'TH', en: 'EN', off: 'OFF' }

const LEGACY_ARROW_TO_KEY = {
  '↑': 'straight',
  '←': 'left',
  '→': 'right',
  '↖': 'slight_left',
  '↗': 'slight_right',
  '↙': 'sharp_left',
  '↘': 'sharp_right',
  '↶': 'uturn',
  '↺': 'roundabout',
  '★': 'arrive'
}

export function normalizeTurnKey(keyOrArrow) {
  if (!keyOrArrow) return 'straight'
  if (LEGACY_ARROW_TO_KEY[keyOrArrow]) return LEGACY_ARROW_TO_KEY[keyOrArrow]
  return String(keyOrArrow)
}

export function turnIconSrc(keyOrArrow, tone) {
  const k = normalizeTurnKey(keyOrArrow)
  if (tone === 'amber') {
    return k === 'uturn' ? 'icons/turn_uturn_amber.png' : 'icons/turn_warn_amber.png'
  }
  const t = tone === 'emerald' ? 'emerald' : 'cyan'
  return `icons/turn_${k}_${t}.png`
}

export const MAX_CACHED_FIX_AGE_MS = 30 * 24 * 60 * 60 * 1000
export const MAX_CACHED_TILE_AGE_MS = 24 * 60 * 60 * 1000
export const MAX_CACHED_ROUTE_AGE_MS = 6 * 60 * 60 * 1000
export const MAX_TILE_CACHE_ENTRIES = 16

// Unified Obsidian Precision Cockpit design tokens (shared by Home, Map HUD, and Vector Radar)
export const THEME = {
  bg: 0x040812,
  surface: 0x0a1324,
  surfaceElevated: 0x101e36,
  surfacePress: 0x172a4a,
  surfaceMuted: 0x152238,
  border: 0x1f3554,
  borderSubtle: 0x16263d,
  textPrimary: 0xf8fafc,
  textSecondary: 0x94a3b8,
  textMuted: 0x64748b,
  cyan: 0x00d4ff,
  cyanDeep: 0x0b2540,
  cyanAction: 0x0284c7,
  cyanPress: 0x0369a1,
  emerald: 0x10b981,
  emeraldBright: 0x34d399,
  emeraldDeep: 0x06382b,
  amber: 0xf59e0b,
  amberSoft: 0xfbbf24,
  amberDeep: 0x3d2005,
  indigo: 0x818cf8,
  indigoBright: 0xc7d2fe,
  indigoDeep: 0x222063,
  crimson: 0xef4444,
  crimsonDark: 0xdc2626,
  crimsonDeep: 0x450a0a
}

export function formatArrivalClock(remDurS) {
  if (typeof remDurS !== 'number' || isNaN(remDurS) || remDurS < 0) return ''
  try {
    const dt = new Date(Date.now() + Math.round(remDurS) * 1000)
    const h = dt.getHours()
    const m = dt.getMinutes()
    if (isNaN(h) || isNaN(m)) return ''
    return `${h < 10 ? '0' : ''}${h}:${m < 10 ? '0' : ''}${m}`
  } catch (_) {
    return ''
  }
}

export function speedGaugeColor(kmh) {
  if (kmh >= 100) return THEME.crimson
  if (kmh >= 80) return THEME.amber
  if (kmh >= 50) return THEME.emerald
  return THEME.cyan
}

export function isValidCoord(lat, lng) {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    isFinite(lat) &&
    isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    (Math.abs(lat) > 0.001 || Math.abs(lng) > 0.001)
  )
}

export function isFreshFix(fix) {
  return Boolean(
    fix &&
      isValidCoord(fix.lat, fix.lng) &&
      typeof fix.ts === 'number' &&
      Date.now() - fix.ts <= MAX_CACHED_FIX_AGE_MS
  )
}

export function tileMetersPerPx(lat, zoom) {
  return (156543.03392 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom)
}

export function angleDiffDeg(a, b) {
  return Math.abs((((a - b) % 360) + 540) % 360 - 180)
}

export function round5(v) {
  return Math.round(v * 1e5) / 1e5
}

export function offsetCoord(lat, lng, distM, brgDeg) {
  const rad = (brgDeg * Math.PI) / 180
  const dLat = (Math.cos(rad) * distM) / 110540
  const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180))
  const dLng = (Math.sin(rad) * distM) / (111320 * cosLat)
  return {
    lat: Math.max(-85, Math.min(85, lat + dLat)),
    lng: Math.max(-180, Math.min(180, lng + dLng))
  }
}

export function destKeyFor(dest) {
  if (!dest) return ''
  if (dest.id) return String(dest.id)
  if (typeof dest.lat === 'number' && typeof dest.lng === 'number') {
    return `${dest.lat.toFixed(4)},${dest.lng.toFixed(4)}`
  }
  return ''
}

export function isActionableTurn(type, mod) {
  const t = String(type || '').toLowerCase()
  const m = String(mod || '').toLowerCase()
  if (t === 'depart') return false
  if (m === 'straight' && (t === 'continue' || t === 'new name' || t === '')) return false
  return true
}

// Mirrors Rust pick_next_step(): selects the first upcoming step >= 3m ahead along cached route
export function pickOfflineNextStep(steps, liveRemM) {
  if (!Array.isArray(steps) || steps.length === 0 || typeof liveRemM !== 'number') {
    return null
  }
  let best = null
  let bestDist = Infinity
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i]
    if (!st || typeof st.rem_m !== 'number') continue
    if (String(st.type || '').toLowerCase() === 'depart') continue
    const roadDist = liveRemM - st.rem_m
    if (roadDist >= 3.0 && roadDist < bestDist) {
      bestDist = roadDist
      best = st
    }
  }
  if (best) {
    return {
      step_idx: typeof best.step_idx === 'number' ? best.step_idx : 0,
      type: best.type || '',
      mod: best.mod || '',
      name: best.name || '',
      distance_m: Math.max(0, Math.round(bestDist))
    }
  }
  const last = steps[steps.length - 1]
  if (!last) return null
  return {
    step_idx: typeof last.step_idx === 'number' ? last.step_idx : steps.length - 1,
    type: last.type || 'arrive',
    mod: last.mod || '',
    name: last.name || '',
    distance_m: Math.max(0, Math.round(liveRemM))
  }
}

// Maps an offline maneuver + distance to one of the bundled 0ms MP3 clips in assets/balance/voice/
export function offlineBundledClip(lang, type, mod, distM, stepKey) {
  if (lang === 'off') return null
  const prefix = lang === 'en' ? 'en' : 'th'
  const t = String(type || '').toLowerCase()
  const m = String(mod || '').toLowerCase()

  if (t === 'arrive') {
    if (distM <= 35) {
      return { key: `off_arr_${stepKey}`, clip: `${prefix}_arrived.mp3` }
    }
    return null
  }

  let dir = ''
  if (t === 'roundabout' || t === 'rotary') dir = 'roundabout'
  else if (m.indexOf('uturn') !== -1) dir = 'uturn'
  else if (m.indexOf('left') !== -1) dir = 'left'
  else if (m.indexOf('right') !== -1) dir = 'right'
  else return null

  if (distM <= 40) {
    return { key: `off_now_${stepKey}`, clip: `${prefix}_${dir}.mp3` }
  }
  if (distM >= 55 && distM <= 135 && (dir === 'left' || dir === 'right' || dir === 'uturn')) {
    return { key: `off_100_${stepKey}`, clip: `${prefix}_100_${dir}.mp3` }
  }
  return null
}

export function createInitialMapState() {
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
    // Offline resilience state
    offlineMode: false,
    offlineVectorFallback: false,
    routeSteps: [],
    routeTotalDistM: 0,
    routeTotalDurS: 0,
    routeRemScale: 1,
    lastOnlineSyncTs: 0,
    consecutiveSyncFails: 0,
    consecutiveTileFails: 0,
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
    lastLiveEtaS: null,
    lastLiveRemDistM: null,
    lastHudArrow: 'straight',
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
