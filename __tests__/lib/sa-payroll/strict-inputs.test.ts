// __tests__/lib/sa-payroll/strict-inputs.test.ts
import { describe, it, expect, vi } from 'vitest'
import { memorySupabase, FIRST_SOUNDOFF_FAILS } from './helpers/memory-supabase'
import { readSaRoster, readFirstSoundoffDates } from '@/lib/sa-payroll/roster'
import { readSaPeriods, loadSaPeriods, readCurrentSaPeriod } from '@/lib/sa-payroll/periods'

vi.spyOn(console, 'error').mockImplementation(() => {})
const sa = (id: string) => ({ position: 'Security Assistant', employees: { id, full_name: id.toUpperCase(), user_id: null, employee_type: 'sa', status: 'on_duty' } })
const so = (id: string, saId: string, at: string) => ({ id, sa_id: saId, submitted_at: at, deleted_at: null })

describe('readSaRoster', () => {
  it('a failed read is { ok:false }; a genuinely empty roster is { ok:true, roster: [] } — they are different answers', async () => {
    expect(await readSaRoster(memorySupabase({ detachment_supervisors: [sa('sa-1')] }, { fail: [{ table: 'detachment_supervisors' }] }).client)).toEqual({ ok: false })
    expect(await readSaRoster(memorySupabase({ detachment_supervisors: [] }).client)).toEqual({ ok: true, roster: [] })
  })
})

describe('readFirstSoundoffDates', () => {
  const rows = [so('a', 'sa-1', '2026-04-02T00:00:00Z'), so('b', 'sa-1', '2026-05-02T00:00:00Z')]
  const rpcCalls = (db: ReturnType<typeof memorySupabase>) => db.calls.filter((c) => c.table === 'rpc:sa_first_soundoff_dates')
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const stub = (answer: (args: { p_sa_ids: string[] }) => unknown) => { const rpc = vi.fn(async (_n: string, a: any) => answer(a)); return { client: { rpc } as never, rpc } }

  it('returns the PHT date of each SA\'s FIRST sound-off; an SA with none is null (a real "never filed")', async () => {
    const r = await readFirstSoundoffDates(memorySupabase({ sa_soundoffs: rows }).client, ['sa-1', 'sa-new'])
    expect(r).toEqual({ ok: true, dates: { 'sa-1': '2026-04-02', 'sa-new': null } })
  })
  it('ONE request answers for every SA (it used to be one per SA)', async () => {
    const ids = Array.from({ length: 29 }, (_, i) => `sa-${i}`)
    const db = memorySupabase({ sa_soundoffs: ids.map((id, i) => so(`x${i}`, id, '2026-04-02T00:00:00Z')) })
    const r = await readFirstSoundoffDates(db.client, ids)
    expect(r.ok && Object.keys(r.dates).length).toBe(29)
    expect(db.calls).toHaveLength(1)
    expect(rpcCalls(db)).toHaveLength(1)
    expect(rpcCalls(db)[0].filters).toEqual([['rpc', [{ p_sa_ids: ids }]]])
  })
  it('a failed read makes the whole result { ok:false } - never a partial map that reads as "no pre-data exemption"', async () => {
    expect(await readFirstSoundoffDates(memorySupabase({ sa_soundoffs: rows }, { fail: [FIRST_SOUNDOFF_FAILS] }).client, ['sa-1', 'sa-2', 'sa-3'])).toEqual({ ok: false })
  })
  it('a network failure (status 0, resolved not thrown), a rejected call and a non-list answer are all { ok:false }', async () => {
    const net = stub(() => ({ data: null, error: { message: 'fetch failed' }, status: 0 }))
    expect(await readFirstSoundoffDates(net.client, ['sa-1'])).toEqual({ ok: false })
    const rejected = { client: { rpc: () => Promise.reject(new Error('boom')) } as never }
    expect(await readFirstSoundoffDates(rejected.client, ['sa-1'])).toEqual({ ok: false })
    const errWithRows = stub(() => ({ data: [], error: { message: 'partial' } }))   // an error wins even if a body came with it
    expect(await readFirstSoundoffDates(errWithRows.client, ['sa-1'])).toEqual({ ok: false })
    const notAList = stub(() => ({ data: null, error: null }))
    expect(await readFirstSoundoffDates(notAList.client, ['sa-1'])).toEqual({ ok: false })
  })
  it('an SA missing from the answer is null; a soft-deleted first row is not its first sound-off', async () => {
    const withTrash = [{ ...so('t', 'sa-1', '2026-01-01T00:00:00Z'), deleted_at: '2026-01-02T00:00:00Z' }, ...rows]
    expect(await readFirstSoundoffDates(memorySupabase({ sa_soundoffs: withTrash }).client, ['sa-1', 'sa-2'])).toEqual({ ok: true, dates: { 'sa-1': '2026-04-02', 'sa-2': null } })
  })
  it('the PHT date is taken at the UTC/PHT edge: 16:00Z is already the next PHT day, 15:59:59Z is not', async () => {
    const at = (iso: string) => memorySupabase({ sa_soundoffs: [so('e', 'sa-1', iso)] }).client
    expect(await readFirstSoundoffDates(at('2026-04-02T15:59:59Z'), ['sa-1'])).toEqual({ ok: true, dates: { 'sa-1': '2026-04-02' } })
    expect(await readFirstSoundoffDates(at('2026-04-02T16:00:00Z'), ['sa-1'])).toEqual({ ok: true, dates: { 'sa-1': '2026-04-03' } })
  })
  it('no ids = no request; duplicates are asked once; more than 500 ids go in chunks of 500', async () => {
    const none = memorySupabase({ sa_soundoffs: rows })
    expect(await readFirstSoundoffDates(none.client, [])).toEqual({ ok: true, dates: {} })
    expect(none.calls).toEqual([])
    const dup = memorySupabase({ sa_soundoffs: rows })
    expect(await readFirstSoundoffDates(dup.client, ['sa-1', 'sa-1'])).toEqual({ ok: true, dates: { 'sa-1': '2026-04-02' } })
    expect(rpcCalls(dup)[0].filters).toEqual([['rpc', [{ p_sa_ids: ['sa-1'] }]]])
    const ids = Array.from({ length: 1001 }, (_, i) => `sa-${i}`)
    const big = stub((a) => ({ data: a.p_sa_ids.includes('sa-1000') ? [{ sa_id: 'sa-1000', first_at: '2026-04-02T00:00:00Z' }] : [], error: null }))
    const r = await readFirstSoundoffDates(big.client, ids)
    expect(big.rpc.mock.calls.map((c) => c[1].p_sa_ids.length)).toEqual([500, 500, 1])
    expect(r.ok && r.dates['sa-1000']).toBe('2026-04-02')
    expect(r.ok && Object.keys(r.dates)).toHaveLength(1001)
  })
  it('one failed chunk fails the whole read', async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `sa-${i}`)
    let n = 0
    const half = stub(() => (++n === 2 ? { data: null, error: { message: 'x' } } : { data: [], error: null }))
    expect(await readFirstSoundoffDates(half.client, ids)).toEqual({ ok: false })
  })
})

describe('paging past the 1,000-row ceiling (the double truncates silently, like PostgREST)', () => {
  it('readSaPeriods: a period beyond page 1 is still found, and the twin dedupe sees every row', async () => {
    // 1,150 rows: 1,148 old windows (ids id-0000..id-1147, one per half-month from 1930) + the CURRENT window's two twins with the HIGHEST ids,
    // so an unpaged read (first 1,000 by id) never sees them.
    const old = Array.from({ length: 1148 }, (_, i) => {
      const y = 1930 + Math.floor(i / 24), m = String(1 + Math.floor((i % 24) / 2)).padStart(2, '0'), second = i % 2 === 1
      return { id: `id-${String(i).padStart(4, '0')}`, period_code: 'o', start_date: `${y}-${m}-${second ? '16' : '01'}`, end_date: `${y}-${m}-${second ? '28' : '15'}`, payroll_batches: { batch_number: 2 } }
    })
    const tail = [
      { id: 'id-1148', period_code: 'cur', start_date: '2026-08-16', end_date: '2026-08-31', payroll_batches: { batch_number: 1 } },
      { id: 'id-1149', period_code: 'cur', start_date: '2026-08-16', end_date: '2026-08-31', payroll_batches: { batch_number: 2 } },
    ]
    const db = memorySupabase({ payroll_periods: [...old, ...tail] })
    const r = await readSaPeriods(db.client)
    expect(r.ok && r.periods.find((x) => x.start_date === '2026-08-16')?.id).toBe('id-1149')   // found AND the batch-2 twin won
    expect(r.ok && r.periods.length).toBe(1149)                                                   // 1,148 old + 1 deduped current
    expect(db.calls.filter((c) => c.table === 'payroll_periods').map((c) => c.range?.[0])).toEqual([0, 1000])
  })
  it('readSaPeriods: a failure on page 2 is { ok:false }, not the first 1,000 rows', async () => {
    const rows = Array.from({ length: 1100 }, (_, i) => ({ id: `id-${String(i).padStart(4, '0')}`, period_code: 'o', start_date: '2020-01-01', end_date: '2020-01-15', payroll_batches: { batch_number: 2 } }))
    const fail = [{ table: 'payroll_periods', when: ({ range }: { range: [number, number] | null }) => range?.[0] === 1000 }]   // page 1 succeeds, page 2 fails
    expect(await readSaPeriods(memorySupabase({ payroll_periods: rows }, { fail }).client)).toEqual({ ok: false })
  })
  it('readSaRoster: an SA whose only assignment row is beyond row 1,000 is still on the roster (assignment rows != distinct SAs)', async () => {
    // 1,100 assignment rows: three SAs hold 1,099 detachment assignments between them (ids a-0000..), 'sa-late' has ONE row with the highest id.
    const rows = Array.from({ length: 1099 }, (_, i) => ({ id: `a-${String(i).padStart(4, '0')}`, ...sa(`sa-${i % 3}`) }))
    rows.push({ id: 'a-9999', ...sa('sa-late') })
    const db = memorySupabase({ detachment_supervisors: rows })
    const r = await readSaRoster(db.client)
    expect(r.ok && r.roster.map((x) => x.id)).toEqual(['sa-0', 'sa-1', 'sa-2', 'sa-late'])
    expect(db.calls.filter((c) => c.table === 'detachment_supervisors').length).toBe(2)
  })
})

describe('readSaPeriods', () => {
  const p = (id: string, start: string, end: string, batch: number) => ({ id, period_code: 'c', start_date: start, end_date: end, payroll_batches: { batch_number: batch } })
  it('error → { ok:false }; healthy → deduped twins, batch-2 id wins, newest first', async () => {
    const tables = { payroll_periods: [p('b1', '2026-05-01', '2026-05-15', 1), p('b2', '2026-05-01', '2026-05-15', 2), p('x', '2026-05-03', '2026-05-09', 2)] }
    expect(await readSaPeriods(memorySupabase(tables, { fail: [{ table: 'payroll_periods' }] }).client)).toEqual({ ok: false })
    const r = await readSaPeriods(memorySupabase(tables).client)
    expect(r.ok && r.periods.map((x) => x.id)).toEqual(['b2'])
  })
  it('loadSaPeriods (best-effort, queue-annotations only) still returns [] on error', async () => {
    expect(await loadSaPeriods(memorySupabase({ payroll_periods: [] }, { fail: [{ table: 'payroll_periods' }] }).client)).toEqual([])
  })
})

describe('readCurrentSaPeriod', () => {
  const p = (id: string, start: string, end: string, batch: number) => ({ id, period_code: 'c', start_date: start, end_date: end, payroll_batches: { batch_number: batch } })
  const tables = { payroll_periods: [p('b1', '2026-05-01', '2026-05-15', 1), p('b2', '2026-05-01', '2026-05-15', 2), p('o', '2026-04-16', '2026-04-30', 2)] }
  it('ok with the batch-2 twin covering today', async () => {
    const r = await readCurrentSaPeriod(memorySupabase(tables).client, '2026-05-10')
    expect(r.ok && r.period?.id).toBe('b2')
  })
  it('a successful read with no period covering today is { ok:true, period:null } — a real "none", not a failure', async () => {
    expect(await readCurrentSaPeriod(memorySupabase(tables).client, '2026-07-01')).toEqual({ ok: true, period: null })
  })
  it('a failed read is { ok:false } — never null', async () => {
    expect(await readCurrentSaPeriod(memorySupabase(tables, { fail: [{ table: 'payroll_periods' }] }).client, '2026-05-10')).toEqual({ ok: false })
  })
})
