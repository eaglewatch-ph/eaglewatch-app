import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  ACCESSIBILITY_LIST_LIMIT, getAccessibilityReport, listAccessibilityReports, toAccessibilityDetail, toAccessibilityRow,
} from '../read'

const raw = (over: Record<string, unknown> = {}) => ({
  id: 'r1', created_at: '2026-09-01T02:00:00Z', report_type: 'single_post', review_status: 'approved', overall_rating: 7,
  stores: { name: 'Alpha Store' }, employees: { full_name: 'Santos, Sally' },
  ramp_present: true, ramp_compliant: false, parking_present: true, parking_compliant: true,
  restroom_present: false, restroom_compliant: false, signage_present: false, signage_compliant: false,
  elevator_present: true, elevator_compliant: true,
  observations: 'Ramp is steep', recommendations: null, reviewer_notes: 'ok', photo_url: 'https://x.supabase.co/storage/v1/object/public/photos/x/p.jpg',
  ...over,
})

describe('toAccessibilityRow', () => {
  it('maps a full row', () => {
    expect(toAccessibilityRow(raw())).toEqual({
      id: 'r1', createdAt: '2026-09-01T02:00:00Z', reportType: 'single_post', storeName: 'Alpha Store', saName: 'Santos, Sally',
      reviewStatus: 'approved', overallRating: 7,
    })
  })
  it('a NULL store (store deleted, ON DELETE SET NULL) and a missing SA map to null, not a crash', () => {
    const row = toAccessibilityRow(raw({ stores: null, employees: null, overall_rating: null }))
    expect(row.storeName).toBeNull()
    expect(row.saName).toBeNull()
    expect(row.overallRating).toBeNull()
  })
  it('tolerates an embed that arrives as an array or without a name', () => {
    expect(toAccessibilityRow(raw({ stores: [{ name: 'Beta' }], employees: {} }))).toMatchObject({ storeName: 'Beta', saName: null })
  })
  it('keeps a detachment report_type', () => {
    expect(toAccessibilityRow(raw({ report_type: 'detachment' })).reportType).toBe('detachment')
  })
})

describe('toAccessibilityDetail', () => {
  it('maps the five present/compliant pairs and the free-text fields', () => {
    const d = toAccessibilityDetail(raw())
    expect(d.checklist.map((c) => [c.label, c.present, c.compliant])).toEqual([
      ['Ramp', true, false], ['Accessible Parking', true, true], ['Accessible Restroom', false, false],
      ['Accessibility Signage', false, false], ['Elevator', true, true],
    ])
    expect(d).toMatchObject({ observations: 'Ramp is steep', recommendations: null, reviewerNotes: 'ok' })
    expect(d.photoUrl).toBe('/media/photos/x/p.jpg')
  })
  it('keeps only an http(s) photo link', () => {
    expect(toAccessibilityDetail(raw({ photo_url: 'javascript:alert(1)' })).photoUrl).toBeNull()
    expect(toAccessibilityDetail(raw({ photo_url: null })).photoUrl).toBeNull()
  })
  it('a detail with a NULL store still maps', () => {
    expect(toAccessibilityDetail(raw({ stores: null })).storeName).toBeNull()
  })
})

/** A thenable query chain that records the calls and resolves to `result`. */
function client(result: { data?: unknown; error?: unknown; status?: number }) {
  const calls: Array<[string, unknown[]]> = []
  const chain: Record<string, unknown> = {}
  for (const m of ['select', 'order', 'limit', 'eq', 'maybeSingle']) {
    chain[m] = (...a: unknown[]) => { calls.push([m, a]); return chain }
  }
  chain.then = (res: (v: unknown) => unknown) => Promise.resolve({ status: 200, error: null, ...result }).then(res)
  const from = vi.fn(() => chain)
  return { sb: { from } as unknown as SupabaseClient, calls, from }
}

describe('listAccessibilityReports', () => {
  it('reads newest first with a unique tiebreak and a limit', async () => {
    const { sb, calls, from } = client({ data: [raw()] })
    const out = await listAccessibilityReports(sb)
    expect(from).toHaveBeenCalledWith('sa_accessibility_reports')
    expect(out.error).toBe(false)
    expect(out.rows).toHaveLength(1)
    expect(calls).toContainEqual(['order', ['created_at', { ascending: false }]])
    expect(calls).toContainEqual(['order', ['id', { ascending: false }]])
    expect(calls).toContainEqual(['limit', [ACCESSIBILITY_LIST_LIMIT]])
  })
  it('a read error is { rows: [], error: true }, never an empty list', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb } = client({ data: null, error: { code: 'XX000', message: 'boom with personal text' } })
    expect(await listAccessibilityReports(sb)).toEqual({ rows: [], error: true })
    // constant message + allowlisted code only, never the error's own text
    expect(JSON.stringify(spy.mock.calls)).not.toContain('personal text')
    spy.mockRestore()
  })
  it('a status-0 (network) failure is an error too', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb } = client({ data: null, error: null, status: 0 })
    expect(await listAccessibilityReports(sb)).toEqual({ rows: [], error: true })
    spy.mockRestore()
  })
})

describe('getAccessibilityReport', () => {
  const ID = '123e4567-e89b-12d3-a456-426614174000'
  it('returns the detail for a found id', async () => {
    const { sb, calls } = client({ data: raw() })
    const d = await getAccessibilityReport(sb, ID)
    expect(d?.id).toBe('r1')
    expect(calls).toContainEqual(['eq', ['id', ID]])
  })
  it('an unknown id is null', async () => {
    const { sb } = client({ data: null })
    expect(await getAccessibilityReport(sb, ID)).toBeNull()
  })
  it('a non-UUID id is null without querying or logging (Postgres would reject the uuid cast, 22P02)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb, from } = client({ data: null, error: { code: '22P02', message: 'invalid input syntax for type uuid' } })
    for (const bad of ['abc', '', 'r1', '123e4567-e89b-12d3-a456-42661417400', "x'; drop table--"]) {
      expect(await getAccessibilityReport(sb, bad)).toBeNull()
    }
    expect(from).not.toHaveBeenCalled()
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })
  it('a read error throws a constant message (the page shows fixed retry text), it is not a 404', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { sb } = client({ data: null, error: { code: 'XX000', message: 'boom' } })
    await expect(getAccessibilityReport(sb, ID)).rejects.toThrow('accessibility archive detail read failed')
    spy.mockRestore()
  })
})
