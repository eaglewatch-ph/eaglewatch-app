import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupervisorPortalAccess } from '@/lib/auth'

// Server actions of the Beyond 12 supervisor report. The database function answers (created / replayed / duplicate / invalid /
// stale / locked / ...); these tests pin what the action does with each answer: notify once, audit, redirect, or return plain words.

const mocks = vi.hoisted(() => ({
  requireSupervisorOrAdmin: vi.fn(),
  getMyProfileRead: vi.fn(),
  requireSectionEdit: vi.fn(),
  getAdminAccess: vi.fn(),
  rpc: vi.fn(),
  getUser: vi.fn(),
  gate: vi.fn(),
  notifyAdmins: vi.fn(),
  audit: vi.fn(),
  revalidatePath: vi.fn(),
  existing: { current: null as Record<string, unknown> | null },
  notices: { current: [] as unknown[] },
  detachmentName: { current: 'Synthetic Site' as string | null },
}))

vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdmin: mocks.requireSupervisorOrAdmin,
  getMyProfileRead: mocks.getMyProfileRead,
  // the real rule (lib/auth.ts activeRoles): an inactive profile acts on no roles
  activeRoles: (p: { roles: string[]; status: string } | null | undefined) => (p?.status === 'active' ? p.roles : []),
}))
vi.mock('@/lib/admin-rbac/require', async (orig) => ({ ...(await orig<typeof import('@/lib/admin-rbac/require')>()), requireSectionEdit: mocks.requireSectionEdit }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: mocks.getAdminAccess }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: mocks.gate,
  rateLimitError: () => ({ error: 'rate_limit_exceeded', message: 'Too many reports. Try again later.', retryAfter: 30 }),
}))
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: mocks.notifyAdmins }))
vi.mock('@/lib/audit-log', async (orig) => ({ ...(await orig<typeof import('@/lib/audit-log')>()), logAuditEvent: mocks.audit }))
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;push;${url};307;` })
  },
}))

function chain(result: () => unknown) {
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'limit']) q[m] = () => q
  q.maybeSingle = async () => result()
  q.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result()).then(res, rej)
  return q
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: mocks.getUser },
    rpc: mocks.rpc,
    from: () => chain(() => ({ data: mocks.existing.current, error: null })),
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) =>
      table === 'admin_notifications'
        ? chain(() => ({ data: mocks.notices.current, error: null }))
        : chain(() => ({ data: mocks.detachmentName.current === null ? null : { name: mocks.detachmentName.current }, error: null })),
  }),
}))

import { makeFormDataRedirectHandler } from '@/lib/offline/handlers/form-data-redirect'
import { acknowledgeBeyond12, fileBeyond12, reopenBeyond12, searchBeyond12Guards, updateBeyond12 } from '../actions'

const DET = '11111111-1111-4111-8111-111111111111'
const GUARD = '22222222-2222-4222-8222-222222222222'
const RECALLED = '33333333-3333-4333-8333-333333333333'
const REPORT = '44444444-4444-4444-8444-444444444444'
const SUBMISSION = '55555555-5555-4555-8555-555555555555'
const OP = '66666666-6666-4666-8666-666666666666'
const LIST = '/dashboard/reports/beyond-12-hours'
// a microsecond version, exactly as PostgREST prints it: it must reach the database untouched
const VERSION = '2026-11-15T01:02:03.123456+00:00'

function supervisor(): SupervisorPortalAccess {
  return { userId: 'user-1', roles: ['supervisor'], isAdmin: false, isSupervisor: true, employeeId: 'e1', detachmentIds: [DET], detachments: [], supervisors: [], clients: [] }
}
function profileOf(roles: string[], status = 'active') {
  return { id: 'user-1', full_name: 'Synthetic', email: 's@example.test', roles, admin_classifications: [], manager_classifications: [], status }
}
function adminAccess(): SupervisorPortalAccess {
  return { userId: 'admin-1', roles: ['admin'], isAdmin: true, isSupervisor: false, employeeId: null, detachmentIds: [DET], detachments: [], supervisors: [], clients: [] }
}

function form(values: Record<string, string> = {}): FormData {
  const fd = new FormData()
  const all: Record<string, string> = {
    detachment_id: DET, stage: 'initial', client_submission_id: SUBMISSION,
    report_type: 'beyond_12_hours', incident_date: '2026-11-14', guard_id: GUARD, shift: 'night',
    post_assigned: 'Gate 1', reason: 'AWOL', recalled_guard_id: RECALLED, hazard_pay: 'yes',
    regular_end_date: '2026-11-15', regular_end_time: '07:00', time_out_date: '2026-11-15', time_out_time: '07:34',
    ...values,
  }
  for (const [k, v] of Object.entries(all)) fd.set(k, v)
  return fd
}
function editForm(values: Record<string, string> = {}): FormData {
  const fd = form({ id: REPORT, expected_updated_at: VERSION, client_submission_id: OP, ...values })
  fd.delete('stage')
  return fd
}

async function redirectOf(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (e) {
    const digest = (e as { digest?: string }).digest ?? ''
    return digest.split(';')[2]
  }
  throw new Error('expected a redirect')
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireSupervisorOrAdmin.mockResolvedValue(supervisor())
  mocks.getMyProfileRead.mockResolvedValue({ profile: profileOf(['supervisor']), readFailed: false })
  mocks.requireSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: false } })
  mocks.getUser.mockResolvedValue({ data: { user: { id: 'user-1' } } })
  mocks.gate.mockResolvedValue({ allowed: true })
  mocks.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'n1', emailSent: false })
  mocks.audit.mockResolvedValue(undefined)
  mocks.existing.current = null
  mocks.notices.current = []
  mocks.detachmentName.current = 'Synthetic Site'
  mocks.rpc.mockResolvedValue({ data: { status: 'created', id: REPORT, stage: 'initial' }, error: null })
})

describe('fileBeyond12', () => {
  it('created: one beyond_12_filed notice, one audit row, a redirect to the new report that also clears this detachment\'s draft', async () => {
    const url = await redirectOf(fileBeyond12({}, form()))
    expect(url).toBe(`${LIST}/${REPORT}?sent=1&flash=beyond12_sent&draft_scope=${encodeURIComponent(`det:${DET}`)}`)
    expect(mocks.rpc).toHaveBeenCalledWith('beyond12_file', expect.objectContaining({
      p_detachment_id: DET, p_stage: 'initial', p_client_submission_id: SUBMISSION, p_allow_duplicate: false,
      p_report: expect.objectContaining({ guard_id: GUARD, report_type: 'beyond_12_hours', regular_end_at: '2026-11-14T23:00:00.000Z' }),
    }))
    expect(mocks.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(mocks.notifyAdmins.mock.calls[0][0]).toMatchObject({
      type: 'beyond_12_filed', priority: 'medium', detachmentId: DET, resourceType: 'beyond_12_hours', resourceId: REPORT,
      payload: { report_id: REPORT, detachment_id: DET, report_type: 'beyond_12_hours', stage: 'initial' },
    })
    expect(mocks.audit).toHaveBeenCalledTimes(1)
    expect(mocks.audit.mock.calls[0][0]).toMatchObject({ action: 'beyond_12.filed', resourceId: REPORT })
    expect(JSON.stringify(mocks.audit.mock.calls[0][0].metadata)).not.toContain('AWOL')
    expect(mocks.revalidatePath).toHaveBeenCalledWith(LIST)
  })

  it('a report filed straight as Final notifies beyond_12_finalized', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'created', id: REPORT, stage: 'final' }, error: null })
    await redirectOf(fileBeyond12({}, form({ stage: 'final' })))
    expect(mocks.notifyAdmins.mock.calls[0][0]).toMatchObject({ type: 'beyond_12_finalized', payload: { stage: 'final' } })
  })

  it('replayed (the notice already went out): the same redirect, no second notice, no audit row', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'replayed', id: REPORT, stage: 'initial' }, error: null })
    mocks.notices.current = [{ id: 'n1' }]
    const url = await redirectOf(fileBeyond12({}, form()))
    expect(url).toMatch(`${LIST}/${REPORT}?sent=1`)
    expect(mocks.notifyAdmins).not.toHaveBeenCalled()
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('replayed but the first notice was lost: the notice is sent now (R3-9)', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'replayed', id: REPORT, stage: 'initial' }, error: null })
    mocks.notices.current = []
    await redirectOf(fileBeyond12({}, form()))
    expect(mocks.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(mocks.notifyAdmins.mock.calls[0][0]).toMatchObject({ type: 'beyond_12_filed', resourceId: REPORT })
  })

  // R2-B1: the first save and its replay must carry one provider key, or a queued copy and the replay both deliver.
  it('the first save and its replay send with the same provider key (built from the report and submission ids)', async () => {
    await redirectOf(fileBeyond12({}, form()))
    mocks.rpc.mockResolvedValue({ data: { status: 'replayed', id: REPORT, stage: 'initial' }, error: null })
    await redirectOf(fileBeyond12({}, form()))
    expect(mocks.notifyAdmins).toHaveBeenCalledTimes(2)
    const [first, replay] = mocks.notifyAdmins.mock.calls.map((c) => c[0])
    expect(first.idempotencyBase).toBe(`beyond_12_filed:${REPORT}:${SUBMISSION}`)
    expect(replay.idempotencyBase).toBe(first.idempotencyBase)
  })

  it('replay of a lost Final notice sends beyond_12_finalized', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'replayed', id: REPORT, stage: 'final' }, error: null })
    await redirectOf(fileBeyond12({}, form({ stage: 'final' })))
    expect(mocks.notifyAdmins.mock.calls[0][0]).toMatchObject({ type: 'beyond_12_finalized' })
  })

  it('a replay is answered before the rate limit (a queued burst drains for free)', async () => {
    mocks.existing.current = { id: REPORT, stage: 'initial' }
    mocks.gate.mockResolvedValue({ allowed: false, retryAfter: 30 })
    mocks.rpc.mockResolvedValue({ data: { status: 'replayed', id: REPORT, stage: 'initial' }, error: null })
    mocks.notices.current = [{ id: 'n1' }]
    const url = await redirectOf(fileBeyond12({}, form()))
    expect(url).toMatch(`${LIST}/${REPORT}?sent=1`)
    expect(mocks.gate).not.toHaveBeenCalled()
  })

  it('a new filing over the rate limit returns the limit message and writes nothing', async () => {
    mocks.gate.mockResolvedValue({ allowed: false, retryAfter: 30 })
    // retryAfter rides along: the offline replay keeps a rate-limited report queued only when it is set (R1-B3)
    expect(await fileBeyond12({}, form())).toEqual({ error: 'Too many reports. Try again later.', code: 'rate_limit_exceeded', retryAfter: 30 })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a section-gate denial that is retryable carries its retryAfter (R1-F1)', async () => {
    mocks.requireSectionEdit.mockResolvedValue({ ok: false, error: 'Could not check your access. Try again.', retryAfter: 20 })
    expect(await fileBeyond12({}, form())).toEqual({ error: 'Could not check your access. Try again.', retryAfter: 20 })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a null user throws signed-out BEFORE the role gate, which would redirect to /login and drop a queued report (R1-F2)', async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null } })
    mocks.requireSupervisorOrAdmin.mockImplementation(async () => {
      throw Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    })
    await expect(fileBeyond12({}, form())).rejects.toMatchObject({ digest: 'EW_SIGNED_OUT' })
    expect(mocks.requireSupervisorOrAdmin).not.toHaveBeenCalled()
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('guard_moved: its own words (not the "you no longer cover" ones) and the guard field named (R1-F3)', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'guard_moved', missing: ['guard_id'] }, error: null })
    const res = await fileBeyond12({}, form())
    expect(res).toEqual({
      error: 'This guard is no longer on this detachment. Pick the guard again, or check which detachment the guard is on now.',
      code: 'guard_moved',
      missing: ['guard_id'],
    })
    expect(mocks.notifyAdmins).not.toHaveBeenCalled()
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('duplicate: names the existing report and the plain words', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'duplicate', duplicate_id: REPORT }, error: null })
    const res = await fileBeyond12({}, form())
    expect(res).toEqual({
      error: 'A report for this guard on this date already exists. Open the report list to check it.',
      code: 'duplicate',
      duplicateId: REPORT,
    })
    expect(mocks.notifyAdmins).not.toHaveBeenCalled()
  })

  it('"this is a different incident" sends allow_duplicate to the database', async () => {
    await redirectOf(fileBeyond12({}, form({ allow_duplicate: '1' })))
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({ p_allow_duplicate: true })
  })

  it('invalid Final: names the fields in words and keeps their database names for the form', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'invalid', missing: ['recalled_guard_id', 'time_out_at'] }, error: null })
    const res = await fileBeyond12({}, form({ stage: 'final' }))
    expect(res).toEqual({
      error: 'Some details needed for Final are missing: Recalled guard, Time out.',
      code: 'invalid',
      missing: ['recalled_guard_id', 'time_out_at'],
    })
    expect(mocks.notifyAdmins).not.toHaveBeenCalled()
  })

  it('42501 from the database: "You no longer cover this detachment." and nothing is written', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'beyond12_file: you do not cover this detachment' } })
    expect(await fileBeyond12({}, form())).toEqual({ error: 'You no longer cover this detachment.' })
    expect(mocks.notifyAdmins).not.toHaveBeenCalled()
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('any other database failure shows the fixed retry text, never the database message, and stays queued (#2190)', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'secret internal detail' } })
    const res = await fileBeyond12({}, form())
    expect(res).toEqual({ error: 'Could not save this report. Please try again.', retryAfter: 30 })
  })

  it('a transport failure (no SQLSTATE code) carries retryAfter so the replay keeps the report queued; so does any code the functions do not raise on purpose (R2-F2, #2190)', async () => {
    for (const code of [undefined, '']) {
      mocks.rpc.mockResolvedValue({ data: null, error: { code, message: 'TypeError: fetch failed' } })
      expect(await fileBeyond12({}, form())).toEqual({ error: 'Could not save this report. Please try again.', retryAfter: 30 })
    }
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '23505', message: 'duplicate key' } })
    expect(await fileBeyond12({}, form())).toEqual({ error: 'Could not save this report. Please try again.', retryAfter: 30 })
  })

  it('a database that is unreachable, restarting or busy answers WITH a code but is still retryable (R3-F2)', async () => {
    for (const [code, status] of [['PGRST000', 503], ['PGRST002', 503], ['PGRST003', 504], ['08006', 503], ['57P01', 503], ['40001', 500], ['40P01', 500], ['55P03', 500], ['57014', 500], ['25006', 400], ['53100', 500], ['53200', 500], ['XX000', 500], ['XX000', 0], [undefined, 0]] as const) {
      mocks.rpc.mockResolvedValue({ data: null, error: { code, message: 'x' }, status })
      expect(await fileBeyond12({}, form()), `${code} ${status}`).toEqual({ error: 'Could not save this report. Please try again.', retryAfter: 30 })
    }
  })

  it('the refusals the beyond12 functions raise on purpose stay permanent (R3-F2)', async () => {
    for (const [code, error] of [['42501', 'You no longer cover this detachment.'], ['22023', 'Could not save this report. Please try again.'], ['P0002', 'Could not save this report. Please try again.']] as const) {
      mocks.rpc.mockResolvedValue({ data: null, error: { code, message: 'x' }, status: 400 })
      expect(await fileBeyond12({}, form()), code).toEqual({ error })
    }
  })

  it('a thrown failure also shows the fixed retry text', async () => {
    mocks.rpc.mockRejectedValue(new Error('connection reset with secret detail'))
    expect(await fileBeyond12({}, form())).toEqual({ error: 'Could not save this report. Please try again.' })
  })

  it('a failing notification never fails the save', async () => {
    mocks.notifyAdmins.mockRejectedValue(new Error('fan-out down'))
    const url = await redirectOf(fileBeyond12({}, form()))
    expect(url).toMatch(`${LIST}/${REPORT}?sent=1`)
    expect(mocks.audit).toHaveBeenCalledTimes(1)
  })

  it('a section-gate denial returns its words and never reaches the database', async () => {
    mocks.requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await fileBeyond12({}, form())).toEqual({ error: 'Read-only access for your classification' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a caller without the supervisor/admin role is refused by throwing (decided from the read the action holds)', async () => {
    mocks.getMyProfileRead.mockResolvedValue({ profile: profileOf(['guard']), readFailed: false })
    await expect(fileBeyond12({}, form())).rejects.toThrow('Forbidden: supervisor or admin role required')
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('an inactive or missing profile is refused by throwing like the role gate (activeRoles), never retried', async () => {
    mocks.getMyProfileRead.mockResolvedValue({ profile: profileOf(['supervisor'], 'pending'), readFailed: false })
    await expect(fileBeyond12({}, form())).rejects.toThrow('Forbidden')
    mocks.getMyProfileRead.mockResolvedValue({ profile: null, readFailed: false })
    await expect(fileBeyond12({}, form())).rejects.toThrow('Forbidden')
  })

  it('an admin-tier caller passes the role decision', async () => {
    mocks.getMyProfileRead.mockResolvedValue({ profile: profileOf(['admin']), readFailed: false })
    expect(await redirectOf(fileBeyond12({}, form()))).toContain(`${LIST}/${REPORT}`)
  })

  it('a section gate that throws (restrictions read failed) answers retryAfter, not a permanent error (R3-F1)', async () => {
    mocks.requireSectionEdit.mockRejectedValue(new Error('Could not load the admin section restrictions.'))
    expect(await fileBeyond12({}, form())).toMatchObject({ retryAfter: 30 })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a dead session throws the signed-out error so the queue keeps the item', async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null } })
    await expect(fileBeyond12({}, form())).rejects.toMatchObject({ digest: 'EW_SIGNED_OUT' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('refuses a missing submission id or stage before calling the database', async () => {
    const res = await fileBeyond12({}, form({ client_submission_id: '' }))
    expect(res.error).toBe('Could not save this report. Please try again.')
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
})

describe('updateBeyond12', () => {
  beforeEach(() => {
    mocks.existing.current = { id: REPORT, applied_op_ids: [], detachment_id: DET, report_type: 'beyond_12_hours', stage: 'initial' }
    mocks.rpc.mockResolvedValue({
      data: { status: 'updated', id: REPORT, stage: 'initial', finalized: false, acks_cleared: false, updated_at: '2026-11-15T01:09:09.654321+00:00' },
      error: null,
    })
  })

  it('passes the version as the raw string and the op id as the 3rd argument, then redirects with sent=1 and no draft flash', async () => {
    const url = await redirectOf(updateBeyond12({}, editForm()))
    expect(url).toBe(`${LIST}/${REPORT}?sent=1`)
    const [name, args] = mocks.rpc.mock.calls[0]
    expect(name).toBe('beyond12_update')
    expect(args).toMatchObject({ p_id: REPORT, p_expected_updated_at: VERSION, p_op_id: OP, p_finalize: false, p_allow_duplicate: false })
    expect(args.p_expected_updated_at).toBe('2026-11-15T01:02:03.123456+00:00')
    expect(mocks.notifyAdmins).not.toHaveBeenCalled()
  })

  it('finalizing notifies beyond_12_finalized once', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'updated', id: REPORT, stage: 'final', finalized: true, acks_cleared: false, updated_at: VERSION }, error: null })
    await redirectOf(updateBeyond12({}, editForm({ finalize: '1' })))
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({ p_finalize: true })
    expect(mocks.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(mocks.notifyAdmins.mock.calls[0][0]).toMatchObject({ type: 'beyond_12_finalized', detachmentId: DET, payload: { stage: 'final' } })
  })

  it('finalizing and its replay send beyond_12_finalized with the same provider key (the op id)', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'updated', id: REPORT, stage: 'final', finalized: true, acks_cleared: false, updated_at: VERSION }, error: null })
    await redirectOf(updateBeyond12({}, editForm({ finalize: '1' })))
    mocks.rpc.mockResolvedValue({ data: { status: 'replayed', id: REPORT, stage: 'final' }, error: null })
    await redirectOf(updateBeyond12({}, editForm({ finalize: '1' })))
    const [first, replay] = mocks.notifyAdmins.mock.calls.map((c) => c[0])
    expect(first.idempotencyBase).toBe(`beyond_12_finalized:${REPORT}:${OP}`)
    expect(replay.idempotencyBase).toBe(first.idempotencyBase)
  })

  it('an edit that cleared acknowledgements notifies beyond_12_updated', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'updated', id: REPORT, stage: 'final', finalized: false, acks_cleared: true, updated_at: VERSION }, error: null })
    await redirectOf(updateBeyond12({}, editForm()))
    expect(mocks.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(mocks.notifyAdmins.mock.calls[0][0]).toMatchObject({ type: 'beyond_12_updated' })
    expect(mocks.audit.mock.calls[0][0]).toMatchObject({ action: 'beyond_12.updated', metadata: expect.objectContaining({ acks_cleared: true }) })
  })

  it('stale: the plain "reload" words, nothing notified', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'stale', id: REPORT }, error: null })
    expect(await updateBeyond12({}, editForm())).toEqual({ error: 'Someone else changed this report. Reload to see it.' })
    expect(mocks.notifyAdmins).not.toHaveBeenCalled()
  })

  it('locked: both departments have acknowledged', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'locked', id: REPORT }, error: null })
    expect(await updateBeyond12({}, editForm())).toEqual({
      error: 'Both departments have acknowledged this report. Ask an admin to reopen it.',
    })
  })

  it('duplicate and invalid keep their codes', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: { status: 'duplicate', id: REPORT, duplicate_id: GUARD }, error: null })
    expect(await updateBeyond12({}, editForm())).toMatchObject({ code: 'duplicate', duplicateId: GUARD })
    mocks.rpc.mockResolvedValueOnce({ data: { status: 'invalid', id: REPORT, missing: ['time_out_at'] }, error: null })
    expect(await updateBeyond12({}, editForm({ finalize: '1' }))).toMatchObject({
      code: 'invalid', missing: ['time_out_at'], error: 'Some details needed for Final are missing: Time out.',
    })
  })

  it('a transport failure (no SQLSTATE code) carries retryAfter; any other code stays queued too (R2-F2, #2190)', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '', message: 'TypeError: fetch failed' } })
    expect(await updateBeyond12({}, editForm())).toEqual({ error: 'Could not save this report. Please try again.', retryAfter: 30 })
    mocks.rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'internal' } })
    expect(await updateBeyond12({}, editForm())).toEqual({ error: 'Could not save this report. Please try again.', retryAfter: 30 })
  })

  it('a database that is unreachable, restarting or busy answers WITH a code but is still retryable (R3-F2)', async () => {
    for (const [code, status] of [['PGRST000', 503], ['PGRST002', 503], ['PGRST003', 504], ['08006', 503], ['57P01', 503], ['40001', 500], ['40P01', 500], ['55P03', 500], ['57014', 500], ['25006', 400], ['53100', 500], ['53200', 500], ['XX000', 500], ['XX000', 0], [undefined, 0]] as const) {
      mocks.rpc.mockResolvedValue({ data: null, error: { code, message: 'x' }, status })
      expect(await updateBeyond12({}, editForm()), `${code} ${status}`).toEqual({ error: 'Could not save this report. Please try again.', retryAfter: 30 })
    }
  })

  it('the refusals the beyond12 functions raise on purpose stay permanent (R3-F2)', async () => {
    for (const [code, error] of [['42501', 'You no longer cover this detachment.'], ['22023', 'Could not save this report. Please try again.'], ['P0002', 'Could not save this report. Please try again.']] as const) {
      mocks.rpc.mockResolvedValue({ data: null, error: { code, message: 'x' }, status: 400 })
      expect(await updateBeyond12({}, editForm()), code).toEqual({ error })
    }
  })

  it('42501: no longer covers the detachment', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'x' } })
    expect(await updateBeyond12({}, editForm())).toEqual({ error: 'You no longer cover this detachment.' })
  })

  it('replayed: no write is repeated, no notice unless the Final notice was lost', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'replayed', id: REPORT, stage: 'final' }, error: null })
    mocks.existing.current = { id: REPORT, applied_op_ids: [OP], detachment_id: DET, report_type: 'beyond_12_hours', stage: 'final' }
    mocks.gate.mockResolvedValue({ allowed: false, retryAfter: 30 })
    mocks.notices.current = [{ id: 'n1' }]
    const url = await redirectOf(updateBeyond12({}, editForm({ finalize: '1' })))
    expect(url).toBe(`${LIST}/${REPORT}?sent=1`)
    expect(mocks.gate).not.toHaveBeenCalled() // answered before the rate limit
    expect(mocks.notifyAdmins).not.toHaveBeenCalled()
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('replayed Final whose notice was lost: sends beyond_12_finalized now (R3-9)', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'replayed', id: REPORT, stage: 'final' }, error: null })
    mocks.notices.current = []
    await redirectOf(updateBeyond12({}, editForm({ finalize: '1' })))
    expect(mocks.notifyAdmins).toHaveBeenCalledTimes(1)
    expect(mocks.notifyAdmins.mock.calls[0][0]).toMatchObject({ type: 'beyond_12_finalized', resourceId: REPORT })
  })

  it('replayed plain edit: nothing to re-send', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'replayed', id: REPORT, stage: 'initial' }, error: null })
    await redirectOf(updateBeyond12({}, editForm()))
    expect(mocks.notifyAdmins).not.toHaveBeenCalled()
  })

  it('refuses a request with no report id or version', async () => {
    const fd = editForm()
    fd.delete('expected_updated_at')
    expect(await updateBeyond12({}, fd)).toEqual({ error: 'Could not save this report. Please try again.' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('the same section gate applies', async () => {
    mocks.requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await updateBeyond12({}, editForm())).toEqual({ error: 'Read-only access for your classification' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a retryable section-gate denial carries its retryAfter (R1-F1)', async () => {
    mocks.requireSectionEdit.mockResolvedValue({ ok: false, error: 'Could not check your access. Try again.', retryAfter: 20 })
    expect(await updateBeyond12({}, editForm())).toEqual({ error: 'Could not check your access. Try again.', retryAfter: 20 })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a new edit over the rate limit returns the limit message with retryAfter (R1-B3)', async () => {
    mocks.existing.current = { id: REPORT, applied_op_ids: [], detachment_id: DET, report_type: 'beyond_12_hours', stage: 'initial' }
    mocks.gate.mockResolvedValue({ allowed: false, retryAfter: 30 })
    expect(await updateBeyond12({}, editForm())).toEqual({ error: 'Too many reports. Try again later.', code: 'rate_limit_exceeded', retryAfter: 30 })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a null user throws signed-out BEFORE the role gate (R1-F2)', async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null } })
    mocks.requireSupervisorOrAdmin.mockImplementation(async () => {
      throw Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    })
    await expect(updateBeyond12({}, editForm())).rejects.toMatchObject({ digest: 'EW_SIGNED_OUT' })
    expect(mocks.requireSupervisorOrAdmin).not.toHaveBeenCalled()
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('guard_moved: its own words and the guard field named (R1-F3)', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'guard_moved', id: REPORT, missing: ['guard_id'] }, error: null })
    expect(await updateBeyond12({}, editForm())).toEqual({
      error: 'This guard is no longer on this detachment. Pick the guard again, or check which detachment the guard is on now.',
      code: 'guard_moved',
      missing: ['guard_id'],
    })
  })
})

describe('acknowledgeBeyond12', () => {
  beforeEach(() => {
    mocks.getAdminAccess.mockResolvedValue({ userId: 'admin-1', isAdmin: true })
    mocks.rpc.mockResolvedValue({ data: { status: 'acknowledged', id: REPORT, closed: false }, error: null })
  })
  // the department check itself is in the database; the action only needs the admin tier
  it('acknowledges, audits and refreshes the detail and the list', async () => {
    expect(await acknowledgeBeyond12(REPORT, 'deployment', VERSION)).toEqual({ ok: true, closed: false })
    expect(mocks.rpc).toHaveBeenCalledWith('beyond12_acknowledge', { p_id: REPORT, p_dept: 'deployment', p_expected_updated_at: VERSION })
    expect(mocks.audit.mock.calls[0][0]).toMatchObject({ action: 'beyond_12.acknowledged', resourceId: REPORT, metadata: { dept: 'deployment', closed: false } })
    expect(mocks.revalidatePath).toHaveBeenCalledWith(`${LIST}/${REPORT}`)
    expect(mocks.revalidatePath).toHaveBeenCalledWith(LIST)
  })

  it('the second acknowledgement closes the report', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'acknowledged', id: REPORT, closed: true }, error: null })
    expect(await acknowledgeBeyond12(REPORT, 'manhour', VERSION)).toEqual({ ok: true, closed: true })
  })

  it('"already" is a success that writes no audit row', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'already', id: REPORT, closed: true }, error: null })
    expect(await acknowledgeBeyond12(REPORT, 'manhour', VERSION)).toEqual({ ok: true, closed: true })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('a caller the database refuses (not that department) gets the department message', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'x' } })
    expect(await acknowledgeBeyond12(REPORT, 'manhour', VERSION)).toEqual({ error: 'Only Post Deployment or Manhour can acknowledge this.' })
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  it('stale, not final, locked and unknown answers are plain words', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: { status: 'stale', id: REPORT }, error: null })
    expect(await acknowledgeBeyond12(REPORT, 'deployment', VERSION)).toEqual({ error: 'This report changed. Review it again.' })
    mocks.rpc.mockResolvedValueOnce({ data: { status: 'not_final', id: REPORT }, error: null })
    expect(await acknowledgeBeyond12(REPORT, 'deployment', VERSION)).toEqual({
      error: 'This report is not final yet. It can be acknowledged once it is completed as Final.',
    })
    mocks.rpc.mockResolvedValueOnce({ data: { status: 'locked', id: REPORT }, error: null })
    expect(await acknowledgeBeyond12(REPORT, 'deployment', VERSION)).toEqual({ error: 'This is an old guard report. It cannot be changed.' })
    mocks.rpc.mockResolvedValueOnce({ data: null, error: { code: 'P0002', message: 'x' } })
    expect(await acknowledgeBeyond12(REPORT, 'deployment', VERSION)).toEqual({ error: 'Could not save this report. Please try again.' })
  })

  it('a caller who is not in the admin tier is refused by throwing', async () => {
    mocks.getAdminAccess.mockResolvedValue({ userId: 'user-1', isAdmin: false })
    await expect(acknowledgeBeyond12(REPORT, 'deployment', VERSION)).rejects.toThrow('Forbidden')
    expect(mocks.rpc).not.toHaveBeenCalled()
    mocks.getAdminAccess.mockResolvedValue(null)
    await expect(acknowledgeBeyond12(REPORT, 'deployment', VERSION)).rejects.toMatchObject({ digest: 'EW_SIGNED_OUT' })
  })

  it('refuses an unknown department without calling the database', async () => {
    expect(await acknowledgeBeyond12(REPORT, 'finance' as never, VERSION)).toEqual({ error: 'Could not save this report. Please try again.' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })
})

describe('reopenBeyond12', () => {
  beforeEach(() => {
    mocks.requireSupervisorOrAdmin.mockResolvedValue(adminAccess())
    mocks.requireSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: true } })
    mocks.rpc.mockResolvedValue({ data: { status: 'reopened', id: REPORT }, error: null })
  })

  it('reopens and audits the reason length only, never the reason', async () => {
    const reason = 'Wrong post recorded by synthetic supervisor'
    expect(await reopenBeyond12(REPORT, `  ${reason}  `)).toEqual({ ok: true })
    expect(mocks.rpc).toHaveBeenCalledWith('beyond12_reopen', { p_id: REPORT, p_reason: reason })
    const audit = mocks.audit.mock.calls[0][0]
    expect(audit).toMatchObject({ action: 'beyond_12.reopened', resourceId: REPORT, metadata: { reason_length: reason.length } })
    expect(JSON.stringify(audit)).not.toContain('Wrong post')
    expect(mocks.revalidatePath).toHaveBeenCalledWith(`${LIST}/${REPORT}`)
  })

  it('a reason under 5 characters is refused without calling the database', async () => {
    expect(await reopenBeyond12(REPORT, ' no ')).toEqual({ error: 'Give a reason of at least 5 characters.' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a report that is not closed or is a legacy row answers in words', async () => {
    mocks.rpc.mockResolvedValueOnce({ data: { status: 'not_closed', id: REPORT }, error: null })
    expect(await reopenBeyond12(REPORT, 'a good reason')).toEqual({ error: 'This report is not closed, so there is nothing to reopen.' })
    mocks.rpc.mockResolvedValueOnce({ data: { status: 'locked', id: REPORT }, error: null })
    expect(await reopenBeyond12(REPORT, 'a good reason')).toEqual({ error: 'This is an old guard report. It cannot be changed.' })
  })

  it('a non-admin is refused by throwing, and the section gate applies', async () => {
    mocks.requireSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: false } })
    await expect(reopenBeyond12(REPORT, 'a good reason')).rejects.toThrow('Forbidden')
    mocks.requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await reopenBeyond12(REPORT, 'a good reason')).toEqual({ error: 'Read-only access for your classification' })
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('42501 from the database', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'x' } })
    expect(await reopenBeyond12(REPORT, 'a good reason')).toEqual({ error: 'Only an admin can reopen a report.' })
  })
})

describe('searchBeyond12Guards', () => {
  const HIT = { id: RECALLED, full_name: 'Synthetic Guard', guard_code: 'G-0001', detachment_id: DET, detachment_name: 'Other Site', in_detachment: false, extra: 'x' }

  it('returns the six listed columns only', async () => {
    mocks.rpc.mockResolvedValue({ data: [HIT], error: null })
    const hits = await searchBeyond12Guards('  Synth ', DET)
    expect(mocks.rpc).toHaveBeenCalledWith('beyond12_search_guards', { p_q: 'Synth', p_detachment_id: DET, p_limit: 20 })
    expect(hits).toEqual([{ id: RECALLED, full_name: 'Synthetic Guard', guard_code: 'G-0001', detachment_id: DET, detachment_name: 'Other Site', in_detachment: false }])
  })

  it('a one-character search never reaches the database', async () => {
    expect(await searchBeyond12Guards(' a ', DET)).toEqual([])
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('passes a % through for the database to match literally', async () => {
    mocks.rpc.mockResolvedValue({ data: [], error: null })
    await searchBeyond12Guards('50%', DET)
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({ p_q: '50%' })
  })

  it('a bad detachment id is sent as null', async () => {
    mocks.rpc.mockResolvedValue({ data: [], error: null })
    await searchBeyond12Guards('Synth', 'not-a-uuid')
    expect(mocks.rpc.mock.calls[0][1]).toMatchObject({ p_detachment_id: null })
  })

  it('a database failure throws a fixed error (the picker shows "try again")', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'secret' } })
    await expect(searchBeyond12Guards('Synth', DET)).rejects.toThrow('Could not search guards.')
  })

  it('the section gate returns no hits and never searches', async () => {
    mocks.requireSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    expect(await searchBeyond12Guards('Synth', DET)).toEqual([])
    expect(mocks.rpc).not.toHaveBeenCalled()
  })

  it('a caller without the role is refused by throwing', async () => {
    mocks.requireSupervisorOrAdmin.mockRejectedValue(new Error('Forbidden'))
    await expect(searchBeyond12Guards('Synth', DET)).rejects.toThrow('Forbidden')
  })
})

// R3-5: a queued report fails long after the form is gone, so the stored message must read on its own. The handler below is the one
// register-handlers.ts registers for 'beyond-12-supervisor' (same dispatch expression).
describe('queued replay (beyond-12-supervisor handler)', () => {
  const handler = makeFormDataRedirectHandler((fd) => (fd.get('id') ? updateBeyond12 : fileBeyond12)({}, fd))
  const item = (fd: FormData) =>
    ({ clientSubmissionId: SUBMISSION, doneUrls: [], pendingPhotos: [], payload: [...fd.entries()].filter(([, v]) => typeof v === 'string') }) as never

  it('a transport failure stays queued for a new filing and for an edit; so does an unlisted database error (R2-F2, #2190)', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { code: '', message: 'TypeError: fetch failed' } })
    expect(await handler(item(form()), {})).toMatchObject({ ok: false, transient: true })
    expect(await handler(item(editForm()), {})).toMatchObject({ ok: false, transient: true })
    mocks.rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'internal' }, status: 500 })
    expect(await handler(item(form()), {})).toMatchObject({ ok: false, transient: true })
  })

  it('a coded connection / busy failure stays queued; the on-purpose refusals fail for good, for a filing and an edit (R3-F2)', async () => {
    for (const [code, status] of [['PGRST003', 504], ['08006', 503], ['40P01', 500], ['25006', 400], ['53100', 500]] as const) {
      mocks.rpc.mockResolvedValue({ data: null, error: { code, message: 'x' }, status })
      expect(await handler(item(form()), {}), code).toMatchObject({ ok: false, transient: true })
      expect(await handler(item(editForm()), {}), code).toMatchObject({ ok: false, transient: true })
    }
    for (const code of ['42501', '22023', 'P0002']) {
      mocks.rpc.mockResolvedValue({ data: null, error: { code, message: 'x' }, status: 400 })
      expect(await handler(item(form()), {}), code).toMatchObject({ ok: false, transient: false })
      expect(await handler(item(editForm()), {}), code).toMatchObject({ ok: false, transient: false })
    }
  })

  it('invalid Final: the stored error names the missing fields in words', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'invalid', missing: ['time_out_at'] }, error: null })
    const res = await handler(item(form({ stage: 'final' })), {})
    expect(res).toMatchObject({ ok: false, transient: false, error: 'Some details needed for Final are missing: Time out.' })
  })

  it('duplicate: the stored error says to check the list', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'duplicate', duplicate_id: REPORT }, error: null })
    const res = await handler(item(form()), {})
    expect(res).toMatchObject({ ok: false, error: 'A report for this guard on this date already exists. Open the report list to check it.' })
  })

  it('a rate-limited report stays queued: the limit carries retryAfter so the replay marks it transient (R1-B3)', async () => {
    mocks.gate.mockResolvedValue({ allowed: false, retryAfter: 30 })
    expect(await handler(item(form()), {})).toMatchObject({ ok: false, transient: true, error: 'Too many reports. Try again later.', rateLimited: true })
  })

  it('a retryable section-gate denial stays queued (R1-F1)', async () => {
    mocks.requireSectionEdit.mockResolvedValue({ ok: false, error: 'Could not check your access. Try again.', retryAfter: 20 })
    expect(await handler(item(form()), {})).toMatchObject({ ok: false, transient: true })
    expect(await handler(item(editForm()), {})).toMatchObject({ ok: false, transient: true })
  })

  it('a dead session keeps the queued report instead of counting the /login redirect as success (R1-F2)', async () => {
    mocks.getUser.mockResolvedValue({ data: { user: null } })
    mocks.requireSupervisorOrAdmin.mockImplementation(async () => {
      throw Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/login;307;' })
    })
    expect(await handler(item(form()), {})).toMatchObject({ ok: false, transient: true })
    expect(await handler(item(editForm()), {})).toMatchObject({ ok: false, transient: true })
  })

  it('guard_moved: a permanent failure that tells the supervisor the guard left this detachment (R1-F3)', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'guard_moved', missing: ['guard_id'] }, error: null })
    expect(await handler(item(form()), {})).toMatchObject({
      ok: false, transient: false,
      error: 'This guard is no longer on this detachment. Pick the guard again, or check which detachment the guard is on now.',
    })
  })

  it('a saved report counts as success (the redirect), and an edit item is routed to update with the queue id as the op id', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'created', id: REPORT, stage: 'initial' }, error: null })
    expect(await handler(item(form()), {})).toEqual({ ok: true })
    mocks.existing.current = { id: REPORT, applied_op_ids: [], detachment_id: DET, report_type: 'beyond_12_hours', stage: 'initial' }
    mocks.rpc.mockResolvedValue({ data: { status: 'updated', id: REPORT, stage: 'initial', finalized: false, acks_cleared: false, updated_at: VERSION }, error: null })
    expect(await handler(item(editForm()), {})).toEqual({ ok: true })
    expect(mocks.rpc.mock.calls.at(-1)?.[0]).toBe('beyond12_update')
    expect(mocks.rpc.mock.calls.at(-1)?.[1]).toMatchObject({ p_op_id: SUBMISSION })
  })
})

describe('reopenBeyond12 notice and reason limits', () => {
  beforeEach(() => {
    mocks.requireSupervisorOrAdmin.mockResolvedValue(adminAccess())
    mocks.requireSectionEdit.mockResolvedValue({ ok: true, access: { isAdmin: true } })
    mocks.rpc.mockResolvedValue({ data: { status: 'reopened', id: REPORT }, error: null })
    mocks.notifyAdmins.mockResolvedValue({ inAppExpected: true, inAppRowId: 'n1', emailSent: false })
    mocks.existing.current = { detachment_id: DET, report_type: 'unmanned_post' }
  })

  it('tells the departments after a reopen, and the notice never carries the reason', async () => {
    const reason = 'Wrong post recorded by synthetic supervisor'
    expect(await reopenBeyond12(REPORT, reason)).toEqual({ ok: true })
    expect(mocks.notifyAdmins).toHaveBeenCalledTimes(1)
    const notice = mocks.notifyAdmins.mock.calls[0][0]
    expect(notice).toMatchObject({ type: 'beyond_12_reopened', resourceId: REPORT, detachmentId: DET, payload: { report_id: REPORT, report_type: 'unmanned_post' } })
    expect(JSON.stringify(notice)).not.toContain('Wrong post')
    expect(notice.body).toBe('An admin reopened this report. Check the reason on the report and acknowledge again.')
  })

  it('a failed notice never fails the reopen', async () => {
    mocks.notifyAdmins.mockRejectedValue(new Error('fan-out down'))
    expect(await reopenBeyond12(REPORT, 'a good reason')).toEqual({ ok: true })
  })

  it('a refused reopen sends no notice', async () => {
    mocks.rpc.mockResolvedValue({ data: { status: 'not_closed', id: REPORT }, error: null })
    await reopenBeyond12(REPORT, 'a good reason')
    expect(mocks.notifyAdmins).not.toHaveBeenCalled()
  })

  it('a reason over 500 characters is refused without calling the database', async () => {
    expect(await reopenBeyond12(REPORT, 'r'.repeat(501))).toEqual({ error: 'Keep the reason to 500 characters or fewer.' })
    expect(mocks.rpc).not.toHaveBeenCalled()
    expect(await reopenBeyond12(REPORT, 'r'.repeat(500))).toEqual({ ok: true })
  })
})
