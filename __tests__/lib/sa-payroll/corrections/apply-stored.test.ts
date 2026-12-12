// applyStoredRequest: the body of 4a's applyWaitingCorrection (test 14 cases re-run against it directly) plus the two deliberate
// additions: the origin partition and the stored-snapshot check. Order is pinned: still waiting -> origin -> preview -> fingerprint ->
// snapshot -> RPC.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const order: string[] = []
const revalidatePath = vi.fn((..._a: unknown[]) => { order.push('revalidate') })
vi.mock('next/cache', () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }))
const logAuditEvent = vi.fn(async (..._a: unknown[]) => { order.push('audit') })
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: (...a: unknown[]) => logAuditEvent(...a),
  AUDIT_ACTIONS: { sa_payroll: { correction_applied: 'sa_payroll.correction_applied' } },
}))

const requestedByOwnLogin = vi.fn(async (..._a: unknown[]): Promise<unknown> => { order.push('origin'); return { ok: true, filed: false } })
vi.mock('@/lib/sa-payroll/corrections/pending', () => ({ requestedByOwnLogin: (...a: unknown[]) => requestedByOwnLogin(...a) }))

const previewCorrection = vi.fn(async (..._a: unknown[]): Promise<unknown> => { order.push('preview'); return PREVIEW_OK })
vi.mock('@/lib/sa-payroll/corrections/preview', () => ({ previewCorrection: (...a: unknown[]) => previewCorrection(...a) }))

let applyRaw: unknown = { status: 'applied', windows: [{ start: '2026-05-01', end: '2026-05-15' }] }
const commitApply = vi.fn()
const commitApplyAdjusted = vi.fn()
vi.mock('@/lib/sa-payroll/corrections/commit', async (orig) => {
  const real = await orig<typeof import('@/lib/sa-payroll/corrections/commit')>()
  return {
    ...real,
    commitApply: (...a: unknown[]) => { order.push('commit'); commitApply(...a); return Promise.resolve(real.mapRpcResult(applyRaw, 'applied')) },
    commitApplyAdjusted: (...a: unknown[]) => { order.push('commit-adjusted'); commitApplyAdjusted(...a); return Promise.resolve(real.mapRpcResult(applyRaw, 'applied')) },
  }
})

import { applyStoredRequest, reconcile, snapshotMatches, SNAPSHOT_KEYS, UNKNOWN_OUTCOME, type StoredRequestRow } from '@/lib/sa-payroll/corrections/apply-stored'
import { bindFingerprintToTime } from '@/lib/sa-payroll/corrections/adjusted-fingerprint'
import { REQUEST_ERRORS, REVIEW_ERRORS } from '@/lib/sa-payroll/corrections/request-messages'

const SO = '5a000000-0000-4000-8000-000000000001'
const SNAP = { id: SO, submitted_at: '2026-05-05T00:00:00.000Z', type: 'start', status: 'on_duty', shift: 'DS', deleted: false } as const
const PREVIEW_OK = {
  ok: true, fingerprint: 'fp-1', targetSnapshot: SNAP,
  windows: [{ startDate: '2026-05-01', endDate: '2026-05-15' }],
  cells: [{ periodStart: '2026-05-01', periodEnd: '2026-05-15', periodCode: '2026-05A', openBefore: 2, openAfter: 1, workedMinsBefore: 0, workedMinsAfter: 720 }],
}
const ROW: StoredRequestRow = {
  id: 'c-1', sa_id: 'emp-sa', soundoff_id: SO, kind: 'add_end', proposed_at: '2026-05-05T11:00:00+00:00', reason: 'forgot to end',
  status: 'requested', requested_by: 'user-sa', target_snapshot: { ...SNAP },
}
const updates: unknown[] = []
let reconRow: unknown = { data: null, error: null, status: 200 }
const reconSelects: string[] = []
const chain: Record<string, unknown> = { eq: () => chain, maybeSingle: async () => reconRow }
const ADMIN = { from: (t: string) => ({
  update: (p: unknown) => { updates.push([t, p]); return {} },
  select: (cols: string) => { reconSelects.push(cols); return chain },
}) }
const run = (over: Record<string, unknown> = {}, rowOver: Partial<StoredRequestRow> = {}) => applyStoredRequest(ADMIN as never, {
  row: { ...ROW, ...rowOver }, actorId: 'user-admin', expectedFingerprint: 'fp-1', note: null, nowMs: 1_000, origin: 'sa_request', ...over,
} as never)

beforeEach(() => {
  order.length = 0; updates.length = 0
  reconRow = { data: null, error: null, status: 200 }; reconSelects.length = 0
  for (const m of [revalidatePath, logAuditEvent, requestedByOwnLogin, previewCorrection, commitApply, commitApplyAdjusted]) m.mockClear()
  requestedByOwnLogin.mockImplementation(async () => { order.push('origin'); return { ok: true, filed: true } })   // default: SA-filed, matching origin 'sa_request'
  previewCorrection.mockImplementation(async () => { order.push('preview'); return PREVIEW_OK })
  applyRaw = { status: 'applied', windows: [{ start: '2026-05-01', end: '2026-05-15' }] }
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('snapshotMatches (pure)', () => {
  it('true only when all six keys are equal', () => { expect(snapshotMatches({ ...SNAP }, SNAP)).toBe(true) })
  it.each([['null', null], ['a string', 'x'], ['a number', 7], ['an array', [SNAP]], ['an empty object', {}]])('false for %s', (_n, v) => {
    expect(snapshotMatches(v, SNAP)).toBe(false)
  })
  it.each(SNAP_KEYS())('false when the key %s is missing', (k) => {
    const { [k]: _gone, ...rest } = { ...SNAP } as Record<string, unknown>
    expect(snapshotMatches(rest, SNAP)).toBe(false)
  })
  it.each(SNAP_KEYS())('false when the key %s differs', (k) => {
    expect(snapshotMatches({ ...SNAP, [k]: k === 'deleted' ? true : 'other' }, SNAP)).toBe(false)
  })
  it('a null shift compares by value (null === null)', () => {
    expect(snapshotMatches({ ...SNAP, shift: null }, { ...SNAP, shift: null } as never)).toBe(true)
  })
})
function SNAP_KEYS() { return [...SNAPSHOT_KEYS] }

describe('4a test 14, run against applyStoredRequest directly', () => {
  it('a row that is not `requested` is refused as handled before anything else runs', async () => {
    expect(await run({}, { status: 'applied' })).toEqual({ ok: false, code: 'handled', error: 'That request was already handled.' })
    expect(order).toEqual([])
  })
  it('a fingerprint other than the fresh one -> changedSinceLooked, no commit, no write', async () => {
    expect(await run({ expectedFingerprint: 'F-OLD' })).toEqual({ ok: false, code: 'stale', error: REVIEW_ERRORS.changedSinceLooked })
    expect(commitApply).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('a refused preview (would_worsen) is its message, row kept', async () => {
    previewCorrection.mockResolvedValue({ ok: false, code: 'would_worsen', message: 'That fix would leave more open duties in 2026-05A than there are now.' })
    expect(await run()).toEqual({ ok: false, error: 'That fix would leave more open duties in 2026-05A than there are now.' })
    expect(commitApply).not.toHaveBeenCalled()
  })
  it('a preview that says not_open carries code not_open', async () => {
    previewCorrection.mockResolvedValue({ ok: false, code: 'not_open', message: 'That duty is no longer open, so there is nothing to fix.' })
    expect(await run()).toEqual({ ok: false, code: 'not_open', error: 'That duty is no longer open, so there is nothing to fix.' })
  })
  it('the preview is rebuilt from the STORED fields', async () => {
    await run()
    expect(previewCorrection).toHaveBeenCalledWith(ADMIN, { saId: 'emp-sa', soundoffId: SO, kind: 'add_end', proposedAt: '2026-05-05T11:00:00.000Z', reason: 'forgot to end' }, 1_000)
  })
  it('a commit failure KEEPS the row (no delete, no update, no audit) and returns the mapped copy', async () => {
    applyRaw = { status: 'conflict', detail: 'target changed' }
    expect(await run()).toEqual({ ok: false, error: 'That sound-off changed — re-check and try again.' })
    expect(updates).toEqual([])
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('not_requested from the RPC -> code handled', async () => {
    applyRaw = { status: 'not_requested' }
    expect(await run()).toEqual({ ok: false, code: 'handled', error: 'This request was already handled.' })
  })
  it('success: commits with the fresh fingerprint and the actor, returns windows + kind', async () => {
    expect(await run()).toEqual({ ok: true, windows: [{ start: '2026-05-01', end: '2026-05-15' }], kind: 'add_end' })
    expect(commitApply).toHaveBeenCalledWith(ADMIN, expect.objectContaining({ correctionId: 'c-1', actorId: 'user-admin', expectedFingerprint: 'fp-1' }))
  })
})

describe('origin partition', () => {
  it("stranded_retry on a row requested by one of the SA's logins -> wrong_origin (saFiled), nothing previewed or committed", async () => {
    requestedByOwnLogin.mockImplementation(async () => { order.push('origin'); return { ok: true, filed: true } })
    expect(await run({ origin: 'stranded_retry' })).toEqual({ ok: false, code: 'wrong_origin', error: REVIEW_ERRORS.saFiled })
    expect(requestedByOwnLogin).toHaveBeenCalledWith(ADMIN, { requestedBy: 'user-sa', saId: 'emp-sa' })
    expect(previewCorrection).not.toHaveBeenCalled()
    expect(commitApply).not.toHaveBeenCalled()
  })
  it('sa_request on a row an admin requested -> wrong_origin (notSaFiled)', async () => {
    requestedByOwnLogin.mockImplementation(async () => { order.push('origin'); return { ok: true, filed: false } })
    expect(await run({ origin: 'sa_request' }, { requested_by: 'user-admin' })).toEqual({ ok: false, code: 'wrong_origin', error: REVIEW_ERRORS.notSaFiled })
    expect(previewCorrection).not.toHaveBeenCalled()
    expect(commitApply).not.toHaveBeenCalled()
  })
  it('a failed requester lookup fails closed with the unavailable copy (both origins)', async () => {
    requestedByOwnLogin.mockImplementation(async () => ({ ok: false }))
    for (const origin of ['stranded_retry', 'sa_request']) {
      expect(await run({ origin })).toEqual({ ok: false, error: REQUEST_ERRORS.unavailable })
    }
    expect(commitApply).not.toHaveBeenCalled()
  })
  it('the matching origins proceed', async () => {
    requestedByOwnLogin.mockImplementation(async () => ({ ok: true, filed: false }))
    expect(await run({ origin: 'stranded_retry' }, { requested_by: 'user-admin' })).toMatchObject({ ok: true })
    requestedByOwnLogin.mockImplementation(async () => ({ ok: true, filed: true }))
    expect(await run({ origin: 'sa_request' })).toMatchObject({ ok: true })
  })
})

describe('note and audit', () => {
  it('forwards the note as p_decision_note (commitApply note)', async () => {
    await run({ note: 'Checked the gate log.' })
    expect(commitApply).toHaveBeenCalledWith(ADMIN, expect.objectContaining({ note: 'Checked the gate log.' }))
  })
  it('stranded_retry audits { retried: true }, sa_request audits { fromRequest: true }; never the reason or the note', async () => {
    requestedByOwnLogin.mockImplementation(async () => ({ ok: true, filed: false }))
    await run({ origin: 'stranded_retry', note: 'secret note' }, { requested_by: 'user-admin' })
    const retry = logAuditEvent.mock.calls[0][0] as { metadata: Record<string, unknown> }
    expect(retry.metadata).toMatchObject({ retried: true, correctionId: 'c-1', kind: 'add_end', soundoffId: SO, saId: 'emp-sa' })
    expect(retry.metadata).not.toHaveProperty('fromRequest')
    logAuditEvent.mockClear()
    requestedByOwnLogin.mockImplementation(async () => ({ ok: true, filed: true }))
    await run({ origin: 'sa_request', note: 'secret note' })
    const req = logAuditEvent.mock.calls[0][0] as { metadata: Record<string, unknown> }
    expect(req.metadata).toMatchObject({ fromRequest: true, correctionId: 'c-1' })
    expect(req.metadata).not.toHaveProperty('retried')
    expect(JSON.stringify([retry, req])).not.toMatch(/secret note|forgot to end/)
  })
  it('revalidation: a stranded retry revalidates the Corrections page too; a request approval leaves ALL revalidation to its action', async () => {
    requestedByOwnLogin.mockImplementation(async () => ({ ok: true, filed: false }))
    await run({ origin: 'stranded_retry' }, { requested_by: 'user-admin' })
    expect(revalidatePath.mock.calls.map((c) => c[0])).toContain('/dashboard/reports/admin/sa-payroll/corrections')
    revalidatePath.mockClear()
    requestedByOwnLogin.mockImplementation(async () => ({ ok: true, filed: true }))
    await run({ origin: 'sa_request' })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('stored snapshot: the request is about what the SA SAW', () => {
  it('(a) normal drift: stored shift DS, live shift NS, fingerprint still matching -> stale_snapshot, NO commit, row stays', async () => {
    previewCorrection.mockResolvedValue({ ...PREVIEW_OK, targetSnapshot: { ...SNAP, shift: 'NS' } })
    expect(await run()).toEqual({ ok: false, code: 'stale_snapshot', error: REVIEW_ERRORS.requestOutOfDate })
    expect(commitApply).not.toHaveBeenCalled()
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(updates).toEqual([])
  })
  it('(b) a forged {} snapshot with a matching fingerprint -> the same refusal', async () => {
    expect(await run({}, { target_snapshot: {} })).toEqual({ ok: false, code: 'stale_snapshot', error: REVIEW_ERRORS.requestOutOfDate })
    expect(commitApply).not.toHaveBeenCalled()
  })
  it('(c) a stored snapshot equal to the live image proceeds to commitApply', async () => {
    expect(await run()).toMatchObject({ ok: true })
    expect(commitApply).toHaveBeenCalledTimes(1)
  })
  it('(d) order: fingerprint check FIRST (changedSinceLooked), snapshot SECOND, RPC LAST', async () => {
    // both wrong: the fingerprint verdict wins
    expect(await run({ expectedFingerprint: 'F-OLD' }, { target_snapshot: {} })).toMatchObject({ code: 'stale', error: REVIEW_ERRORS.changedSinceLooked })
    order.length = 0
    expect(await run()).toMatchObject({ ok: true })
    expect(order.filter((s) => ['origin', 'preview', 'commit'].includes(s))).toEqual(['origin', 'preview', 'commit'])
    order.length = 0
    await run({}, { target_snapshot: {} })
    expect(order).not.toContain('commit')
  })
  it('the snapshot is never rewritten (no update at all on a stale or a clean run)', async () => {
    await run({}, { target_snapshot: {} })
    await run()
    expect(updates).toEqual([])
  })
})

describe('approve with a DIFFERENT time (reviewerProposedAt)', () => {
  const SET = '2026-05-05T11:30:00.000Z'            // the SA asked for 11:00Z in ROW
  const token = bindFingerprintToTime('fp-1', SET)
  const adjusted = (over: Record<string, unknown> = {}, rowOver: Partial<StoredRequestRow> = {}) =>
    run({ reviewerProposedAt: SET, note: 'Logbook shows 19:30', expectedFingerprint: token, ...over }, rowOver)

  it('previews the REVIEWER time, accepts the bound token and commits through the ADJUSTED rpc with the PLAIN hash', async () => {
    expect(await adjusted()).toEqual({ ok: true, windows: [{ start: '2026-05-01', end: '2026-05-15' }], kind: 'add_end' })
    expect(previewCorrection).toHaveBeenCalledWith(ADMIN, { saId: 'emp-sa', soundoffId: SO, kind: 'add_end', proposedAt: SET, reason: 'forgot to end' }, 1_000)
    expect(commitApplyAdjusted).toHaveBeenCalledWith(ADMIN, { correctionId: 'c-1', actorId: 'user-admin', expectedFingerprint: 'fp-1', note: 'Logbook shows 19:30', reviewerProposedAt: SET })
    expect(commitApply).not.toHaveBeenCalled()
  })
  it('the PLAIN fingerprint (the preview of the SA time) is refused as stale for an edited time: a stale UI preview of another time cannot be approved', async () => {
    expect(await adjusted({ expectedFingerprint: 'fp-1' })).toEqual({ ok: false, code: 'stale', error: REVIEW_ERRORS.changedSinceLooked })
    expect(commitApplyAdjusted).not.toHaveBeenCalled()
  })
  it('a token bound to ANOTHER time is stale (same window, same row hash)', async () => {
    expect(await adjusted({ expectedFingerprint: bindFingerprintToTime('fp-1', '2026-05-05T11:45:00.000Z') })).toMatchObject({ ok: false, code: 'stale' })
    expect(commitApplyAdjusted).not.toHaveBeenCalled()
  })
  it('the stored snapshot is still checked (the request is about what the SA saw)', async () => {
    expect(await adjusted({}, { target_snapshot: {} })).toEqual({ ok: false, code: 'stale_snapshot', error: REVIEW_ERRORS.requestOutOfDate })
  })
  it.each([[null], ['   '], ['']])('a changed time with note %j is refused BEFORE anything is looked up or previewed', async (note) => {
    expect(await adjusted({ note })).toEqual({ ok: false, error: REVIEW_ERRORS.adjustedNoteRequired })
    expect(requestedByOwnLogin).not.toHaveBeenCalled()
    expect(previewCorrection).not.toHaveBeenCalled()
    expect(commitApplyAdjusted).not.toHaveBeenCalled()
  })
  it('a stranded retry may never apply a reviewer time (wrong_origin), nothing looked up', async () => {
    requestedByOwnLogin.mockImplementation(async () => ({ ok: true, filed: false }))
    expect(await adjusted({ origin: 'stranded_retry' }, { requested_by: 'user-admin' })).toEqual({ ok: false, code: 'wrong_origin', error: REVIEW_ERRORS.adjustNotAllowed })
    expect(previewCorrection).not.toHaveBeenCalled()
    expect(commitApplyAdjusted).not.toHaveBeenCalled()
  })
  it('a kind with no time refuses a reviewer time', async () => {
    expect(await adjusted({}, { kind: 'trash', proposed_at: null })).toEqual({ ok: false, error: 'This fix does not take a time.' })
    expect(commitApplyAdjusted).not.toHaveBeenCalled()
  })
  it('audit: correction_applied carries adjusted:true with BOTH instants, fromRequest, and never the note or the reason', async () => {
    await adjusted()
    const a = logAuditEvent.mock.calls[0][0] as { action: string; metadata: Record<string, unknown> }
    expect(a.metadata).toMatchObject({ fromRequest: true, adjusted: true, proposedAt: '2026-05-05T11:00:00.000Z', reviewerProposedAt: SET, correctionId: 'c-1' })
    expect(JSON.stringify(a)).not.toMatch(/Logbook shows 19:30|forgot to end/)
  })
  it('an UNCHANGED time (reviewerProposedAt null) takes today\'s path: commitApply, plain fingerprint, no adjusted audit keys', async () => {
    expect(await run({ reviewerProposedAt: null })).toMatchObject({ ok: true })
    expect(commitApply).toHaveBeenCalledTimes(1)
    expect(commitApplyAdjusted).not.toHaveBeenCalled()
    expect((logAuditEvent.mock.calls[0][0] as { metadata: Record<string, unknown> }).metadata).not.toHaveProperty('adjusted')
  })
  it('a refused adjusted commit keeps the row: no audit, no update; the SQL note guard is mapped', async () => {
    applyRaw = { status: 'invalid', detail: 'note_required' }
    expect(await adjusted()).toEqual({ ok: false, error: REVIEW_ERRORS.adjustedNoteRequired })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(updates).toEqual([])
  })
})

// Codex r1 #1: a lost reply (`unavailable`) is reconciled against the persisted EFFECTIVE time, not just status + actor.
describe('lost reply: reconcile compares the persisted effective time', () => {
  const SET = '2026-05-05T11:30:00.000Z'
  const OTHER = '2026-05-05T11:45:00.000Z'
  const token = bindFingerprintToTime('fp-1', SET)
  const NOTE = 'Logbook shows 19:30'
  // `persistedNote` defaults to the adjusted attempt's own note; the PLAIN-attempt tests pass `null` (a plain approve may carry no note)
  const lost = (persisted: string | null, by = 'user-admin', status = 'applied', persistedNote: string | null = NOTE) => {
    applyRaw = { status: 'garbage' }   // an unknown status maps to `unavailable` = the reply was lost
    reconRow = { data: { status, decided_by: by, reverted_by: null, reviewer_proposed_at: persisted, decision_note: persistedNote }, error: null, status: 200 }
  }
  const adjusted = () => run({ reviewerProposedAt: SET, note: NOTE, expectedFingerprint: token })

  it('SAME actor, DIFFERENT time (the other tab committed 19:45): handled, no audit, nothing written (so the caller never notifies the SA)', async () => {
    lost(OTHER)
    expect(await adjusted()).toEqual({ ok: false, code: 'handled', error: 'That request was already handled.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(updates).toEqual([])
    expect(revalidatePath).toHaveBeenCalled()
  })
  it('SAME actor, the other tab committed the SA time (reviewer_proposed_at NULL): this adjusted attempt is `other`', async () => {
    lost(null, 'user-admin', 'applied', null)
    expect(await adjusted()).toEqual({ ok: false, code: 'handled', error: 'That request was already handled.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('SAME actor, SAME time (spelled with an offset and microseconds) and the same note: done -> success and ONE audit carrying that time', async () => {
    lost('2026-05-05T11:30:00.000456+00:00')
    expect(await adjusted()).toEqual({ ok: true, windows: [{ start: '2026-05-01', end: '2026-05-15' }], kind: 'add_end' })
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect((logAuditEvent.mock.calls[0][0] as { metadata: Record<string, unknown> }).metadata).toMatchObject({ adjusted: true, reviewerProposedAt: SET })
  })
  it('a PLAIN attempt (no reviewer time) whose request was committed WITH a reviewer time by another tab: other, no audit', async () => {
    lost(OTHER, 'user-admin', 'applied', null)
    expect(await run({ reviewerProposedAt: null })).toEqual({ ok: false, code: 'handled', error: 'That request was already handled.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('a PLAIN attempt, same actor, persisted NULL time and NULL note: done (today\'s behaviour is unchanged)', async () => {
    lost(null, 'user-admin', 'applied', null)
    expect(await run({ reviewerProposedAt: null })).toMatchObject({ ok: true })
    expect(logAuditEvent).toHaveBeenCalledTimes(1)
    expect((logAuditEvent.mock.calls[0][0] as { metadata: Record<string, unknown> }).metadata).not.toHaveProperty('adjusted')
  })
  // Codex r2 #5: same reviewer, same time, DIFFERENT note (two tabs). The other tab's note is what the database holds.
  it('SAME actor, SAME time, DIFFERENT persisted note: handled, no audit, nothing written (the SA is never told this attempt\'s unsaved note)', async () => {
    lost(SET, 'user-admin', 'applied', 'Checked the camera log instead')
    expect(await adjusted()).toEqual({ ok: false, code: 'handled', error: 'That request was already handled.' })
    expect(logAuditEvent).not.toHaveBeenCalled()
    expect(updates).toEqual([])
    expect(revalidatePath).toHaveBeenCalled()
  })
  it('the note is compared TRIMMED and an empty note equals NULL: same text with stray spaces is `done`; a PLAIN attempt with no note against a persisted note is `other`; a PLAIN attempt with a note against a NULL note is `other`', async () => {
    lost(SET, 'user-admin', 'applied', '  Logbook shows 19:30 ')
    expect(await adjusted()).toMatchObject({ ok: true })
    logAuditEvent.mockClear()
    lost(null, 'user-admin', 'applied', '')
    expect(await run({ reviewerProposedAt: null, note: null })).toMatchObject({ ok: true })           // '' persisted == no note
    logAuditEvent.mockClear()
    lost(null, 'user-admin', 'applied', 'a note')
    expect(await run({ reviewerProposedAt: null, note: null })).toMatchObject({ ok: false, code: 'handled' })
    lost(null, 'user-admin', 'applied', null)
    expect(await run({ reviewerProposedAt: null, note: 'a note' })).toMatchObject({ ok: false, code: 'handled' })
    expect(logAuditEvent).toHaveBeenCalledTimes(0)
  })
  it('a different actor, an unreadable persisted time, a failed read and a not-yet-applied row keep their existing meaning', async () => {
    lost(SET, 'user-someone-else')
    expect(await adjusted()).toMatchObject({ ok: false, code: 'handled' })
    lost('garbage')
    expect(await adjusted()).toEqual({ ok: false, error: UNKNOWN_OUTCOME })
    reconRow = { data: null, error: { code: '500' }, status: 500 }
    expect(await adjusted()).toEqual({ ok: false, error: UNKNOWN_OUTCOME })
    lost(SET, 'user-admin', 'requested')
    expect(await adjusted()).toMatchObject({ ok: false, error: expect.stringContaining('check') })   // not_done: the failure copy, not a success
    expect(logAuditEvent).not.toHaveBeenCalled()
  })
  it('the stored-request reconcile reads reviewer_proposed_at and decision_note; a caller that passes no `effective` (direct fix / revert) does not', async () => {
    lost(null, 'user-admin', 'applied', null)
    await run({ reviewerProposedAt: null })
    expect(reconSelects.at(-1)).toContain('reviewer_proposed_at')
    expect(reconSelects.at(-1)).toContain('decision_note')
    reconSelects.length = 0
    expect(await reconcile(ADMIN as never, 'c-1', 'user-admin', 'applied')).toBe('done')
    expect(reconSelects).toEqual(['status, decided_by, reverted_by'])
  })
})
