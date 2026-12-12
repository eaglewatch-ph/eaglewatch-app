import { describe, it, expect, vi } from 'vitest'
import {
  buildSoundoffSummary,
  loadSoundoffSummaries,
  SoundoffSummaryReadError,
  type AuditRow, type ExtensionRow, type SoundoffRow, type SoundoffSummaryContext, type UndertimeRow,
} from '@/lib/dmc/soundoff-summary'

const row = (over: Partial<SoundoffRow> = {}): SoundoffRow => ({
  id: 's1', guard_id: 'g1', detachment_id: 'd1', type: 'start', shift: 'DS',
  hours_rendered: 12, photo_url: 'p.jpg', photo_source: 'camera', photo_lost_at: null,
  latitude: 10.5, longitude: 122.5,
  submitted_at: '2026-10-01T00:00:00.000Z', updated_at: '2026-10-01T01:00:00.000Z',
  submitted_by: 'u-guard', last_edited_by: null, edit_reason_code: null, edit_reason_detail: null,
  ...over,
})

const ctx = (over: Partial<SoundoffSummaryContext> = {}): SoundoffSummaryContext => ({
  priorBySoundoffId: new Map(), extensionBySoundoffId: new Map(), undertimeBySoundoffId: new Map(),
  nameByUserId: new Map(), reusedPhotoIds: new Set(), dutyDsEnd: null, dutyNsEnd: null,
  ...over,
})

const ext = (over: Partial<ExtensionRow> = {}): ExtensionRow => ({
  soundoff_id: 's1', prescribed_hours: 12, actual_hours: 14, extension_hours: 2, ...over,
})

describe('buildSoundoffSummary', () => {
  it('returns null for a missing row', () => {
    expect(buildSoundoffSummary(null, ctx(), '2026-10-01')).toBeNull()
  })

  it('maps a start row with no auxiliary data (nulls everywhere)', () => {
    expect(buildSoundoffSummary(row(), ctx(), '2026-10-01')).toEqual({
      id: 's1', type: 'start', shift: 'DS', hoursRendered: 12,
      photoUrl: 'p.jpg', photoSource: 'camera', photoLostAt: null, photoLostReason: null, photoReused: false,
      latitude: 10.5, longitude: 122.5,
      submittedAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T01:00:00.000Z',
      submittedById: 'u-guard', submittedByName: null, lastEditedById: null, lastEditedByName: null,
      editReasonCode: null, editReasonDetail: null,
      prior: null, extensionDetail: null, undertimeDetail: null,
    })
  })

  it('maps end and day_off types and normalises an unknown shift / null photo source to null', () => {
    const end = buildSoundoffSummary(row({ id: 'e', type: 'end', shift: 'X' }), ctx(), '2026-10-01')
    expect(end).toMatchObject({ id: 'e', type: 'end', shift: null })
    const off = buildSoundoffSummary(
      row({ id: 'o', type: 'day_off', shift: null, photo_url: null, photo_source: null, hours_rendered: null, photo_lost_at: undefined }),
      ctx(), '2026-10-01',
    )
    expect(off).toMatchObject({
      id: 'o', type: 'day_off', shift: null, photoUrl: null, photoSource: null, photoLostAt: null, photoLostReason: null, hoursRendered: null,
    })
  })

  it('resolves submitter and last-editor names, and leaves an unknown actor null', () => {
    const c = ctx({ nameByUserId: new Map([['u-guard', 'Guard One'], ['u-sa', '']]) })
    expect(buildSoundoffSummary(row({ last_edited_by: 'u-sa' }), c, '2026-10-01'))
      .toMatchObject({ submittedByName: 'Guard One', lastEditedById: 'u-sa', lastEditedByName: '' })
    expect(buildSoundoffSummary(row({ last_edited_by: 'u-other' }), c, '2026-10-01'))
      .toMatchObject({ lastEditedByName: null })
  })

  it('carries the edit reason and the reused-photo flag', () => {
    const r = row({ edit_reason_code: 'wrong_time', edit_reason_detail: 'typed late' })
    expect(buildSoundoffSummary(r, ctx({ reusedPhotoIds: new Set(['s1']) }), '2026-10-01'))
      .toMatchObject({ photoReused: true, editReasonCode: 'wrong_time', editReasonDetail: 'typed late' })
  })

  it('exposes the prior audit snapshot, normalising unknown type/shift to null', () => {
    const prior: AuditRow = { soundoff_id: 's1', type: 'end', shift: 'NS', hours_rendered: 8, audited_at: '2026-10-01T02:00:00Z' }
    expect(buildSoundoffSummary(row(), ctx({ priorBySoundoffId: new Map([['s1', prior]]) }), '2026-10-01')?.prior)
      .toEqual({ type: 'end', shift: 'NS', hoursRendered: 8 })
    const odd: AuditRow = { ...prior, type: 'weird', shift: null, hours_rendered: null }
    expect(buildSoundoffSummary(row(), ctx({ priorBySoundoffId: new Map([['s1', odd]]) }), '2026-10-01')?.prior)
      .toEqual({ type: null, shift: null, hoursRendered: null })
  })

  it('exposes undertime detail', () => {
    const und: UndertimeRow = { soundoff_id: 's1', prescribed_hours: 12, actual_hours: 10, shortage_hours: 2 }
    expect(buildSoundoffSummary(row(), ctx({ undertimeBySoundoffId: new Map([['s1', und]]) }), '2026-10-01')?.undertimeDetail)
      .toEqual({ prescribed: 12, actual: 10, shortageHours: 2 })
  })

  describe('extension detail and minutesPastEnd', () => {
    it('start rows (and ends without a configured end time) get the hours but null schedule fields', () => {
      const m = new Map([['s1', ext()]])
      expect(buildSoundoffSummary(row({ type: 'start' }), ctx({ extensionBySoundoffId: m, dutyDsEnd: '18:00' }), '2026-10-01')?.extensionDetail)
        .toEqual({ prescribed: 12, actual: 14, extensionHours: 2, scheduledEndIso: null, actualOutIso: null, minutesPastEnd: null })
      expect(buildSoundoffSummary(row({ type: 'end' }), ctx({ extensionBySoundoffId: m }), '2026-10-01')?.extensionDetail)
        .toEqual({ prescribed: 12, actual: 14, extensionHours: 2, scheduledEndIso: null, actualOutIso: null, minutesPastEnd: null })
    })

    it('DS end past the configured end time: minutes past, HH:MM padded to seconds', () => {
      // 18:00 PHT = 10:00Z; out at 12:30Z = 150 minutes past
      const r = row({ type: 'end', shift: 'DS', submitted_at: '2026-10-01T12:30:00.000Z' })
      expect(buildSoundoffSummary(r, ctx({ extensionBySoundoffId: new Map([['s1', ext()]]), dutyDsEnd: '18:00' }), '2026-10-01')?.extensionDetail)
        .toEqual({
          prescribed: 12, actual: 14, extensionHours: 2,
          scheduledEndIso: '2026-10-01T18:00:00+08:00', actualOutIso: '2026-10-01T12:30:00.000Z', minutesPastEnd: 150,
        })
    })

    it('keeps a HH:MM:SS end time as is, and returns null minutes when out on or before the end', () => {
      const r = row({ type: 'end', shift: 'DS', submitted_at: '2026-10-01T10:00:00.000Z' })
      expect(buildSoundoffSummary(r, ctx({ extensionBySoundoffId: new Map([['s1', ext()]]), dutyDsEnd: '18:00:00' }), '2026-10-01')?.extensionDetail)
        .toMatchObject({ scheduledEndIso: '2026-10-01T18:00:00+08:00', minutesPastEnd: null })
    })

    it('NS end that crosses midnight is anchored on the NEXT day of the work date', () => {
      // work date 10-01, NS ends 06:00 on 10-02 PHT = 10-01T22:00Z; out 22:45Z = 45 min past
      const r = row({ type: 'end', shift: 'NS', submitted_at: '2026-10-01T22:45:00.000Z' })
      const c = ctx({ extensionBySoundoffId: new Map([['s1', ext()]]), dutyNsEnd: '06:00' })
      expect(buildSoundoffSummary(r, c, '2026-10-01')?.extensionDetail).toEqual({
        prescribed: 12, actual: 14, extensionHours: 2,
        scheduledEndIso: '2026-10-02T06:00:00+08:00', actualOutIso: '2026-10-01T22:45:00.000Z', minutesPastEnd: 45,
      })
    })

    it('NS end time at or after noon stays on the work date; month rollover is handled', () => {
      const same = row({ type: 'end', shift: 'NS', submitted_at: '2026-10-01T14:10:00.000Z' })
      expect(buildSoundoffSummary(same, ctx({ extensionBySoundoffId: new Map([['s1', ext()]]), dutyNsEnd: '22:00' }), '2026-10-01')?.extensionDetail)
        .toMatchObject({ scheduledEndIso: '2026-10-01T22:00:00+08:00', minutesPastEnd: 10 })
      const month = row({ type: 'end', shift: 'NS', submitted_at: '2026-10-31T22:30:00.000Z' })
      expect(buildSoundoffSummary(month, ctx({ extensionBySoundoffId: new Map([['s1', ext()]]), dutyNsEnd: '06:00' }), '2026-10-31')?.extensionDetail)
        .toMatchObject({ scheduledEndIso: '2026-11-01T06:00:00+08:00', minutesPastEnd: 30 })
    })

    it('without a workDate falls back to the PHT date of the submission', () => {
      // 2026-10-01T22:45Z is 2026-10-02 06:45 PHT, so a DS end at 06:00 is anchored on 10-02
      const r = row({ type: 'end', shift: 'DS', submitted_at: '2026-10-01T22:45:00.000Z' })
      expect(buildSoundoffSummary(r, ctx({ extensionBySoundoffId: new Map([['s1', ext()]]), dutyDsEnd: '06:00' }))?.extensionDetail)
        .toMatchObject({ scheduledEndIso: '2026-10-02T06:00:00+08:00', minutesPastEnd: 45 })
    })

    it('a null shift never computes a schedule', () => {
      const r = row({ type: 'end', shift: null, submitted_at: '2026-10-01T12:30:00.000Z' })
      expect(buildSoundoffSummary(r, ctx({ extensionBySoundoffId: new Map([['s1', ext()]]), dutyDsEnd: '18:00', dutyNsEnd: '06:00' }), '2026-10-01')?.extensionDetail)
        .toMatchObject({ scheduledEndIso: null, actualOutIso: null, minutesPastEnd: null })
    })
  })
})

// A recording fake of the PostgREST builder: `.in()` etc. return the builder, awaiting resolves the table's result.
type Result = { data: unknown[] | null; error: { code?: string; message?: string } | null }
function fakeSupabase(tables: Record<string, Result>) {
  const calls: Array<{ table: string; filters: Array<[string, ...unknown[]]> }> = []
  return {
    calls,
    client: {
      from(table: string) {
        const call = { table, filters: [] as Array<[string, ...unknown[]]> }
        calls.push(call)
        const b: Record<string, unknown> = {}
        for (const m of ['select', 'in', 'eq', 'is', 'not', 'gte', 'lte', 'order', 'range', 'limit']) {
          b[m] = (...a: unknown[]) => { call.filters.push([m, ...a]); return b }
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(b as any).then = (res: (v: Result) => unknown) => res(tables[table] ?? { data: [], error: null })
        return b
      },
    },
  }
}

describe('loadSoundoffSummaries', () => {
  const detachment = { duty_ds_end: '18:00', duty_ns_end: null }
  const allow = async () => true
  const tables = (over: Record<string, Result> = {}): Record<string, Result> => ({
    guard_soundoffs: { data: [row({ type: 'end', submitted_at: '2026-10-01T12:30:00.000Z', last_edited_by: 'u-sa' })], error: null },
    guard_soundoff_audit: {
      data: [
        { soundoff_id: 's1', type: 'start', shift: 'DS', hours_rendered: 9, audited_at: '2026-10-01T03:00:00Z' },
        { soundoff_id: 's1', type: 'end', shift: 'NS', hours_rendered: 1, audited_at: '2026-10-01T02:00:00Z' },
      ],
      error: null,
    },
    duty_extensions: { data: [ext()], error: null },
    undertime_reports: { data: [], error: null },
    employees: { data: [{ user_id: 'u-guard', full_name: 'Guard One' }, { user_id: 'u-sa', full_name: 'SA One' }], error: null },
    ...over,
  })
  const load = (f: ReturnType<typeof fakeSupabase>, over: Record<string, unknown> = {}) =>
    loadSoundoffSummaries(f.client, { soundoffIds: ['s1'], workDate: '2026-10-01', detachment, authorize: allow, ...over })

  it('assembles the summary from the reads (most-recent prior, extension minutes, names)', async () => {
    const f = fakeSupabase(tables())
    const out = await load(f, { soundoffIds: ['s1', 's1'] })
    if (!out.ok) throw new Error('expected ok')
    expect([...out.summaries.keys()]).toEqual(['s1'])
    expect(out.summaries.get('s1')).toMatchObject({
      type: 'end', submittedByName: 'Guard One', lastEditedByName: 'SA One',
      prior: { type: 'start', shift: 'DS', hoursRendered: 9 },
      extensionDetail: { scheduledEndIso: '2026-10-01T18:00:00+08:00', minutesPastEnd: 150 },
      undertimeDetail: null, photoReused: false,
    })
    const so = f.calls.find((c) => c.table === 'guard_soundoffs')!
    expect(so.filters).toContainEqual(['in', 'id', ['s1']])
    expect(so.filters).toContainEqual(['is', 'deleted_at', null])
    // not narrowed to one detachment: scope is judged per sound-off by `authorize`
    expect(so.filters.some(([m, col]) => m === 'eq' && col === 'detachment_id')).toBe(false)
  })

  it("asks authorize about each distinct sound-off detachment, and reads nothing else when it says no", async () => {
    const f = fakeSupabase(tables({
      guard_soundoffs: { data: [row({ id: 's1', detachment_id: 'd1' }), row({ id: 's2', detachment_id: 'd2' }), row({ id: 's3', detachment_id: 'd2' })], error: null },
    }))
    const authorize = vi.fn(async () => false)
    const out = await load(f, { soundoffIds: ['s1', 's2', 's3'], authorize })
    expect(out).toEqual({ ok: false, reason: 'denied' })
    expect(authorize).toHaveBeenCalledWith(['d1', 'd2'])
    expect(f.calls.map((c) => c.table)).toEqual(['guard_soundoffs'])
  })

  it('a missing id (not live / not visible) is not_found and nothing is authorized or read further', async () => {
    const f = fakeSupabase(tables())
    const authorize = vi.fn(async () => true)
    expect(await load(f, { soundoffIds: ['s1', 's2'], authorize })).toEqual({ ok: false, reason: 'not_found' })
    expect(authorize).not.toHaveBeenCalled()
    expect(f.calls.map((c) => c.table)).toEqual(['guard_soundoffs'])
  })

  it('throws (never a partial summary) when the sound-off read fails', async () => {
    const f = fakeSupabase(tables({ guard_soundoffs: { data: null, error: { code: '42501', message: 'denied' } } }))
    await expect(load(f)).rejects.toBeInstanceOf(SoundoffSummaryReadError)
  })

  it('throws when an auxiliary read fails', async () => {
    for (const table of ['guard_soundoff_audit', 'duty_extensions', 'undertime_reports', 'employees']) {
      const f = fakeSupabase(tables({ [table]: { data: null, error: { code: 'XX000', message: 'boom' } } }))
      await expect(load(f)).rejects.toBeTruthy()
    }
  })
})
