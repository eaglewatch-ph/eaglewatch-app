// #1490: the SA's End is refused by the BEFORE INSERT trigger when a reviewer Trashed / changed the open Start
// between the action's check and its insert. The action must answer with the fixed text, never the raw error.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { END_START_CHANGED_ERROR, END_START_CHANGED_MESSAGE } from '@/lib/soundoff/end-open-start-rule'
import { fakeSupabase } from '@/lib/soundoff/__tests__/fake-supabase'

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
  AUDIT_ACTIONS: { soundoff: { create: 'c', edit: 'e', day_off_blocked: 'b' } },
}))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteSoundoffs: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient: () => ({}) }))

import { submitSASoundoff } from '../actions'

function endForm(csid?: string) {
  const fd = new FormData()
  fd.set('entry_type', 'end')
  fd.set('shift', 'DS')
  fd.set('photo_url', 'https://example.test/p.jpg')
  fd.set('expected_start_id', 's1') // a live page names the Start it ends
  if (csid) fd.set('client_submission_id', csid)
  return fd
}

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()
const START = { id: 's1', submitted_at: minutesAgo(600), shift: 'DS' }
const OLDER_START = { id: 's0', submitted_at: minutesAgo(3000), shift: 'DS' }
const WINNER_END = { id: 'e1', submitted_at: minutesAgo(1), shift: 'DS' }
const OLDER_END = { id: 'e0', submitted_at: minutesAgo(2900), shift: 'DS' }
const REFUSED = { code: 'P0001', message: END_START_CHANGED_ERROR }

// sa_soundoffs selects in order: [the replay probe, only with a client_submission_id,] the open Start (findOpenSaStart: latest
// Start, then a later End), the duplicate check; the insert is refused; then what the refusal handler reads: [the
// client_submission_id probe, only with an id,] and findOpenSaStart again (latest Start, later End). The last entry repeats.
function setup(select: { data: unknown }[], insertErr: unknown = REFUSED) {
  fake = fakeSupabase({ tables: { sa_soundoffs: { select, insert: { error: insertErr } } } })
}

beforeEach(() => { fake = fakeSupabase({ tables: {} }) })

describe('submitSASoundoff — End refused because the Start changed under it (#1490)', () => {
  it('a reviewer removed the Start: the fixed reload text, not the raw trigger error', async () => {
    setup([{ data: START }, { data: null }, { data: null }, { data: null }])   // re-probe: no Start at all
    const res = await submitSASoundoff({}, endForm())
    expect(res).toEqual({ error: END_START_CHANGED_MESSAGE })
    expect(JSON.stringify(res)).not.toContain(END_START_CHANGED_ERROR)
    expect(END_START_CHANGED_MESSAGE).toBe('Your Start was changed by a reviewer — reload the page.')
  })

  it('a reviewer removed the Start and an OLDER closed duty remains: still the reload text (that older End is not "your End")', async () => {
    setup([{ data: START }, { data: null }, { data: null }, { data: OLDER_START }, { data: OLDER_END }])
    expect(await submitSASoundoff({}, endForm())).toEqual({ error: END_START_CHANGED_MESSAGE })
  })

  it('another End closed the Start while this one waited (a double End without an id): already_ended, not "a reviewer changed it"', async () => {
    setup([{ data: START }, { data: null }, { data: null }, { data: START }, { data: WINNER_END }])
    expect(await submitSASoundoff({}, endForm())).toEqual({ already_ended: WINNER_END })
  })

  it('the SAME submission won the race (same client_submission_id): success, exactly like the 23505 path', async () => {
    setup([{ data: null }, { data: START }, { data: null }, { data: null }, { data: { id: 'e1' } }])   // replay probe: none; ... ; csid probe finds the winner
    await expect(submitSASoundoff({}, endForm('cs-1'))).rejects.toMatchObject({
      digest: expect.stringContaining('flash=sa_soundoff_submitted'),
    })
  })

  it('with a client_submission_id but NO saved row: falls through to already_ended when another End closed the Start', async () => {
    setup([{ data: null }, { data: START }, { data: null }, { data: null }, { data: null }, { data: START }, { data: WINNER_END }])
    expect(await submitSASoundoff({}, endForm('cs-1'))).toEqual({ already_ended: WINNER_END })
  })

  it('does not treat another error as the Start-changed refusal', async () => {
    setup([{ data: START }, { data: null }, { data: null }], { code: 'P0001', message: 'something else' })
    const res = await submitSASoundoff({}, endForm())
    expect(res).not.toEqual({ error: END_START_CHANGED_MESSAGE })
    expect(res).toHaveProperty('error')
  })

  it('an unrelated DB error (e.g. permission denied) returns the fixed sentence, never the DB text (rule S)', async () => {
    setup([{ data: START }, { data: null }, { data: null }], { code: '42501', message: 'permission denied for table sa_soundoffs' })
    const res = await submitSASoundoff({}, endForm())
    expect(res).toEqual({ error: 'Submit failed — check your connection and try again.' })
    expect(JSON.stringify(res)).not.toContain('sa_soundoffs')
  })

  it('a deliberate business-rule raise (P0001) still carries its own text', async () => {
    setup([{ data: START }, { data: null }, { data: null }], { code: 'P0001', message: 'something else' })
    expect(await submitSASoundoff({}, endForm())).toEqual({ error: 'something else' })
  })

  it('compares instants, not strings: an End stored with another offset that is LATER in time still reads as already_ended', async () => {
    // Start 30 min ago written with +08:00 (a later wall-clock string); the winning End 1 min ago written as Z. As strings the End sorts BEFORE the Start.
    const asManila = (iso: string) => new Date(Date.parse(iso) + 8 * 3600_000).toISOString().replace('Z', '+08:00')
    const start = { ...START, submitted_at: asManila(minutesAgo(30)) }
    setup([{ data: start }, { data: null }, { data: null }, { data: start }, { data: WINNER_END }])
    expect(await submitSASoundoff({}, endForm())).toEqual({ already_ended: WINNER_END })
  })

  it('counts a reviewer race (console.error) only when it IS one, not when this same submission already saved', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const races = () => spy.mock.calls.filter((c) => String(c[0]).includes('SA End refused'))
    try {
      setup([{ data: null }, { data: START }, { data: null }, { data: null }, { data: { id: 'e1' } }])
      await expect(submitSASoundoff({}, endForm('cs-1'))).rejects.toMatchObject({ digest: expect.stringContaining('flash=sa_soundoff_submitted') })
      expect(races()).toHaveLength(0)
      setup([{ data: START }, { data: null }, { data: null }, { data: null }])
      expect(await submitSASoundoff({}, endForm())).toEqual({ error: END_START_CHANGED_MESSAGE })
      expect(races()).toHaveLength(1)
    } finally {
      spy.mockRestore()
    }
  })
})
