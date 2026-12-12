// lib/map-lenses/donut.ts
// Pure donut math, generalized from pin-record.ts:clusterDonutArcs so any lens
// can drive cluster + single-pin donuts from a DonutSegment[] composition.
import type { DonutSegment } from './types'

export type DonutArc = { key: string; color: string; len: number; offset: number }

/** Sum many pins' compositions by key; first-seen colour + insertion order win. */
export function sumComposition(children: DonutSegment[][]): DonutSegment[] {
  const byKey = new Map<string, DonutSegment>()
  for (const comp of children) {
    for (const s of comp) {
      const cur = byKey.get(s.key)
      if (cur) cur.count += s.count
      else byKey.set(s.key, { key: s.key, color: s.color, count: s.count })
    }
  }
  return [...byKey.values()]
}

export function dominantSegment(comp: DonutSegment[]): DonutSegment | null {
  let best: DonutSegment | null = null
  for (const s of comp) if (!best || s.count > best.count) best = s
  return best
}

/** DonutSegment[] → SVG stroke-dash arcs around a ring of given circumference. */
export function segmentsToArcs(comp: DonutSegment[], circumference: number): DonutArc[] {
  const total = comp.reduce((a, s) => a + s.count, 0)
  if (total === 0) return []
  const arcs: DonutArc[] = []
  let acc = 0
  for (const s of comp) {
    if (s.count <= 0) continue
    const len = (s.count / total) * circumference
    arcs.push({ key: s.key, color: s.color, len, offset: -acc })
    acc += len
  }
  return arcs
}
