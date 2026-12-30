// lib/post-proposals/apply-preview.test.ts
import { describe, it, expect } from 'vitest'
import { applyItemsToPosts } from './apply-preview'
import type { LivePost, ProposalItem } from './types'

const live = (o: Partial<LivePost>): LivePost => ({
  id: 'p1', post_code: 'P1', post_name: 'Lobby', display_order: 10, shift_filter: 'DS', command_role: null,
  days_active: ['monday','tuesday','wednesday','thursday','friday','saturday','sunday'], post_type: 'permanent',
  is_active: true, updated_at: 't', area_id: null, ds_start: null, ds_end: null, ns_start: null, ns_end: null, ...o,
})
const item = (o: Partial<ProposalItem>): ProposalItem => ({
  clientKey: 'k', op: 'create', post_id: null, expected_updated_at: null, sort_order: 0,
  post_code: 'X', post_name: 'X', shift_filter: 'DS', command_role: null,
  days_active: ['monday'], post_type: 'permanent', area_id: null, area_name: null,
  ds_start: null, ds_end: null, ns_start: null, ns_end: null, note: null, ...o,
})

describe('applyItemsToPosts', () => {
  it('creates, updates and deactivates', () => {
    const out = applyItemsToPosts([live({ id: 'p1' }), live({ id: 'p2', post_code: 'P2' })], [
      item({ op: 'create', post_code: 'P3' }),
      item({ op: 'update', post_id: 'p1', post_code: 'P1', post_name: 'Renamed', days_active: ['sunday'] }),
      item({ op: 'deactivate', post_id: 'p2', note: 'closed' }),
    ])
    expect(out.map(p => [p.post_code, p.is_active, p.post_name])).toEqual([
      ['P1', true, 'Renamed'], ['P2', false, 'Lobby'], ['P3', true, 'X'],
    ])
  })

  it('ignores an update for a post that is not in the live set', () => {
    expect(applyItemsToPosts([], [item({ op: 'update', post_id: 'ghost' })])).toEqual([])
  })

  // Deviation #1: an `update` item's post_type/shift_filter/post_code/post_name/
  // days_active may be null at runtime (the DB CHECK only forces `create` items
  // to populate them) — applyItemsToPosts must COALESCE to the live post's value,
  // matching the SQL twin, not assign the null straight through.
  it('falls back to the live post value when an update item carries a null post_type', () => {
    const out = applyItemsToPosts(
      [live({ id: 'p1', post_type: 'permanent' })],
      [item({ op: 'update', post_id: 'p1', post_type: null as never })],
    )
    expect(out[0].post_type).toBe('permanent')
  })

  it('falls back to the live post value when an update item carries a null shift_filter', () => {
    const out = applyItemsToPosts(
      [live({ id: 'p1', shift_filter: 'DS' })],
      [item({ op: 'update', post_id: 'p1', shift_filter: null as never })],
    )
    expect(out[0].shift_filter).toBe('DS')
  })

  it('falls back to the live post value when an update item carries null post_code/post_name/days_active', () => {
    const out = applyItemsToPosts(
      [live({ id: 'p1', post_code: 'P1', post_name: 'Lobby', days_active: ['monday', 'tuesday'] })],
      [item({
        op: 'update', post_id: 'p1',
        post_code: null as never, post_name: null as never, days_active: null as never,
      })],
    )
    expect(out[0].post_code).toBe('P1')
    expect(out[0].post_name).toBe('Lobby')
    expect(out[0].days_active).toEqual(['monday', 'tuesday'])
  })

  // Mirror-image asymmetry: command_role / ds_start / ds_end / ns_start / ns_end
  // are assigned UNCONDITIONALLY on an update — a null here means "clear it",
  // not "unchanged". No fallback to the live post's value.
  it('clears command_role and duty windows on update instead of falling back', () => {
    const out = applyItemsToPosts(
      [live({ id: 'p1', command_role: 'dc', ds_start: '07:00', ds_end: '19:00' })],
      [item({ op: 'update', post_id: 'p1', command_role: null, ds_start: null, ds_end: null })],
    )
    expect(out[0].command_role).toBeNull()
    expect(out[0].ds_start).toBeNull()
    expect(out[0].ds_end).toBeNull()
  })
})

describe('applyItemsToPosts: reactivate', () => {
  // Catches: the post missing from the preview (and the headcount), counted twice, given a new id or code, or keeping its old role.
  it('brings the post back once under its own id and code, without its command role', () => {
    const out = applyItemsToPosts([live({ id: 'old', is_active: false, command_role: 'dc' })], [item({ op: 'reactivate', post_id: 'old', post_code: 'OTHER', post_name: 'Back' })])
    expect(out.map(p => [p.id, p.post_code, p.post_name, p.is_active, p.command_role])).toEqual([['old', 'P1', 'Back', true, null]])
  })

  // Catches: "(no area)" previewed as the post's old area while the approval writes none.
  it('shows no area when the item clears it, and the new name when it types one', () => {
    const off = [live({ id: 'old', is_active: false, area_id: 'a1', area_name: 'Area A' })]
    const areaName = (area_name: string | null) => applyItemsToPosts(off, [item({ op: 'reactivate', post_id: 'old', area_id: null, area_name })])[0].area_name
    expect(areaName(null)).toBeNull()
    expect(areaName('Area B')).toBe('Area B')
  })
})
