import { projectToScreen } from '../geo'
import {
  SCREEN_W,
  SCREEN_H,
  MAP_CX,
  MAP_CY,
  ZOOM_SCALES,
  RING_RADIUS_PX,
  tileMetersPerPx,
  offsetCoord
} from './constants'

export const vectorMethods = {
  throttledVectorDraw() {
    if (!this.isVectorLayerActive()) return
    const now = Date.now()
    if (now - this.state.lastDrawTs < 120) return
    this.state.lastDrawTs = now
    this.drawVectorMap()
  },

  drawVectorMap() {
    if (!this.isVectorLayerActive()) return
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

    const mapHeading =
      this.state.headingUp && !this.state.freePan && !this.state.overviewMode
        ? this.state.headingDeg
        : 0

    const northRad = (-mapHeading - 90) * (Math.PI / 180)
    const nx = Math.round(MAP_CX + Math.cos(northRad) * (RING_RADIUS_PX - 12))
    const ny = Math.round(MAP_CY + Math.sin(northRad) * (RING_RADIUS_PX - 12))
    canvas.drawCircle({ center_x: nx, center_y: ny, radius: 10, color: 0xef4444 })

    const fix = this.state.snappedFix || this.state.gpsFix
    if (!fix || !this.state.dest) {
      canvas.drawCircle({ center_x: MAP_CX, center_y: MAP_CY, radius: 12, color: 0xf59e0b })
      return
    }

    let centerObj =
      (this.state.freePan || this.state.overviewMode) && this.state.panCenter
        ? this.state.panCenter
        : fix
    const metersPerPx =
      typeof this.state.customZoom === 'number'
        ? tileMetersPerPx(centerObj.lat, this.state.customZoom)
        : ZOOM_SCALES[this.state.zoomIdx] / RING_RADIUS_PX
    if (
      !this.state.freePan &&
      !this.state.overviewMode &&
      (this.state.routePoints.length >= 2 || this.state.speedKmh >= 5)
    ) {
      const lookBrg = this.getRouteLookAheadBearing(fix)
      centerObj = offsetCoord(fix.lat, fix.lng, 55 * metersPerPx, lookBrg)
    }
    const centerLat = centerObj.lat
    const centerLng = centerObj.lng

    const pts =
      this.state.routePoints.length >= 2
        ? this.state.routePoints
        : [
            [fix.lat, fix.lng],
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
          (prevRem.x >= -140 &&
            prevRem.x <= SCREEN_W + 140 &&
            prevRem.y >= -140 &&
            prevRem.y <= SCREEN_H + 140) ||
          (sp.x >= -140 &&
            sp.x <= SCREEN_W + 140 &&
            sp.y >= -140 &&
            sp.y <= SCREEN_H + 140)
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
      canvas.drawCircle({
        center_x: destScreen.x,
        center_y: destScreen.y,
        radius: 14,
        color: 0xef4444
      })
      canvas.drawCircle({
        center_x: destScreen.x,
        center_y: destScreen.y,
        radius: 6,
        color: 0xffffff
      })
    } else {
      const dx = destScreen.x - MAP_CX
      const dy = destScreen.y - MAP_CY
      const len = Math.sqrt(dx * dx + dy * dy) || 1
      const ex = Math.round(MAP_CX + (dx / len) * RING_RADIUS_PX)
      const ey = Math.round(MAP_CY + (dy / len) * RING_RADIUS_PX)
      canvas.drawCircle({ center_x: ex, center_y: ey, radius: 9, color: 0xef4444 })
    }

    const userScreen = projectToScreen(
      fix.lat,
      fix.lng,
      centerLat,
      centerLng,
      metersPerPx,
      mapHeading,
      MAP_CX,
      MAP_CY
    )
    const arrowDeg =
      this.state.headingUp && !this.state.freePan && !this.state.overviewMode
        ? 0
        : this.state.headingDeg
    const rad = (arrowDeg - 90) * (Math.PI / 180)
    const tipX = Math.round(userScreen.x + Math.cos(rad) * 20)
    const tipY = Math.round(userScreen.y + Math.sin(rad) * 20)
    const lx = Math.round(userScreen.x + Math.cos(rad + 2.45) * 16)
    const ly = Math.round(userScreen.y + Math.sin(rad + 2.45) * 16)
    const rx = Math.round(userScreen.x + Math.cos(rad - 2.45) * 16)
    const ry = Math.round(userScreen.y + Math.sin(rad - 2.45) * 16)

    canvas.drawCircle({
      center_x: userScreen.x,
      center_y: userScreen.y,
      radius: 22,
      color: 0x0c4a6e
    })
    canvas.drawPoly({
      data_array: [
        { x: tipX, y: tipY },
        { x: lx, y: ly },
        { x: userScreen.x, y: userScreen.y },
        { x: rx, y: ry }
      ],
      color: 0x22c55e
    })
  }
}
