import { describe, expect, it } from 'vitest'
import { CHANGES_WINDOW_DAYS, isWithinChangesWindow } from '../changes'
import { GUIDE_CHANGES, GUIDE_VERSION, SECTIONS, getLatestGuideChange } from '../guard-guide'

describe('isWithinChangesWindow', () => {
  it('is on for the version day and the 14 days after, off from the 15th', () => {
    expect(CHANGES_WINDOW_DAYS).toBe(14)
    expect(isWithinChangesWindow('2026-11-12', '2026-11-12')).toBe(true)
    expect(isWithinChangesWindow('2026-11-12', '2026-11-26')).toBe(true)
    expect(isWithinChangesWindow('2026-11-12', '2026-11-27')).toBe(false)
  })
  it('crosses a month and a year end', () => {
    expect(isWithinChangesWindow('2026-12-25', '2027-01-08')).toBe(true)
    expect(isWithinChangesWindow('2026-12-25', '2027-01-09')).toBe(false)
  })
})

describe('GUIDE_CHANGES ratchet', () => {
  const ids = new Set<string>(SECTIONS.map((s) => s.id))

  it('has the newest entry first and equal to GUIDE_VERSION', () => {
    expect(GUIDE_CHANGES[0].version).toBe(GUIDE_VERSION)
    const versions = GUIDE_CHANGES.map((c) => c.version)
    expect(versions).toEqual([...versions].sort().reverse())
  })

  it.each(GUIDE_CHANGES.map((c) => [c.version, c] as const))('%s: at most 5 items per audience, plain text, real topics', (_v, change) => {
    for (const audience of ['guard', 'supervisor'] as const) {
      expect(change.items.filter((i) => i.audience === audience).length).toBeLessThanOrEqual(5)
    }
    for (const item of change.items) {
      expect(item.text.trim()).not.toBe('')
      if (item.sectionId) expect(ids.has(item.sectionId)).toBe(true)
    }
  })

  it('links a guard line only to a guard topic', () => {
    const guardIds = new Set<string>(SECTIONS.filter((s) => s.audience === 'guard').map((s) => s.id))
    for (const c of GUIDE_CHANGES) for (const i of c.items) if (i.audience === 'guard' && i.sectionId) expect(guardIds.has(i.sectionId)).toBe(true)
  })
})

describe('getLatestGuideChange', () => {
  it('never gives a guard a supervisor item (nor a supervisor topic link)', () => {
    const guard = getLatestGuideChange('guard')!
    expect(guard.items.length).toBeGreaterThan(0)
    expect(guard.items.every((i) => i.audience === 'guard')).toBe(true)
    const supIds = new Set<string>(SECTIONS.filter((s) => s.audience === 'supervisor').map((s) => s.id))
    expect(guard.items.some((i) => i.sectionId && supIds.has(i.sectionId))).toBe(false)
  })
  it('tells only supervisors to file Back to Duty in the app (the guard has no button)', () => {
    const entry = GUIDE_CHANGES.find((c) => c.version === '2026-11-12')!
    expect(entry.items.filter((i) => i.audience === 'guard').some((i) => /Back to Duty/i.test(i.text))).toBe(false)
    const line = entry.items.find((i) => /Back to Duty/i.test(i.text))
    expect(line?.audience).toBe('supervisor')
    expect(line?.sectionId).toBe('sup-back-to-duty')
  })
  it('gives a supervisor both audiences', () => {
    const sup = getLatestGuideChange('supervisor')!
    expect(new Set(sup.items.map((i) => i.audience))).toEqual(new Set(['guard', 'supervisor']))
  })
})
