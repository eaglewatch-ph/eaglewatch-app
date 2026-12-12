import { describe, it, expect } from 'vitest'
import { storeLine, pairRow, dismissedRow } from '../pair-text'

describe('storeLine', () => {
  it('summarises status, created date and activity', () => {
    expect(storeLine('A', { name: 'X', status: 'single_post', created_at: '2026-04-16T10:30:18Z' },
      { onDuty: 1, soundoffs60d: 126, lastSoundoff: '2026-10-07T23:30:00Z', posts: 2 }))
      .toBe('A: single post · created 2026-04-16 · 1 on duty · 126 sound-offs (60 d), last Oct 8, 2026 · 2 posts')
  })
  it('says "none in 60 d" when there are no sound-offs, and handles a missing created date', () => {
    expect(storeLine('B', { name: 'Y', status: 'operational', created_at: null },
      { onDuty: 0, soundoffs60d: 0, lastSoundoff: null, posts: 0 }))
      .toBe('B: operational · created — · 0 on duty · no sound-offs in 60 d · 0 posts')
  })
  it('prints the count without a "last" date when the date is missing (never "no sound-offs")', () => {
    expect(storeLine('A', { name: 'X', status: 'operational', created_at: null },
      { onDuty: 0, soundoffs60d: 3, lastSoundoff: null, posts: 1 }))
      .toBe('A: operational · created — · 0 on duty · 3 sound-offs (60 d) · 1 post')
  })
  it('uses the PHT day for created and last sound-off across midnight', () => {
    expect(storeLine('A', { name: 'X', status: 'single_post', created_at: '2026-05-25T17:32:23Z' },
      { onDuty: 0, soundoffs60d: 1, lastSoundoff: '2026-10-07T16:00:00Z', posts: 0 }))
      .toBe('A: single post · created 2026-05-26 · 0 on duty · 1 sound-off (60 d), last Oct 8, 2026 · 0 posts')
  })
})

const view = {
  key: 'a|b',
  pair: { aId: 'a', bId: 'b', tier: 'possible' as const, score: 0.75, distanceKm: 0, reason: 'Same name plus extra words, 0 m away' },
  a: { id: 'a', name: 'PS Robinsons Plaza Tuguegarao', status: 'single_post', city: null, client_id: 'c', latitude: 1, longitude: 1, created_at: '2026-04-16T00:00:00Z' },
  b: { id: 'b', name: 'PS Tuguegarao', status: 'single_post', city: null, client_id: 'c', latitude: 1, longitude: 1, created_at: '2026-05-25T00:00:00Z' },
}

describe('pairRow', () => {
  it('builds the list row: A ↔ B, link to A, B link, both store lines and the reason', () => {
    const r = pairRow(view, new Map())
    expect(r).toMatchObject({
      id: 'a|b', aId: 'a', bId: 'b', name: 'PS Robinsons Plaza Tuguegarao ↔ PS Tuguegarao',
      href: '/dashboard/admin/clients/detachments/a', bHref: '/dashboard/admin/clients/detachments/b',
    })
    expect(r.subText).toContain('Same name plus extra words, 0 m away')
    expect(r.subText).toContain('A: single post · created 2026-04-16')
    expect(r.subText).toContain('B: single post · created 2026-05-25')
  })

  it('dismissedRow shows the PHT day of dismissal and falls back to "an admin"', () => {
    const r = dismissedRow({ ...view, dismissal: { detachment_a_id: 'a', detachment_b_id: 'b', name_a: 'x', name_b: 'y', note: null, dismissed_by: null, dismissed_at: '2026-10-08T16:30:00Z' }, dismissedByName: null }, new Map())
    expect(r).toMatchObject({ dismissedOn: 'Oct 9, 2026', dismissedBy: 'an admin', note: null })
  })
})

describe('pairRow distance evidence (spec §5: reason · distance or "no pin")', () => {
  it('shows the formatted distance after the reason, independent of the reason text', () => {
    const r = pairRow({ ...view, pair: { ...view.pair, distanceKm: 1.14, reason: 'Very similar name' } }, new Map())
    expect(r.subText).toContain('Very similar name · 1.1 km apart · A: ')
  })
  it('keeps the 0 m reason substring and adds the distance', () => {
    expect(pairRow(view, new Map()).subText).toContain('Same name plus extra words, 0 m away · 0 m apart · A: ')
  })
  it('says "no pin" when the pair has no distance', () => {
    const r = pairRow({ ...view, pair: { ...view.pair, distanceKm: null, reason: 'Same name' } }, new Map())
    expect(r.subText).toContain('Same name · no pin · A: ')
  })
  it('dismissedRow carries the raw dismissed_at ISO unchanged', () => {
    const iso = '2026-10-08T16:30:00.123456+00:00'
    const r = dismissedRow({ ...view, dismissal: { detachment_a_id: 'a', detachment_b_id: 'b', name_a: 'x', name_b: 'y', note: null, dismissed_by: null, dismissed_at: iso }, dismissedByName: null }, new Map())
    expect(r.dismissedAt).toBe(iso)
  })
})
