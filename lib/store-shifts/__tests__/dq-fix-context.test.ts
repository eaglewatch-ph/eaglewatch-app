// lib/store-shifts/__tests__/dq-fix-context.test.ts
import { describe, expect, it, vi } from 'vitest'
import { buildDqFixContext, loadDqFixContext } from '../load-dq-fix-context'
import type { ClientShiftConfig } from '../clients'
import type { DqItem } from '../manpower-rollup'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { EVIDENCE_LOOKBACK_DAYS } from '../load-dq-fix-context'
import { isPreticked } from '../evidence-strength'
import { buildDqPrefill } from '@/lib/idof/dq-prefill'
import { dedupeSinceUtc } from '../dq-notify-sa'

// Run the chunk builder once with all ids; paging/chunking is selectAllInChunks' own concern.
vi.mock('@/lib/supabase/chunked-in', () => ({
  selectAllInChunks: async (ids: string[], build: (c: string[]) => PromiseLike<{ data: unknown[] | null }>) => (await build(ids)).data ?? [],
}))

const TODAY = '2026-10-05'
const PATH = '/dashboard/reports/securityassistant/mcdonalds/dashboard'
const DAILY = (n: number) => ({ mon: n, tue: n, wed: n, thu: n, fri: n, sat: n, sun: n })
function idof(detachment_id: string, p: { req?: 'increase' | 'decrease'; ds?: number; ns?: number; hours?: number; start?: string }) {
  const ds = DAILY(p.ds ?? 0), ns = DAILY(p.ns ?? 0)
  return {
    id: `${detachment_id}-${p.req ?? 'increase'}-${p.start ?? '2026-04-15'}`, detachment_id,
    request_type: p.req ?? 'increase', post_type: 'permanent', shift: 'day',
    start_date: p.start ?? '2026-04-15', end_date: null, hours_per_day: p.hours ?? 12, holiday_count: null,
    mon_ds_count: ds.mon, tue_ds_count: ds.tue, wed_ds_count: ds.wed, thu_ds_count: ds.thu, fri_ds_count: ds.fri, sat_ds_count: ds.sat, sun_ds_count: ds.sun,
    mon_ns_count: ns.mon, tue_ns_count: ns.tue, wed_ns_count: ns.wed, thu_ns_count: ns.thu, fri_ns_count: ns.fri, sat_ns_count: ns.sat, sun_ns_count: ns.sun,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } as any
}
const det = (id: string, name: string, w: Partial<Record<'duty_ds_start' | 'duty_ds_end' | 'duty_ns_start' | 'duty_ns_end', string>> = {}) =>
  ({ id, name, status: 'single_post', ds_count: 0, ns_count: 0, start_date: null, duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: null, ...w })
// n sound-offs of one type on consecutive PHT days before TODAY, each at hh:05 PHT (rounds to hh).
function soundoffs(detId: string, shift: 'DS' | 'NS', type: 'start' | 'end', n: number, phtHour: number) {
  return Array.from({ length: n }, (_, i) => ({
    detachment_id: detId, shift, type,
    submitted_at: new Date(Date.parse(`${addDaysPHT(TODAY, -(i + 1))}T${String(phtHour).padStart(2, '0')}:05:00Z`) - 8 * 3600 * 1000).toISOString(),
  }))
}
const dq = (detId: string, store: string, shift: 'day' | 'night', kind: DqItem['kind']): DqItem =>
  ({ detId, store, region: 'NCR', shift, kind, detail: '', saRefs: [] })

describe('buildDqFixContext', () => {
  it('Novaliches: decrease nets to zero → terminate with the decrease date and slot count', () => {
    const ctx = buildDqFixContext({
      dq: [dq('nova', 'McDo Robinsons Novaliches', 'day', 'window_no_idof')],
      dets: [det('nova', 'McDo Robinsons Novaliches', { duty_ds_start: '08:00:00', duty_ds_end: '18:00:00', duty_ns_start: '20:00:00', duty_ns_end: '06:00:00' })],
      idofs: [idof('nova', { ds: 1, hours: 10 }), idof('nova', { ns: 1, hours: 10 }), idof('nova', { req: 'decrease', ds: 1, ns: 1, start: '2026-09-14' })],
      slots: [{ detachment_id: 'nova', slot_number: 2 }, { detachment_id: 'nova', slot_number: 3 }],
      soundoffs: [{ detachment_id: 'nova', shift: 'DS', type: 'start', submitted_at: '2026-09-14T00:05:00Z' }],
      today: TODAY, dashboardPath: PATH, dayOnly: false,
    })
    const fix = ctx.fixes['nova:day:window_no_idof']
    expect(fix.primary).toMatchObject({ action: 'terminate', endDate: '2026-09-14', slotCount: 2 })
  })

  // Catches: the weekly hasLiveRequirement going joint for a REAL ledger, which would suggest terminating a store whose
  // permanent post is only temporarily suspended.
  it('buildDqFixContext does not suggest terminating a store whose permanent post is suspended by a full-week temporary reduction', () => {
    const tempRed = { ...idof('susp', { req: 'decrease', ds: 1, hours: 10, start: '2026-09-27' }), post_type: 'temporary', end_date: '2026-10-10' }
    const ctx = buildDqFixContext({
      dq: [dq('susp', 'Suspended', 'day', 'window_no_idof')],
      dets: [det('susp', 'Suspended', { duty_ds_start: '08:00:00', duty_ds_end: '18:00:00' })],
      idofs: [idof('susp', { ds: 1, hours: 10 }), tempRed],
      slots: [], soundoffs: [], today: TODAY, dashboardPath: PATH, dayOnly: false,
    })
    expect(ctx.fixes['susp:day:window_no_idof'].primary.action).not.toBe('terminate')
  })

  // Catches (#2380): an ACTIVE store that runs on its saved guard count (no IDOF row at all) being read as having no
  // live requirement, so the fix flow offers "Terminate store" for a store that is still staffed.
  it('buildDqFixContext does not suggest terminating an active saved-count store (saved 1/0, day + night windows, night window_no_idof item)', () => {
    const ctx = buildDqFixContext({
      dq: [dq('saved', 'Saved Count Store', 'night', 'window_no_idof')],
      dets: [{ ...det('saved', 'Saved Count Store', { duty_ds_start: '08:00:00', duty_ds_end: '18:00:00', duty_ns_start: '20:00:00', duty_ns_end: '06:00:00' }), ds_count: 1, ns_count: 0 }],
      idofs: [], slots: [], soundoffs: [], today: TODAY, dashboardPath: PATH, dayOnly: false,
    })
    expect(ctx.fixes['saved:night:window_no_idof'].primary.action).not.toBe('terminate')
  })

  // Catches (#2385): a no_idof item for a saved-count store falling to the generic "open the store" fix instead of
  // pointing at the IDOF the saved count still needs.
  it('a no_idof item for a saved-count store suggests filing an IDOF', () => {
    const ctx = buildDqFixContext({
      dq: [dq('saved', 'Saved Count Store', 'day', 'no_idof')],
      dets: [{ ...det('saved', 'Saved Count Store', { duty_ds_start: '08:00:00', duty_ds_end: '18:00:00' }), ds_count: 1, ns_count: 0 }],
      idofs: [], slots: [], soundoffs: [], today: TODAY, dashboardPath: PATH, dayOnly: false,
    })
    const fix = ctx.fixes['saved:day:no_idof']
    expect(fix.primary).toMatchObject({ action: 'file_idof_increase', shift: 'day' })
    expect(fix.primary.label).toBe('File a guard order (IDOF) for the saved count')
    expect(fix.alternatives[0]?.action).toBe('open_link')
    expect(fix.evidence).toContain('runs on the saved guard count (DS 1 / NS 0), no IDOF')
  })

  // Catches (#2404 R1-F1): the no_idof item is always shift 'day', so a night-only saved count (DS 0 / NS 1, night window
  // only) got a prefilled DAY IDOF sized from a window that does not exist; filing it made the store "covered" and the
  // night post it really runs then read 0 required.
  it('a no_idof item for a night-only saved-count store files a NIGHT IDOF sized from the night window', () => {
    const ctx = buildDqFixContext({
      dq: [dq('saved-n', 'Night Saved Store', 'day', 'no_idof')],
      dets: [{ ...det('saved-n', 'Night Saved Store', { duty_ns_start: '20:00:00', duty_ns_end: '06:00:00' }), ds_count: 0, ns_count: 1 }],
      idofs: [], slots: [], soundoffs: [], today: TODAY, dashboardPath: PATH, dayOnly: false,
    })
    const fix = ctx.fixes['saved-n:day:no_idof']
    expect(fix.primary).toMatchObject({ action: 'file_idof_increase', shift: 'night' })
    expect(fix.primary.href).toContain('shift=night')
    expect(fix.primary.href).toContain('hours=10')
  })

  // Catches (#2404 R2-F1): the saved-count fix prefilled 1 day guard whatever the saved count; filing a DS 2 / NS 2
  // store's prefill made the permanent IDOF decide and dropped its required headcount from 4 to 1.
  it('a no_idof item for a DS 2 / NS 2 saved-count store links a prefill that carries both saved counts', () => {
    const ctx = buildDqFixContext({
      dq: [dq('saved-22', 'Two Two Store', 'day', 'no_idof')],
      dets: [{ ...det('saved-22', 'Two Two Store', { duty_ds_start: '08:00:00', duty_ds_end: '18:00:00', duty_ns_start: '20:00:00', duty_ns_end: '06:00:00' }), ds_count: 2, ns_count: 2 }],
      idofs: [], slots: [], soundoffs: [], today: TODAY, dashboardPath: PATH, dayOnly: false,
    })
    const href = ctx.fixes['saved-22:day:no_idof'].primary.href!
    const q = new URL(href, 'http://x').searchParams
    expect(q.get('ds')).toBe('2')
    expect(q.get('ns')).toBe('2')
    const p = buildDqPrefill({ shift: q.get('shift')!, req: q.get('req')!, ds: q.get('ds')!, ns: q.get('ns')! })!
    expect([p.mon_ds_count, p.sun_ds_count, p.mon_ns_count, p.sun_ns_count]).toEqual([2, 2, 2, 2])
  })

  it('NLEX T4: backfill suggestion for both missing shifts from sound-off hours', () => {
    const ctx = buildDqFixContext({
      dq: [dq('nlex', 'McDo Shell NLEX T4', 'day', 'idof_no_window'), dq('nlex', 'McDo Shell NLEX T4', 'night', 'idof_no_window')],
      dets: [det('nlex', 'McDo Shell NLEX T4')],
      idofs: [idof('nlex', { ds: 1, ns: 1, hours: 12, start: '2026-09-06' })],
      slots: [],
      soundoffs: [
        { detachment_id: 'nlex', shift: 'DS', type: 'start', submitted_at: '2026-09-23T22:02:00Z' },
        { detachment_id: 'nlex', shift: 'NS', type: 'start', submitted_at: '2026-09-26T10:03:00Z' },
      ],
      today: TODAY, dashboardPath: PATH, dayOnly: false,
    })
    expect(ctx.backfill.nlex).toEqual({
      detId: 'nlex', missing: { day: true, night: true },
      day: { start: '06:00', end: '18:00' }, night: { start: '18:00', end: '06:00' },
      evidence: {
        day: { starts: 1, startShare: 1, ends: 0, endShare: null, lastDate: '2026-09-24', endBasis: 'rate', tier: 'few', lateShare: 0, weekendStartHour: null },
        night: { starts: 1, startShare: 1, ends: 0, endShare: null, lastDate: '2026-09-26', endBasis: 'rate', tier: 'few', lateShare: 0, weekendStartHour: null },
      },
      strength: 'few',
    })
  })

  it('exposes drifting stores only for hours_drift items, keyed detId:ds|ns', () => {
    const ctx = buildDqFixContext({
      dq: [dq('dr', 'Drift', 'day', 'hours_drift')],
      dets: [det('dr', 'Drift', { duty_ds_start: '06:00:00', duty_ds_end: '16:00:00' })],
      idofs: [idof('dr', { ds: 1, hours: 12 })],
      slots: [], soundoffs: [], today: TODAY, dashboardPath: PATH, dayOnly: false,
    })
    expect(Object.keys(ctx.driftingStores)).toEqual(['dr:ds'])
    expect(ctx.fixes['dr:day:hours_drift'].primary.action).toBe('resolve_drift')
  })

  it('skips items whose detachment was not returned (e.g. deleted mid-load)', () => {
    const ctx = buildDqFixContext({ dq: [dq('gone', 'Gone', 'day', 'idof_no_window')], dets: [], idofs: [], slots: [], soundoffs: [], today: TODAY, dashboardPath: PATH, dayOnly: false })
    expect(ctx.fixes).toEqual({})
  })
  describe('backfill is offered only for flagged, blank-window shifts', () => {
    const base = { slots: [], soundoffs: [], today: TODAY, dashboardPath: PATH }
    const idofs = [idof('s1', { ds: 1, ns: 1, hours: 12 })]

    it('day-post store: only the day shift is flagged → night is not fabricated', () => {
      const ctx = buildDqFixContext({ ...base, dayOnly: false, dq: [dq('s1', 'S1', 'day', 'idof_no_window')], dets: [det('s1', 'S1')], idofs })
      expect(ctx.backfill.s1.missing).toEqual({ day: true, night: false })
      expect(ctx.backfill.s1.night).toBeNull()
      // no sound-offs → nothing to suggest: blank inputs, never the conventional 06:00
      expect(ctx.backfill.s1.day).toBeNull()
      expect(ctx.backfill.s1.evidence.day?.tier).toBe('none')
    })

    it('day-post store with 15+ matching starts: the day window is offered', () => {
      const ctx = buildDqFixContext({ ...base, soundoffs: soundoffs('s1', 'DS', 'start', 16, 9), dayOnly: false, dq: [dq('s1', 'S1', 'day', 'idof_no_window')], dets: [det('s1', 'S1')], idofs })
      expect(ctx.backfill.s1.missing).toEqual({ day: true, night: false })
      expect(ctx.backfill.s1.night).toBeNull()
      expect(ctx.backfill.s1.day).toEqual({ start: '09:00', end: '21:00' })
    })

    it('dayOnly client: night is never offered even when flagged and blank', () => {
      const ctx = buildDqFixContext({
        ...base, dayOnly: true, dets: [det('s1', 'S1')], idofs,
        dq: [dq('s1', 'S1', 'day', 'idof_no_window'), dq('s1', 'S1', 'night', 'idof_no_window')],
      })
      expect(ctx.backfill.s1.missing).toEqual({ day: true, night: false })
      expect(ctx.backfill.s1.night).toBeNull()
      expect(ctx.backfill.s1.evidence.night).toBeUndefined()
    })

    it('a half-filled window (start only) is not offered: the backfill only fills fully blank shifts', () => {
      const ctx = buildDqFixContext({
        ...base, dayOnly: false, idofs,
        dets: [det('s1', 'S1', { duty_ds_start: '06:00:00' })],
        dq: [dq('s1', 'S1', 'day', 'idof_no_window')],
      })
      expect(ctx.backfill.s1.missing).toEqual({ day: false, night: false })
      expect(ctx.backfill.s1.day).toBeNull()
    })

    it('a shift that already has a window is not offered', () => {
      const ctx = buildDqFixContext({
        ...base, dayOnly: false, idofs,
        dets: [det('s1', 'S1', { duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' })],
        dq: [dq('s1', 'S1', 'day', 'idof_no_window'), dq('s1', 'S1', 'night', 'idof_no_window')],
      })
      expect(ctx.backfill.s1.missing).toEqual({ day: false, night: true })
      expect(ctx.backfill.s1.day).toBeNull()
      expect(ctx.backfill.s1.night).toBeNull() // flagged + blank, but no night sound-offs
      expect(ctx.backfill.s1.evidence.night?.tier).toBe('none')
    })

    it('a shift that already has a window is not offered; the blank night shift is, once it has starts', () => {
      const ctx = buildDqFixContext({
        ...base, dayOnly: false, idofs, soundoffs: soundoffs('s1', 'NS', 'start', 16, 18),
        dets: [det('s1', 'S1', { duty_ds_start: '06:00:00', duty_ds_end: '18:00:00' })],
        dq: [dq('s1', 'S1', 'day', 'idof_no_window'), dq('s1', 'S1', 'night', 'idof_no_window')],
      })
      expect(ctx.backfill.s1.missing).toEqual({ day: false, night: true })
      expect(ctx.backfill.s1.day).toBeNull()
      expect(ctx.backfill.s1.night).toEqual({ start: '18:00', end: '06:00' })
    })
  })

  describe('evidence confidence on the backfill', () => {
    const base = { slots: [], today: TODAY, dashboardPath: PATH }
    const idofs = [idof('s1', { ds: 1, ns: 1, hours: 12 })]

    it('day-only client: NS starts are day evidence for the window; night evidence still reads raw NS rows', () => {
      const ctx = buildDqFixContext({
        ...base, dayOnly: true, idofs, dets: [det('s1', 'S1')],
        soundoffs: [...soundoffs('s1', 'DS', 'start', 6, 9), ...soundoffs('s1', 'NS', 'start', 10, 9)],
        dq: [dq('s1', 'S1', 'day', 'idof_no_window'), dq('s1', 'S1', 'night', 'idof_no_window')],
      })
      const day = ctx.backfill.s1.evidence.day!
      expect(day.starts).toBe(16)
      expect(day.tier).toBe('strong')
      expect(ctx.backfill.s1.day).toEqual({ start: '09:00', end: '21:00' })
      expect(ctx.backfill.s1.strength).toBe('strong')
      // the Fix entry's own evidence line reflects the merged day count
      expect(ctx.fixes['s1:day:idof_no_window'].evidence.join(' ')).toContain('16 day sound-offs')
      // the night item still reads its OWN (raw NS) rows
      expect(ctx.fixes['s1:night:idof_no_window'].evidence.join(' ')).toContain('10 night sound-offs')
    })

    it('a not-day-only client keeps NS rows out of the day evidence', () => {
      const ctx = buildDqFixContext({
        ...base, dayOnly: false, idofs, dets: [det('s1', 'S1')],
        soundoffs: [...soundoffs('s1', 'DS', 'start', 6, 9), ...soundoffs('s1', 'NS', 'start', 10, 9)],
        dq: [dq('s1', 'S1', 'day', 'idof_no_window')],
      })
      expect(ctx.backfill.s1.evidence.day!.starts).toBe(6)
    })

    it('a store with only noon-placeholder starts: no times offered (never 06:00), and no "no sound-offs" note', () => {
      const placeholders = soundoffs('s1', 'DS', 'start', 15, 12)
        .map((r) => ({ ...r, submitted_at: r.submitted_at.replace('T04:05:00', 'T04:00:00') }))
      const ctx = buildDqFixContext({ ...base, dayOnly: false, idofs, dets: [det('s1', 'S1')], soundoffs: placeholders, dq: [dq('s1', 'S1', 'day', 'idof_no_window')] })
      expect(ctx.backfill.s1.day).toBeNull()
      expect(ctx.backfill.s1.strength).toBe('mixed') // "Check the times", not "Ask the SA"
      const fix = ctx.fixes['s1:day:idof_no_window']
      expect(fix.primary.window).toBeUndefined()
      expect(fix.warnings).toEqual([])
      expect(fix.saNote).toBeNull()
    })

    it('a store with no starts: window null, tier none, strength none', () => {
      const ctx = buildDqFixContext({ ...base, dayOnly: false, idofs, dets: [det('s1', 'S1')], soundoffs: [], dq: [dq('s1', 'S1', 'day', 'idof_no_window')] })
      expect(ctx.backfill.s1.day).toBeNull()
      expect(ctx.backfill.s1.evidence.day!.tier).toBe('none')
      expect(ctx.backfill.s1.strength).toBe('none')
    })

    it('missing both, day strong + night few → strength is the weakest (few)', () => {
      const ctx = buildDqFixContext({
        ...base, dayOnly: false, idofs, dets: [det('s1', 'S1')],
        soundoffs: [...soundoffs('s1', 'DS', 'start', 16, 6), ...soundoffs('s1', 'NS', 'start', 3, 18)],
        dq: [dq('s1', 'S1', 'day', 'idof_no_window'), dq('s1', 'S1', 'night', 'idof_no_window')],
      })
      expect(ctx.backfill.s1.evidence.day!.tier).toBe('strong')
      expect(ctx.backfill.s1.evidence.night!.tier).toBe('few')
      expect(ctx.backfill.s1.strength).toBe('few')
    })

    it('temporary-only store (no permanent rate) with consistent 09:00 starts / 17:00 ends → clock-out end, strong, pre-ticked', () => {
      const ctx = buildDqFixContext({
        ...base, dayOnly: false, dets: [det('s1', 'S1')],
        idofs: [{ ...idof('s1', { ds: 1, hours: 8 }), post_type: 'temporary' }],
        soundoffs: [...soundoffs('s1', 'DS', 'start', 16, 9), ...soundoffs('s1', 'DS', 'end', 8, 17)],
        dq: [dq('s1', 'S1', 'day', 'idof_no_window')],
      })
      const b = ctx.backfill.s1
      expect({
        day: b.day, endBasis: b.evidence.day?.endBasis, tier: b.evidence.day?.tier, preticked: isPreticked(b.strength),
      }).toEqual({ day: { start: '09:00', end: '17:00' }, endBasis: 'clock_out', tier: 'strong', preticked: true })
    })
  })
})

describe('loadDqFixContext', () => {
  interface Call { table: string; ops: [string, ...unknown[]][] }
  function fakeSupabase(rows: Record<string, unknown[]>) {
    const calls: Call[] = []
    const client = {
      from(table: string) {
        const call: Call = { table, ops: [] }
        calls.push(call)
        const b: Record<string, unknown> = {}
        for (const op of ['select', 'in', 'is', 'gte']) {
          b[op] = (...args: unknown[]) => { call.ops.push([op, ...args]); return b }
        }
        b.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: rows[table] ?? [], error: null }).then(res)
        return b
      },
    }
    return { client, calls }
  }
  const config = (dayOnly: boolean) => ({ routeBase: '/dashboard/reports/securityassistant/mcdonalds', dayOnly }) as unknown as ClientShiftConfig
  const opsOf = (calls: Call[], table: string) => calls.find((c) => c.table === table)!.ops

  it('empty dq: returns the empty context and runs no queries', async () => {
    const { client, calls } = fakeSupabase({})
    const ctx = await loadDqFixContext(client, config(false), [], TODAY)
    expect(ctx).toEqual({ fixes: {}, driftingStores: {}, backfill: {}, today: TODAY })
    expect(calls).toEqual([])
  })

  it('sound-off read is non-deleted and bounded to exactly 45 PHT days, inclusive of today', async () => {
    const { client, calls } = fakeSupabase({ detachments: [det('a', 'A')] })
    await loadDqFixContext(client, config(false), [dq('a', 'A', 'day', 'idof_no_window')], TODAY)
    const ops = opsOf(calls, 'guard_soundoffs')
    expect(ops).toContainEqual(['select', 'id, detachment_id, shift, type, submitted_at, filed_on_behalf'])
    expect(ops).toContainEqual(['in', 'detachment_id', ['a']])
    expect(ops).toContainEqual(['is', 'deleted_at', null])
    expect(EVIDENCE_LOOKBACK_DAYS).toBe(45)
    // 45 days inclusive of today = today − 44 = 2026-08-22; PHT midnight = 16:00Z the day before
    expect(ops).toContainEqual(['gte', 'submitted_at', phtDayBoundsUtc(addDaysPHT(TODAY, -44)).gteUtc])
    expect(ops).toContainEqual(['gte', 'submitted_at', '2026-08-21T16:00:00.000Z'])
    expect(calls.map((c) => c.table).sort()).toEqual(['branch_guard_slots', 'detachments', 'guard_soundoffs', 'idof_entries'])
  })

  it('config.dayOnly flows through to the backfill suggestion', async () => {
    const items = [dq('a', 'A', 'day', 'idof_no_window'), dq('a', 'A', 'night', 'idof_no_window')]
    const rows = { detachments: [det('a', 'A')], idof_entries: [idof('a', { ds: 1, ns: 1, hours: 12 })] }
    const dayOnly = await loadDqFixContext(fakeSupabase(rows).client, config(true), items, TODAY)
    expect(dayOnly.backfill.a.missing).toEqual({ day: true, night: false })
    const both = await loadDqFixContext(fakeSupabase(rows).client, config(false), items, TODAY)
    expect(both.backfill.a.missing).toEqual({ day: true, night: true })
  })
})

describe('loadDqFixContext: stores already asked this week (dq_notify_claims)', () => {
  type Op = [string, ...unknown[]]
  /** A service-role fake: records every call and answers dq_notify_claims with `rows` (or fails). */
  function fakeAdmin(rows: { detachment_id: string; shift: string }[], fail = false) {
    const calls: { table: string; ops: Op[] }[] = []
    const client = {
      from(table: string) {
        const call = { table, ops: [] as Op[] }
        calls.push(call)
        const b: Record<string, unknown> = {}
        for (const op of ['select', 'in', 'gte']) b[op] = (...args: unknown[]) => { call.ops.push([op, ...args]); return b }
        b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
          // (the suite's selectAllInChunks mock skips fetchAllRows, which is what turns `error` into a throw)
          (fail ? Promise.reject(new Error('boom')) : Promise.resolve({ data: rows, error: null })).then(res, rej)
        return b
      },
    }
    return { client, calls }
  }
  const session = () => {
    const b: Record<string, unknown> = {}
    for (const op of ['select', 'in', 'is', 'gte']) b[op] = () => b
    b.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(res)
    return { from: () => b }
  }
  const config = { routeBase: PATH, dayOnly: false } as unknown as ClientShiftConfig
  const items = [dq('a', 'A', 'day', 'idof_no_window'), dq('a', 'A', 'night', 'idof_no_window'), dq('b', 'B', 'day', 'idof_no_window')]

  it('reads only claims inside the dedupe window, for the idof_no_window stores only', async () => {
    const admin = fakeAdmin([])
    await loadDqFixContext(session(), config, [...items, dq('z', 'Z', 'day', 'hours_drift')], TODAY, admin.client)
    expect(admin.calls).toHaveLength(1)
    expect(admin.calls[0].table).toBe('dq_notify_claims')
    expect(admin.calls[0].ops).toContainEqual(['in', 'detachment_id', ['a', 'b']])
    // 7 PHT days before 2026-10-05 = 2026-09-28 00:00 PHT = 2026-09-27T16:00Z (the RPC's own p_since)
    expect(admin.calls[0].ops).toContainEqual(['gte', 'claimed_at', dedupeSinceUtc(TODAY)])
    expect(admin.calls[0].ops).toContainEqual(['gte', 'claimed_at', '2026-09-27T16:00:00.000Z'])
  })

  it('flags the asked shifts on each suggestion, as plain data that survives the server→client boundary', async () => {
    const admin = fakeAdmin([{ detachment_id: 'a', shift: 'day' }])
    const rows = { detachments: [det('a', 'A'), det('b', 'B')], idof_entries: [idof('a', { ds: 1, ns: 1, hours: 12 }), idof('b', { ds: 1, ns: 1, hours: 12 })] }
    const ctx = await loadDqFixContext(fakeSupabaseFor(rows), config, items, TODAY, admin.client)
    expect(ctx.backfill.a.asked).toEqual({ day: true, night: false })
    expect(ctx.backfill.b.asked).toEqual({ day: false, night: false })
    const wire = JSON.parse(JSON.stringify(ctx)) as typeof ctx
    expect(wire.backfill.a.asked).toEqual({ day: true, night: false })
    expect(wire.backfill.b.asked).toEqual({ day: false, night: false })
  })

  it('without a claims client nothing is read and nothing is flagged', async () => {
    const ctx = await loadDqFixContext(session(), config, items, TODAY)
    expect(ctx.backfill.a?.asked).toBeUndefined()
  })

  it('a failed claims read degrades to "none asked" instead of breaking the page', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const ctx = await loadDqFixContext(session(), config, items, TODAY, fakeAdmin([], true).client)
    expect(ctx.backfill.a?.asked).toBeUndefined()
    expect(spy).toHaveBeenCalledWith('[dq-fix-context] asked-claims read failed', expect.anything())
    spy.mockRestore()
  })
})

// loadDqFixContext's own session-client fake needs per-table rows; reuse the shape of the suite above.
function fakeSupabaseFor(rows: Record<string, unknown[]>) {
  return {
    from(table: string) {
      const b: Record<string, unknown> = {}
      for (const op of ['select', 'in', 'is', 'gte']) b[op] = () => b
      b.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: rows[table] ?? [], error: null }).then(res)
      return b
    },
  }
}
