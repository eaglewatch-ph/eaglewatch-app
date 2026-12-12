import { describe, expect, it } from 'vitest'
import { convexHull, haversineKm } from '../geo'

const p = (lat: number, lng: number) => ({ lat, lng })

describe('haversineKm', () => {
  it('is 0 for an identical point', () => {
    expect(haversineKm(p(14.5, 121), p(14.5, 121))).toBe(0)
  })

  it('treats one degree of latitude as about 111.19 km', () => {
    expect(haversineKm(p(14, 121), p(15, 121))).toBeCloseTo(111.19, 1)
  })

  it('is symmetric', () => {
    const a = p(14.5995, 120.9842)
    const b = p(15.4817, 120.9715)
    expect(haversineKm(a, b)).toBeCloseTo(haversineKm(b, a), 9)
  })

  it('shrinks east-west distance with latitude', () => {
    const equator = haversineKm(p(0, 120), p(0, 121))
    const manila = haversineKm(p(14.6, 120), p(14.6, 121))
    expect(manila).toBeLessThan(equator)
    expect(manila).toBeCloseTo(equator * Math.cos((14.6 * Math.PI) / 180), 0)
  })
})

describe('convexHull', () => {
  it('returns [] for fewer than 3 points', () => {
    expect(convexHull([])).toEqual([])
    expect(convexHull([p(1, 1)])).toEqual([])
    expect(convexHull([p(1, 1), p(2, 2)])).toEqual([])
  })

  it('collapses duplicates before counting', () => {
    expect(convexHull([p(1, 1), p(1, 1), p(2, 2), p(2, 2), p(1, 1)])).toEqual([])
    const tri = convexHull([p(0, 0), p(0, 4), p(4, 0), p(0, 0), p(4, 0)])
    expect(tri).toHaveLength(3)
  })

  it('returns [] for collinear points', () => {
    expect(convexHull([p(0, 0), p(1, 1), p(2, 2), p(3, 3)])).toEqual([])
    expect(convexHull([p(5, 0), p(5, 1), p(5, 2)])).toEqual([])
  })

  it('keeps 4 vertices of a square and drops the interior point', () => {
    const hull = convexHull([p(0, 0), p(0, 10), p(10, 10), p(10, 0), p(5, 5)])
    expect(hull).toHaveLength(4)
    expect(hull).not.toContainEqual(p(5, 5))
  })

  it('drops points that lie on an edge (strict cross product)', () => {
    const hull = convexHull([p(0, 0), p(0, 5), p(0, 10), p(10, 10), p(10, 0)])
    expect(hull).toHaveLength(4)
    expect(hull).not.toContainEqual(p(0, 5))
  })

  it('does not depend on input order', () => {
    const pts = [p(0, 0), p(0, 10), p(10, 10), p(10, 0), p(5, 5), p(2, 7), p(8, 3)]
    const expected = convexHull(pts)
    expect(convexHull([...pts].reverse())).toEqual(expected)
    expect(convexHull([pts[3], pts[5], pts[0], pts[6], pts[2], pts[4], pts[1]])).toEqual(expected)
  })

  it('does not mutate its input', () => {
    const pts = [p(3, 3), p(0, 0), p(0, 4), p(4, 0)]
    const copy = pts.map((x) => ({ ...x }))
    convexHull(pts)
    expect(pts).toEqual(copy)
  })

  it('handles 500 random points quickly and returns a convex polygon', () => {
    let seed = 12345
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) % 4294967296
      return seed / 4294967296
    }
    const pts = Array.from({ length: 500 }, () => p(10 + rnd() * 8, 118 + rnd() * 8))
    const t0 = performance.now()
    const hull = convexHull(pts)
    expect(performance.now() - t0).toBeLessThan(200)
    expect(hull.length).toBeGreaterThanOrEqual(3)
    // Every turn along the returned ring is the same direction (strictly convex).
    const turns = hull.map((a, i) => {
      const b = hull[(i + 1) % hull.length]
      const c = hull[(i + 2) % hull.length]
      return (b.lng - a.lng) * (c.lat - a.lat) - (b.lat - a.lat) * (c.lng - a.lng)
    })
    expect(turns.every((t) => t > 0) || turns.every((t) => t < 0)).toBe(true)
    // And every input point is inside or on the ring.
    for (const q of pts) {
      for (let i = 0; i < hull.length; i++) {
        const a = hull[i]
        const b = hull[(i + 1) % hull.length]
        const side = (b.lng - a.lng) * (q.lat - a.lat) - (b.lat - a.lat) * (q.lng - a.lng)
        expect(side * Math.sign(turns[0])).toBeGreaterThanOrEqual(-1e-9)
      }
    }
  })
})
