const EARTH_RADIUS_M = 6371000
const DEG_TO_RAD = Math.PI / 180
const RAD_TO_DEG = 180 / Math.PI

export function haversineDistance(lat1, lng1, lat2, lng2) {
  const dLat = (lat2 - lat1) * DEG_TO_RAD
  const dLng = (lng2 - lng1) * DEG_TO_RAD
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * DEG_TO_RAD) *
      Math.cos(lat2 * DEG_TO_RAD) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2)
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

export function maneuverLabel(type, modifier, roadName) {
  const t = (type || '').toLowerCase()
  const m = (modifier || '').toLowerCase()
  if (t === 'arrive') return 'Arrive at destination'
  if (t === 'depart') return roadName ? `Head on ${roadName}` : 'Start route'
  if (t === 'roundabout' || t === 'rotary') {
    return roadName ? `Roundabout -> ${roadName}` : 'Take roundabout'
  }
  let action = 'Continue'
  if (m.includes('uturn')) action = 'U-turn'
  else if (m.includes('sharp left')) action = 'Sharp left'
  else if (m.includes('sharp right')) action = 'Sharp right'
  else if (m.includes('slight left')) action = 'Keep left'
  else if (m.includes('slight right')) action = 'Keep right'
  else if (m.includes('left')) action = 'Turn left'
  else if (m.includes('right')) action = 'Turn right'
  return roadName ? `${action} · ${roadName}` : action
}
