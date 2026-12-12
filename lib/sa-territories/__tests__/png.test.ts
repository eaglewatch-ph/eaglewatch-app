import { describe, expect, it } from 'vitest'
import { drawTerritoryPng, makeProjector, pngFileName, PNG_NOTE, type PngContext } from '../png'
import type { PngLegendEntry as LegendEntry } from '../png'
import type { TerritoryMapModel } from '../view'

// A recording stand-in for a 2D context: method calls are logged with the style in force.
function recorder() {
  const log: { op: string; args: unknown[]; fill: unknown; stroke: unknown; alpha: unknown; dash: unknown }[] = []
  let dash: unknown = []
  const state = { fillStyle: '#000', strokeStyle: '#000', lineWidth: 1, globalAlpha: 1, font: '', textBaseline: 'alphabetic', textAlign: 'left' }
  const ctx = new Proxy(state as unknown as PngContext, {
    get(target, prop: string) {
      if (prop in state) return (state as Record<string, unknown>)[prop]
      return (...args: unknown[]) => {
        if (prop === 'setLineDash') dash = args[0]
        log.push({ op: prop, args, fill: state.fillStyle, stroke: state.strokeStyle, alpha: state.globalAlpha, dash })
      }
    },
    set(_t, prop: string, value) {
      ;(state as Record<string, unknown>)[prop] = value
      return true
    },
  })
  return { ctx, log }
}

const pin = (id: string, lat: number, lng: number, over: Partial<TerritoryMapModel['pins'][number]> = {}): TerritoryMapModel['pins'][number] => ({
  id, name: `Store ${id}`, storeCode: null, position: [lat, lng], key: 'a', saName: 'Ana', color: '#2563eb',
  needsReview: false, needsReviewReason: null, km: null, faded: false, moved: false, movedFrom: null, ...over,
})
const model: TerritoryMapModel = {
  pins: [pin('s1', 14.0, 121.0), pin('s2', 14.2, 121.2, { moved: true, color: '#dc2626' }), pin('s3', 14.1, 121.1, { needsReview: true })],
  homes: [{ key: 'a', name: 'Ana Reyes', position: [14.05, 121.05], approximate: true, color: '#2563eb', faded: false }],
  polygons: [{ key: 'a', name: 'Ana Reyes', color: '#2563eb', points: [[14.0, 121.0], [14.2, 121.2], [14.0, 121.2]], faded: false }],
  lines: [{ key: 'a:s1', color: '#2563eb', from: [14.05, 121.05], to: [14.0, 121.0], faded: false }],
}
const legend: LegendEntry[] = [{ label: 'Ana Reyes', color: '#2563eb', count: 2 }]

describe('pngFileName', () => {
  it('appends the server-provided PHT date', () => {
    expect(pngFileName('territories-region-all-group-all', '2026-11-12')).toBe('territories-region-all-group-all-2026-11-12.png')
  })
})

describe('makeProjector', () => {
  const plot = { x: 10, y: 20, w: 400, h: 300 }
  it('keeps every point inside the plot, north up and east right', () => {
    const pts: [number, number][] = [[14.0, 121.0], [14.2, 121.3], [14.1, 121.1]]
    const proj = makeProjector(pts, plot)
    for (const p of pts) {
      const { x, y } = proj(p)
      expect(x).toBeGreaterThanOrEqual(plot.x - 1e-6)
      expect(x).toBeLessThanOrEqual(plot.x + plot.w + 1e-6)
      expect(y).toBeGreaterThanOrEqual(plot.y - 1e-6)
      expect(y).toBeLessThanOrEqual(plot.y + plot.h + 1e-6)
    }
    expect(proj([14.2, 121.0]).y).toBeLessThan(proj([14.0, 121.0]).y)
    expect(proj([14.0, 121.3]).x).toBeGreaterThan(proj([14.0, 121.0]).x)
  })
  it('centres a single point and survives no points', () => {
    expect(makeProjector([[14, 121]], plot)([14, 121])).toEqual({ x: 210, y: 170 })
    expect(makeProjector([], plot)([14, 121])).toEqual({ x: 210, y: 170 })
  })
})

describe('drawTerritoryPng', () => {
  it('draws the territory, one circle per pin plus a ring for the moved one, the legend and the no-tiles/no-homes note', () => {
    const { ctx, log } = recorder()
    drawTerritoryPng(ctx, model, { title: 'Territories (proposed)', legend })
    const arcs = log.filter((l) => l.op === 'arc')
    // 3 pin discs + 1 moved ring + 1 legend swatch.
    expect(arcs).toHaveLength(5)
    const texts = log.filter((l) => l.op === 'fillText').map((l) => l.args[0])
    expect(texts).toContain('Territories (proposed)')
    expect(texts).toContain('Ana Reyes (2)')
    expect(texts).toContain(PNG_NOTE)
    // The needs-review pin is outlined dashed, in the review colour.
    const review = log.filter((l) => l.op === 'stroke' && l.stroke === '#b45309')
    expect(review).toHaveLength(1)
    expect(review[0].dash).toEqual([3, 3])
    // The shaded territory fills at the model's opacity.
    expect(log.find((l) => l.op === 'fill' && l.alpha === 0.14)).toBeTruthy()
  })

  it('never draws an SA home, its label or a home->store line, even when the model has homes and lines', () => {
    const { ctx, log } = recorder()
    drawTerritoryPng(ctx, model, { title: 'Territories', legend })
    // Home squares were the only strokeRect besides the plot frame; their name label carried "(approx.)".
    const rects = log.filter((l) => l.op === 'strokeRect' || l.op === 'fillRect')
    expect(rects.map((l) => l.op)).toEqual(['fillRect', 'strokeRect']) // white background + plot frame only
    expect(log.some((l) => l.op === 'fillText' && /approx\./.test(String(l.args[0])))).toBe(false)
    // No path ever visits the home position or the line's far end drawn from it.
    expect(log.filter((l) => l.op === 'moveTo' || l.op === 'lineTo')).toHaveLength(model.polygons[0].points.length)
  })

  it('frames the picture on the stores alone, so a far-away home cannot be inferred from the margins', () => {
    const base = recorder()
    drawTerritoryPng(base.ctx, model, { title: 'x', legend })
    const far = recorder()
    const withFarHome: TerritoryMapModel = { ...model, homes: [{ ...model.homes[0], position: [16.5, 123.5] }] }
    drawTerritoryPng(far.ctx, withFarHome, { title: 'x', legend })
    expect(far.log).toEqual(base.log)
  })

  it('draws an empty model without throwing', () => {
    const { ctx } = recorder()
    expect(() => drawTerritoryPng(ctx, { pins: [], homes: [], polygons: [], lines: [] }, { title: 'x', legend: [] })).not.toThrow()
  })

  it('truncates a legend taller than the column with a "+ n more" line', () => {
    const { ctx, log } = recorder()
    const many = Array.from({ length: 80 }, (_, i): LegendEntry => ({ label: `SA ${i}`, color: '#000', count: 1 }))
    drawTerritoryPng(ctx, model, { title: 'x', legend: many })
    expect(log.some((l) => l.op === 'fillText' && /^\+ \d+ more$/.test(String(l.args[0])))).toBe(true)
  })
})
