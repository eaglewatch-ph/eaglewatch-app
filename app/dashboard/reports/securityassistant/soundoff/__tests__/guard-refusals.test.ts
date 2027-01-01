// The settled-period / open-Start guards (migration 20261020100001) refuse a sound-off INSERT under the per-SA lock. The action
// must FIRST re-probe client_submission_id (a replay that already saved is a success, even if a Submit settled the period in
// between [RC5]), and only a miss maps to fixed copy. A refusal never logs the create audit.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'
import { ownSettledEndMessage, ownSettledPeriodMessage } from '@/lib/sa-payroll/soundoff-guard-errors'

let fake = fakeSupabase({ tables: {} })

vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${url}` }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => fake.client }))
vi.mock('@/lib/auth', () => ({
  requireUser: async () => ({ id: 'u1' }),
  findEmployeeIdForUserRead: async (supabase: unknown, userId: string) => ({ employeeId: await (await import('@/lib/auth')).findEmployeeIdForUser(supabase, userId), readFailed: false }), findEmployeeIdForUser: async () => 'sa1',
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'rate limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: vi.fn().mockResolvedValue(undefined),
  AUDIT_ACTIONS: { soundoff: { create: 'create', edit: 'edit', day_off_blocked: 'blocked' } },
}))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteSoundoffs: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient: () => ({}) }))

import { submitSASoundoff } from '../actions'
import { logAuditEvent } from '@/lib/audit-log'

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
const START = { id: 's1', submitted_at: minutesAgo(600), shift: 'DS' }
const raise = (message: string, details?: string) => ({ code: 'P0001', message, details: details ?? null })

function form(entry: 'start' | 'end' | 'day_off', csid?: string) {
  const fd = new FormData()
  fd.set('entry_type', entry)
  if (entry !== 'day_off') { fd.set('shift', 'DS'); fd.set('photo_url', 'https://example.test/p.jpg') }
  if (csid) fd.set('client_submission_id', csid)
  return fd
}

function setup(select: { data: unknown; error?: unknown }[], insertErr: unknown) {
  fake = fakeSupabase({ tables: { sa_soundoffs: { select, insert: { error: insertErr } } } })
}
const createAudits = () => vi.mocked(logAuditEvent).mock.calls.filter((c) => (c[0] as { action: string }).action === 'create')

beforeEach(() => {
  fake = fakeSupabase({ tables: {} })
  vi.mocked(logAuditEvent).mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('submitSASoundoff — sa_settled_window', () => {
  it('a Start in a submitted period: the period copy, never the raw token, no create audit', async () => {
    setup([{ data: null }, { data: null }], raise('sa_settled_window', '2026-10-A'))
    const res = await submitSASoundoff({}, form('start'))
    expect(res).toEqual({ error: ownSettledPeriodMessage('2026-10-A') })
    expect(JSON.stringify(res)).not.toContain('sa_settled_window')
    expect(createAudits()).toHaveLength(0)
  })

  it('an End refused (its overnight Start is settled): the period copy plus the new-duties warning [F6]', async () => {
    setup([{ data: START }, { data: null }, { data: null }], raise('sa_settled_window', '2026-10-A'))
    const res = await submitSASoundoff({}, form('end'))
    expect(res).toEqual({ error: ownSettledEndMessage('2026-10-A') })
    expect((res as { error: string }).error).toContain("You can't file new duties until it is done.")
    expect(createAudits()).toHaveLength(0)
  })

  it('a day-off in a submitted period gets the period copy without the End suffix', async () => {
    setup([{ data: null }, { data: null }], raise('sa_settled_window', '2026-10-A'))
    expect(await submitSASoundoff({}, form('day_off'))).toEqual({ error: ownSettledPeriodMessage('2026-10-A') })
  })

  it('a missing DETAIL still refuses with the generic period copy', async () => {
    setup([{ data: null }, { data: null }], raise('sa_settled_window'))
    expect(await submitSASoundoff({}, form('start'))).toEqual({ error: ownSettledPeriodMessage(null) })
  })

  it('same-id replay with settlement in between [RC5]: the row already saved, so it is a success, not a refusal', async () => {
    // replay probe (miss: the insert had not been seen yet), open Start lookup, duplicate check, [insert refused], re-probe HITS
    setup([{ data: null }, { data: null }, { data: null }, { data: { id: 'row-1' } }], raise('sa_settled_window', '2026-10-A'))
    await expect(submitSASoundoff({}, form('start', 'cs-1'))).rejects.toMatchObject({
      digest: expect.stringContaining('flash=sa_soundoff_submitted'),
    })
    expect(createAudits()).toHaveLength(0)   // the original success already logged it; the replay must not log a second one
  })

  it('same id but the re-probe misses: it IS a refusal', async () => {
    setup([{ data: null }, { data: null }, { data: null }, { data: null }], raise('sa_settled_window', '2026-10-A'))
    expect(await submitSASoundoff({}, form('start', 'cs-1'))).toEqual({ error: ownSettledPeriodMessage('2026-10-A') })
  })
})

describe('submitSASoundoff — sa_start_already_open / sa_day_off_open_start', () => {
  it('a Start refused because another device opened one: the existing open_session shape', async () => {
    setup([{ data: null }, { data: null }, { data: START }, { data: null }], raise('sa_start_already_open'))
    expect(await submitSASoundoff({}, form('start'))).toEqual({
      open_session: { id: 's1', submitted_at: START.submitted_at, shift: 'DS' },
    })
    expect(createAudits()).toHaveLength(0)
  })

  it('start_already_open with the same id already saved: success', async () => {
    setup([{ data: null }, { data: null }, { data: null }, { data: { id: 'row-1' } }], raise('sa_start_already_open'))
    await expect(submitSASoundoff({}, form('start', 'cs-1'))).rejects.toMatchObject({
      digest: expect.stringContaining('flash=sa_soundoff_submitted'),
    })
  })

  it('start_already_open but the Start is gone on re-read: fixed reload copy', async () => {
    setup([{ data: null }, { data: null }, { data: null }], raise('sa_start_already_open'))
    expect(await submitSASoundoff({}, form('start'))).toEqual({ error: 'Your duty status changed — reload the page and try again.' })
  })

  it('start_already_open and then the re-read errors: retryable, so a queued Start is not dropped (#816)', async () => {
    // open Start lookup (none), duplicate check, [insert refused], the re-read errors
    setup([{ data: null }, { data: null }, { data: null, error: { message: 'fetch failed' } }], raise('sa_start_already_open'))
    expect(await submitSASoundoff({}, form('start'))).toEqual({
      error: 'The system was busy and your sound-off was not saved. Please try again.', retryAfter: 30,
    })
  })

  it('a day-off refused while a Start is open (raced): the existing day_off_open_duty shape + the refusal audit', async () => {
    setup([{ data: null }, { data: null }, { data: START }, { data: null }], raise('sa_day_off_open_start'))
    expect(await submitSASoundoff({}, form('day_off'))).toEqual({ day_off_open_duty: START })
    expect(createAudits()).toHaveLength(0)
    expect(vi.mocked(logAuditEvent).mock.calls.some((c) => (c[0] as { action: string }).action === 'blocked')).toBe(true)
  })

  it('day_off_open_start with the same id already saved: success, no refusal audit', async () => {
    setup([{ data: null }, { data: null }, { data: null }, { data: { id: 'row-1' } }], raise('sa_day_off_open_start'))
    await expect(submitSASoundoff({}, form('day_off', 'cs-1'))).rejects.toMatchObject({
      digest: expect.stringContaining('flash=sa_soundoff_submitted'),
    })
    expect(vi.mocked(logAuditEvent)).not.toHaveBeenCalled()
  })
})

describe('submitSASoundoff — sa_end_start_changed', () => {
  it('keeps its fixed reload text and logs no create audit', async () => {
    setup([{ data: START }, { data: null }, { data: null }, { data: null }], raise('sa_end_start_changed'))
    expect(await submitSASoundoff({}, form('end'))).toEqual({ error: 'Your Start was changed by a reviewer — reload the page.' })
    expect(createAudits()).toHaveLength(0)
  })
})
