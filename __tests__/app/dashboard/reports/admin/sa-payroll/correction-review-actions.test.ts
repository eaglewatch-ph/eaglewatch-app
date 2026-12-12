// approveCorrectionRequest / rejectCorrectionRequest: the reviewer's actions on an SA-filed request. The real applyStoredRequest runs
// (wrapped in a spy) against a mocked preview + a mocked RPC, so the stale / handled / own-record paths are the shipped ones.
import { describe, it, expect, vi, beforeEach } from 'vitest'

type Call = { table: string; op: 'select' | 'update'; payload?: Record<string, unknown>; filters: [string, unknown, unknown][]; returning: boolean }
const S = vi.hoisted(() => ({
  order: [] as string[],
  calls: [] as { table: string; op: string; payload?: Record<string, unknown>; filters: [string, unknown, unknown][]; returning: boolean }[],
  respond: null as null | ((c: unknown) => { data: unknown; error: unknown } | undefined),
}))

const revalidatePath = vi.fn((..._a: unknown[]) => { S.order.push('revalidate') })
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }))
const logAuditEvent = vi.fn(async (..._a: unknown[]) => { S.order.push('audit') })
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => logAuditEvent(...a),
  AUDIT_ACTIONS: { sa_payroll: { correction_applied: 'sa_payroll.correction_applied', correction_rejected: 'sa_payroll.correction_rejected' } },
}))
const rateGate = vi.fn(async (..._a: unknown[]) => { S.order.push('rate'); return { allowed: true } as { allowed: boolean } })
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => rateGate(...a),
  rateLimitError: (_r: unknown, name: string) => ({ error: 'rate_limit_exceeded', message: `slow down (${name})`, retryAfter: 9 }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-10-14T03:00:00.000Z') }))

const ACTOR = 'user-admin'
const SA = 'emp-sa'
const SO = '5a000000-0000-4000-8000-000000000001'
const CID = 'c0000000-0000-4000-8000-000000000001'
const SNAPSHOT = { id: SO, submitted_at: '2026-05-05T00:00:00.000Z', type: 'start', status: 'on_duty', shift: 'DS', deleted: false }
const STORED = {
  id: CID, sa_id: SA, soundoff_id: SO, kind: 'add_end', proposed_at: '2026-05-05T11:00:00+00:00', reason: 'forgot to end',
  status: 'requested', requested_by: 'user-sa', target_snapshot: SNAPSHOT,
}

const ADMIN = {
  from(table: string) {
    const c: Call = { table, op: 'select', filters: [], returning: false }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const b: any = new Proxy({}, {
      get(_t, prop: string) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
            S.calls.push(c); S.order.push(`db:${table}:${c.op}`)
            return Promise.resolve(S.respond?.(c) ?? (c.op === 'update' ? { data: [{ id: CID }], error: null } : { data: null, error: null })).then(res, rej)
          }
        }
        return (...a: unknown[]) => {
          if (prop === 'update') { c.op = 'update'; c.payload = a[0] as Record<string, unknown> }
          else if (prop === 'select') { if (c.op === 'update') c.returning = true }
          else c.filters.push([prop, a[0], a[1]])
          return b
        }
      },
    })
    return b
  },
}

// the caller's SESSION client: the RLS read of the request row
let sessionRow: unknown = STORED
let sessionError: unknown = null
const sessionReads: string[] = []
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (t: string) => ({ select: () => ({ eq: () => ({ maybeSingle: async () => { S.order.push('read'); sessionReads.push(t); return { data: sessionRow, error: sessionError } } }) }) }),
  }),
}))

const requireCorrector = vi.fn(async (..._a: unknown[]): Promise<unknown> => { S.order.push('gate'); return { ok: true, actorId: ACTOR, admin: ADMIN } })
vi.mock('@/lib/sa-payroll/corrections/gate', () => ({ requireCorrector: (...a: unknown[]) => requireCorrector(...a) }))
const requestedByOwnLogin = vi.fn(async (..._a: unknown[]): Promise<unknown> => ({ ok: true, filed: true }))
vi.mock('@/lib/sa-payroll/corrections/pending', () => ({ requestedByOwnLogin: (...a: unknown[]) => requestedByOwnLogin(...a) }))

const PREVIEW_OK = {
  ok: true, fingerprint: 'fp-1', targetSnapshot: SNAPSHOT,
  windows: [{ startDate: '2026-05-01', endDate: '2026-05-15' }],
  cells: [{ periodStart: '2026-05-01', periodEnd: '2026-05-15', periodCode: '2026-05A', openBefore: 2, openAfter: 1, workedMinsBefore: 0, workedMinsAfter: 720 }],
}
const previewCorrection = vi.fn(async (..._a: unknown[]): Promise<unknown> => { S.order.push('preview'); return PREVIEW_OK })
vi.mock('@/lib/sa-payroll/corrections/preview', () => ({ previewCorrection: (...a: unknown[]) => previewCorrection(...a) }))
let applyRaw: unknown = { status: 'applied', windows: [{ start: '2026-05-01', end: '2026-05-15' }] }
const commitApply = vi.fn()
const commitApplyAdjusted = vi.fn()
vi.mock('@/lib/sa-payroll/corrections/commit', async (orig) => {
  const real = await orig<typeof import('@/lib/sa-payroll/corrections/commit')>()
  return {
    ...real,
    commitApply: (...a: unknown[]) => { S.order.push('commit'); commitApply(...a); return Promise.resolve(real.mapRpcResult(applyRaw, 'applied')) },
    commitApplyAdjusted: (...a: unknown[]) => { S.order.push('commit'); commitApplyAdjusted(...a); return Promise.resolve(real.mapRpcResult(applyRaw, 'applied')) },
  }
})
const applySpy = vi.fn()
vi.mock('@/lib/sa-payroll/corrections/apply-stored', async (orig) => {
  const real = await orig<typeof import('@/lib/sa-payroll/corrections/apply-stored')>()
  return { ...real, applyStoredRequest: (...a: Parameters<typeof real.applyStoredRequest>) => { S.order.push('apply'); applySpy(...a); return real.applyStoredRequest(...a) } }
})
const notifySaOfDecision = vi.fn(async (..._a: unknown[]): Promise<unknown> => { S.order.push('notify'); return { notified: 1, emailed: 0, skipped: null } })
vi.mock('@/lib/sa-payroll/corrections/notify', () => ({ notifySaOfDecision: (...a: unknown[]) => notifySaOfDecision(...a) }))

import { bindFingerprintToTime } from '@/lib/sa-payroll/corrections/adjusted-fingerprint'
import { approveCorrectionRequest, rejectCorrectionRequest } from '@/app/dashboard/reports/admin/sa-payroll/correction-review-actions'
import { REQUEST_ERRORS, REVIEW_ERRORS } from '@/lib/sa-payroll/corrections/request-messages'
import { CORRECTION_ADMIN_PATHS } from '@/lib/sa-payroll/corrections/revalidate-paths'

const LIST = '/dashboard/reports/admin/sa-payroll'
// The ONE shared constant (queue, Compliance, Open duties): this file and the request-actions test both iterate it, so a page cannot be forgotten again.
const ADMIN_PATHS = [...CORRECTION_ADMIN_PATHS]

describe('CORRECTION_ADMIN_PATHS', () => {
  it('names the queue, Compliance and Open duties pages (Task 9: their waiting-request chips refresh on every decision)', () => {
    expect([...CORRECTION_ADMIN_PATHS].sort()).toEqual([LIST, `${LIST}/compliance`, `${LIST}/open-duties`].sort())
  })
})
const CORR = `${LIST}/corrections`
const DETAIL = `/dashboard/reports/securityassistant/soundoff/${SO}`
const paths = () => revalidatePath.mock.calls.map((c) => c[0])
const writes = () => S.calls.filter((c) => c.op !== 'select')
const approve = (over: Record<string, unknown> = {}) => approveCorrectionRequest({ correctionId: CID, expectedFingerprint: 'fp-1', note: null, ...over })
const reject = (over: Record<string, unknown> = {}) => rejectCorrectionRequest({ correctionId: CID, note: 'Not enough detail', ...over } as never)
const OWN_RECORD = "You can't correct your own sound-offs — another admin has to."

beforeEach(() => {
  S.order.length = 0; S.calls.length = 0; S.respond = null; sessionReads.length = 0
  sessionRow = { ...STORED }; sessionError = null
  for (const m of [revalidatePath, logAuditEvent, rateGate, requireCorrector, requestedByOwnLogin, previewCorrection, commitApply, commitApplyAdjusted, applySpy, notifySaOfDecision]) m.mockClear()
  rateGate.mockImplementation(async () => { S.order.push('rate'); return { allowed: true } })
  requireCorrector.mockImplementation(async () => { S.order.push('gate'); return { ok: true, actorId: ACTOR, admin: ADMIN } })
  requestedByOwnLogin.mockImplementation(async () => ({ ok: true, filed: true }))
  previewCorrection.mockImplementation(async () => { S.order.push('preview'); return PREVIEW_OK })
  notifySaOfDecision.mockImplementation(async () => { S.order.push('notify'); return { notified: 1, emailed: 0, skipped: null } })
  applyRaw = { status: 'applied', windows: [{ start: '2026-05-01', end: '2026-05-15' }] }
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

const BOTH: [string, (o?: Record<string, unknown>) => Promise<unknown>][] = [['approve', approve], ['reject', reject]]

describe('gates (both actions; they are public POST endpoints)', () => {
  const DENIALS: [string, string][] = [
    ['a view-only admin', 'Only admins can correct SA sound-offs.'],
    ['an admin on their OWN record', OWN_RECORD],
    ['no admin client', 'Corrections are unavailable right now — try again later.'],
    ['an SA session (not an admin at all)', 'Only admins can correct SA sound-offs.'],
  ]
  for (const [name, run] of BOTH) {
    it.each(DENIALS)(`${name}: %s -> {error}, nothing written, nothing applied, no rate token spent`, async (_who, error) => {
      requireCorrector.mockImplementation(async () => { S.order.push('gate'); return { ok: false, error } })
      expect(await run()).toEqual({ error })
      expect(writes()).toEqual([])
      expect(applySpy).not.toHaveBeenCalled()
      expect(commitApply).not.toHaveBeenCalled()
      expect(notifySaOfDecision).not.toHaveBeenCalled()
      expect(logAuditEvent).not.toHaveBeenCalled()
      expect(rateGate).not.toHaveBeenCalled()
      expect(revalidatePath).not.toHaveBeenCalled()
    })

    it(`${name}: the gate gets the sa_id READ FROM THE STORED ROW, whatever the client sends`, async () => {
      await run({ saId: 'emp-client-lie' })
      expect(requireCorrector).toHaveBeenCalledWith(SA)
    })

    it(`${name}: the rate gate is keyed on the actor and the correction`, async () => {
      await run()
      expect(rateGate).toHaveBeenCalledWith('sa_payroll_correction', `user:${ACTOR}`, { userId: ACTOR, resourceType: 'sa_soundoff_corrections', resourceId: CID })
    })

    it(`${name}: a rate-limited actor gets the limiter copy and nothing is written`, async () => {
      rateGate.mockImplementation(async () => ({ allowed: false }))
      expect(await run()).toEqual({ error: 'slow down (sa_payroll_correction)' })
      expect(writes()).toEqual([])
      expect(applySpy).not.toHaveBeenCalled()
    })

    it(`${name}: a missing / unreadable / malformed request is refused BEFORE the gate`, async () => {
      sessionRow = null
      expect(await run()).toEqual({ error: REQUEST_ERRORS.requestNotFound })
      sessionRow = STORED; sessionError = { code: 'XX000' }
      expect(await run()).toEqual({ error: REVIEW_ERRORS.couldNotDecide })
      sessionError = null; sessionReads.length = 0
      expect(await run({ correctionId: 'not-a-uuid' })).toEqual({ error: REQUEST_ERRORS.requestNotFound })
      expect(await run({ correctionId: undefined })).toEqual({ error: REQUEST_ERRORS.requestNotFound })
      expect(sessionReads).toEqual([])
      expect(requireCorrector).not.toHaveBeenCalled()
    })

    it(`${name}: an admin-started (stranded) request is refused as notSaFiled, nothing written`, async () => {
      requestedByOwnLogin.mockImplementation(async () => ({ ok: true, filed: false }))
      expect(await run()).toEqual({ error: REVIEW_ERRORS.notSaFiled })
      expect(commitApply).not.toHaveBeenCalled()
      expect(writes()).toEqual([])
      expect(notifySaOfDecision).not.toHaveBeenCalled()
    })

    it(`${name}: a failed requester lookup fails closed`, async () => {
      requestedByOwnLogin.mockImplementation(async () => ({ ok: false }))
      expect(await run()).toEqual({ error: REQUEST_ERRORS.unavailable })
      expect(commitApply).not.toHaveBeenCalled()
      expect(writes()).toEqual([])
    })

    it(`${name}: a request that is no longer waiting is alreadyHandled (code handled), nothing written or sent`, async () => {
      sessionRow = { ...STORED, status: 'cancelled' }
      expect(await run()).toEqual({ error: REQUEST_ERRORS.alreadyHandled, code: 'handled' })
      expect(writes()).toEqual([])
      expect(commitApply).not.toHaveBeenCalled()
      expect(notifySaOfDecision).not.toHaveBeenCalled()
    })
  }
})

describe('Approve', () => {
  it('happy path: read -> gate -> rate -> apply(sa_request, note) -> audit -> notify(approved) -> revalidate; never the Corrections page', async () => {
    const out = await approve({ note: '  Checked the gate log.  ' })
    expect(out).toEqual({ ok: true, windows: [{ start: '2026-05-01', end: '2026-05-15' }], notified: true })
    expect(S.order.filter((s) => ['read', 'gate', 'rate', 'apply', 'commit', 'audit', 'notify'].includes(s))).toEqual(['read', 'gate', 'rate', 'apply', 'commit', 'audit', 'notify'])
    expect(S.order.indexOf('revalidate')).toBeGreaterThan(S.order.indexOf('notify'))
    expect(applySpy).toHaveBeenCalledWith(ADMIN, expect.objectContaining({
      row: expect.objectContaining({ id: CID, sa_id: SA }), actorId: ACTOR, expectedFingerprint: 'fp-1', note: 'Checked the gate log.', origin: 'sa_request',
    }))
    expect(commitApply).toHaveBeenCalledWith(ADMIN, expect.objectContaining({ correctionId: CID, actorId: ACTOR, expectedFingerprint: 'fp-1', note: 'Checked the gate log.' }))
    expect(notifySaOfDecision).toHaveBeenCalledWith(ADMIN, expect.objectContaining({
      saId: SA, correctionId: CID, soundoffId: SO, decision: 'approved', kind: 'add_end', targetAt: SNAPSHOT.submitted_at, note: 'Checked the gate log.',
    }))
    expect(paths()).toEqual([...ADMIN_PATHS, DETAIL])
    expect(paths()).not.toContain(CORR)
    const audit = logAuditEvent.mock.calls[0][0] as { action: string; metadata: Record<string, unknown> }
    expect(audit.action).toBe('sa_payroll.correction_applied')
    expect(audit.metadata).toMatchObject({ fromRequest: true })
    expect(JSON.stringify(audit)).not.toMatch(/Checked the gate log|forgot to end/)
  })

  it('a blank note is sent as null; an over-long note is refused before anything is applied', async () => {
    await approve({ note: '   ' })
    expect(commitApply).toHaveBeenCalledWith(ADMIN, expect.objectContaining({ note: null }))
    commitApply.mockClear(); applySpy.mockClear()
    expect(await approve({ note: 'x'.repeat(501) })).toEqual({ error: REVIEW_ERRORS.noteTooLong })
    expect(applySpy).not.toHaveBeenCalled()
  })

  describe('Review Focus 2: a stale request is refused, kept, and never announced', () => {
    const untouched = () => {
      expect(commitApply).not.toHaveBeenCalled()
      expect(writes()).toEqual([])
      expect(notifySaOfDecision).not.toHaveBeenCalled()
      expect(logAuditEvent).not.toHaveBeenCalled()
      expect(revalidatePath).not.toHaveBeenCalled()
    }
    it('the duty is no longer open (preview not_open) -> noLonger', async () => {
      previewCorrection.mockResolvedValue({ ok: false, code: 'not_open', message: 'That duty is no longer open, so there is nothing to fix.' })
      expect(await approve()).toEqual({ error: REVIEW_ERRORS.noLonger, code: 'not_open' })
      untouched()
    })
    it('the fingerprint is not the one the reviewer looked at -> changedSinceLooked', async () => {
      expect(await approve({ expectedFingerprint: 'F-OLD' })).toEqual({ error: REVIEW_ERRORS.changedSinceLooked, code: 'stale' })
      untouched()
    })
    it('the stored snapshot differs from the live row (an ordinary edit) -> requestOutOfDate', async () => {
      previewCorrection.mockResolvedValue({ ...PREVIEW_OK, targetSnapshot: { ...SNAPSHOT, shift: 'NS' } })
      expect(await approve()).toEqual({ error: REVIEW_ERRORS.requestOutOfDate, code: 'stale_snapshot' })
      untouched()
    })
    it('a forged {} snapshot -> requestOutOfDate', async () => {
      sessionRow = { ...STORED, target_snapshot: {} }
      expect(await approve()).toEqual({ error: REVIEW_ERRORS.requestOutOfDate, code: 'stale_snapshot' })
      untouched()
    })
    it('a submitted period (RPC submitted_window) keeps the row and says which one', async () => {
      applyRaw = { status: 'submitted_window', periods: ['0926'] }
      expect(await approve()).toEqual({ error: 'Period 0926 is already submitted — send it back first.' })
      expect(notifySaOfDecision).not.toHaveBeenCalled()
      expect(logAuditEvent).not.toHaveBeenCalled()
      expect(writes()).toEqual([])
    })
    it('own_record from the RPC (the admin IS the SA) -> the 4a own-record copy', async () => {
      applyRaw = { status: 'own_record' }
      expect(await approve()).toEqual({ error: OWN_RECORD })
      expect(notifySaOfDecision).not.toHaveBeenCalled()
    })
    it('a refused preview (would_worsen) is its message', async () => {
      previewCorrection.mockResolvedValue({ ok: false, code: 'would_worsen', message: 'That fix would leave more open duties in 2026-05A than there are now.' })
      expect(await approve()).toEqual({ error: 'That fix would leave more open duties in 2026-05A than there are now.' })
      untouched()
    })
  })

  it('Review Focus 3: the RPC says not_requested (the SA cancelled, or another reviewer won) -> alreadyHandled and NO notification', async () => {
    applyRaw = { status: 'not_requested' }
    expect(await approve()).toEqual({ error: REQUEST_ERRORS.alreadyHandled, code: 'handled' })
    expect(notifySaOfDecision).toHaveBeenCalledTimes(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('Review Focus 4: the notification rejects -> still ok with notified false; the decision stays committed and the page is revalidated', async () => {
    notifySaOfDecision.mockRejectedValue(new Error('smtp down'))
    expect(await approve()).toEqual({ ok: true, windows: [{ start: '2026-05-01', end: '2026-05-15' }], notified: false })
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(paths()).toEqual([...ADMIN_PATHS, DETAIL])
    expect(REVIEW_ERRORS.decidedButNotNotified).toBe('Decision saved, but the SA could not be notified.')
  })

  it('a notification that reached nobody (opted out / no account) is notified false, still ok', async () => {
    notifySaOfDecision.mockResolvedValue({ notified: 0, emailed: 0, skipped: 'opted_out' })
    expect(await approve()).toMatchObject({ ok: true, notified: false, skipped: 'opted_out' })
  })

  it('reject passes skipped through the same way; a delivered notice carries no skipped key', async () => {
    notifySaOfDecision.mockResolvedValue({ notified: 0, emailed: 0, skipped: 'registry_disabled' })
    expect(await reject()).toEqual({ ok: true, notified: false, skipped: 'registry_disabled' })
  })

  describe('approve with a DIFFERENT time (reviewerProposedLocal)', () => {
    const SET = '2026-05-05T11:30:00.000Z'                       // 19:30 Manila; the SA asked for 11:00Z = 19:00
    const withTime = (over: Record<string, unknown> = {}) => approve({ reviewerProposedLocal: '2026-05-05T19:30', note: 'Logbook shows 19:30', expectedFingerprint: bindFingerprintToTime('fp-1', SET), ...over })

    it('happy path: converts the Manila time, applies through the adjusted rpc with the PLAIN hash, audits adjusted, and tells the SA the new time', async () => {
      expect(await withTime()).toEqual({ ok: true, windows: [{ start: '2026-05-01', end: '2026-05-15' }], notified: true })
      expect(applySpy).toHaveBeenCalledWith(ADMIN, expect.objectContaining({ origin: 'sa_request', reviewerProposedAt: SET, note: 'Logbook shows 19:30' }))
      expect(commitApplyAdjusted).toHaveBeenCalledWith(ADMIN, expect.objectContaining({ correctionId: CID, expectedFingerprint: 'fp-1', reviewerProposedAt: SET }))
      expect(commitApply).not.toHaveBeenCalled()
      expect((logAuditEvent.mock.calls[0][0] as { metadata: Record<string, unknown> }).metadata).toMatchObject({ adjusted: true, reviewerProposedAt: SET })
      expect(notifySaOfDecision).toHaveBeenCalledWith(ADMIN, expect.objectContaining({ decision: 'approved', reviewerProposedAt: SET, proposedAt: STORED.proposed_at, note: 'Logbook shows 19:30' }))
    })
    it('NOTE REQUIRED server-side: a changed time with a blank / missing note is refused before the apply is even attempted (not only in the UI)', async () => {
      for (const note of [null, '', '   ', undefined]) {
        expect(await withTime({ note })).toEqual({ error: REVIEW_ERRORS.adjustedNoteRequired })
      }
      expect(applySpy).not.toHaveBeenCalled()
      expect(writes()).toEqual([])
      expect(notifySaOfDecision).not.toHaveBeenCalled()
    })
    it('re-typing the SA time (same minute) is NOT a change: note optional, plain path, no reviewer time anywhere', async () => {
      expect(await approve({ reviewerProposedLocal: '2026-05-05T19:00', note: null })).toMatchObject({ ok: true })
      expect(applySpy).toHaveBeenCalledWith(ADMIN, expect.objectContaining({ reviewerProposedAt: null }))
      expect(commitApply).toHaveBeenCalledTimes(1)
      expect(commitApplyAdjusted).not.toHaveBeenCalled()
    })
    it('a plain fingerprint with an edited time is stale (code stale), nothing committed or sent', async () => {
      expect(await withTime({ expectedFingerprint: 'fp-1' })).toEqual({ error: REVIEW_ERRORS.changedSinceLooked, code: 'stale' })
      expect(commitApplyAdjusted).not.toHaveBeenCalled()
      expect(notifySaOfDecision).not.toHaveBeenCalled()
    })
    it('garbage / wrong-type time -> timeInvalid; a request with no time -> timeNotAllowed; nothing applied', async () => {
      expect(await withTime({ reviewerProposedLocal: 'soon' })).toEqual({ error: 'That date and time is not valid.' })
      expect(await withTime({ reviewerProposedLocal: 12345 })).toEqual({ error: 'That date and time is not valid.' })
      sessionRow = { ...STORED, kind: 'trash', proposed_at: null }
      expect(await withTime()).toEqual({ error: 'This fix does not take a time.' })
      expect(applySpy).not.toHaveBeenCalled()
    })
    it('the SQL refusals of the adjusted rpc keep the request and say why (submitted period / time clash)', async () => {
      applyRaw = { status: 'submitted_window', periods: ['0926'] }
      expect(await withTime()).toEqual({ error: 'Period 0926 is already submitted — send it back first.' })
      applyRaw = { status: 'time_clash' }
      expect(await withTime()).toEqual({ error: 'This SA already has a sound-off at exactly that time.' })
      expect(notifySaOfDecision).not.toHaveBeenCalled()
      expect(logAuditEvent).not.toHaveBeenCalled()
    })
    // the S.respond hook answers `reconcile`'s one-row read on the sa_soundoff_corrections select
    it('lost reply + the same reviewer committed ANOTHER time from a second tab: reviewer told it was already handled, SA NOT notified, no audit (Codex r1 #1; unit proof in A6)', async () => {
      applyRaw = { status: 'garbage' }
      S.respond = (c) => ((c as Call).table === 'sa_soundoff_corrections' && (c as Call).op === 'select'
        ? { data: { status: 'applied', decided_by: ACTOR, reviewer_proposed_at: '2026-05-05T11:45:00+00:00', decision_note: 'Logbook shows 19:30' }, error: null } : undefined)
      expect(await withTime()).toMatchObject({ error: REQUEST_ERRORS.alreadyHandled, code: 'handled' })
      expect(notifySaOfDecision).not.toHaveBeenCalled()
      expect(logAuditEvent).not.toHaveBeenCalled()
    })
    it('lost reply + the same reviewer, same time AND same note: success, SA told that time and note, one audit', async () => {
      applyRaw = { status: 'garbage' }
      S.respond = (c) => ((c as Call).table === 'sa_soundoff_corrections' && (c as Call).op === 'select'
        ? { data: { status: 'applied', decided_by: ACTOR, reviewer_proposed_at: SET, decision_note: 'Logbook shows 19:30' }, error: null } : undefined)
      expect(await withTime()).toMatchObject({ ok: true })
      expect(notifySaOfDecision).toHaveBeenCalledWith(ADMIN, expect.objectContaining({ decision: 'approved', reviewerProposedAt: SET, note: 'Logbook shows 19:30' }))
      expect(logAuditEvent).toHaveBeenCalledTimes(1)
    })
    // Codex r2 #5: two tabs, one reviewer, the SAME adjusted time, DIFFERENT notes. Tab 1 saved 'Checked the camera log'; this tab (note 'Logbook shows 19:30') lost.
    it('lost reply + the same reviewer, SAME time, DIFFERENT saved note: reviewer told it was already handled, the SA is NOT told this tab\'s never-saved note, no audit', async () => {
      applyRaw = { status: 'garbage' }
      S.respond = (c) => ((c as Call).table === 'sa_soundoff_corrections' && (c as Call).op === 'select'
        ? { data: { status: 'applied', decided_by: ACTOR, reviewer_proposed_at: SET, decision_note: 'Checked the camera log' }, error: null } : undefined)
      expect(await withTime()).toMatchObject({ error: REQUEST_ERRORS.alreadyHandled, code: 'handled' })
      expect(notifySaOfDecision).not.toHaveBeenCalled()   // so 'Logbook shows 19:30' never reaches notifications.body / payload.note
      expect(logAuditEvent).not.toHaveBeenCalled()
    })
    it('gates still come first: a denied corrector never reaches the time parser', async () => {
      requireCorrector.mockImplementation(async () => ({ ok: false, error: 'Only admins can correct SA sound-offs.' }))
      expect(await withTime({ reviewerProposedLocal: 'soon' })).toEqual({ error: 'Only admins can correct SA sound-offs.' })
      expect(rateGate).not.toHaveBeenCalled()
    })
  })
})

describe('Reject', () => {
  it('a blank / whitespace note is noteRequired and nothing is written; over 500 is noteTooLong', async () => {
    for (const note of ['', '   \n\t ', undefined, null, 7]) {
      expect(await reject({ note })).toEqual({ error: REVIEW_ERRORS.noteRequired })
    }
    expect(await reject({ note: 'x'.repeat(501) })).toEqual({ error: REVIEW_ERRORS.noteTooLong })
    expect(writes()).toEqual([])
    expect(notifySaOfDecision).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })

  it('exactly 500 characters is accepted', async () => {
    expect(await reject({ note: 'x'.repeat(500) })).toMatchObject({ ok: true })
  })

  it('happy path: one conditional update (requested -> rejected), then audit, then notify(rejected), then revalidate the admin pages only', async () => {
    const out = await reject({ note: '  Not enough detail  ' })
    expect(out).toEqual({ ok: true, notified: true })
    const upd = S.calls.filter((c) => c.op === 'update')
    expect(upd).toHaveLength(1)
    expect(upd[0].table).toBe('sa_soundoff_corrections')
    expect(upd[0].payload).toEqual({ status: 'rejected', decided_by: ACTOR, decided_at: '2026-10-14T03:00:00.000Z', decision_note: 'Not enough detail' })
    expect(upd[0].filters).toEqual([['eq', 'id', CID], ['eq', 'status', 'requested']])
    expect(upd[0].returning).toBe(true)
    expect(S.order.filter((s) => ['read', 'gate', 'rate', 'db:sa_soundoff_corrections:update', 'audit', 'notify'].includes(s)))
      .toEqual(['read', 'gate', 'rate', 'db:sa_soundoff_corrections:update', 'audit', 'notify'])
    expect(S.order.indexOf('revalidate')).toBeGreaterThan(S.order.indexOf('notify'))
    expect(notifySaOfDecision).toHaveBeenCalledWith(ADMIN, expect.objectContaining({ decision: 'rejected', note: 'Not enough detail', saId: SA, correctionId: CID }))
    expect(paths()).toEqual(ADMIN_PATHS)
    expect(paths()).not.toContain(CORR)
    expect(commitApply).not.toHaveBeenCalled()
  })

  it('the audit row carries ids, kind and the note LENGTH, never the note', async () => {
    await reject({ note: 'Secret reviewer wording' })
    const audit = logAuditEvent.mock.calls[0][0] as { action: string; resourceType: string; resourceId: string; metadata: Record<string, unknown> }
    expect(audit.action).toBe('sa_payroll.correction_rejected')
    expect(audit.resourceId).toBe(CID)
    expect(Object.keys(audit.metadata).sort()).toEqual(['correctionId', 'kind', 'noteLength', 'saId', 'soundoffId'])
    expect(audit.metadata).toMatchObject({ correctionId: CID, kind: 'add_end', saId: SA, soundoffId: SO, noteLength: 'Secret reviewer wording'.length })
    expect(JSON.stringify(audit)).not.toMatch(/Secret reviewer wording|forgot to end/)
  })

  it('0 rows matched (the SA cancelled, or another reviewer decided first) -> alreadyHandled, no audit, no notification, no revalidation', async () => {
    S.respond = (c) => ((c as Call).op === 'update' ? { data: [], error: null } : undefined)
    expect(await reject()).toEqual({ error: REQUEST_ERRORS.alreadyHandled, code: 'handled' })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(notifySaOfDecision).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('a database error on the update is the fixed copy; nothing audited or sent', async () => {
    S.respond = (c) => ((c as Call).op === 'update' ? { data: null, error: { code: 'XX000', message: 'raw db text' } } : undefined)
    const out = await reject()
    expect(out).toEqual({ error: REVIEW_ERRORS.couldNotDecide })
    expect(JSON.stringify(out)).not.toContain('raw db text')
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(notifySaOfDecision).not.toHaveBeenCalled()
  })

  it('Review Focus 4: the notification rejects -> ok with notified false, the decision stays', async () => {
    notifySaOfDecision.mockRejectedValue(new Error('smtp down'))
    expect(await reject()).toEqual({ ok: true, notified: false })
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(paths()).toEqual(ADMIN_PATHS)
  })
})
