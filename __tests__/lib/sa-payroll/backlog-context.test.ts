import { describe, it, expect, vi } from 'vitest'
import { lastRefusalByWindow, lastReminderByWindow, loadLastSoundoffDates, loadLastRefusals, loadLastReminders } from '@/lib/sa-payroll/backlog-context'
import { windowKey } from '@/lib/sa-payroll/obligations'
import { memorySupabase } from './helpers/memory-supabase'

vi.spyOn(console, 'error').mockImplementation(() => {})

const row = (id: string, over: Record<string, unknown> = {}) => ({
  id, sa_id: 'sa-1', period_start: '2026-05-01', period_end: '2026-05-15',
  review_status: 'pending', submitted_at: null, reviewed_at: null, ...over,
})
const W = windowKey('sa-1', '2026-05-01', '2026-05-15')

describe('lastRefusalByWindow', () => {
  it('takes the newest refusal across BOTH twin draft rows of one window', () => {
    const m = lastRefusalByWindow([row('twin-a'), row('twin-b')] as never, new Map([
      ['twin-a', { at: '2026-05-16T01:00:00Z', openDutyCount: 1 }],
      ['twin-b', { at: '2026-05-17T01:00:00Z', openDutyCount: 3 }],
    ]))
    expect(m.get(W)).toEqual({ at: '2026-05-17T01:00:00Z', openDutyCount: 3 })
  })
  it('a refusal older than a send-back (reviewed_at) is dropped; a submitted row never shows one', () => {
    expect(lastRefusalByWindow([row('a', { reviewed_at: '2026-05-18T00:00:00Z' })] as never, new Map([['a', { at: '2026-05-17T00:00:00Z', openDutyCount: 1 }]])).size).toBe(0)
    expect(lastRefusalByWindow([row('a', { submitted_at: '2026-05-18T00:00:00Z' })] as never, new Map([['a', { at: '2026-05-17T00:00:00Z', openDutyCount: 1 }]])).size).toBe(0)
  })
})

describe('loadLastRefusals', () => {
  it('no admin client → ok:false (unknown, never "no refusals")', async () => {
    expect(await loadLastRefusals(null, [row('a')] as never)).toEqual({ ok: false })
  })
  it('reads audit_log through the admin client only for UNSUBMITTED rows, selecting no recipient/actor columns', async () => {
    const audit = [
      { id: 'e1', created_at: '2026-05-17T00:00:00Z', resource_id: 'a', resource_type: 'sa_payroll_dmcs', action: 'sa_payroll.submit_refused', open_duty_count: 2 },
    ]
    const db = memorySupabase({ audit_log: audit })
    const r = await loadLastRefusals(db.client, [row('a'), row('b', { submitted_at: '2026-05-10T00:00:00Z' })] as never)
    expect(r.ok && r.byWindow.get(W)).toEqual({ at: '2026-05-17T00:00:00Z', openDutyCount: 2 })
    const inCall = db.calls.find((c) => c.table === 'audit_log')!
    expect(inCall.filters.find(([op, a]) => op === 'in' && a[0] === 'resource_id')?.[1][1]).toEqual(['a'])
  })
  it('a failed audit_log read is ok:false', async () => {
    const db = memorySupabase({ audit_log: [] }, { fail: [{ table: 'audit_log' }] })
    expect(await loadLastRefusals(db.client, [row('a')] as never)).toEqual({ ok: false })
  })
})

describe('lastReminderByWindow', () => {
  const twins = new Map([['2026-05-01|2026-05-15', ['p-batch1', 'p-batch2']]])
  it('matches a notification that carries EITHER twin id; newest wins; other SA ignored', () => {
    const m = lastReminderByWindow([
      { related_guard_id: 'sa-1', created_at: '2026-06-01T00:00:00Z', period_ids: ['p-batch1', 'x'] },
      { related_guard_id: 'sa-1', created_at: '2026-06-08T00:00:00Z', period_ids: ['p-batch2'] },
      { related_guard_id: 'sa-2', created_at: '2026-06-09T00:00:00Z', period_ids: ['p-batch2'] },
      { related_guard_id: 'sa-1', created_at: '2026-06-10T00:00:00Z', period_ids: ['other'] },
      { related_guard_id: 'sa-1', created_at: '2026-06-11T00:00:00Z', period_ids: null },
    ], twins, [{ saId: 'sa-1', start: '2026-05-01', end: '2026-05-15' }])
    expect(m.get(W)).toBe('2026-06-08T00:00:00Z')
  })
})

describe('loadLastReminders', () => {
  it('no admin client → ok:false; a failed read → ok:false; healthy → the rows', async () => {
    expect(await loadLastReminders(null, ['sa-1'])).toEqual({ ok: false })
    expect(await loadLastReminders(memorySupabase({ notifications: [] }, { fail: [{ table: 'notifications' }] }).client, ['sa-1'])).toEqual({ ok: false })
    const rows = [{ id: 'n1', kind: 'sa_payroll.unsubmitted_nudge', related_guard_id: 'sa-1', created_at: '2026-06-01T00:00:00Z', period_ids: ['p1'] },
      { id: 'n2', kind: 'something.else', related_guard_id: 'sa-1', created_at: '2026-06-02T00:00:00Z', period_ids: ['p1'] }]
    const r = await loadLastReminders(memorySupabase({ notifications: rows }).client, ['sa-1'])
    expect(r.ok && r.rows.map((x) => x.created_at)).toEqual(['2026-06-01T00:00:00Z'])
  })
})

describe('loadLastSoundoffDates', () => {
  it('a failed read for ANY SA is ok:false — never "no sound-offs"', async () => {
    const client = { from: () => ({ select: () => ({ eq: () => ({ is: () => ({ order: () => ({ limit: () => ({ maybeSingle: async () => ({ data: null, error: { message: 'x' } }) }) }) }) }) }) }) }
    expect(await loadLastSoundoffDates(client as never, ['sa-1'])).toEqual({ ok: false })
  })
  it('a LOST read (status 0, no error) for ANY SA is ok:false too — not "never filed"', async () => {
    const client = { from: () => ({ select: () => ({ eq: () => ({ is: () => ({ order: () => ({ limit: () => ({ maybeSingle: async () => ({ data: null, error: null, status: 0 }) }) }) }) }) }) }) }
    expect(await loadLastSoundoffDates(client as never, ['sa-1'])).toEqual({ ok: false })
  })
  it('returns the PHT date of each SA\'s LATEST non-deleted sound-off; an SA with none is null', async () => {
    const rows = [
      { id: 'a', sa_id: 'sa-1', submitted_at: '2026-04-02T00:00:00Z', deleted_at: null },
      { id: 'b', sa_id: 'sa-1', submitted_at: '2026-05-02T17:00:00Z', deleted_at: null },   // 2026-05-03 01:00 PHT
      { id: 'c', sa_id: 'sa-1', submitted_at: '2026-06-02T00:00:00Z', deleted_at: '2026-06-03T00:00:00Z' },   // deleted
    ]
    expect(await loadLastSoundoffDates(memorySupabase({ sa_soundoffs: rows }).client, ['sa-1', 'sa-new'])).toEqual({ ok: true, dates: { 'sa-1': '2026-05-03', 'sa-new': null } })
  })
})
