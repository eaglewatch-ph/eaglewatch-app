import { describe, expect, it } from 'vitest'
import { GM_SECTION_ORDER, type GmSectionId } from '@/lib/movements/queue-filter'
import { buildQueueTiles } from '../queue-tiles'

const counts = (over: Partial<Record<GmSectionId, number>> = {}) =>
  Object.fromEntries(GM_SECTION_ORDER.map((id) => [id, over[id] ?? 0])) as Record<GmSectionId, number>
const tile = (t: ReturnType<typeof buildQueueTiles>, key: string) => t.find((x) => x.key === key)!

describe('buildQueueTiles', () => {
  // Catches: the "Waiting" number reading the page's visible rows (10) instead of the section's exact count.
  it('a W row beyond page 1 still counts', () => {
    const t = buildQueueTiles({ countBySection: counts({ rbtd_pending: 23 }), approvedOnDuty: 0, oldestWaiting: { days: 2, sectionId: 'rbtd_pending' } })
    expect(tile(t, 'waiting').value).toBe('23')
    expect(tile(t, 'waiting').targetSectionId).toBe('rbtd_pending')
  })

  // Catches: an approval whose guard is already back counted as work still to do.
  it('an already-on-duty A row is left out of the tile count', () => {
    const t = buildQueueTiles({ countBySection: counts({ approved_back_to_duty: 3 }), approvedOnDuty: 1, oldestWaiting: null })
    expect(tile(t, 'approved').value).toBe('2')
    expect(tile(t, 'approved').hint).toBe('+ 1 already on duty')
    expect(tile(t, 'approved').targetSectionId).toBe('approved_back_to_duty')
  })

  // Catches: tiles that jump to an empty section when the only waiting request is flagged.
  it('a flagged-only queue targets the RBTD flagged list', () => {
    const t = buildQueueTiles({ countBySection: counts({ rbtd_flagged: 1 }), approvedOnDuty: 0, oldestWaiting: { days: 0, sectionId: 'rbtd_flagged' } })
    expect(tile(t, 'waiting').targetSectionId).toBe('rbtd_flagged')
    expect(tile(t, 'flagged').targetSectionId).toBe('rbtd_flagged')
    expect(tile(t, 'flagged').value).toBe('1')
  })

  it('oldest: none waiting shows a dash; days are singular / red from 3', () => {
    const none = buildQueueTiles({ countBySection: counts(), approvedOnDuty: 0, oldestWaiting: null })
    expect(tile(none, 'oldest').value).toBe('—')
    expect(tile(none, 'waiting').targetSectionId).toBeNull()
    expect(tile(buildQueueTiles({ countBySection: counts({ rbtd_pending: 1 }), approvedOnDuty: 0, oldestWaiting: { days: 1, sectionId: 'rbtd_pending' } }), 'oldest')).toMatchObject({ value: '1 day', tone: 'yellow' })
    expect(tile(buildQueueTiles({ countBySection: counts({ rbtd_pending: 1 }), approvedOnDuty: 0, oldestWaiting: { days: 3, sectionId: 'rbtd_pending' } }), 'oldest')).toMatchObject({ value: '3 days', tone: 'red' })
  })

  // Catches: "Oldest waiting: 5 days" jumping to Pending approval (a request filed today) when the 5-day-old one is the flagged return.
  it('oldest jumps to the section that holds the oldest request, not the first non-empty waiting list', () => {
    const t = buildQueueTiles({
      countBySection: counts({ rbtd_pending: 1, rbtd_flagged: 1 }), approvedOnDuty: 0,
      oldestWaiting: { days: 5, sectionId: 'rbtd_flagged' },
    })
    expect(tile(t, 'oldest')).toMatchObject({ value: '5 days', targetSectionId: 'rbtd_flagged' })
    expect(tile(t, 'waiting').targetSectionId).toBe('rbtd_pending')
  })

  // Catches: a failed read showing a confident number (every approved return counted as needing an Assignment Order,
  // a younger request reported as the oldest, an all-clear "0 waiting").
  describe('a read that failed shows a dash, never a made-up number', () => {
    it('the already-on-duty count failed: the Approved tile is unavailable, not the full approved count', () => {
      const t = buildQueueTiles({ countBySection: counts({ approved_back_to_duty: 3 }), approvedOnDuty: null, oldestWaiting: null })
      expect(tile(t, 'approved')).toMatchObject({ value: '—' })
      expect(tile(t, 'approved').hint).toBeUndefined()
    })

    it('an oldest-request read failed: the Oldest tile is unavailable and neutral', () => {
      const t = buildQueueTiles({ countBySection: counts({ rbtd_pending: 2 }), approvedOnDuty: 0, oldestWaiting: 'unavailable' })
      expect(tile(t, 'oldest')).toMatchObject({ value: '—', tone: 'neutral', targetSectionId: null })
      expect(tile(t, 'waiting').value).toBe('2')
    })

    it('a failed waiting / flagged / approved section count makes the tiles that sum it unavailable', () => {
      const t = buildQueueTiles({
        countBySection: counts({ rbtd_pending: 2 }), failedSections: ['rbtd_needs_review', 'flagged', 'approved_back_to_duty'],
        approvedOnDuty: 0, oldestWaiting: null,
      })
      expect(tile(t, 'waiting')).toMatchObject({ value: '—', targetSectionId: null })
      expect(tile(t, 'flagged')).toMatchObject({ value: '—', targetSectionId: null, tone: 'neutral' })
      expect(tile(t, 'approved')).toMatchObject({ value: '—', targetSectionId: null })
    })

    it('a failed section that no tile reads leaves the tiles alone', () => {
      const t = buildQueueTiles({ countBySection: counts({ rbtd_pending: 2 }), failedSections: ['cancelled'], approvedOnDuty: 0, oldestWaiting: null })
      expect(tile(t, 'waiting').value).toBe('2')
    })
  })
})
