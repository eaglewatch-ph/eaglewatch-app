// lib/post-proposals/gate.test.ts
import { describe, it, expect } from 'vitest'
import { evaluateGate, sampleDateForDow, suggestIdofEntryId } from './gate'
import { WEEKDAYS, type LivePost, type ProposalItem, type Weekday } from './types'
import type { IdofEntry } from '@/types/master-lists'

const live = (o: Partial<LivePost>): LivePost => ({
  id: 'p1', post_code: 'P1', post_name: 'Lobby', display_order: 10, shift_filter: 'DS', command_role: null,
  days_active: [...WEEKDAYS], post_type: 'permanent',
  is_active: true, updated_at: 't', area_id: null, ds_start: null, ds_end: null, ns_start: null, ns_end: null, ...o,
})
const item = (o: Partial<ProposalItem>): ProposalItem => ({
  clientKey: 'k', op: 'create', post_id: null, expected_updated_at: null, sort_order: 0,
  post_code: 'X', post_name: 'X', shift_filter: 'DS', command_role: null,
  days_active: [...WEEKDAYS], post_type: 'permanent', area_id: null, area_name: null,
  ds_start: null, ds_end: null, ns_start: null, ns_end: null, note: null, ...o,
})

const idof = (o: Partial<IdofEntry>): IdofEntry => ({
  id: 'i1', detachment_id: 'd1', post_assignment: '', request_type: 'increase', shift: 'day',
  post_type: 'permanent', request_date: null, start_date: '2026-01-01', end_date: null, hours_per_day: 12,
  idof_number: null, idof_type: null,
  mon_count: 0, tue_count: 0, wed_count: 0, thu_count: 0, fri_count: 0, sat_count: 0, sun_count: 0,
  mon_ds_count: 0, tue_ds_count: 0, wed_ds_count: 0, thu_ds_count: 0, fri_ds_count: 0, sat_ds_count: 0, sun_ds_count: 0,
  mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0, sun_ns_count: 0,
  remarks: null, attachment_url: null, photo_urls: [], created_at: '', created_by: null,
  flag_missing_data_reason: null,
  ...o,
})

const NON_SUNDAY: Weekday[] = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']

function findCell(cells: ReturnType<typeof evaluateGate>['cells'], shift: 'DS'|'NS', dow: Weekday) {
  const c = cells.find(c => c.shift === shift && c.dow === dow)
  if (!c) throw new Error(`no cell for ${shift} ${dow}`)
  return c
}

describe('evaluateGate', () => {
  it('1. Eton-shaped: 76 DS + 58 NS permanent creates against a matching IDOF all applies', () => {
    const etonIdof = idof({
      shift: 'day', post_type: 'permanent',
      mon_ds_count: 76, tue_ds_count: 76, wed_ds_count: 76, thu_ds_count: 76, fri_ds_count: 76, sat_ds_count: 76, sun_ds_count: 76,
    })
    const etonIdofNs = idof({
      id: 'i2', shift: 'night', post_type: 'permanent',
      mon_ns_count: 58, tue_ns_count: 58, wed_ns_count: 58, thu_ns_count: 58, fri_ns_count: 58, sat_ns_count: 58, sun_ns_count: 58,
    })
    const items: ProposalItem[] = [
      ...Array.from({ length: 76 }, (_, n) => item({ clientKey: `ds${n}`, post_code: `DS-${n + 1}`, shift_filter: 'DS' })),
      ...Array.from({ length: 58 }, (_, n) => item({ clientKey: `ns${n}`, post_code: `NS-${n + 1}`, shift_filter: 'NS' })),
    ]
    const result = evaluateGate({
      live: [], items, idofs: [etonIdof, etonIdofNs], todayStr: '2026-09-14', idofLinked: true,
    })
    expect(result.blocking).toEqual([])
    expect(result.canApprove).toBe(true)
    expect(result.cosmeticOnly).toBe(false)
  })

  it('2. Inoza-shaped Sunday: adding a 7-day DS post blocks only the Sunday cell', () => {
    const inozaIncrease = idof({
      id: 'i1', shift: 'day', post_type: 'permanent',
      mon_ds_count: 8, tue_ds_count: 8, wed_ds_count: 8, thu_ds_count: 8, fri_ds_count: 8, sat_ds_count: 8, sun_ds_count: 8,
    })
    const inozaDecrease = idof({
      id: 'i2', request_type: 'decrease', shift: 'day', post_type: 'permanent',
      sun_ds_count: 2,
    })
    const inozaLive = Array.from({ length: 7 }, (_, n) => live({ id: `p${n + 1}`, post_code: `DS-${n + 1}` }))

    const withSevenDayAdd = evaluateGate({
      live: inozaLive,
      items: [item({ clientKey: 'new', post_code: 'DS-8', shift_filter: 'DS' })],
      idofs: [inozaIncrease, inozaDecrease], todayStr: '2026-09-14', idofLinked: true,
    })
    expect(withSevenDayAdd.blocking).toHaveLength(1)
    expect(withSevenDayAdd.blocking[0].dow).toBe('sunday')
    expect(withSevenDayAdd.blocking[0].shift).toBe('DS')
    expect(withSevenDayAdd.blocking[0].after).toBe(8)
    expect(withSevenDayAdd.blocking[0].authorized).toBe(6)

    const withMonSatAdd = evaluateGate({
      live: inozaLive,
      items: [item({ clientKey: 'new', post_code: 'DS-8', shift_filter: 'DS', days_active: NON_SUNDAY })],
      idofs: [inozaIncrease, inozaDecrease], todayStr: '2026-09-14', idofLinked: true,
    })
    expect(withMonSatAdd.blocking).toEqual([])
  })

  it('3. A pre-existing overshoot is not attributed to a cosmetic rename', () => {
    const inozaIncrease = idof({
      id: 'i1', shift: 'day', post_type: 'permanent',
      mon_ds_count: 8, tue_ds_count: 8, wed_ds_count: 8, thu_ds_count: 8, fri_ds_count: 8, sat_ds_count: 8, sun_ds_count: 8,
    })
    const inozaDecrease = idof({ id: 'i2', request_type: 'decrease', shift: 'day', post_type: 'permanent', sun_ds_count: 2 })
    const inozaLive = Array.from({ length: 7 }, (_, n) => live({ id: `p${n + 1}`, post_code: `DS-${n + 1}` }))

    const result = evaluateGate({
      live: inozaLive,
      items: [item({ op: 'update', clientKey: 'rename', post_id: 'p1', post_name: 'Lobby Renamed' })],
      idofs: [inozaIncrease, inozaDecrease], todayStr: '2026-09-14', idofLinked: true,
    })
    expect(result.blocking).toEqual([])
    expect(result.cosmeticOnly).toBe(true)
    const sunday = findCell(result.cells, 'DS', 'sunday')
    expect(sunday.overshoot).toBe(true)
    expect(sunday.raised).toBe(false)
  })

  it('4. Removing Sunday from one post lowers the Sunday cell without blocking', () => {
    const inozaIncrease = idof({
      id: 'i1', shift: 'day', post_type: 'permanent',
      mon_ds_count: 8, tue_ds_count: 8, wed_ds_count: 8, thu_ds_count: 8, fri_ds_count: 8, sat_ds_count: 8, sun_ds_count: 8,
    })
    const inozaDecrease = idof({ id: 'i2', request_type: 'decrease', shift: 'day', post_type: 'permanent', sun_ds_count: 2 })
    const inozaLive = Array.from({ length: 7 }, (_, n) => live({ id: `p${n + 1}`, post_code: `DS-${n + 1}` }))

    const result = evaluateGate({
      live: inozaLive,
      items: [item({ op: 'update', clientKey: 'trim', post_id: 'p1', days_active: NON_SUNDAY })],
      idofs: [inozaIncrease, inozaDecrease], todayStr: '2026-09-14', idofLinked: true,
    })
    expect(result.blocking).toEqual([])
    const sunday = findCell(result.cells, 'DS', 'sunday')
    expect(sunday.after).toBe(6)
    expect(sunday.shortfall).toBe(false)
  })

  it('5a. DS -> BOTH raises the NS cell it now covers', () => {
    const idofs = [idof({ id: 'i1', shift: 'day', post_type: 'permanent', mon_ds_count: 1 })]
    const result = evaluateGate({
      live: [live({ id: 'p1', shift_filter: 'DS', post_type: 'permanent', days_active: ['monday'] })],
      items: [item({ op: 'update', clientKey: 'u', post_id: 'p1', shift_filter: 'BOTH', days_active: ['monday'] })],
      idofs, todayStr: '2026-09-14', idofLinked: true,
    })
    expect(findCell(result.cells, 'DS', 'monday').raised).toBe(false)
    expect(findCell(result.cells, 'NS', 'monday').raised).toBe(true)
  })

  it('5b. temporary -> permanent raises the permanent count', () => {
    const idofs = [idof({ id: 'i1', shift: 'day', post_type: 'permanent', mon_ds_count: 0 })]
    const result = evaluateGate({
      live: [live({ id: 'p1', shift_filter: 'DS', post_type: 'temporary', days_active: ['monday'] })],
      items: [item({ op: 'update', clientKey: 'u', post_id: 'p1', post_type: 'permanent', days_active: ['monday'] })],
      idofs, todayStr: '2026-09-14', idofLinked: true,
    })
    expect(findCell(result.cells, 'DS', 'monday').raised).toBe(true)
  })

  it('5c. permanent -> temporary lowers and never blocks even over an existing overshoot', () => {
    const idofs = [idof({ id: 'i1', shift: 'day', post_type: 'permanent', mon_ds_count: 0 })]
    const result = evaluateGate({
      live: [live({ id: 'p1', shift_filter: 'DS', post_type: 'permanent', days_active: ['monday'] })],
      items: [item({ op: 'update', clientKey: 'u', post_id: 'p1', post_type: 'temporary', days_active: ['monday'] })],
      idofs, todayStr: '2026-09-14', idofLinked: true,
    })
    const monday = findCell(result.cells, 'DS', 'monday')
    expect(monday.raised).toBe(false)
    expect(result.blocking).toEqual([])
  })

  it('6. an hours change requires an IDOF link before it can approve', () => {
    const idofs = [idof({ id: 'i1', shift: 'day', post_type: 'permanent', mon_ds_count: 1 })]
    const base = {
      live: [live({ id: 'p1', shift_filter: 'DS', post_type: 'permanent', days_active: ['monday'], ds_start: '07:00', ds_end: '19:00' })],
      items: [item({ op: 'update', clientKey: 'u', post_id: 'p1', ds_start: '08:00', ds_end: '19:00', days_active: ['monday'] })],
      idofs, todayStr: '2026-09-14',
    }
    const unlinked = evaluateGate({ ...base, idofLinked: false })
    expect(unlinked.hoursChanged).toBe(true)
    expect(unlinked.needsIdofLink).toBe(true)
    expect(unlinked.canApprove).toBe(false)

    const linked = evaluateGate({ ...base, idofLinked: true })
    expect(linked.needsIdofLink).toBe(false)
    expect(linked.canApprove).toBe(true)
  })

  it('7. sampleDateForDow anchors on the next occurrence of the weekday, today inclusive', () => {
    expect(sampleDateForDow('2026-09-14', 'sunday')).toBe('2026-09-20')
    expect(sampleDateForDow('2026-09-14', 'monday')).toBe('2026-09-14')
  })

  // Deviation #4: the core parity property — an empty items array (no
  // proposed change at all) must produce after === before for every cell and
  // block nothing, regardless of whether the live posts already overshoot.
  it('an empty items array leaves every cell unchanged and blocks nothing', () => {
    const inozaIncrease = idof({
      id: 'i1', shift: 'day', post_type: 'permanent',
      mon_ds_count: 8, tue_ds_count: 8, wed_ds_count: 8, thu_ds_count: 8, fri_ds_count: 8, sat_ds_count: 8, sun_ds_count: 8,
    })
    const inozaDecrease = idof({ id: 'i2', request_type: 'decrease', shift: 'day', post_type: 'permanent', sun_ds_count: 2 })
    const inozaLive = Array.from({ length: 7 }, (_, n) => live({ id: `p${n + 1}`, post_code: `DS-${n + 1}` }))

    const result = evaluateGate({
      live: inozaLive, items: [], idofs: [inozaIncrease, inozaDecrease], todayStr: '2026-09-14', idofLinked: true,
    })
    expect(result.cells).toHaveLength(14)
    for (const c of result.cells) expect(c.after).toBe(c.before)
    expect(result.blocking).toEqual([])
  })

  // --- twin parity with apply_post_proposal's IDOF-provenance clause -------------------
  // These pin the two inputs where the plan's TS and SQL disagreed. See the comment above
  // `hoursChanged` in gate.ts and the matching one in 20260915100100_post_proposal_rpcs.sql.

  it('an update that CLEARS a duty window is an hours change and needs an IDOF link', () => {
    const withWindow = live({ id: 'p1', ds_start: '07:00', ds_end: '19:00' })
    const clearIt = item({ op: 'update', clientKey: 'clear', post_id: 'p1', post_code: 'P1', post_name: 'Lobby' })
    // ds_start/ds_end default to null on the item helper -> this is a clear.
    const r = evaluateGate({ live: [withWindow], items: [clearIt], idofs: [], todayStr: '2026-09-14', idofLinked: false })
    expect(r.hoursChanged).toBe(true)
    expect(r.needsIdofLink).toBe(true)
    expect(r.canApprove).toBe(false)

    const linked = evaluateGate({ live: [withWindow], items: [clearIt], idofs: [], todayStr: '2026-09-14', idofLinked: true })
    expect(linked.needsIdofLink).toBe(false)
  })

  it('a create carrying only an END time still counts as an hours change', () => {
    const r = evaluateGate({
      live: [], items: [item({ clientKey: 'c', ds_end: '19:00' })],
      idofs: [], todayStr: '2026-09-14', idofLinked: false,
    })
    expect(r.hoursChanged).toBe(true)
  })

  it('window-less creates are NOT an hours change, so a seeded table needs no IDOF link', () => {
    const items = Array.from({ length: 12 }, (_, n) => item({ clientKey: `c${n}`, post_code: `DS-${n}` }))
    const r = evaluateGate({ live: [], items, idofs: [], todayStr: '2026-09-14', idofLinked: false })
    expect(r.hoursChanged).toBe(false)
    expect(r.needsIdofLink).toBe(false)
  })

  it('a deactivation is never an hours change', () => {
    const withWindow = live({ id: 'p1', ds_start: '07:00', ds_end: '19:00' })
    const r = evaluateGate({
      live: [withWindow],
      items: [item({ op: 'deactivate', clientKey: 'd', post_id: 'p1', note: 'post closed' })],
      idofs: [], todayStr: '2026-09-14', idofLinked: false,
    })
    expect(r.hoursChanged).toBe(false)
    expect(r.hasDeactivation).toBe(true)
  })
})

// Catches: the Apply dialog and the review panel offering a lapsed, future or temporary IDOF as the reason for an hours change.
describe('suggestIdofEntryId', () => {
  const today = '2026-09-14'
  const lapsed = idof({ id: 'lapsed', start_date: '2026-01-01', end_date: '2026-09-13', created_at: '2026-01-01T00:00:00Z' })
  const older = idof({ id: 'older', start_date: '2026-02-01', created_at: '2026-02-01T00:00:00Z' })
  const current = idof({ id: 'current', start_date: '2026-09-14', end_date: '2026-09-14', created_at: '2026-03-01T00:00:00Z' })
  const temporary = idof({ id: 'temporary', post_type: 'temporary', start_date: '2026-09-14', created_at: '2026-04-01T00:00:00Z' })
  const future = idof({ id: 'future', start_date: '2026-10-01', created_at: '2026-08-01T00:00:00Z' })

  it('takes the permanent entry in force today with the latest start', () => {
    expect(suggestIdofEntryId([lapsed, older, temporary, future, current], today)).toBe('current')
  })
  it('takes a temporary entry in force over a permanent one that is not', () => {
    expect(suggestIdofEntryId([lapsed, future, temporary], today)).toBe('temporary')
  })
  it('falls back to the newest entry filed when none is in force, and to none when there is no entry', () => {
    expect(suggestIdofEntryId([future, lapsed], today)).toBe('future')
    expect(suggestIdofEntryId([], today)).toBeNull()
  })
})

describe('evaluateGate: a post brought back', () => {
  const gone = live({ id: 'old', is_active: false, shift_filter: 'NS', ns_start: '19:00:00', ns_end: '07:00:00' })
  const back = (o: Partial<ProposalItem>) => item({ op: 'reactivate', post_id: 'old', shift_filter: 'NS', ns_start: '19:00:00', ns_end: '07:00:00', ...o })
  const gate = (i: ProposalItem) => evaluateGate({ live: [gone], items: [i], idofs: [], todayStr: '2026-09-16', idofLinked: false })

  // Catches: a reactivation slipping past the headcount check, or asking for an IDOF although the stored hours do not change.
  it('counts as a raised cell and needs no IDOF while its stored hours stay', () => {
    const r = gate(back({}))
    expect(r.blocking).toHaveLength(7)
    expect(r.needsIdofLink).toBe(false)
  })

  // Catches: the panel passing what apply_post_proposal refuses.
  it('needs an IDOF when the hours are changed or cleared', () => {
    expect(gate(back({ ns_start: '18:00:00' })).needsIdofLink).toBe(true)
    expect(gate(back({ ns_start: null, ns_end: null })).needsIdofLink).toBe(true)
  })
})
