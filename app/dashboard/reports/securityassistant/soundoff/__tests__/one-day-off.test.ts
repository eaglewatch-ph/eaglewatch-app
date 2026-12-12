// Behavioural coverage for the one-day-off-per-Manila-day index on the SA side
// (sa_soundoffs_one_day_off_per_pht_day): what the SA submit / edit actions DO
// when Postgres refuses a write with 23505.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ONE_DAY_OFF_MESSAGE } from '@/lib/soundoff/day-off-rule'
import { fakeSupabase, dayOffViolation, clientSubmissionViolation } from '@/lib/soundoff/__tests__/fake-supabase'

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
// The submitted-payroll refusal on edit has its own file (submitted-window.test.ts);
// here no period is submitted.
const editRpc = vi.hoisted(() => vi.fn())
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({
    // loadOwnEmployeeIds: the user is employee sa1
    from: () => ({ select: () => ({ or: async () => ({ data: [{ id: 'sa1' }], error: null }) }) }),
    rpc: editRpc,
  }),
}))
vi.mock('@/lib/sa-payroll/corrections/guard-prepare', () => ({ prepareGuardedChange: async () => ({ ok: true, fingerprint: 'fp', ts: [] }) }))
vi.mock('@/lib/sa-payroll/submitted-window', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/submitted-window')>()),
  loadSubmittedWindows: async () => ({ ok: true, windows: [] }),
}))

import { submitSASoundoff, updateSASoundoff } from '../actions'

const EXISTING = { id: 'existing-1', type: 'day_off', shift: null, submitted_at: '2026-09-30T01:00:00Z' }

function dayOffForm(withSubmissionId = false) {
  const fd = new FormData()
  fd.set('entry_type', 'day_off')
  if (withSubmissionId) fd.set('client_submission_id', 'cs-1')
  return fd
}

// sa_soundoffs selects in order: [replay lookup, only with a submission id,]
// open-start lookup (no Start → returns early), pre-insert duplicate check,
// re-read after the refused insert.
function setup(insertErr: unknown, refetch: unknown, withSubmissionId = false) {
  const select = [{ data: null }, { data: null }, { data: refetch }]
  if (withSubmissionId) select.unshift({ data: null })
  fake = fakeSupabase({ tables: { sa_soundoffs: { select, insert: { error: insertErr } } } })
}

beforeEach(() => { fake = fakeSupabase({ tables: {} }) })

describe('submitSASoundoff — day-off refused by the one-day-off index', () => {
  it('returns { duplicate } when the existing day-off is found', async () => {
    setup(dayOffViolation('sa_soundoffs'), EXISTING)
    expect(await submitSASoundoff({}, dayOffForm())).toEqual({ duplicate: EXISTING })
  })

  it('returns the friendly day-off message when the existing row cannot be found', async () => {
    setup(dayOffViolation('sa_soundoffs'), null)
    expect(await submitSASoundoff({}, dayOffForm())).toEqual({ error: ONE_DAY_OFF_MESSAGE })
  })

  it('still treats a client_submission_id 23505 as a replay (redirects to the success flash)', async () => {
    setup(clientSubmissionViolation('sa_soundoffs'), EXISTING, true)
    await expect(submitSASoundoff({}, dayOffForm(true))).rejects.toMatchObject({
      digest: expect.stringContaining('flash=sa_soundoff_submitted'),
    })
  })

  it('answers an unrelated Postgres error with the fixed sentence, never its text (rule S)', async () => {
    setup({ code: '23503', message: 'fk violation' }, null)
    expect(await submitSASoundoff({}, dayOffForm())).toEqual({ error: 'Submit failed — check your connection and try again.' })
  })
})

describe('updateSASoundoff — day-off refused by the index', () => {
  // The Edit's write is edit_sa_soundoff_guarded: the index refusal comes back as { status: 'one_day_off' }, any other failure as an RPC error.
  function setupUpdate(reply: { data?: unknown; error?: unknown }) {
    editRpc.mockReset().mockResolvedValue({ data: null, error: null, ...reply })
    fake = fakeSupabase({
      tables: {
        sa_soundoffs: {
          select: { data: { id: 'r1', submitted_by: 'u1', status: 'day_off', sa_id: 'sa1', type: 'day_off', submitted_at: '2026-09-30T01:00:00Z' } },
        },
        profiles: { select: { data: { roles: [] } } },
      },
    })
  }
  function editForm() {
    const fd = new FormData()
    fd.set('id', 'r1')
    fd.set('version', 'v-1')
    fd.set('entry_type', 'day_off')
    return fd
  }

  it('maps the index refusal to ONE_DAY_OFF_MESSAGE, not the raw Postgres text', async () => {
    setupUpdate({ data: { status: 'one_day_off' } })
    expect(await updateSASoundoff({}, editForm())).toEqual({ error: ONE_DAY_OFF_MESSAGE })
  })

  it('answers any other error with fixed copy, never its text (rule S)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    setupUpdate({ error: { code: '42501', message: 'permission denied' } })
    const res = await updateSASoundoff({}, editForm())
    expect(res).toEqual({ error: expect.stringContaining("Couldn't confirm the result") })
    expect(JSON.stringify(res)).not.toContain('permission denied')
  })
})
