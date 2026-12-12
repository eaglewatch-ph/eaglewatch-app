// PNG export of the territory map, drawn from the same view-model the Leaflet map renders (lib/sa-territories/view.ts)
// onto a PLAIN canvas: territories, pins (ring on a moved store, dashed outline on a needs-review store) and a legend. SA homes
// are NEVER drawn, nor the home->store lines anchored on them (nor are they used to fit the frame): a downloaded file must not
// carry an SA's home location, the same rule as the CSV export (lib/sa-territories/export.ts). Territory hulls come from the
// store pins alone (view.ts), so a hull vertex is never a home. The basemap tiles are NOT included: they are cross-origin images, and a canvas that has drawn one is tainted, so
// toBlob() throws or the file comes out blank depending on the tile server's CORS headers. Drawing from the model works the
// same everywhere. Pure: no clock, no DOM (the caller hands in a 2D context), so it is testable with a recording stand-in.

import type { LatLngTuple, TerritoryMapModel } from './view'

/** The 2D-context members the export uses (a real CanvasRenderingContext2D satisfies this). */
export type PngContext = Pick<
  CanvasRenderingContext2D,
  | 'fillStyle' | 'strokeStyle' | 'lineWidth' | 'globalAlpha' | 'font' | 'textBaseline' | 'textAlign'
  | 'fillRect' | 'strokeRect' | 'beginPath' | 'moveTo' | 'lineTo' | 'closePath' | 'arc' | 'fill' | 'stroke' | 'fillText'
  | 'setLineDash' | 'save' | 'restore'
>

/** What the legend column needs of a legend entry (the page's LegendEntry satisfies it). */
export interface PngLegendEntry {
  label: string
  color: string
  count: number
}

export const PNG_WIDTH = 1600
export const PNG_HEIGHT = 1000
const LEGEND_WIDTH = 320
const MARGIN = 40
const HEADER = 56
const FOOTER = 28

export const PNG_NOTE = 'Map tiles and SA homes are not included in this picture: store pins, territories and legend only.'

/** `<exportName>-<PHT date>.png`; the date comes from the server (invariant 5), never from a clock here. */
export const pngFileName = (exportName: string, today: string): string => `${exportName}-${today}.png`

interface Plot {
  x: number
  y: number
  w: number
  h: number
}

const mercY = (lat: number): number => Math.log(Math.tan(Math.PI / 4 + (Math.max(-85, Math.min(85, lat)) * Math.PI) / 360))

/** Fits every point of the model into `plot` with web-mercator spacing (the shapes match what the map shows). */
export function makeProjector(points: readonly LatLngTuple[], plot: Plot): (p: LatLngTuple) => { x: number; y: number } {
  if (points.length === 0) return () => ({ x: plot.x + plot.w / 2, y: plot.y + plot.h / 2 })
  const xs = points.map((p) => p[1])
  const ys = points.map((p) => mercY(p[0]))
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minY = Math.min(...ys)
  const maxY = Math.max(...ys)
  // Longitude in radians so both axes share a unit; a single point (zero span) is centred.
  const spanX = ((maxX - minX) * Math.PI) / 180
  const spanY = maxY - minY
  const scale = Math.min(spanX > 0 ? plot.w / spanX : Infinity, spanY > 0 ? plot.h / spanY : Infinity)
  const k = Number.isFinite(scale) ? scale : 1
  const offX = plot.x + (plot.w - spanX * k) / 2
  const offY = plot.y + (plot.h - spanY * k) / 2
  return ([lat, lng]) => ({
    x: offX + (((lng - minX) * Math.PI) / 180) * k,
    y: offY + (maxY - mercY(lat)) * k,
  })
}

export interface DrawOptions {
  title: string
  legend: readonly PngLegendEntry[]
  width?: number
  height?: number
}

export function drawTerritoryPng(ctx: PngContext, model: TerritoryMapModel, opts: DrawOptions): void {
  const width = opts.width ?? PNG_WIDTH
  const height = opts.height ?? PNG_HEIGHT
  ctx.save()
  ctx.globalAlpha = 1
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, width, height)

  ctx.fillStyle = '#111827'
  ctx.font = '600 22px system-ui, sans-serif'
  ctx.textBaseline = 'top'
  ctx.textAlign = 'left'
  ctx.fillText(opts.title, MARGIN, 18)

  const plot: Plot = { x: MARGIN, y: HEADER, w: width - LEGEND_WIDTH - MARGIN * 2, h: height - HEADER - FOOTER - MARGIN / 2 }
  ctx.strokeStyle = '#d1d5db'
  ctx.lineWidth = 1
  ctx.setLineDash([])
  ctx.strokeRect(plot.x, plot.y, plot.w, plot.h)

  const inner: Plot = { x: plot.x + 24, y: plot.y + 24, w: plot.w - 48, h: plot.h - 48 }
  const all: LatLngTuple[] = [
    ...model.pins.map((p) => p.position),
    ...model.polygons.flatMap((p) => p.points),
  ]
  const project = makeProjector(all, inner)

  for (const poly of model.polygons) {
    if (poly.points.length < 3) continue
    ctx.beginPath()
    poly.points.forEach((pt, i) => {
      const { x, y } = project(pt)
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    })
    ctx.closePath()
    ctx.globalAlpha = poly.faded ? 0.04 : 0.14
    ctx.fillStyle = poly.color
    ctx.fill()
    ctx.globalAlpha = poly.faded ? 0.3 : 0.8
    ctx.strokeStyle = poly.color
    ctx.lineWidth = 1.5
    ctx.stroke()
  }
  for (const pin of model.pins) {
    const { x, y } = project(pin.position)
    if (pin.moved) {
      ctx.globalAlpha = pin.faded ? 0.3 : 0.95
      ctx.strokeStyle = pin.color
      ctx.lineWidth = 3
      ctx.beginPath()
      ctx.arc(x, y, 12, 0, Math.PI * 2)
      ctx.stroke()
    }
    ctx.globalAlpha = pin.faded ? 0.25 : 0.9
    ctx.fillStyle = pin.color
    ctx.beginPath()
    ctx.arc(x, y, 6, 0, Math.PI * 2)
    ctx.fill()
    ctx.globalAlpha = pin.faded ? 0.4 : 1
    ctx.strokeStyle = pin.needsReview ? '#b45309' : '#ffffff'
    ctx.lineWidth = pin.needsReview ? 2.5 : 1
    ctx.setLineDash(pin.needsReview ? [3, 3] : [])
    ctx.stroke()
    ctx.setLineDash([])
  }
  ctx.globalAlpha = 1

  // Legend column.
  const lx = width - LEGEND_WIDTH - MARGIN + 24
  ctx.textBaseline = 'middle'
  ctx.font = '600 14px system-ui, sans-serif'
  ctx.fillStyle = '#6b7280'
  ctx.fillText('LEGEND', lx, HEADER + 14)
  ctx.font = '14px system-ui, sans-serif'
  const rowH = 24
  const maxRows = Math.max(1, Math.floor((plot.h - 40) / rowH))
  opts.legend.slice(0, maxRows).forEach((e, i) => {
    const y = HEADER + 44 + i * rowH
    ctx.fillStyle = e.color
    ctx.beginPath()
    ctx.arc(lx + 6, y, 6, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#111827'
    ctx.fillText(`${e.label} (${e.count})`, lx + 20, y)
  })
  if (opts.legend.length > maxRows) {
    ctx.fillStyle = '#6b7280'
    ctx.fillText(`+ ${opts.legend.length - maxRows} more`, lx, HEADER + 44 + maxRows * rowH)
  }

  ctx.fillStyle = '#6b7280'
  ctx.font = '12px system-ui, sans-serif'
  ctx.textBaseline = 'alphabetic'
  ctx.fillText(PNG_NOTE, MARGIN, height - 12)
  ctx.restore()
}
