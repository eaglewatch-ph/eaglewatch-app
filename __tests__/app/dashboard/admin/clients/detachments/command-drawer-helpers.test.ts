import { describe, it, expect } from 'vitest'
import { formatManhourDelta, formatHeadcountFill, formatAugmentationNote, drawerMddbdoFrom } from '@/app/dashboard/admin/clients/detachments/command-drawer-helpers'
import type { CoverageEntry } from '@/lib/detachments/coverage'
import type { PoolAtom } from '@/lib/demand/pool-inputs'
import { computePoolFigures } from '@/lib/demand/relievers'

describe('formatManhourDelta', () => {
  it('returns the no-period state for null', () => {
    expect(formatManhourDelta(null)).toEqual({ text: 'No active period', tone: 'none', temporaryLabel: null })
  })
  it('labels a positive delta as over authorized', () => {
    expect(formatManhourDelta({ deltaHrs: 46, temporaryHrs: 0 }))
      .toEqual({ text: '46 hrs over authorized', tone: 'over', temporaryLabel: null })
  })
  it('labels a negative delta as under authorized (absolute value)', () => {
    expect(formatManhourDelta({ deltaHrs: -46, temporaryHrs: 0 }))
      .toEqual({ text: '46 hrs under authorized', tone: 'under', temporaryLabel: null })
  })
  it('treats an exact zero as on target', () => {
    expect(formatManhourDelta({ deltaHrs: 0, temporaryHrs: 0 }))
      .toEqual({ text: 'On target', tone: 'ontarget', temporaryLabel: null })
  })
  it('rounds sub-unit magnitudes to on target', () => {
    expect(formatManhourDelta({ deltaHrs: 0.4, temporaryHrs: 0 }))
      .toEqual({ text: 'On target', tone: 'ontarget', temporaryLabel: null })
    expect(formatManhourDelta({ deltaHrs: -0.4, temporaryHrs: 0 }))
      .toEqual({ text: 'On target', tone: 'ontarget', temporaryLabel: null })
  })
  it('labels a positive temporary figure as augmentation (tenant-paid)', () => {
    expect(formatManhourDelta({ deltaHrs: 0, temporaryHrs: 36 }))
      .toEqual({ text: 'On target', tone: 'ontarget', temporaryLabel: '+36.0 hrs Augmentation (tenant-paid)' })
  })
  it('labels a negative temporary figure as a temporary reduction', () => {
    expect(formatManhourDelta({ deltaHrs: 0, temporaryHrs: -12 }))
      .toEqual({ text: 'On target', tone: 'ontarget', temporaryLabel: '-12.0 hrs Temporary reduction' })
  })
  it('hides the temporary label when the figure is (near) zero', () => {
    expect(formatManhourDelta({ deltaHrs: 5, temporaryHrs: 0 }).temporaryLabel).toBeNull()
  })
})

describe('formatHeadcountFill', () => {
  it('reads a surplus as on day-off (rotation), tone ok', () => {
    expect(formatHeadcountFill(180, 145)).toEqual({ text: '180 on duty · 35 on day-off', tone: 'ok' })
  })
  it('reads a shortfall as lacking, tone short', () => {
    expect(formatHeadcountFill(144, 145)).toEqual({ text: '144 on duty · 1 lacking', tone: 'short' })
  })
  it('reads an exact match as fully manned, tone ok', () => {
    expect(formatHeadcountFill(145, 145)).toEqual({ text: '145 on duty · fully manned', tone: 'ok' })
  })
  it('handles a zero-authorized detachment as surplus', () => {
    expect(formatHeadcountFill(3, 0)).toEqual({ text: '3 on duty · 3 on day-off', tone: 'ok' })
  })
})

describe('formatAugmentationNote', () => {
  it('returns null when there is no augmentation', () => {
    expect(formatAugmentationNote(0, 0)).toBeNull()
  })
  it('notes both shifts when both are augmented (Store 126 sample)', () => {
    expect(formatAugmentationNote(1, 1)).toBe('incl. 1 DS · 1 NS augmentation')
  })
  it('notes only DS when only the day shift is augmented', () => {
    expect(formatAugmentationNote(2, 0)).toBe('incl. 2 DS augmentation')
  })
  it('notes only NS when only the night shift is augmented', () => {
    expect(formatAugmentationNote(0, 3)).toBe('incl. 3 NS augmentation')
  })
  it('names a temporary reduction (negative) instead of dropping it', () => {
    expect(formatAugmentationNote(-1, 0)).toBe('1 DS temporarily reduced')
    expect(formatAugmentationNote(2, -1)).toBe('incl. 2 DS augmentation; 1 NS temporarily reduced')
  })
})

describe('drawerMddbdoFrom (pooled MDDBDO, spec §4)', () => {
  const atom: PoolAtom = {
    mainId: 'M', memberIds: ['M', 'S'], relieverRatio: '5:1', k: 5,
    regDs: 4, regNs: 2, augDs: 0, augNs: 0,
    weekPeakDs: 5, weekPeakNs: 3, weekRedDs: 0, weekRedNs: 0, weekRed: 0, todayRedDs: 1, todayRedNs: 0,
    onDuty: 8, incoming: 0,
  }
  const f = computePoolFigures(atom)
  const base = { authorized: 6, onDuty: 8, incoming: 0, relievers: f, atom }

  it('an own entry reads R, A, W and K off the pool figures', () => {
    const e: CoverageEntry = { kind: 'own', detachmentId: 'M', mainId: 'M', memberIds: ['M', 'S'], subIds: ['S'], ...base }
    // R = 5+3 = 8, A = cushion = 8-6 = 2, W = 1, K = 5 → 8 / (2 + 1/5)
    expect(drawerMddbdoFrom(e)).toEqual({ value: f.mddbdo, state: f.mddbdoState, k: 5, R: 8, A: 2, W: 1 })
    expect(f.mddbdo).toBeCloseTo(8 / 2.2, 9)
  })

  it('a null K stays null (no target line), the value stays null', () => {
    const noK = computePoolFigures({ ...atom, k: null, relieverRatio: null })
    const e: CoverageEntry = { kind: 'own', detachmentId: 'M', mainId: 'M', memberIds: ['M'], subIds: [], ...base, relievers: noK }
    expect(drawerMddbdoFrom(e)).toMatchObject({ value: null, state: 'undefined', k: null })
  })

  it('a pooled sub has no MDDBDO box of its own: only the main name', () => {
    const e: CoverageEntry = {
      kind: 'pooled', detachmentId: 'S', mainId: 'M', mainName: 'Main Store',
      own: { authorized: 1, onDuty: 1, incoming: 0 }, pool: base,
    }
    expect(drawerMddbdoFrom(e)).toEqual({ pooledWith: 'Main Store' })
  })

  it('throws when an own entry was read without relievers', () => {
    const e: CoverageEntry = { kind: 'own', detachmentId: 'M', mainId: 'M', memberIds: ['M'], subIds: [], authorized: 1, onDuty: 1, incoming: 0 }
    expect(() => drawerMddbdoFrom(e)).toThrow()
  })
})
