import { describe, it, expect, vi } from 'vitest'
import { classifyTargetOpenDuty } from '@/lib/sa-payroll/corrections/target-state'
import { fakeWith, so, uid, type Req } from './fake-admin'

vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => false, createAdminClient: () => { throw new Error('not in tests') } }))

const HOUR = 3_600_000
const NOW = Date.parse('2026-05-10T12:00:00Z')
const ago = (h: number) => new Date(NOW - h * HOUR).toISOString()
const classify = (rows: ReturnType<typeof so>[], id: number, extra = {}) => classifyTargetOpenDuty(fakeWith(rows, extra).client, uid(id), NOW)

describe('classifyTargetOpenDuty (real engine; only Supabase is faked)', () => {
  it('a Start with no End is open / unpaired_start', async () => {
    expect(await classify([so(1, 'start', ago(30))], 1)).toMatchObject({ state: 'open', kind: 'unpaired_start' })
  })
  it('an orphan End is open / orphan_end and never "on duty now"', async () => {
    expect(await classify([so(1, 'end', ago(3))], 1)).toMatchObject({ state: 'open', kind: 'orphan_end', onDutyNow: false })
  })
  it('a Start that has its End is not_open (with the row)', async () => {
    const rows = [so(1, 'start', ago(30)), so(2, 'end', ago(22))]
    expect(await classify(rows, 1)).toMatchObject({ state: 'not_open', target: { id: uid(1) } })
  })

  describe('on duty now is STRUCTURAL (the engine\'s pairable open Start), not "the newest Start"', () => {
    const AB = [so(1, 'start', ago(2)), so(2, 'start', ago(1))]   // A 2 h ago, B 1 h ago, no End
    it('A is the pairable Start: onDutyNow true', async () => {
      expect(await classify(AB, 1)).toMatchObject({ state: 'open', kind: 'unpaired_start', onDutyNow: true })
    })
    it('B is the STRAY duplicate: onDutyNow false (the old "latest Start" heuristic got this backwards)', async () => {
      expect(await classify(AB, 2)).toMatchObject({ state: 'open', kind: 'unpaired_start', onDutyNow: false })
    })
    it('a lone Start 3 h old is on duty now; one 25 h old is not', async () => {
      expect(await classify([so(1, 'start', ago(3))], 1)).toMatchObject({ onDutyNow: true })
      expect(await classify([so(1, 'start', ago(25))], 1)).toMatchObject({ onDutyNow: false })
    })
  })

  it('an unknown id is not_open with target null; a soft-deleted one is not_open with the row', async () => {
    expect(await classify([so(1, 'start', ago(30))], 99)).toEqual({ state: 'not_open', target: null })
    const gone = so(1, 'start', ago(30), { deleted_at: ago(1) })
    expect(await classify([gone], 1)).toEqual({ state: 'not_open', target: gone })
  })

  it('a soft-deleted End does not close a Start (deleted rows never reach the engine)', async () => {
    const rows = [so(1, 'start', ago(30)), so(2, 'end', ago(22), { deleted_at: ago(1) })]
    expect(await classify(rows, 1)).toMatchObject({ state: 'open', kind: 'unpaired_start' })
  })

  describe('any failed read is unavailable, NEVER not_open (a failed read is unknown)', () => {
    const rows = [so(1, 'start', ago(30))]
    it.each<[string, (q: Req) => boolean]>([
      ['target', (q) => q.kind === 'target'],
      ['periods', (q) => q.table === 'payroll_periods'],
      ['settings', (q) => q.table === 'app_settings'],
      ['window rows', (q) => q.kind === 'canonical'],
      ['the discarded batch sound-off query', (q) => q.kind === 'batch'],
      ['SP inspections', (q) => q.table === 'sa_inspections_sp'],
      ['DET inspections', (q) => q.table === 'sa_inspections_det'],
      ['other activities', (q) => q.table === 'sa_other_activities'],
      ['incidents', (q) => q.table === 'sa_critical_incidents'],
      ['cover-ups', (q) => q.table === 'dtr_entries'],
    ])('%s', async (_n, failWhen) => {
      expect(await classify(rows, 1, { failWhen })).toEqual({ state: 'unavailable' })
    })
  })
})
