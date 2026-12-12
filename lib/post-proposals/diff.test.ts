// lib/post-proposals/diff.test.ts
import { describe, it, expect } from 'vitest'
import { summarizeDiff, describeDiff } from './diff'
import { WEEKDAYS, type LivePost, type ProposalItem } from './types'

const live = (o: Partial<LivePost>): LivePost => ({
  id: 'p1', post_code: 'P1', post_name: 'Lobby', display_order: 10, shift_filter: 'DS', command_role: null,
  days_active: [...WEEKDAYS], post_type: 'permanent',
  is_active: true, updated_at: 't', area_id: null, ds_start: '07:00:00', ds_end: '19:00:00',
  ns_start: null, ns_end: null, ...o,
})
const item = (o: Partial<ProposalItem>): ProposalItem => ({
  clientKey: 'k', op: 'create', post_id: null, expected_updated_at: null, sort_order: 0,
  post_code: 'X', post_name: 'X', shift_filter: 'DS', command_role: null,
  days_active: ['monday'], post_type: 'permanent', area_id: null, area_name: null,
  ds_start: null, ds_end: null, ns_start: null, ns_end: null, note: null, ...o,
})

describe('summarizeDiff', () => {
  it('summarizes a mixed proposal: creates, an hour change, a cosmetic rename, a deactivation, a new area', () => {
    const liveTable = [
      live({ id: 'p1', ds_start: '07:00:00', ds_end: '19:00:00' }),
      live({ id: 'p2', post_code: 'P2' }),
      live({ id: 'p3', post_code: 'P3' }),
    ]
    const items = [
      item({ clientKey: 'c1', op: 'create', post_code: 'P4', area_id: null, area_name: 'New Wing' }),
      item({ clientKey: 'c2', op: 'create', post_code: 'P5' }),
      item({ clientKey: 'u1', op: 'update', post_id: 'p1', ds_start: '08:00:00', ds_end: '20:00:00' }),
      item({ clientKey: 'u2', op: 'update', post_id: 'p2', post_name: 'Renamed Lobby', ds_start: '07:00:00', ds_end: '19:00:00' }),
      item({ clientKey: 'd1', op: 'deactivate', post_id: 'p3', note: 'closed' }),
    ]
    const summary = summarizeDiff(liveTable, items)
    expect(summary).toEqual({ creates: 2, hourChanges: 1, deactivations: 1, cosmetic: 1, areasNew: ['New Wing'] })
    expect(describeDiff(summary)).toBe('+2 posts · 1 hour change · 1 deactivated · 1 renamed')
  })

  it('counts an update whose duty window differs from live as an hour change', () => {
    const summary = summarizeDiff(
      [live({ id: 'p1', ds_start: '07:00:00', ds_end: '19:00:00' })],
      [item({ clientKey: 'u1', op: 'update', post_id: 'p1', ds_start: '09:00:00', ds_end: '21:00:00' })],
    )
    expect(summary.hourChanges).toBe(1)
    expect(summary.cosmetic).toBe(0)
  })

  it('counts an update with an unchanged window as cosmetic', () => {
    const summary = summarizeDiff(
      [live({ id: 'p1', ds_start: '07:00:00', ds_end: '19:00:00' })],
      [item({ clientKey: 'u1', op: 'update', post_id: 'p1', post_name: 'New Name', ds_start: '07:00:00', ds_end: '19:00:00' })],
    )
    expect(summary.cosmetic).toBe(1)
    expect(summary.hourChanges).toBe(0)
  })

  it('collects distinct areasNew only where area_id is null', () => {
    const summary = summarizeDiff([], [
      item({ clientKey: 'c1', op: 'create', post_code: 'A1', area_id: null, area_name: 'North' }),
      item({ clientKey: 'c2', op: 'create', post_code: 'A2', area_id: null, area_name: 'North' }),
      item({ clientKey: 'c3', op: 'create', post_code: 'A3', area_id: 'existing-area-id', area_name: 'South' }),
    ])
    expect(summary.areasNew).toEqual(['North'])
  })

  it('does not count a deactivate toward hourChanges or cosmetic', () => {
    const summary = summarizeDiff(
      [live({ id: 'p1' })],
      [item({ clientKey: 'd1', op: 'deactivate', post_id: 'p1', note: 'closed' })],
    )
    expect(summary).toEqual({ creates: 0, hourChanges: 0, deactivations: 1, cosmetic: 0, areasNew: [] })
  })
})

describe('describeDiff', () => {
  it('formats a fully mixed summary with correct plurals', () => {
    expect(describeDiff({ creates: 12, hourChanges: 3, deactivations: 1, cosmetic: 2, areasNew: [] }))
      .toBe('+12 posts · 3 hour changes · 1 deactivated · 2 renamed')
  })

  it('uses singular forms for a count of 1', () => {
    expect(describeDiff({ creates: 1, hourChanges: 1, deactivations: 1, cosmetic: 1, areasNew: [] }))
      .toBe('+1 post · 1 hour change · 1 deactivated · 1 renamed')
  })

  it('omits a zero slot instead of printing "+0 posts" etc, for every slot', () => {
    expect(describeDiff({ creates: 0, hourChanges: 2, deactivations: 0, cosmetic: 0, areasNew: [] }))
      .toBe('2 hour changes')
    expect(describeDiff({ creates: 5, hourChanges: 0, deactivations: 0, cosmetic: 0, areasNew: [] }))
      .toBe('+5 posts')
    expect(describeDiff({ creates: 0, hourChanges: 0, deactivations: 1, cosmetic: 0, areasNew: [] }))
      .toBe('1 deactivated')
    expect(describeDiff({ creates: 0, hourChanges: 0, deactivations: 0, cosmetic: 3, areasNew: [] }))
      .toBe('3 renamed')
  })

  it('describes an entirely empty diff', () => {
    expect(describeDiff({ creates: 0, hourChanges: 0, deactivations: 0, cosmetic: 0, areasNew: [] }))
      .toBe('No changes.')
  })
})
