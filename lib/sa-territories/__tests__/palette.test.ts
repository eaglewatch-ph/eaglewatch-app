import { describe, expect, it } from 'vitest'
import {
  NEEDS_REVIEW_COLOR,
  TBD_COLOR,
  UNASSIGNED_COLOR,
  buildPalette,
  colorForAssignee,
  hueOf,
} from '../palette'

const ids = (n: number) => Array.from({ length: n }, (_, i) => `emp-${String(i).padStart(3, '0')}`)

describe('buildPalette', () => {
  it('is deterministic and independent of input order', () => {
    const a = buildPalette(['c', 'a', 'b'])
    const b = buildPalette(['b', 'c', 'a'])
    expect([...a.entries()]).toEqual([...b.entries()])
    expect(buildPalette(['c', 'a', 'b']).get('a')).toBe(a.get('a'))
  })

  it('assigns by sorted employee id and ignores duplicates', () => {
    const p = buildPalette(['b', 'a', 'a', 'c'])
    expect(p.size).toBe(3)
    const solo = buildPalette(['a'])
    expect(p.get('a')).toBe(solo.get('a'))
  })

  it('gives at least 12 distinct hues for 12 SAs', () => {
    const p = buildPalette(ids(12))
    const hues = new Set([...p.values()].map((c) => Math.round(hueOf(c))))
    expect(hues.size).toBeGreaterThanOrEqual(12)
    expect(new Set(p.values()).size).toBe(12)
  })

  it('keeps colours distinct beyond 12 SAs', () => {
    const p = buildPalette(ids(30))
    expect(new Set(p.values()).size).toBe(30)
  })

  it('never hands out the reserved greys', () => {
    const colors = [...buildPalette(ids(40)).values()]
    for (const grey of [UNASSIGNED_COLOR, TBD_COLOR, NEEDS_REVIEW_COLOR]) expect(colors).not.toContain(grey)
  })

  it('returns valid hex colours', () => {
    for (const c of buildPalette(ids(15)).values()) expect(c).toMatch(/^#[0-9a-f]{6}$/)
  })
})

describe('colorForAssignee', () => {
  const palette = buildPalette(['a', 'b'])

  it('uses the SA colour, fixed greys for unassigned / TBD / review', () => {
    expect(colorForAssignee(palette, { kind: 'sa', employeeId: 'a' })).toBe(palette.get('a'))
    expect(colorForAssignee(palette, { kind: 'unassigned' })).toBe(UNASSIGNED_COLOR)
    expect(colorForAssignee(palette, { kind: 'label', label: 'New SA - Reyes' })).toBe(TBD_COLOR)
    expect(colorForAssignee(palette, { kind: 'needs_review' })).toBe(NEEDS_REVIEW_COLOR)
  })

  it('falls back to Unassigned grey for an SA missing from the palette', () => {
    expect(colorForAssignee(palette, { kind: 'sa', employeeId: 'zzz' })).toBe(UNASSIGNED_COLOR)
  })

  it('keeps the greys distinct from each other', () => {
    expect(new Set([UNASSIGNED_COLOR, TBD_COLOR, NEEDS_REVIEW_COLOR]).size).toBe(3)
  })
})
