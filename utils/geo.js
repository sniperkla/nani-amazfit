const EARTH_RADIUS_M = 6371000
const DEG_TO_RAD = Math.PI / 180
const RAD_TO_DEG = 180 / Math.PI

export function haversineDistance(lat1, lng1, lat2, lng2) {
  const dLat = (lat2 - lat1) * DEG_TO_RAD
  const dLng = (lng2 - lng1) * DEG_TO_RAD
  const a = Math.min(
    1,
    Math.max(
      0,
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(lat1 * DEG_TO_RAD) *
          Math.cos(lat2 * DEG_TO_RAD) *
          Math.sin(dLng / 2) *
          Math.sin(dLng / 2)
    )
  )
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
  return EARTH_RADIUS_M * c
}

export function bearingDegrees(lat1, lng1, lat2, lng2) {
  const phi1 = lat1 * DEG_TO_RAD
  const phi2 = lat2 * DEG_TO_RAD
  const dLambda = (lng2 - lng1) * DEG_TO_RAD
  const y = Math.sin(dLambda) * Math.cos(phi2)
  const x =
    Math.cos(phi1) * Math.sin(phi2) -
    Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda)
  const theta = Math.atan2(y, x) * RAD_TO_DEG
  return (theta + 360) % 360
}

export function smoothAngleDeg(prevDeg, nextDeg, alpha) {
  const target = ((nextDeg % 360) + 360) % 360
  if (typeof prevDeg !== 'number' || isNaN(prevDeg)) return target
  const delta = ((((target - prevDeg) % 360) + 540) % 360) - 180
  return (prevDeg + delta * alpha + 360) % 360
}

export function buildRouteCumDist(points) {
  const n = Array.isArray(points) ? points.length : 0
  if (n === 0) return []
  const rem = new Array(n)
  rem[n - 1] = 0
  for (let i = n - 2; i >= 0; i--) {
    rem[i] =
      rem[i + 1] +
      haversineDistance(points[i][0], points[i][1], points[i + 1][0], points[i + 1][1])
  }
  return rem
}

export function snapToPolyline(lat, lng, points, hintIdx, remDistArr) {
  const n = Array.isArray(points) ? points.length : 0
  if (n < 2) return null

  const cosLat = Math.max(0.1, Math.cos(lat * DEG_TO_RAD))
  const mPerDegLat = 110540
  const mPerDegLng = 111320 * cosLat

  const scanRange = (startIdx, endIdx) => {
    let bestDistSq = Infinity
    let bestSeg = startIdx
    let bestLat = points[startIdx][0]
    let bestLng = points[startIdx][1]

    for (let i = startIdx; i <= endIdx; i++) {
      const aLat = points[i][0]
      const aLng = points[i][1]
      const bLat = points[i + 1][0]
      const bLng = points[i + 1][1]

      const ax = (aLng - lng) * mPerDegLng
      const ay = (aLat - lat) * mPerDegLat
      const bx = (bLng - lng) * mPerDegLng
      const by = (bLat - lat) * mPerDegLat

      const vx = bx - ax
      const vy = by - ay
      const lenSq = vx * vx + vy * vy
      let t = 0
      if (lenSq > 1e-6) {
        t = -(ax * vx + ay * vy) / lenSq
        if (t < 0) t = 0
        else if (t > 1) t = 1
      }

      const px = ax + t * vx
      const py = ay + t * vy
      const dSq = px * px + py * py
      if (dSq < bestDistSq) {
        bestDistSq = dSq
        bestSeg = i
        bestLat = aLat + t * (bLat - aLat)
        bestLng = aLng + t * (bLng - aLng)
      }
    }

    return {
      distM: Math.sqrt(bestDistSq),
      segmentIndex: bestSeg,
      snappedLat: bestLat,
      snappedLng: bestLng
    }
  }

  const maxSeg = n - 2
  let best = null
  if (typeof hintIdx === 'number' && hintIdx >= 0 && hintIdx <= maxSeg) {
    const winStart = Math.max(0, hintIdx - 4)
    const winEnd = Math.min(maxSeg, hintIdx + 28)
    best = scanRange(winStart, winEnd)
  }
  if (!best || best.distM > 35) {
    const full = scanRange(0, maxSeg)
    if (!best || full.distM < best.distM) {
      best = full
    }
  }

  const nextPt = points[best.segmentIndex + 1]
  const distToNext = haversineDistance(best.snappedLat, best.snappedLng, nextPt[0], nextPt[1])
  const tailRem =
    Array.isArray(remDistArr) && remDistArr.length === n ? remDistArr[best.segmentIndex + 1] : 0

  return {
    snappedLat: best.snappedLat,
    snappedLng: best.snappedLng,
    segmentIndex: best.segmentIndex,
    offRouteM: best.distM,
    remainingDistM: distToNext + tailRem
  }
}

export function formatDistance(meters) {
  if (meters == null || isNaN(meters)) return '--'
  if (meters < 1000) {
    return `${Math.round(meters)} m`
  }
  if (meters < 10000) {
    return `${(meters / 1000).toFixed(1)} km`
  }
  return `${Math.round(meters / 1000)} km`
}

export function formatEta(seconds) {
  if (seconds == null || isNaN(seconds)) return '--'
  const mins = Math.max(1, Math.round(seconds / 60))
  if (mins < 60) return `${mins} min`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return m > 0 ? `${h}h ${m}m` : `${h}h`
}

export function projectToScreen(lat, lng, centerLat, centerLng, metersPerPx, headingDeg, cx, cy) {
  const cosLat = Math.cos(centerLat * DEG_TO_RAD)
  const dxMeters = (lng - centerLng) * 111320 * cosLat
  const dyMeters = (lat - centerLat) * 110540

  // Screen coordinates before rotation: +x is East, -y is North
  const sx = dxMeters / metersPerPx
  const sy = -dyMeters / metersPerPx

  if (!headingDeg) {
    return { x: Math.round(cx + sx), y: Math.round(cy + sy) }
  }

  // Rotate counter-clockwise by headingDeg so user's heading points UP
  const rad = -headingDeg * DEG_TO_RAD
  const cosR = Math.cos(rad)
  const sinR = Math.sin(rad)
  const rx = sx * cosR - sy * sinR
  const ry = sx * sinR + sy * cosR
  return { x: Math.round(cx + rx), y: Math.round(cy + ry) }
}

export function maneuverIconKey(type, modifier) {
  const m = (modifier || '').toLowerCase()
  const t = (type || '').toLowerCase()
  if (t === 'arrive') return 'arrive'
  if (t === 'roundabout' || t === 'rotary') return 'roundabout'
  if (m.includes('uturn')) return 'uturn'
  if (m.includes('sharp left')) return 'sharp_left'
  if (m.includes('sharp right')) return 'sharp_right'
  if (m.includes('slight left')) return 'slight_left'
  if (m.includes('slight right')) return 'slight_right'
  if (m.includes('left')) return 'left'
  if (m.includes('right')) return 'right'
  return 'straight'
}

export function maneuverArrow(type, modifier) {
  const m = (modifier || '').toLowerCase()
  const t = (type || '').toLowerCase()
  if (t === 'arrive') return '★'
  if (t === 'roundabout' || t === 'rotary') return '↺'
  if (m.includes('uturn')) return '↶'
  if (m.includes('sharp left')) return '↙'
  if (m.includes('sharp right')) return '↘'
  if (m.includes('slight left')) return '↖'
  if (m.includes('slight right')) return '↗'
  if (m.includes('left')) return '←'
  if (m.includes('right')) return '→'
  return '↑'
}

export function maneuverActionText(type, modifier) {
  const t = (type || '').toLowerCase()
  const m = (modifier || '').toLowerCase()
  if (t === 'arrive') return 'Arrive'
  if (t === 'depart') return 'Head straight'
  if (t === 'roundabout' || t === 'rotary') return 'Roundabout'
  if (m.includes('uturn')) return 'U-turn'
  if (m.includes('sharp left')) return 'Sharp left'
  if (m.includes('sharp right')) return 'Sharp right'
  if (m.includes('slight left')) return 'Keep left'
  if (m.includes('slight right')) return 'Keep right'
  if (m.includes('left')) return 'Turn left'
  if (m.includes('right')) return 'Turn right'
  return 'Continue'
}

export function maneuverLabel(type, modifier, roadName) {
  const t = (type || '').toLowerCase()
  if (t === 'arrive') return 'Arrive at destination'
  if (t === 'depart') return roadName ? `Head on ${roadName}` : 'Start route'
  if (t === 'roundabout' || t === 'rotary') {
    return roadName ? `Roundabout -> ${roadName}` : 'Take roundabout'
  }
  const action = maneuverActionText(type, modifier)
  return roadName ? `${action} · ${roadName}` : action
}
