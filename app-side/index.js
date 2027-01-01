import { BaseSideService } from '@zeppos/zml/base-side'

const MAX_DESTINATIONS = 25
const MAX_OFFLINE_ROUTE_AGE_MS = 6 * 60 * 60 * 1000
let mapTransferSeq = Math.floor(Date.now() / 1000) % 32
let voiceTransferSeq = 0
let activeMapTx = null
let activeMapDl = null
let activeVoiceDl = null
let latestMapReqSeq = 0
let latestMapPageToken = ''

function cleanSetting(raw) {
  if (raw == null) return ''
  let s = String(raw).trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      const parsed = JSON.parse(s)
      if (typeof parsed === 'string') s = parsed.trim()
    } catch (_) {
      s = s.slice(1, -1).trim()
    }
  }
  return s
}

function getRustConfig() {
  const url = cleanSetting(settings.settingsStorage.getItem('rust_server_url')).replace(/\/+$/, '')
  const apiKey = cleanSetting(settings.settingsStorage.getItem('rust_api_key'))
  return { url, apiKey, enabled: Boolean(url) }
}

function getTravelMode() {
  const mode = cleanSetting(settings.settingsStorage.getItem('travel_mode'))
  if (mode === 'foot' || mode === 'moto' || mode === 'driving') return mode
  return 'moto'
}

function getVoiceLang() {
  const v = cleanSetting(settings.settingsStorage.getItem('voice_lang')).toLowerCase()
  if (v === 'en' || v === 'off' || v === 'th') return v
  return 'th'
}

function getStoredDestinations() {
  try {
    const raw = settings.settingsStorage.getItem('destinations')
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch (_) {
    return []
  }
}

function saveStoredDestinations(list) {
  const trimmed = list.slice(0, MAX_DESTINATIONS)
  settings.settingsStorage.setItem('destinations', JSON.stringify(trimmed))
  return trimmed
}

function getCachedOfflineRoute() {
  try {
    const raw = settings.settingsStorage.getItem('last_offline_route')
    if (!raw) return null
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
    if (
      !parsed ||
      !Array.isArray(parsed.points) ||
      parsed.points.length < 2 ||
      typeof parsed.ts !== 'number' ||
      Date.now() - parsed.ts > MAX_OFFLINE_ROUTE_AGE_MS
    ) {
      return null
    }
    return parsed
  } catch (_) {
    return null
  }
}

function saveCachedOfflineRoute(params, data) {
  if (!data || !Array.isArray(data.points) || data.points.length < 2) return
  try {
    const entry = {
      dest_id: (params && params.dest_id) || '',
      to_lat: params && typeof params.to_lat === 'number' ? params.to_lat : null,
      to_lng: params && typeof params.to_lng === 'number' ? params.to_lng : null,
      to_name: (params && params.to_name) || '',
      mode: (params && params.mode) || getTravelMode(),
      provider: data.provider || '',
      points: data.points,
      steps: Array.isArray(data.steps) ? data.steps.slice(0, 40) : [],
      remaining_distance_m:
        typeof data.remaining_distance_m === 'number' ? data.remaining_distance_m : 0,
      remaining_duration_s:
        typeof data.remaining_duration_s === 'number' ? data.remaining_duration_s : 0,
      ts: Date.now()
    }
    settings.settingsStorage.setItem('last_offline_route', JSON.stringify(entry))
  } catch (_) {}
}

function matchOfflineRoute(cached, params) {
  if (!cached || !params) return false
  const reqMode = params.mode || getTravelMode()
  if (cached.mode && reqMode && cached.mode !== reqMode) {
    const cachedFoot = cached.mode === 'foot'
    const reqFoot = reqMode === 'foot'
    if (cachedFoot !== reqFoot) return false
  }
  if (cached.dest_id && params.dest_id && String(cached.dest_id) === String(params.dest_id)) {
    return true
  }
  if (
    typeof cached.to_lat === 'number' &&
    typeof cached.to_lng === 'number' &&
    typeof params.to_lat === 'number' &&
    typeof params.to_lng === 'number'
  ) {
    return (
      Math.abs(cached.to_lat - params.to_lat) < 0.0012 &&
      Math.abs(cached.to_lng - params.to_lng) < 0.0012
    )
  }
  return false
}

function parseJsonBody(res) {
  if (!res) return null
  if (typeof res.body === 'string') {
    try {
      return JSON.parse(res.body)
    } catch (_) {
      return null
    }
  }
  return res.body || null
}

async function rustFetch(path, method, bodyObj, timeoutMs) {
  const cfg = getRustConfig()
  if (!cfg.enabled) throw new Error('RUST_NOT_CONFIGURED')

  const headers = { 'Content-Type': 'application/json' }
  if (cfg.apiKey) {
    headers.Authorization = `Bearer ${cfg.apiKey}`
  }

  const opts = {
    url: `${cfg.url}${path}`,
    method: method || 'GET',
    headers,
    timeout: timeoutMs || 8000
  }
  if (bodyObj !== undefined) {
    opts.body = JSON.stringify(bodyObj)
  }

  const resp = await fetch(opts)
  const data = parseJsonBody(resp)
  if (!resp || (resp.status && resp.status >= 400)) {
    const msg = (data && data.error) || `HTTP ${resp ? resp.status : 'ERR'}`
    throw new Error(msg)
  }
  return data
}

async function handleGetDestinations(params) {
  const cfg = getRustConfig()
  const voiceLang = getVoiceLang()
  if (cfg.enabled) {
    try {
      let path = '/v1/destinations'
      if (params && typeof params.lat === 'number' && typeof params.lng === 'number') {
        const mode = params.mode || getTravelMode()
        path += `?lat=${encodeURIComponent(params.lat)}&lng=${encodeURIComponent(params.lng)}&mode=${encodeURIComponent(mode)}`
      }
      const data = await rustFetch(path, 'GET')
      const list = Array.isArray(data && data.destinations) ? data.destinations : []
      saveStoredDestinations(list)
      const mode = (data && data.travel_mode) || getTravelMode()
      settings.settingsStorage.setItem('travel_mode', mode)
      return {
        ok: true,
        backend: 'rust',
        hasConfig: true,
        destinations: list,
        travelMode: mode,
        voiceLang
      }
    } catch (err) {
      return {
        ok: false,
        backend: 'rust',
        hasConfig: true,
        message: `Server error: ${err.message}`,
        destinations: getStoredDestinations(),
        travelMode: getTravelMode(),
        voiceLang
      }
    }
  }

  const hasToken = Boolean(cleanSetting(settings.settingsStorage.getItem('tg_bot_token')))
  return {
    ok: true,
    backend: 'standalone',
    hasConfig: hasToken,
    destinations: getStoredDestinations(),
    travelMode: getTravelMode(),
    voiceLang
  }
}

async function handleDeleteDestination(params) {
  const id = String((params && params.id) || '').trim()
  if (!id) return { ok: false, error: 'MISSING_ID' }

  const cfg = getRustConfig()
  let serverDeleted = false
  if (cfg.enabled) {
    try {
      await rustFetch(`/v1/destinations/${encodeURIComponent(id)}`, 'DELETE')
      serverDeleted = true
    } catch (err) {
      return { ok: false, error: String(err && err.message ? err.message : err) }
    }
  }

  const remaining = getStoredDestinations().filter((d) => d && String(d.id) !== id)
  saveStoredDestinations(remaining)
  return { ok: true, deleted: true, serverDeleted, destinations: remaining }
}

async function handleNavUpdate(params) {
  const cfg = getRustConfig()
  const settingLang = getVoiceLang()
  const reqLang =
    (params && params.lang && params.lang !== 'off' ? params.lang : null) ||
    (settingLang === 'en' ? 'en' : 'th')

  if (cfg.enabled) {
    const payload = Object.assign({}, params || {}, { lang: reqLang })
    try {
      const data = await rustFetch('/v1/nav/update', 'POST', payload, 5500)
      if (data && data.ok && Array.isArray(data.points) && data.points.length >= 2) {
        saveCachedOfflineRoute(payload, data)
      }
      return data
    } catch (err) {
      const cached = getCachedOfflineRoute()
      if (cached && matchOfflineRoute(cached, payload) && (!payload.session_id || payload.force_reroute)) {
        return {
          ok: true,
          offline: true,
          session_id: '',
          provider: `${cached.provider || 'cache'}:offline`,
          rerouted: true,
          arrived: false,
          is_direct: false,
          snapped_lat: payload.lat,
          snapped_lng: payload.lng,
          off_route_m: 0,
          remaining_distance_m: cached.remaining_distance_m || 0,
          remaining_duration_s: cached.remaining_duration_s || 0,
          bearing_deg: 0,
          traveled_idx: 0,
          next_step: null,
          voice_cue: null,
          voice_prompt: '',
          points: cached.points,
          steps: cached.steps || []
        }
      }
      return {
        ok: false,
        offline: true,
        error: String(err && err.message ? err.message : err)
      }
    }
  }

  // Standalone OSRM fallback when Rust server URL is not configured
  const { lat, lng, to_lat, to_lng, mode } = params || {}
  const profile = mode === 'foot' ? 'foot' : 'driving'
  const url = `https://router.project-osrm.org/route/v1/${profile}/${lng},${lat};${to_lng},${to_lat}?overview=simplified&geometries=geojson&steps=true`
  try {
    const resp = await fetch({ url, method: 'GET' })
    const data = parseJsonBody(resp)
    if (data && data.code === 'Ok' && data.routes && data.routes.length > 0) {
      const r = data.routes[0]
      const raw = (r.geometry && r.geometry.coordinates) || []
      const pts = raw.map((c) => [Math.round(c[1] * 1e5) / 1e5, Math.round(c[0] * 1e5) / 1e5])
      let sampledPts = pts
      if (pts.length > 110) {
        sampledPts = [pts[0]]
        const step = (pts.length - 1) / 109
        for (let i = 1; i < 109; i++) {
          sampledPts.push(pts[Math.round(i * step)])
        }
        sampledPts.push(pts[pts.length - 1])
      }
      const legSteps = (r.legs && r.legs[0] && r.legs[0].steps) || []
      const next = legSteps.length > 1 ? legSteps[1] : legSteps[0]
      return {
        ok: true,
        session_id: (params && params.session_id) || 'standalone',
        provider: `osrm:${profile}`,
        rerouted: true,
        arrived: false,
        is_direct: false,
        snapped_lat: lat,
        snapped_lng: lng,
        off_route_m: 0,
        remaining_distance_m: Math.round(r.distance || 0),
        remaining_duration_s: Math.round(r.duration || 0),
        bearing_deg: 0,
        traveled_idx: 0,
        next_step: next
          ? {
              type: (next.maneuver && next.maneuver.type) || '',
              mod: (next.maneuver && next.maneuver.modifier) || '',
              name: (next.name || '').slice(0, 28),
              distance_m: Math.round(next.distance || 0)
            }
          : null,
        voice_cue: null,
        voice_prompt: '',
        points: sampledPts
      }
    }
  } catch (_) {}

  return {
    ok: true,
    session_id: (params && params.session_id) || 'standalone',
    provider: 'direct',
    rerouted: true,
    arrived: false,
    is_direct: true,
    snapped_lat: lat,
    snapped_lng: lng,
    off_route_m: 0,
    remaining_distance_m: 0,
    remaining_duration_s: 0,
    bearing_deg: 0,
    traveled_idx: 0,
    next_step: null,
    voice_cue: null,
    voice_prompt: '',
    points: [
      [lat, lng],
      [to_lat, to_lng]
    ]
  }
}

AppSideService(
  BaseSideService({
    onInit() {},

    fetchAndTransferMapTile(params, res) {
      const cfg = getRustConfig()
      if (!cfg.enabled) {
        res(null, { ok: false, error: 'RUST_NOT_CONFIGURED' })
        return
      }

      const lat = params && params.lat
      const lng = params && params.lng
      const zoom = (params && params.zoom) || 16
      const style = (params && params.style) || 'dark'
      const heading = Math.round((params && params.heading) || 0)
      const size = (params && params.size) || 480
      const userLat = params && typeof params.user_lat === 'number' ? params.user_lat : null
      const userLng = params && typeof params.user_lng === 'number' ? params.user_lng : null
      const userHeading =
        params && typeof params.user_heading === 'number' ? Math.round(params.user_heading) : null
      const destLat = params && typeof params.dest_lat === 'number' ? params.dest_lat : null
      const destLng = params && typeof params.dest_lng === 'number' ? params.dest_lng : null
      const tilt = params && params.tilt ? 1 : 0
      const sessionId = (params && params.session_id) || ''
      const reqSeq = parseInt((params && params.req_seq) || 0, 10) || 0
      const pageToken = String((params && params.page_token) || '')
      if ((pageToken && pageToken !== latestMapPageToken) || (!pageToken && reqSeq === 1)) {
        latestMapPageToken = pageToken
        latestMapReqSeq = 0
      }
      const isSuperseded = () =>
        (pageToken && latestMapPageToken && pageToken !== latestMapPageToken) ||
        (reqSeq > 0 && reqSeq < latestMapReqSeq)
      if (isSuperseded()) {
        res(null, { ok: false, error: 'superseded' })
        return
      }
      if (reqSeq > latestMapReqSeq) latestMapReqSeq = reqSeq

      // Cancel any stale in-flight HTTP download so chained pans never race
      if (activeMapDl && typeof activeMapDl.cancel === 'function') {
        try {
          activeMapDl.cancel()
        } catch (_) {}
      }
      activeMapDl = null

      const activeTile = String((params && params.active_tile) || '')
      mapTransferSeq = (mapTransferSeq + 1) % 32
      if (
        activeTile &&
        (activeTile === `nav_map_c_${mapTransferSeq}.png` ||
          activeTile === `nav_map_${mapTransferSeq}.png_converted` ||
          activeTile === `nav_map_${mapTransferSeq}.png`)
      ) {
        mapTransferSeq = (mapTransferSeq + 1) % 32
      }
      const rawName = `nav_map_${mapTransferSeq}.png`
      const convName = `nav_map_c_${mapTransferSeq}.png`

      const qs =
        `lat=${encodeURIComponent(lat)}` +
        `&lng=${encodeURIComponent(lng)}` +
        `&zoom=${encodeURIComponent(zoom)}` +
        `&style=${encodeURIComponent(style)}` +
        `&heading=${encodeURIComponent(heading)}` +
        `&size=${encodeURIComponent(size)}` +
        (tilt ? '&tilt=1' : '') +
        (userLat !== null && userLng !== null
          ? `&user_lat=${encodeURIComponent(userLat)}&user_lng=${encodeURIComponent(userLng)}`
          : '') +
        (userHeading !== null ? `&user_heading=${encodeURIComponent(userHeading)}` : '') +
        (destLat !== null && destLng !== null
          ? `&dest_lat=${encodeURIComponent(destLat)}&dest_lng=${encodeURIComponent(destLng)}`
          : '') +
        (sessionId ? `&session_id=${encodeURIComponent(sessionId)}` : '') +
        (cfg.apiKey ? `&key=${encodeURIComponent(cfg.apiKey)}` : '')

      const url = `${cfg.url}/v1/nav/map.png?${qs}`
      const expectedDlPath = `data://download/${rawName}`
      const targetPath = `data://download/${convName}`

      let settled = false
      let dlGuardTimer = null
      const finish = (payload) => {
        if (settled) return
        settled = true
        if (dlGuardTimer) {
          clearTimeout(dlGuardTimer)
          dlGuardTimer = null
        }
        res(null, payload)
      }

      try {
        const dlTask = this.download(url, {
          headers: {},
          filePath: rawName,
          timeout: 9500
        })
        activeMapDl = dlTask

        dlGuardTimer = setTimeout(() => {
          if (activeMapDl === dlTask) activeMapDl = null
          try {
            if (dlTask && typeof dlTask.cancel === 'function') dlTask.cancel()
          } catch (_) {}
          finish({ ok: false, offline: true, error: 'dl:timeout' })
        }, 10000)

        dlTask.onSuccess = async (dlData) => {
          if (activeMapDl === dlTask) activeMapDl = null
          if (settled) return
          if (isSuperseded()) {
            finish({ ok: false, error: 'superseded' })
            return
          }
          try {
            const httpStatus = dlData && (dlData.statusCode || dlData.status)
            if (typeof httpStatus === 'number' && httpStatus >= 400) {
              finish({ ok: false, error: `http:${httpStatus}` })
              return
            }

            // Use official Zepp data://download/<name> path (raw OS paths break image.convert)
            const downloadedPath =
              dlData && typeof dlData.filePath === 'string' && dlData.filePath.startsWith('data://')
                ? dlData.filePath
                : expectedDlPath

            let sendPath = targetPath
            try {
              const convRes = await this.convert({
                filePath: downloadedPath
              })
              if (convRes && convRes.targetFilePath) {
                sendPath = convRes.targetFilePath
              } else {
                sendPath = `${downloadedPath}_converted`
              }
            } catch (_) {
              await this.convert({
                filePath: downloadedPath,
                targetFilePath: targetPath
              })
              sendPath = targetPath
            }

            if (settled) return
            if (isSuperseded()) {
              finish({ ok: false, error: 'superseded' })
              return
            }

            // Cancel any zombie BLE map transfer before starting the new one
            if (activeMapTx && typeof activeMapTx.cancel === 'function') {
              try {
                activeMapTx.cancel()
              } catch (_) {}
            }
            activeMapTx = null

            const txTask = this.sendFile(sendPath, {
              type: 'map',
              style: String(style),
              zoom: String(zoom),
              req_seq: String(reqSeq)
            })
            activeMapTx = txTask
            if (txTask && typeof txTask.on === 'function') {
              txTask.on('change', (ev) => {
                const st = ev && ev.data && ev.data.readyState
                if (st === 'transferred' || st === 'error' || st === 'canceled') {
                  if (activeMapTx === txTask) activeMapTx = null
                }
                if (st === 'error') {
                  this.error('map sendFile error')
                }
              })
            }
            finish({ ok: true, queued: true, sendPath })
          } catch (err) {
            const detail =
              err && err.message
                ? err.message
                : err && err.code !== undefined
                  ? String(err.code)
                  : String(err)
            finish({ ok: false, error: `conv:${detail}` })
          }
        }

        dlTask.onFail = (failData) => {
          if (activeMapDl === dlTask) activeMapDl = null
          if (isSuperseded()) {
            finish({ ok: false, error: 'superseded' })
            return
          }
          const code = failData && (failData.code || failData.status || failData.message)
          finish({ ok: false, offline: true, error: `dl:${code || 'net'}` })
        }
      } catch (err) {
        finish({ ok: false, error: `ex:${err && err.message ? err.message : err}` })
      }
    },

    fetchAndTransferVoice(params, res) {
      const cfg = getRustConfig()
      if (!cfg.enabled) {
        res(null, { ok: false, error: 'RUST_NOT_CONFIGURED' })
        return
      }

      const text = String((params && params.text) || '').trim()
      if (!text) {
        res(null, { ok: false, error: 'EMPTY_TEXT' })
        return
      }
      const lang = (params && params.lang) === 'en' ? 'en' : 'th'

      if (activeVoiceDl && typeof activeVoiceDl.cancel === 'function') {
        try {
          activeVoiceDl.cancel()
        } catch (_) {}
      }
      activeVoiceDl = null

      voiceTransferSeq = (voiceTransferSeq + 1) % 2
      const rawName = `nav_voice_${voiceTransferSeq}.mp3`

      const qs =
        `text=${encodeURIComponent(text)}` +
        `&lang=${encodeURIComponent(lang)}` +
        (cfg.apiKey ? `&key=${encodeURIComponent(cfg.apiKey)}` : '')

      const url = `${cfg.url}/v1/nav/voice.mp3?${qs}`

      let settled = false
      let dlGuardTimer = null
      const finish = (payload) => {
        if (settled) return
        settled = true
        if (dlGuardTimer) {
          clearTimeout(dlGuardTimer)
          dlGuardTimer = null
        }
        res(null, payload)
      }

      try {
        const dlTask = this.download(url, {
          filePath: rawName,
          timeout: 8000
        })
        activeVoiceDl = dlTask

        dlGuardTimer = setTimeout(() => {
          if (activeVoiceDl === dlTask) activeVoiceDl = null
          try {
            if (dlTask && typeof dlTask.cancel === 'function') dlTask.cancel()
          } catch (_) {}
          finish({ ok: false, error: 'voice_dl:timeout' })
        }, 9000)

        dlTask.onSuccess = (dlData) => {
          if (activeVoiceDl === dlTask) activeVoiceDl = null
          if (settled) return
          try {
            const httpStatus = dlData && (dlData.statusCode || dlData.status)
            if (typeof httpStatus === 'number' && httpStatus >= 400) {
              finish({ ok: false, error: `voice_http:${httpStatus}` })
              return
            }
            const downloadedPath =
              dlData && typeof dlData.filePath === 'string' && dlData.filePath.startsWith('data://')
                ? dlData.filePath
                : `data://download/${rawName}`
            this.sendFile(downloadedPath, {
              type: 'voice',
              lang
            })
            finish({ ok: true, queued: true })
          } catch (err) {
            finish({ ok: false, error: `voice_tx: ${err && err.message ? err.message : err}` })
          }
        }

        dlTask.onFail = (failData) => {
          if (activeVoiceDl === dlTask) activeVoiceDl = null
          const code = failData && (failData.code || failData.status || failData.message)
          finish({ ok: false, error: `voice_dl: ${code || 'network'}` })
        }
      } catch (err) {
        finish({ ok: false, error: String(err && err.message ? err.message : err) })
      }
    },

    onRequest(req, res) {
      const method = req && req.method

      if (method === 'GET_DESTINATIONS' || method === 'SYNC_TELEGRAM') {
        handleGetDestinations(req.params)
          .then((result) => res(null, result))
          .catch((err) =>
            res(null, {
              ok: false,
              message: String(err && err.message ? err.message : err),
              destinations: getStoredDestinations(),
              travelMode: getTravelMode(),
              voiceLang: getVoiceLang()
            })
          )
        return
      }

      if (method === 'NAV_UPDATE') {
        handleNavUpdate(req.params)
          .then((result) => res(null, result))
          .catch((err) =>
            res(null, {
              ok: false,
              error: String(err && err.message ? err.message : err)
            })
          )
        return
      }

      if (method === 'FETCH_MAP_TILE') {
        this.fetchAndTransferMapTile(req.params, res)
        return
      }

      if (method === 'FETCH_VOICE_AUDIO') {
        this.fetchAndTransferVoice(req.params, res)
        return
      }

      if (method === 'SET_VOICE_LANG') {
        const raw = String((req.params && req.params.voiceLang) || 'th').toLowerCase()
        const v = raw === 'en' || raw === 'off' || raw === 'th' ? raw : 'th'
        settings.settingsStorage.setItem('voice_lang', v)
        res(null, { ok: true, voiceLang: v })
        return
      }

      if (method === 'DELETE_DESTINATION') {
        handleDeleteDestination(req.params)
          .then((result) => res(null, result))
          .catch((err) =>
            res(null, {
              ok: false,
              error: String(err && err.message ? err.message : err)
            })
          )
        return
      }

      if (method === 'SET_MODE') {
        const rawMode = (req.params && req.params.mode) || 'moto'
        const mode = rawMode === 'foot' || rawMode === 'driving' || rawMode === 'moto' ? rawMode : 'moto'
        settings.settingsStorage.setItem('travel_mode', mode)
        const cfg = getRustConfig()
        if (cfg.enabled) {
          rustFetch('/v1/mode', 'POST', { mode })
            .then(() => res(null, { ok: true, travelMode: mode }))
            .catch(() => res(null, { ok: true, travelMode: mode }))
        } else {
          res(null, { ok: true, travelMode: mode })
        }
        return
      }

      res(null, { ok: false, error: 'UNKNOWN_METHOD' })
    },

    onRun() {},
    onDestroy() {}
  })
)
