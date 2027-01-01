import { projectToScreen } from '../geo'
import {
  SCREEN_W,
  SCREEN_H,
  MAP_CX,
  MAP_CY,
  ZOOM_SCALES,
  RING_RADIUS_PX,
  THEME,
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
    canvas.drawRect({ x1: 0, y1: 0, x2: SCREEN_W, y2: SCREEN_H, color: THEME.bg })

    const viewCy =
      this.state.halfTurnVisible && !this.state.freePan && !this.state.overviewMode ? 316 : MAP_CY
    const ringR =
      this.state.halfTurnVisible && !this.state.freePan && !this.state.overviewMode
        ? 110
        : RING_RADIUS_PX

    // Precision concentric radar range rings + cardinal tick marks
    canvas.setPaint({ color: 0x132036, line_width: 2 })
    canvas.strokeCircle({ center_x: MAP_CX, center_y: viewCy, radius: ringR })
    canvas.setPaint({ color: 0x0f1a2e, line_width: 1 })
    canvas.strokeCircle({
      center_x: MAP_CX,
      center_y: viewCy,
      radius: Math.round(ringR * 0.52)
    })

    const mapHeading =
      this.state.headingUp && !this.state.freePan && !this.state.overviewMode
        ? this.state.headingDeg
        : 0

    // Subtle E / S / W cardinal ticks + crisp crimson North compass pointer
    for (let deg = 0; deg < 360; deg += 90) {
      const r = (deg - mapHeading - 90) * (Math.PI / 180)
      const x1 = Math.round(MAP_CX + Math.cos(r) * (ringR - 8))
      const y1 = Math.round(viewCy + Math.sin(r) * (ringR - 8))
      const x2 = Math.round(MAP_CX + Math.cos(r) * (ringR + 2))
      const y2 = Math.round(viewCy + Math.sin(r) * (ringR + 2))
      if (deg === 0) {
        canvas.drawCircle({
          center_x: Math.round(MAP_CX + Math.cos(r) * (ringR - 12)),
          center_y: Math.round(viewCy + Math.sin(r) * (ringR - 12)),
          radius: 7,
          color: THEME.crimson
        })
      } else {
        canvas.setPaint({ color: 0x243b59, line_width: 2 })
        canvas.drawLine({ x1, y1, x2, y2, color: 0x243b59 })
      }
    }

    const fix = this.state.snappedFix || this.state.gpsFix
    if (!fix || !this.state.dest) {
      canvas.drawCircle({ center_x: MAP_CX, center_y: viewCy, radius: 12, color: THEME.amber })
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

    // Pre-project remaining route segments once for crisp dual-pass glow casing + core
    const proj = new Array(pts.length)
    for (let i = 0; i < pts.length; i++) {
      proj[i] = projectToScreen(
        pts[i][0],
        pts[i][1],
        centerLat,
        centerLng,
        metersPerPx,
        mapHeading,
        MAP_CX,
        viewCy
      )
    }

    // 1. Traveled breadcrumb trail (muted slate)
    if (splitIdx > 0) {
      canvas.setPaint({ color: 0x334155, line_width: 4 })
      for (let i = 1; i <= splitIdx; i++) {
        const a = proj[i - 1]
        const b = proj[i]
        canvas.drawLine({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: 0x334155 })
      }
    }

    // 2. Remaining active route — Pass A: dark cyan glow halo, Pass B: bright electric cyan core
    const remCoreColor = this.state.offlineMode ? THEME.amberSoft : 0x00e5ff
    const remHaloColor = this.state.offlineMode ? 0x523405 : 0x074863
    canvas.setPaint({ color: remHaloColor, line_width: 11 })
    for (let i = splitIdx + 1; i < proj.length; i++) {
      const a = proj[i - 1]
      const b = proj[i]
      const inBounds =
        (a.x >= -140 && a.x <= SCREEN_W + 140 && a.y >= -140 && a.y <= SCREEN_H + 140) ||
        (b.x >= -140 && b.x <= SCREEN_W + 140 && b.y >= -140 && b.y <= SCREEN_H + 140)
      if (inBounds) {
        canvas.drawLine({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: remHaloColor })
      }
    }
    canvas.setPaint({ color: remCoreColor, line_width: 5 })
    for (let i = splitIdx + 1; i < proj.length; i++) {
      const a = proj[i - 1]
      const b = proj[i]
      const inBounds =
        (a.x >= -140 && a.x <= SCREEN_W + 140 && a.y >= -140 && a.y <= SCREEN_H + 140) ||
        (b.x >= -140 && b.x <= SCREEN_W + 140 && b.y >= -140 && b.y <= SCREEN_H + 140)
      if (inBounds) {
        canvas.drawLine({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, color: remCoreColor })
      }
    }

    // 3. Destination beacon (double-ring pin when on-screen, edge direction pip when off-screen)
    const destScreen = projectToScreen(
      this.state.dest.lat,
      this.state.dest.lng,
      centerLat,
      centerLng,
      metersPerPx,
      mapHeading,
      MAP_CX,
      viewCy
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
        radius: 17,
        color: 0x5c1111
      })
      canvas.drawCircle({
        center_x: destScreen.x,
        center_y: destScreen.y,
        radius: 11,
        color: THEME.crimson
      })
      canvas.drawCircle({
        center_x: destScreen.x,
        center_y: destScreen.y,
        radius: 4,
        color: 0xffffff
      })
    } else {
      const dx = destScreen.x - MAP_CX
      const dy = destScreen.y - viewCy
      const len = Math.sqrt(dx * dx + dy * dy) || 1
      const ex = Math.round(MAP_CX + (dx / len) * ringR)
      const ey = Math.round(viewCy + (dy / len) * ringR)
      canvas.drawCircle({ center_x: ex, center_y: ey, radius: 10, color: 0x5c1111 })
      canvas.drawCircle({ center_x: ex, center_y: ey, radius: 6, color: THEME.crimson })
    }

    // 4. Live vehicle chevron cursor with crisp outer casing
    const userScreen = projectToScreen(
      fix.lat,
      fix.lng,
      centerLat,
      centerLng,
      metersPerPx,
      mapHeading,
      MAP_CX,
      viewCy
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
    const tailX = Math.round(userScreen.x - Math.cos(rad) * 5)
    const tailY = Math.round(userScreen.y - Math.sin(rad) * 5)

    canvas.drawCircle({
      center_x: userScreen.x,
      center_y: userScreen.y,
      radius: 23,
      color: 0x0b3554
    })
    canvas.setPaint({ color: 0x1e5c84, line_width: 2 })
    canvas.strokeCircle({
      center_x: userScreen.x,
      center_y: userScreen.y,
      radius: 23
    })
    canvas.drawPoly({
      data_array: [
        { x: tipX, y: tipY },
        { x: lx, y: ly },
        { x: tailX, y: tailY },
        { x: rx, y: ry }
      ],
      color: THEME.emeraldBright
    })
  }
}
