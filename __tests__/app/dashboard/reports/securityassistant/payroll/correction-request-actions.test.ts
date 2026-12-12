import { describe, it, expect, vi, beforeEach } from 'vitest'

const revalidatePath = vi.fn()
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }))

const order: string[] = []
const logAuditEvent = vi.fn(async (..._a: unknown[]) => { order.push('audit') })
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => logAuditEvent(...a),
  AUDIT_ACTIONS: { sa_payroll: { correction_requested: 'sa_payroll.correction_requested', correction_cancelled: 'sa_payroll.correction_cancelled' } },
}))

let rateAllowed = true
const rateGate = vi.fn(async (..._a: unknown[]) => ({ allowed: rateAllowed }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: (...a: unknown[]) => rateGate(...a),
  rateLimitError: () => ({ message: 'Rate limited — wait a moment.' }),
}))

vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-10-14T03:00:00Z') }))

const loadOwnEmployeeIds = vi.fn()
vi.mock('@/lib/sa-payroll/own-employees', () => ({
  loadOwnEmployeeIds: (...a: unknown[]) => loadOwnEmployeeIds(...a),
  OWN_LOOKUP_ERROR: 'own lookup failed',
}))
const requestedByOwnLogin = vi.fn()
vi.mock('@/lib/sa-payroll/corrections/pending', () => ({ requestedByOwnLogin: (...a: unknown[]) => requestedByOwnLogin(...a) }))
const previewCorrection = vi.fn()
vi.mock('@/lib/sa-payroll/corrections/preview', () => ({ previewCorrection: (...a: unknown[]) => previewCorrection(...a) }))
const notifyAdmins = vi.fn()
vi.mock('@/lib/notifications/admin-notify', () => ({ notifyAdmins: (...a: unknown[]) => notifyAdmins(...a) }))

// ---- fakes ----
let targetRow: Record<string, unknown> | null
let targetErr: unknown
let corrRow: Record<string, unknown> | null
let corrErr: unknown
let insertResult: { data: unknown; error: unknown }
let user: { id: string } | null
const sessionInserts: { table: string; row: Record<string, unknown> }[] = []
const sessionReads: string[] = []
const session = {
  auth: { getUser: vi.fn(async () => ({ data: { user } })) },
  from: vi.fn((table: string) => ({
    select: () => ({
      eq: () => ({
        maybeSingle: async () => {
          sessionReads.push(table)
          return table === 'sa_soundoffs' ? { data: targetRow, error: targetErr } : { data: corrRow, error: corrErr }
        },
      }),
    }),
    insert: (row: Record<string, unknown>) => {
      order.push('insert')
      sessionInserts.push({ table, row })
      return { select: () => ({ single: async () => insertResult }) }
    },
    update: () => { throw new Error('session UPDATE must not be used') },
  })),
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => session) }))

let adminAvailable = true
let cancelRows: unknown
let cancelErr: unknown
const adminUpdates: { patch: Record<string, unknown>; eqs: [string, unknown][] }[] = []
const adminInserts: unknown[] = []
const admin = {
  from: vi.fn((table: string) => ({
    select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: table === 'employees' ? { full_name: 'Sa Rosa' } : null, error: null }) }) }),
    insert: (row: unknown) => { adminInserts.push(row); throw new Error('admin INSERT must not be used for the request') },
    update: (patch: Record<string, unknown>) => {
      const rec = { patch, eqs: [] as [string, unknown][] }
      adminUpdates.push(rec)
      const chain = {
        eq: (c: string, v: unknown) => { rec.eqs.push([c, v]); return chain },
        select: async () => ({ data: cancelRows, error: cancelErr }),
      }
      return chain
    },
  })),
}
const createAdminClient = vi.fn(() => admin)
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => adminAvailable, createAdminClient: () => createAdminClient() }))

import { requestSoundoffCorrection, cancelCorrectionRequest, previewMyCorrection } from '@/app/dashboard/reports/securityassistant/payroll/correction-request-actions'
import { PREVIEW_REASON } from '@/lib/sa-payroll/corrections/sa-preview'
import { REQUEST_ERRORS, REQUEST_INPUT_ERRORS } from '@/lib/sa-payroll/corrections/request-messages'
import { CORRECTION_ADMIN_PATHS, CORRECTIONS_PAGE_PATH } from '@/lib/sa-payroll/corrections/revalidate-paths'

const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
const SA = 'sa-1'
const TARGET = { id: 'so-1', sa_id: SA, deleted_at: null }
const GOOD = { soundoffId: 'so-1', kind: 'add_end' as const, proposedLocal: '2026-10-13T17:30', reason: '  Phone died  ' }
const SNAPSHOT = { id: 'so-1', submitted_at: '2026-10-13T00:00:00Z', type: 'start', status: 'on_duty', shift: 'day', deleted: false }
const CORR = { id: 'c-1', sa_id: SA, soundoff_id: 'so-1', kind: 'add_end', status: 'requested', requested_by: 'login-A' }
const okPreview = { ok: true, targetSnapshot: SNAPSHOT, fingerprint: 'f' }
const ALL_MESSAGES = new Set<string>([...Object.values(REQUEST_ERRORS), ...Object.values(REQUEST_INPUT_ERRORS), 'own lookup failed', 'Rate limited — wait a moment.'])

beforeEach(() => {
  order.length = 0
  rateAllowed = true
  adminAvailable = true
  user = { id: 'login-A' }
  targetRow = { ...TARGET }; targetErr = null
  corrRow = { ...CORR }; corrErr = null
  insertResult = { data: { id: 'c-1', requested_at: '2026-10-14T03:00:01Z' }, error: null }
  cancelRows = [{ id: 'c-1' }]; cancelErr = null
  sessionInserts.length = 0; sessionReads.length = 0; adminUpdates.length = 0; adminInserts.length = 0
  for (const m of [revalidatePath, logAuditEvent, rateGate, createAdminClient, consoleError, session.auth.getUser, session.from, admin.from]) m.mockClear()
  loadOwnEmployeeIds.mockReset().mockResolvedValue({ ok: true, ids: new Set([SA]) })
  requestedByOwnLogin.mockReset().mockResolvedValue({ ok: true, filed: true })
  previewCorrection.mockReset().mockImplementation(async () => { order.push('preview'); return okPreview })
  notifyAdmins.mockReset().mockImplementation(async () => { order.push('notify') })
})

describe('requestSoundoffCorrection', () => {
  it('1. signed out → notSignedIn, nothing else called', async () => {
    user = null
    expect(await requestSoundoffCorrection(GOOD)).toEqual({ error: REQUEST_ERRORS.notSignedIn, code: 'other' })
    expect(rateGate).not.toHaveBeenCalled()
    expect(previewCorrection).not.toHaveBeenCalled()
    expect(session.from).not.toHaveBeenCalled()
    expect(createAdminClient).not.toHaveBeenCalled()
  })

  it('2. rate limited → rateLimitError message; no preview, no insert (the limit runs before any ledger work)', async () => {
    rateAllowed = false
    const r = await requestSoundoffCorrection(GOOD)
    expect(r).toEqual({ error: 'Rate limited — wait a moment.', code: 'other' })
    expect(rateGate).toHaveBeenCalledWith('sa_soundoff_correction_request', 'user:login-A', expect.objectContaining({ userId: 'login-A' }))
    expect(previewCorrection).not.toHaveBeenCalled()
    expect(sessionInserts).toHaveLength(0)
    expect(sessionReads).toHaveLength(0)
  })

  it.each([
    ['blank reason', { ...GOOD, reason: '   ' }, REQUEST_INPUT_ERRORS.reasonRequired],
    ['time kind without a time', { ...GOOD, proposedLocal: null }, REQUEST_INPUT_ERRORS.timeRequired],
    ['trash with a time', { ...GOOD, kind: 'trash' as const, proposedLocal: '2026-10-13T17:30' }, REQUEST_INPUT_ERRORS.timeNotAllowed],
  ])('3. invalid input (%s) → error before any read AND before the rate gate', async (_n, input, msg) => {
    expect(await requestSoundoffCorrection(input)).toEqual({ error: msg, code: 'other' })
    expect(rateGate).not.toHaveBeenCalled()
    expect(session.auth.getUser).not.toHaveBeenCalled()
    expect(session.from).not.toHaveBeenCalled()
    expect(previewCorrection).not.toHaveBeenCalled()
  })

  describe('4. ownership', () => {
    it('RLS hides the sound-off → notYours, and the admin client is never created', async () => {
      targetRow = null
      expect(await requestSoundoffCorrection(GOOD)).toEqual({ error: REQUEST_ERRORS.notYours, code: 'other' })
      expect(createAdminClient).not.toHaveBeenCalled()
      expect(previewCorrection).not.toHaveBeenCalled()
    })
    it('a trashed sound-off → notYours', async () => {
      targetRow = { ...TARGET, deleted_at: '2026-10-01T00:00:00Z' }
      expect(await requestSoundoffCorrection(GOOD)).toEqual({ error: REQUEST_ERRORS.notYours, code: 'other' })
      expect(createAdminClient).not.toHaveBeenCalled()
    })
    it('a failed session read → couldNotSend (never "not yours")', async () => {
      targetRow = null; targetErr = { message: 'boom secret' }
      expect(await requestSoundoffCorrection(GOOD)).toEqual({ error: REQUEST_ERRORS.couldNotSend, code: 'other' })
    })
    it('own lookup { ok:false } → OWN_LOOKUP_ERROR (fail closed), nothing previewed or inserted', async () => {
      loadOwnEmployeeIds.mockResolvedValue({ ok: false })
      expect(await requestSoundoffCorrection(GOOD)).toEqual({ error: 'own lookup failed', code: 'other' })
      expect(previewCorrection).not.toHaveBeenCalled()
      expect(sessionInserts).toHaveLength(0)
    })
    it("a row whose sa_id is not in the caller's ids (e.g. a supervisor RLS lets read it) → notYours", async () => {
      targetRow = { ...TARGET, sa_id: 'sa-OTHER' }
      expect(await requestSoundoffCorrection(GOOD)).toEqual({ error: REQUEST_ERRORS.notYours, code: 'other' })
      expect(previewCorrection).not.toHaveBeenCalled()
      expect(sessionInserts).toHaveLength(0)
    })
    it("a different SA's login → notYours", async () => {
      user = { id: 'login-OTHER' }
      loadOwnEmployeeIds.mockResolvedValue({ ok: true, ids: new Set(['sa-9']) })
      expect(await requestSoundoffCorrection(GOOD)).toEqual({ error: REQUEST_ERRORS.notYours, code: 'other' })
      expect(loadOwnEmployeeIds).toHaveBeenCalledWith(admin, 'login-OTHER')
      expect(sessionInserts).toHaveLength(0)
    })
  })

  it('5. no admin client → unavailable, nothing inserted', async () => {
    adminAvailable = false
    expect(await requestSoundoffCorrection(GOOD)).toEqual({ error: REQUEST_ERRORS.unavailable, code: 'other' })
    expect(createAdminClient).not.toHaveBeenCalled()
    expect(sessionInserts).toHaveLength(0)
  })

  it.each([
    // neutral rule messages pass through
    ['on_duty_now', 'msg-on_duty_now'],
    ['time_clash', 'msg-time_clash'],
    ['still_open', 'msg-still_open'],
    // worded for a reviewer in preview.ts ("send it back first"): the SA gets their own fixed copy (Fable F1)
    ['settled_window', REQUEST_ERRORS.periodSettled],
    ['would_worsen', REQUEST_ERRORS.wouldWorsen],
    ['not_open', REQUEST_ERRORS.notOpenAny],
    ['unavailable', REQUEST_ERRORS.couldNotSend],
  ])('6. preview refuses (%s) → SA-facing copy, and NO insert', async (code, expected) => {
    previewCorrection.mockResolvedValue({ ok: false, code, message: `msg-${code}` })
    expect(await requestSoundoffCorrection(GOOD)).toEqual({ error: expected, code: 'other' })
    expect(sessionInserts).toHaveLength(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(notifyAdmins).not.toHaveBeenCalled()
  })
  it('6b. the settled refusal never carries the admin text (preview.ts "send it back first")', async () => {
    previewCorrection.mockResolvedValue({ ok: false, code: 'settled_window', message: 'Period 0926 is already submitted — send it back first.' })
    const r = await requestSoundoffCorrection(GOOD) as { error: string }
    expect(r.error).toBe('This period is already submitted or decided — ask your reviewer.')
    expect(r.error).not.toMatch(/send it back|0926/)
  })

  it('7. happy path: ownership → preview → SESSION insert → audit → notify, then revalidates (not the SA page)', async () => {
    const r = await requestSoundoffCorrection(GOOD)
    expect(r).toEqual({ ok: true, correctionId: 'c-1', requestedAt: '2026-10-14T03:00:01Z' })
    expect(order).toEqual(['preview', 'insert', 'audit', 'notify'])
    expect(loadOwnEmployeeIds).toHaveBeenCalledWith(admin, 'login-A')
    expect(previewCorrection).toHaveBeenCalledWith(
      admin,
      { saId: SA, soundoffId: 'so-1', kind: 'add_end', proposedAt: expect.stringMatching(/^2026-10-13T09:30:00/), reason: 'Phone died' },
      Date.parse('2026-10-14T03:00:00Z'),
    )
    expect(sessionInserts).toEqual([{
      table: 'sa_soundoff_corrections',
      row: {
        sa_id: SA, soundoff_id: 'so-1', kind: 'add_end', proposed_at: expect.stringMatching(/^2026-10-13T09:30:00/), reason: 'Phone died',
        status: 'requested', requested_by: 'login-A', target_snapshot: SNAPSHOT,
      },
    }])
    expect(adminInserts).toHaveLength(0)   // the insert went through the session client, never the admin client
    const audit = logAuditEvent.mock.calls[0][0] as { action: string; resourceId: string; metadata: Record<string, unknown> }
    expect(audit.action).toBe('sa_payroll.correction_requested')
    expect(audit.resourceId).toBe('c-1')
    expect(audit.metadata).toEqual({ correctionId: 'c-1', kind: 'add_end', saId: SA, soundoffId: 'so-1', direct: false })
    expect(JSON.stringify(audit)).not.toMatch(/Phone died/)
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    expect(notifyAdmins.mock.calls[0][0].body).toContain('Sa Rosa')
    const paths = revalidatePath.mock.calls.map((c) => c[0])
    expect(paths.sort()).toEqual([...CORRECTION_ADMIN_PATHS, CORRECTIONS_PAGE_PATH].sort())
    expect(paths).not.toContain('/dashboard/reports/securityassistant/payroll')
  })

  describe('8. insert errors map to fixed strings', () => {
    it('23505 → alreadyWaiting', async () => {
      insertResult = { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } }
      expect(await requestSoundoffCorrection(GOOD)).toEqual({ error: REQUEST_ERRORS.alreadyWaiting, code: 'already_waiting' })
      expect(logAuditEvent).not.toHaveBeenCalled()
      expect(notifyAdmins).not.toHaveBeenCalled()
    })
    it("the cap trigger's own error → tooMany", async () => {
      insertResult = { data: null, error: { code: 'P0001', message: 'sa_correction_cap' } }
      expect(await requestSoundoffCorrection(GOOD)).toEqual({ error: REQUEST_ERRORS.tooMany, code: 'too_many' })
    })
    it('a P0001 with another message is NOT tooMany (no re-count heuristic)', async () => {
      insertResult = { data: null, error: { code: 'P0001', message: 'something else' } }
      expect(await requestSoundoffCorrection(GOOD)).toEqual({ error: REQUEST_ERRORS.couldNotSend, code: 'other' })
    })
    it('any other RLS/insert error → couldNotSend; the raw message is never returned', async () => {
      insertResult = { data: null, error: { code: '42501', message: 'new row violates row-level security policy for table "sa_soundoff_corrections"' } }
      const r = await requestSoundoffCorrection(GOOD) as { error: string; code: string }
      expect(r).toEqual({ error: REQUEST_ERRORS.couldNotSend, code: 'other' })
      expect(ALL_MESSAGES.has(r.error)).toBe(true)
      expect(consoleError).toHaveBeenCalled()
      expect(JSON.stringify(consoleError.mock.calls)).not.toMatch(/violates/)
    })
  })

  it('9. notifyAdmins rejects → still { ok: true }, audit written, console.error called, awaited (no flush needed)', async () => {
    // rejects on a LATER macrotask: only an awaited call has logged the failure by the time the action returns
    notifyAdmins.mockImplementation(() => new Promise((_, reject) => setTimeout(() => reject(new Error('registry down')), 5)))
    const r = await requestSoundoffCorrection(GOOD)
    expect(r).toEqual({ ok: true, correctionId: 'c-1', requestedAt: '2026-10-14T03:00:01Z' })
    expect(notifyAdmins).toHaveBeenCalledTimes(1)
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect(consoleError).toHaveBeenCalled()
    expect(revalidatePath).toHaveBeenCalled()
  })
})

describe('cancelCorrectionRequest', () => {
  const IN = { correctionId: 'c-1' }

  it('signed out → notSignedIn, nothing else called', async () => {
    user = null
    expect(await cancelCorrectionRequest(IN)).toEqual({ error: REQUEST_ERRORS.notSignedIn, code: 'other' })
    expect(rateGate).not.toHaveBeenCalled()
    expect(session.from).not.toHaveBeenCalled()
  })

  it('a malformed id → fixed error before the rate gate', async () => {
    expect(await cancelCorrectionRequest({ correctionId: 42 as unknown as string })).toEqual({ error: REQUEST_ERRORS.requestNotFound, code: 'other' })
    expect(rateGate).not.toHaveBeenCalled()
  })

  it('rate limited → rateLimitError message, nothing read', async () => {
    rateAllowed = false
    expect(await cancelCorrectionRequest(IN)).toEqual({ error: 'Rate limited — wait a moment.', code: 'other' })
    expect(rateGate).toHaveBeenCalledWith('sa_soundoff_correction_request', 'user:login-A', expect.objectContaining({ userId: 'login-A' }))
    expect(sessionReads).toHaveLength(0)
    expect(adminUpdates).toHaveLength(0)
  })

  it('row not visible (RLS) → requestNotFound; admin client never created', async () => {
    corrRow = null
    expect(await cancelCorrectionRequest(IN)).toEqual({ error: REQUEST_ERRORS.requestNotFound, code: 'other' })
    expect(createAdminClient).not.toHaveBeenCalled()
  })

  it('a failed read → couldNotCancel', async () => {
    corrRow = null; corrErr = { message: 'secret' }
    expect(await cancelCorrectionRequest(IN)).toEqual({ error: REQUEST_ERRORS.couldNotCancel, code: 'other' })
  })

  it('no admin client → unavailable', async () => {
    adminAvailable = false
    expect(await cancelCorrectionRequest(IN)).toEqual({ error: REQUEST_ERRORS.unavailable, code: 'other' })
    expect(adminUpdates).toHaveLength(0)
  })

  it("own lookup fails → OWN_LOOKUP_ERROR; sa_id not in own ids → notYours; nothing written", async () => {
    loadOwnEmployeeIds.mockResolvedValue({ ok: false })
    expect(await cancelCorrectionRequest(IN)).toEqual({ error: 'own lookup failed', code: 'other' })
    loadOwnEmployeeIds.mockResolvedValue({ ok: true, ids: new Set(['sa-9']) })
    expect(await cancelCorrectionRequest(IN)).toEqual({ error: REQUEST_ERRORS.notYours, code: 'other' })
    expect(adminUpdates).toHaveLength(0)
  })

  it("status !== 'requested' → alreadyDecidedReload with code 'handled'", async () => {
    corrRow = { ...CORR, status: 'applied', requested_by: 'login-A' }
    expect(await cancelCorrectionRequest(IN)).toEqual({ error: REQUEST_ERRORS.alreadyDecidedReload, code: 'handled' })
    expect(adminUpdates).toHaveLength(0)
  })

  it('an admin-started (stranded) row → notYourRequest; nothing written', async () => {
    corrRow = { ...CORR, status: 'requested', requested_by: 'admin-login' }
    requestedByOwnLogin.mockResolvedValue({ ok: true, filed: false })
    expect(await cancelCorrectionRequest(IN)).toEqual({ error: REQUEST_ERRORS.notYourRequest, code: 'other' })
    expect(requestedByOwnLogin).toHaveBeenCalledWith(admin, { requestedBy: 'admin-login', saId: SA })
    expect(adminUpdates).toHaveLength(0)
  })

  it('a failed requester lookup → couldNotCancel, nothing written (fail closed)', async () => {
    requestedByOwnLogin.mockResolvedValue({ ok: false })
    expect(await cancelCorrectionRequest(IN)).toEqual({ error: REQUEST_ERRORS.couldNotCancel, code: 'other' })
    expect(adminUpdates).toHaveLength(0)
  })

  it('linked login: requested by login B, cancelled from login A of the same SA → allowed', async () => {
    corrRow = { ...CORR, status: 'requested', requested_by: 'login-B' }
    expect(await cancelCorrectionRequest(IN)).toEqual({ ok: true })
    expect(requestedByOwnLogin).toHaveBeenCalledWith(admin, { requestedBy: 'login-B', saId: SA })
  })

  it('happy path: conditional admin update, audit, revalidates', async () => {
    expect(await cancelCorrectionRequest(IN)).toEqual({ ok: true })
    expect(adminUpdates).toHaveLength(1)
    expect(adminUpdates[0].patch).toEqual({ status: 'cancelled', decided_by: 'login-A', decided_at: '2026-10-14T03:00:00.000Z', decision_note: null })
    expect(adminUpdates[0].eqs).toEqual([['id', 'c-1'], ['status', 'requested']])
    const audit = logAuditEvent.mock.calls[0][0] as { action: string; metadata: Record<string, unknown> }
    expect(audit.action).toBe('sa_payroll.correction_cancelled')
    expect(audit.metadata).toEqual({ correctionId: 'c-1', kind: 'add_end', saId: SA, soundoffId: 'so-1' })
    expect(revalidatePath.mock.calls.map((c) => c[0]).sort()).toEqual([...CORRECTION_ADMIN_PATHS, CORRECTIONS_PAGE_PATH].sort())
    expect(revalidatePath).not.toHaveBeenCalledWith('/dashboard/reports/securityassistant/payroll')
  })

  it("0 rows affected → code 'handled', no audit, no revalidate", async () => {
    cancelRows = []
    expect(await cancelCorrectionRequest(IN)).toEqual({ error: REQUEST_ERRORS.alreadyDecidedReload, code: 'handled' })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('an update error → couldNotCancel (raw text never returned), no audit', async () => {
    cancelRows = null; cancelErr = { code: 'XX000', message: 'raw db text' }
    const r = await cancelCorrectionRequest(IN) as { error: string }
    expect(r).toEqual({ error: REQUEST_ERRORS.couldNotCancel, code: 'other' })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalled()
  })
})

describe('previewMyCorrection (SA effect preview: read-only, own duty only, SA-safe fields only)', () => {
  const INPUT = { soundoffId: 'so-1', kind: 'add_end' as const, proposedLocal: '2026-10-13T17:30' }
  const CELL = { periodStart: '2026-09-26', periodEnd: '2026-10-10', periodCode: '0926', openBefore: 2, openAfter: 0, workedMinsBefore: 100, workedMinsAfter: 790 }
  beforeEach(() => {
    previewCorrection.mockReset().mockResolvedValue({
      ...okPreview, cells: [{ ...CELL, internalNote: 'admin only' }], target: { id: 'so-1', note: 'admin note' },
      windows: [{ startDate: '2026-09-26' }], timestamps: ['2026-10-13T00:00:00Z'],
    })
  })

  it('returns ONLY the period / hour fields: no fingerprint, snapshot, target, windows or timestamps', async () => {
    const r = await previewMyCorrection(INPUT)
    expect(r).toEqual({ ok: true, cells: [CELL] })
    const text = JSON.stringify(r)
    for (const leak of ['fingerprint', 'targetSnapshot', 'target', 'windows', 'timestamps', 'internalNote', 'admin']) expect(text).not.toContain(leak)
  })

  it('previews the OWN duty with the converted time and the placeholder reason', async () => {
    await previewMyCorrection(INPUT)
    expect(previewCorrection).toHaveBeenCalledTimes(1)
    expect(previewCorrection.mock.calls[0][1]).toEqual({
      saId: SA, soundoffId: 'so-1', kind: 'add_end', proposedAt: '2026-10-13T09:30:00.000Z', reason: PREVIEW_REASON,
    })
  })

  it('is strictly read-only: no insert, update, audit row, notification or revalidation', async () => {
    await previewMyCorrection(INPUT)
    expect(sessionInserts).toHaveLength(0)
    expect(adminUpdates).toHaveLength(0)
    expect(adminInserts).toHaveLength(0)
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(notifyAdmins).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('uses its OWN rate bucket (not the request bucket) and runs the gate before any read', async () => {
    rateAllowed = false
    expect(await previewMyCorrection(INPUT)).toEqual({ error: 'Rate limited — wait a moment.', code: 'other' })
    expect(rateGate).toHaveBeenCalledWith('sa_soundoff_correction_preview', 'user:login-A', expect.objectContaining({ userId: 'login-A' }))
    expect(sessionReads).toHaveLength(0)
    expect(previewCorrection).not.toHaveBeenCalled()
  })

  it('signed out -> notSignedIn; malformed input -> error with NO rate token burned', async () => {
    user = null
    expect(await previewMyCorrection(INPUT)).toEqual({ error: REQUEST_ERRORS.notSignedIn, code: 'other' })
    user = { id: 'login-A' }
    rateGate.mockClear()
    expect(await previewMyCorrection({ ...INPUT, proposedLocal: null })).toEqual({ error: REQUEST_INPUT_ERRORS.timeRequired, code: 'other' })
    expect(rateGate).not.toHaveBeenCalled()
  })

  describe('ownership (same gate as the request action)', () => {
    it("someone else's sound-off (sa_id not in the caller's ids, e.g. a supervisor RLS admits) -> notYours, never previewed", async () => {
      targetRow = { ...TARGET, sa_id: 'sa-OTHER' }
      expect(await previewMyCorrection(INPUT)).toEqual({ error: REQUEST_ERRORS.notYours, code: 'other' })
      expect(previewCorrection).not.toHaveBeenCalled()
    })
    it('RLS hides the row, or it is trashed -> notYours, admin client never created', async () => {
      targetRow = null
      expect(await previewMyCorrection(INPUT)).toEqual({ error: REQUEST_ERRORS.notYours, code: 'other' })
      targetRow = { ...TARGET, deleted_at: '2026-10-01T00:00:00Z' }
      expect(await previewMyCorrection(INPUT)).toEqual({ error: REQUEST_ERRORS.notYours, code: 'other' })
      expect(createAdminClient).not.toHaveBeenCalled()
    })
    it('a linked login (alias) whose ids include the SA is admitted', async () => {
      loadOwnEmployeeIds.mockResolvedValue({ ok: true, ids: new Set(['other-record', SA]) })
      expect(await previewMyCorrection(INPUT)).toMatchObject({ ok: true })
    })
    it('own lookup failure -> OWN_LOOKUP_ERROR (fail closed)', async () => {
      loadOwnEmployeeIds.mockResolvedValue({ ok: false })
      expect(await previewMyCorrection(INPUT)).toEqual({ error: 'own lookup failed', code: 'other' })
      expect(previewCorrection).not.toHaveBeenCalled()
    })
  })

  describe('refusals and failures are fixed SA-worded text', () => {
    it.each([
      ['settled_window', REQUEST_ERRORS.periodSettled],
      ['would_worsen', REQUEST_ERRORS.wouldWorsen],
      ['not_open', REQUEST_ERRORS.notOpenAny],
      ['unavailable', REQUEST_ERRORS.previewUnavailable],
    ])('%s', async (code, text) => {
      previewCorrection.mockResolvedValue({ ok: false, code, message: 'send it back first (admin words)' })
      expect(await previewMyCorrection(INPUT)).toEqual({ error: text, code: 'other' })
    })
    it('previewCorrection THROWING is previewUnavailable, logged with a constant message, exception text never returned', async () => {
      previewCorrection.mockRejectedValue(new Error('secret internals'))
      const r = await previewMyCorrection(INPUT)
      expect(r).toEqual({ error: REQUEST_ERRORS.previewUnavailable, code: 'other' })
      expect(JSON.stringify(r)).not.toContain('secret')
      expect(consoleError.mock.calls[0][0]).toBe('[sa-payroll] correction preview threw')
    })
  })
})
