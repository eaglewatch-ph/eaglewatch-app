import { describe, it, expect } from 'vitest'
import { resolveGuardParam, activeFilterChips, applyFilterOverrides, resolveCopyParam, tabLinkOverrides, COPY_FILTER_OPTIONS, parseRecordStatusFilter, RECORD_STATUS_OPTIONS, chipClearOverrides } from './filter-params'
import { applyRecordFilters } from './records-query'

const UUID_A = '11111111-1111-4111-8111-111111111111'
const UUID_B = '22222222-2222-4222-8222-222222222222'

describe('resolveGuardParam', () => {
  it('prefers ?guard= over the legacy ?remp=', () => {
    expect(resolveGuardParam({ guard: UUID_A, remp: UUID_B })).toBe(UUID_A)
  })

  it('falls back to the legacy ?remp= so #921 profile deep links keep working', () => {
    expect(resolveGuardParam({ remp: UUID_B })).toBe(UUID_B)
  })

  it('rejects a non-uuid so a mangled link degrades to unfiltered', () => {
    expect(resolveGuardParam({ guard: 'not-a-uuid' })).toBeNull()
    expect(resolveGuardParam({})).toBeNull()
  })

  it('falls back to remp when guard is present but malformed', () => {
    expect(resolveGuardParam({ guard: 'nope', remp: UUID_B })).toBe(UUID_B)
  })
})

describe('activeFilterChips', () => {
  it('is empty when nothing is filtered', () => {
    expect(activeFilterChips({ detachment: '', detachmentLabel: '', guard: '', guardLabel: '' })).toEqual([])
  })

  it('names both filters, falling back to a neutral label when the name is unresolved', () => {
    expect(
      activeFilterChips({ detachment: UUID_A, detachmentLabel: 'Store 126', guard: UUID_B, guardLabel: '' }),
    ).toEqual([
      { param: 'detachment', label: 'Detachment: Store 126' },
      { param: 'guard', label: 'Guard: selected guard' },
    ])
  })
})

describe('applyFilterOverrides', () => {
  it('clears every pagination cursor when a filter changes', () => {
    const sp = new URLSearchParams('tab=renewals&page=4&rpage=3&ppage=2&detachment=' + UUID_A)
    applyFilterOverrides(sp, { detachment: UUID_B })
    expect(sp.get('detachment')).toBe(UUID_B)
    expect(sp.get('page')).toBeNull()
    expect(sp.get('rpage')).toBeNull()
    expect(sp.get('ppage')).toBeNull()
    expect(sp.get('tab')).toBe('renewals')
  })

  it('removes a param on an empty or null override', () => {
    const sp = new URLSearchParams('guard=' + UUID_A)
    applyFilterOverrides(sp, { guard: null })
    expect(sp.get('guard')).toBeNull()
  })

  it('drops the legacy remp alias whenever guard is written, so the two cannot disagree', () => {
    const sp = new URLSearchParams('remp=' + UUID_A)
    applyFilterOverrides(sp, { guard: UUID_B })
    expect(sp.get('guard')).toBe(UUID_B)
    expect(sp.get('remp')).toBeNull()
  })

  it('honours an explicit page override instead of clearing it', () => {
    const sp = new URLSearchParams('page=2')
    applyFilterOverrides(sp, { page: '3' })
    expect(sp.get('page')).toBe('3')
  })
})

describe('tabLinkOverrides', () => {
  const href = (qs: string, overrides: Record<string, string | null>) => {
    const sp = new URLSearchParams(qs)
    applyFilterOverrides(sp, tabLinkOverrides(overrides))
    return sp
  }

  it('drops the calendar-only filters (docs / pending / from) on every tab link, with the month and type', () => {
    const sp = href('tab=records&month=2026-11&from=2026-11-13&docs=nbi_clearance&pending=0&type=t1', { tab: 'overview', window: null, type: null, month: null })
    expect(sp.get('tab')).toBe('overview')
    for (const k of ['docs', 'pending', 'from', 'month', 'type']) expect(sp.get(k)).toBeNull()
    const missing = href('tab=records&docs=nbi_clearance&pending=0', { tab: 'missing' })
    expect(missing.get('docs')).toBeNull()
    expect(missing.get('pending')).toBeNull()
  })

  it('keeps unrelated params, including the per-table types mirror and the cross-tab filters', () => {
    const sp = href(`tab=overview&types=medical_cert&detachment=${UUID_A}`, { tab: 'records', window: null, type: null, month: null })
    expect(sp.get('types')).toBe('medical_cert')
    expect(sp.get('detachment')).toBe(UUID_A)
  })

  it('an explicit override of a calendar-only param wins over the clear', () => {
    expect(tabLinkOverrides({ docs: 'drug_test' }).docs).toBe('drug_test')
  })

  it('the All records href built from an Overview URL carrying types does not filter the records', () => {
    const sp = href('types=medical_cert,chest_xray', { tab: 'records', window: null, type: null, month: null })
    const calls: { fn: string; args: unknown[] }[] = []
    const q: Record<string, unknown> = {}
    for (const fn of ['eq', 'neq', 'not', 'or', 'lt', 'lte', 'gte', 'in', 'is']) q[fn] = (...args: unknown[]) => { calls.push({ fn, args }); return q }
    applyRecordFilters(q, Object.fromEntries(sp), '2026-11-13')
    expect(calls.some((c) => c.fn === 'in')).toBe(false)
  })
})

describe('?copy= filter', () => {
  it('accepts exactly the six CopyFilter values', () => {
    for (const v of ['hard_missing', 'soft_missing', 'both_missing', 'promised', 'promise_overdue', 'with_supervisor']) {
      expect(resolveCopyParam({ copy: v })).toBe(v)
    }
    expect(COPY_FILTER_OPTIONS.map((o) => o.value)).toHaveLength(6)
  })
  it('degrades anything else to unfiltered', () => {
    expect(resolveCopyParam({ copy: 'nope' })).toBeNull()
    expect(resolveCopyParam({ copy: '' })).toBeNull()
    expect(resolveCopyParam({})).toBeNull()
  })
  it('adds a chip only for a valid value', () => {
    const base = { detachment: '', detachmentLabel: '', guard: '', guardLabel: '' }
    expect(activeFilterChips({ ...base, copy: 'hard_missing' })).toEqual([{ param: 'copy', label: 'Copies: Hard copy missing' }])
    expect(activeFilterChips({ ...base, copy: 'bogus' })).toEqual([])
  })
  it('a copy override resets the page cursors and a null removes it', () => {
    const sp = new URLSearchParams('page=3&copy=promised')
    applyFilterOverrides(sp, { copy: 'hard_missing' })
    expect(sp.get('copy')).toBe('hard_missing'); expect(sp.get('page')).toBeNull()
    applyFilterOverrides(sp, { copy: null })
    expect(sp.has('copy')).toBe(false)
  })
})

describe('?estatus= guard-status filter', () => {
  const base = { detachment: '', detachmentLabel: '', guard: '', guardLabel: '' }
  // Catches: an old ?includeInactive=1 bookmark changing population once the new filter exists.
  it('the legacy include-inactive flag alone means every status; an explicit estatus wins over it', () => {
    expect(parseRecordStatusFilter({ includeInactive: '1' })).toEqual(RECORD_STATUS_OPTIONS.map((o) => o.value))
    expect(parseRecordStatusFilter({ estatus: 'on_duty', includeInactive: '1' })).toEqual(['on_duty'])
  })
  // Catches: a repeated ?estatus=a&estatus=b (an array at runtime) throwing in .split and taking the whole page down.
  it('a repeated estatus param (array) degrades to the default population instead of throwing', () => {
    expect(parseRecordStatusFilter({ estatus: ['on_duty', 'reserve'] as unknown as string })).toBeNull()
  })
  it('nothing, or only unknown values, is the default population (null)', () => {
    expect(parseRecordStatusFilter({})).toBeNull()
    expect(parseRecordStatusFilter({ estatus: 'bogus,' })).toBeNull()
  })
  // Catches: a narrowed list with no visible sign of it, and a chip whose × leaves the legacy flag standing in for the filter.
  it('chips name the picked statuses; "All statuses" for the legacy flag; clearing also drops the legacy flag', () => {
    expect(activeFilterChips({ ...base, estatus: 'on_duty,reserve' })).toEqual([{ param: 'estatus', label: 'Guard status: On Duty, Reserve' }])
    expect(activeFilterChips({ ...base, includeInactive: '1' })).toEqual([{ param: 'estatus', label: 'Guard status: All statuses' }])
    expect(chipClearOverrides('estatus')).toEqual({ estatus: null, includeInactive: null })
    expect(chipClearOverrides('type')).toEqual({ type: null })
  })
})
