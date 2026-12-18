import { describe, expect, it, vi, beforeEach } from 'vitest'

// performRenewalSubmit rolls the just-inserted submission back when the marker stamp fails.
// If that rollback DELETE fails the submission row (pointing at the client's scan) survives,
// so the result must say so (submissionMayExist) and the client must NOT delete the scan.
// Every other { error } return precedes the insert or follows a verified rollback.
vi.mock('server-only', () => ({}))
const { stamp, recover, audit } = vi.hoisted(() => ({ stamp: vi.fn(), recover: vi.fn(), audit: vi.fn() }))
vi.mock('@/lib/doc201/renewal-server', () => ({ stampPendingMarker: stamp, recoverPendingMarker: recover, clearMarkerAndStub: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: audit }))

import { performRenewalSubmit, performRenewalWithdraw, type RenewalSubmitInput } from '../renewal-submit'
import { addDaysPHT, todayPHT } from '@/lib/datetime/pht'

const EMP = { id: 'emp-1', full_name: 'Juan Dela Cruz', detachment_id: 'det-1', status: 'active' }
const INPUT = (): RenewalSubmitInput => ({
  employeeId: 'emp-1', docKey: 'neuro_psych', proposedExpiry: addDaysPHT(todayPHT(), 200), issueDate: null,
  documentNumber: null, filePath: 'renewals/emp-1/neuro_psych/abc-scan.pdf', fileName: 'scan.pdf', fileSize: 1000, mimeType: 'application/pdf',
})

// renewal_scan_is_fresh: one result for every call, and the call log (name + args, in order with the table reads).
const fresh = {
  result: { data: true, error: null } as { data: unknown; error: unknown } | 'throw',
  calls: [] as Array<[string, unknown]>,
  // per-call answers (consumed in call order); empty = every call gets `result`
  queue: [] as Array<{ data: unknown; error: unknown }>,
}

type Rollback = { error: { message: string } | null; data?: Array<{ id: string }> } | 'throw'

type InsertResult = { data: { id: string } | null; error: { message: string; code?: string } | null; status?: number }

// `insertResult` omitted: the insert succeeds and the DB returns the id the caller supplied.
// `pathRead`: one result answers every file_path read; an ARRAY answers them in order (first = the
// pre-check before the insert, second = the owner lookup after a 23505), the last entry repeating.
type PathRead = { data: { id: string } | null; error: { message: string } | null }
function fakeAdmin(rollback: Rollback, insertResult?: InsertResult, pathRead: PathRead | PathRead[] = { data: null, error: null }) {
  let pathReadCalls = 0
  const pathReads: Array<[string, unknown]> = []
  const deleted: string[] = []
  const inserts: Array<Record<string, unknown>> = []
  const deleteEqs: Array<[string, unknown]> = []
  const admin = {
    async rpc(name: string, args: unknown) {
      fresh.calls.push([name, args])
      const queued = fresh.queue.shift()
      if (queued) return queued
      if (fresh.result === 'throw') throw new Error('socket hang up')
      return fresh.result
    },
    from(table: string) {
      const q: Record<string, unknown> = {}
      let op: 'select' | 'insert' | 'delete' = 'select'
      let eqId: string | null = null
      let selected = false
      const eqs: Array<[string, unknown]> = []
      const chain = () => q
      q.select = (..._a: unknown[]) => { selected = true; return chain() }
      q.limit = () => chain()
      q.insert = (payload: Record<string, unknown>) => { op = 'insert'; inserts.push(payload); return chain() }
      q.delete = () => { op = 'delete'; return chain() }
      q.eq = (c: string, v: unknown) => { if (c === 'id') eqId = v as string; eqs.push([c, v]); return chain() }
      q.maybeSingle = async () => {
        if (table === 'employees') return { data: EMP }
        if (table === 'document_types') return { data: { id: 'dt-1' } }
        if (table === 'employee_document_records') return { data: null }
        if (table === 'doc201_renewal_submissions') {
          pathReads.push(...eqs)
          if (!Array.isArray(pathRead)) return pathRead
          return pathRead[Math.min(pathReadCalls++, pathRead.length - 1)]
        }
        return { data: null }
      }
      q.single = async () => insertResult ?? { data: { id: inserts[inserts.length - 1]?.id as string }, error: null }
      q.then = (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
        if (op === 'delete' && table === 'doc201_renewal_submissions') {
          deleted.push(eqId ?? '')
          deleteEqs.push(...eqs)
          if (rollback === 'throw') return reject(new Error('socket hang up'))
          // the stamp-failure rollback asks for the deleted rows (.select('id')): by default one row was deleted
          return resolve(selected && !('data' in rollback) ? { ...rollback, data: [{ id: eqId }] } : rollback)
        }
        return resolve({ data: null, error: null })
      }
      return q
    },
  }
  return { admin, deleted, deleteEqs, inserts, pathReads }
}

const OPTS = { submittedBy: 'user-1', authorize: () => ({ ok: true as const }) }

beforeEach(() => {
  vi.resetAllMocks()
  fresh.result = { data: true, error: null }; fresh.calls = []; fresh.queue = []
  audit.mockResolvedValue(undefined)
  recover.mockResolvedValue('not_pending')
})

// The scan path must be this employee's AND this docKey's folder, and no submission (any status) may
// already point at it. A reused path is refused with submissionMayExist: the scan belongs to another
// row, so the client must keep it (a plain { error } would make the dialog delete someone's scan). It also carries
// scanInUse and its own message: the guard is told to choose the file again, not that a renewal may exist.
describe('performRenewalSubmit scan-path ownership', () => {
  it.each([
    ['another docKey folder', 'renewals/emp-1/medical_certificate/abc-scan.pdf'],
    ['no docKey folder', 'renewals/emp-1/abc-scan.pdf'],
    ['another employee', 'renewals/emp-2/neuro_psych/abc-scan.pdf'],
    ['docKey folder without a file', 'renewals/emp-1/neuro_psych/'],
  ])('%s: refused before anything is read or written', async (_n, filePath) => {
    const { admin, inserts, pathReads, deleted } = fakeAdmin({ error: null })
    const res = await performRenewalSubmit(admin, { ...INPUT(), filePath }, OPTS)
    expect(res).toEqual({ error: 'Invalid file location.' })
    expect('submissionMayExist' in res).toBe(false)
    expect(inserts).toEqual([])
    expect(pathReads).toEqual([])
    expect(deleted).toEqual([])
  })

  it('a path already used by another submission (any status): refused, flagged so the scan is kept, nothing written', async () => {
    const { admin, inserts, deleted, pathReads } = fakeAdmin({ error: null }, undefined, { data: { id: 'other-sub' }, error: null })
    const res = await performRenewalSubmit(admin, INPUT(), OPTS)
    expect(res).toEqual({ error: 'That file is already attached to another submission — choose the file again.', submissionMayExist: true, scanInUse: true })
    expect(pathReads).toEqual([['file_path', 'renewals/emp-1/neuro_psych/abc-scan.pdf']])
    expect(inserts).toEqual([])
    expect(deleted).toEqual([])
    expect(stamp).not.toHaveBeenCalled()
  })

  it('the path lookup itself fails: cannot prove the path is free, so the scan is kept — after exactly ONE path read, before the freshness check and any write', async () => {
    const { admin, inserts, pathReads, deleted } = fakeAdmin({ error: null }, undefined, { data: null, error: { message: 'fetch failed' } })
    const res = await performRenewalSubmit(admin, INPUT(), OPTS)
    expect(res).toEqual({ error: 'Could not save the submission. Please try again.', submissionMayExist: true })
    expect(pathReads).toEqual([['file_path', 'renewals/emp-1/neuro_psych/abc-scan.pdf']])
    expect(fresh.calls).toEqual([])
    expect(inserts).toEqual([])
    expect(deleted).toEqual([])
  })

  it('a fresh path under the right folder proceeds to the insert', async () => {
    stamp.mockResolvedValue({ ok: true })
    const { admin, inserts } = fakeAdmin({ error: null })
    const res = await performRenewalSubmit(admin, INPUT(), OPTS)
    expect(res).toMatchObject({ ok: true })
    expect(inserts).toHaveLength(1)
  })
})

// A scan older than 24h is refused: the sweeper deletes unreferenced scans older than 48h, and a submission may only
// ever reference a scan younger than 24h (renewal_scan_is_fresh, database clock). Age only grows, so the two sets
// never overlap and no claim protocol is needed. The check runs BEFORE the insert; nothing is written on a refusal.
describe('performRenewalSubmit scan freshness (24h / 48h disjointness)', () => {
  const STALE = 'This scan was uploaded too long ago — please upload it again.'
  it('asks the database about the exact scan path, once, before the insert', async () => {
    stamp.mockResolvedValue({ ok: true })
    const { admin, inserts } = fakeAdmin({ error: null })
    const res = await performRenewalSubmit(admin, INPUT(), OPTS)
    expect(res).toMatchObject({ ok: true })
    expect(fresh.calls).toEqual([['renewal_scan_is_fresh', { p_name: 'renewals/emp-1/neuro_psych/abc-scan.pdf' }]])
    expect(inserts).toHaveLength(1)
  })
  // The stale refusal must carry the SAME keep-scan flags as SCAN_IN_USE: the client deletes its scan after any
  // plain { error }, and a concurrent submit of the SAME path that passed the 24h check may have just committed a
  // row pointing at it. The unreferenced stale scan is left to the 48h sweeper.
  it('a stale (or missing) scan: refused with the keep-scan flags (submissionMayExist + scanInUse), nothing written', async () => {
    fresh.result = { data: false, error: null }
    const { admin, inserts, deleted } = fakeAdmin({ error: null })
    const res = await performRenewalSubmit(admin, INPUT(), OPTS)
    expect(res).toEqual({ error: STALE, submissionMayExist: true, scanInUse: true })
    expect(inserts).toEqual([])
    expect(deleted).toEqual([])
    expect(stamp).not.toHaveBeenCalled()
  })
  it('two submits of ONE path straddling the 24h boundary (A fresh, B stale): A inserts, B is told to KEEP the scan', async () => {
    stamp.mockResolvedValue({ ok: true })
    // both taken-checks run before A's insert is visible (no row), so only the freshness answers differ
    fresh.queue = [{ data: true, error: null }, { data: false, error: null }]
    const { admin, inserts, deleted } = fakeAdmin({ error: null })
    const [a, b] = await Promise.all([performRenewalSubmit(admin, INPUT(), OPTS), performRenewalSubmit(admin, INPUT(), OPTS)])
    expect(a).toMatchObject({ ok: true })
    expect(inserts).toHaveLength(1)
    expect(inserts[0]).toMatchObject({ file_path: INPUT().filePath })
    expect(b).toEqual({ error: STALE, submissionMayExist: true, scanInUse: true })
    // The dialog deletes the scan only when a result has NO submissionMayExist; B's result has it, so no delete can follow.
    expect((b as { submissionMayExist?: true }).submissionMayExist).toBe(true)
    expect(deleted).toEqual([])
  })
  it('the freshness RPC errors: fail CLOSED with the save-failed text, keep the scan, nothing written', async () => {
    fresh.result = { data: null, error: { message: 'boom' } }
    const { admin, inserts } = fakeAdmin({ error: null })
    const res = await performRenewalSubmit(admin, INPUT(), OPTS)
    expect(res).toEqual({ error: 'Could not save the submission. Please try again.', submissionMayExist: true })
    expect(inserts).toEqual([])
  })
  it('an RPC error alongside data: true is still an error (never read as fresh)', async () => {
    fresh.result = { data: true, error: { message: 'boom' } }
    const { admin, inserts } = fakeAdmin({ error: null })
    const res = await performRenewalSubmit(admin, INPUT(), OPTS)
    expect(res).toEqual({ error: 'Could not save the submission. Please try again.', submissionMayExist: true })
    expect(inserts).toEqual([])
  })
  it('the freshness RPC rejects: same fail-closed outcome', async () => {
    fresh.result = 'throw'
    const { admin, inserts } = fakeAdmin({ error: null })
    const res = await performRenewalSubmit(admin, INPUT(), OPTS)
    expect(res).toEqual({ error: 'Could not save the submission. Please try again.', submissionMayExist: true })
    expect(inserts).toEqual([])
  })
  it.each([null, undefined, 'true', 1])('only a literal true proceeds (got %s)', async (data) => {
    fresh.result = { data, error: null }
    const { admin, inserts } = fakeAdmin({ error: null })
    const res = await performRenewalSubmit(admin, INPUT(), OPTS)
    expect('ok' in res).toBe(false)
    expect(inserts).toEqual([])
  })
  it('a scan another submission already owns is still reported as in use (that check comes first)', async () => {
    fresh.result = { data: false, error: null }
    const { admin } = fakeAdmin({ error: null }, undefined, { data: { id: 'other-sub' }, error: null })
    const res = await performRenewalSubmit(admin, INPUT(), OPTS)
    expect(res).toMatchObject({ scanInUse: true })
  })
})

describe('performRenewalSubmit insert-error split', () => {
  // supabase-js resolves (never throws) an insert failure as { error, status }. A Postgres refusal carries an
  // error code and nothing committed (PostgREST runs the statement in one transaction): no rollback is needed and
  // the client may delete its scan. Anything else (a lost or timed-out response, status 0, a gateway timeout, a
  // dropped connection) may follow a COMMITTED insert, and a timed-out INSERT can even commit AFTER the rollback
  // DELETE ran, so the id-keyed delete is attempted but the scan is ALWAYS kept (an orphan scan is harmless, a
  // deleted backing scan is not).
  const SAVE_ERR = 'Could not save the submission. Please try again.'
  const LOST = { data: null, error: { message: 'TypeError: fetch failed', code: '' }, status: 0 }

  describe('a definite database refusal (error code)', () => {
    it.each([
      ['check violation', '23514'],
      ['foreign key violation', '23503'],
      ['not null violation', '23502'],
      ['permission denied', '42501'],
      ['a PostgREST request error', 'PGRST204'],
    ])('%s (%s): plain { error }, no rollback delete, no flag', async (_n, code) => {
      const { admin, deleted, inserts } = fakeAdmin({ error: null }, { data: null, error: { message: 'refused', code }, status: 400 })
      const res = await performRenewalSubmit(admin, INPUT(), OPTS)
      expect(res).toEqual({ error: SAVE_ERR })
      expect('submissionMayExist' in res).toBe(false)
      expect(inserts).toHaveLength(1)
      expect(deleted).toEqual([])
      expect(stamp).not.toHaveBeenCalled()
    })
  })

  describe('transport-class errors: the insert may have committed', () => {
    it.each([
      ['no code, status 0 (fetch failed / aborted)', { message: 'TypeError: fetch failed', code: '' }, 0],
      ['a code but status 0', { message: 'x', code: '23514' }, 0],
      ['no code at all, status 0', { message: 'AbortError: timed out' }, 0],
      ['a gateway timeout with no code (504)', { message: 'gateway timeout' }, 504],
      ['a dropped connection (08006)', { message: 'connection failure', code: '08006' }, 503],
      ['a server shutdown (57P01)', { message: 'terminating connection', code: '57P01' }, 503],
      ['PostgREST cannot reach the database (PGRST001)', { message: 'no connection', code: 'PGRST001' }, 503],
    ])('%s: the fenced delete runs, and the result is flagged even when the delete succeeds', async (_n, error, status) => {
      const { admin, deleteEqs, inserts } = fakeAdmin({ error: null }, { data: null, error, status })
      const res = await performRenewalSubmit(admin, INPUT(), OPTS)
      expect(res).toEqual({ error: SAVE_ERR, submissionMayExist: true })
      // The server generated the id and put it in the insert payload, and the rollback deletes that id and
      // nothing else: file_path is client-supplied and not unique, so a delete keyed on it could remove another
      // caller's committed row. It also deletes only a row still in the state its own insert created (pending,
      // rev 1): a late undo must never remove a row a reject, reopen or edit has since moved on (R4b).
      expect(inserts).toHaveLength(1)
      expect(inserts[0].id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      expect(deleteEqs).toEqual([['id', inserts[0].id], ['status', 'pending'], ['rev', 1]])
      expect(deleteEqs.some(([col]) => col === 'file_path')).toBe(false)
      expect(stamp).not.toHaveBeenCalled()
    })

    it('rollback delete returns an error: still flagged', async () => {
      const { admin, deleteEqs, inserts } = fakeAdmin({ error: { message: 'connection reset' } }, LOST)
      const res = await performRenewalSubmit(admin, INPUT(), OPTS)
      expect(res).toEqual({ error: SAVE_ERR, submissionMayExist: true })
      expect(deleteEqs).toEqual([['id', inserts[0].id], ['status', 'pending'], ['rev', 1]])
      expect(recover).not.toHaveBeenCalled()
    })

    it('rollback delete throws: still flagged, no recovery', async () => {
      const { admin } = fakeAdmin('throw', LOST)
      const res = await performRenewalSubmit(admin, INPUT(), OPTS)
      expect(res).toEqual({ error: SAVE_ERR, submissionMayExist: true })
      expect(recover).not.toHaveBeenCalled()
    })

    // Catches: after a lost insert response the fenced delete matches zero rows, either because the insert never committed (the usual
    // case) or because a row exists that is no longer rev 1 / pending and may be pending WITHOUT its marker. The recovery stamp only
    // repairs: a not_found keeps today's SAVE_FAILED answer; any other outcome answers the neutral "changed" sentence. The scan stays either way.
    describe('the fenced delete matches ZERO rows', () => {
      const CHANGED = 'This renewal changed while it was being saved — refresh to see where it stands.'
      it('recovery not_found (the insert never committed): SAVE_FAILED, scan kept, recovery asked for THIS submission', async () => {
        recover.mockResolvedValue('not_found')
        const { admin, inserts } = fakeAdmin({ error: null, data: [] }, LOST)
        expect(await performRenewalSubmit(admin, INPUT(), OPTS)).toEqual({ error: SAVE_ERR, submissionMayExist: true })
        expect(recover).toHaveBeenCalledTimes(1)
        expect(recover).toHaveBeenCalledWith(admin, { submissionId: inserts[0].id, actorUserId: 'user-1' })
      })

      it.each(['stamped', 'already_stamped', 'not_pending', 'marker_taken', 'failed'])('recovery %s: the neutral "changed" answer, scan kept, no ordinary success', async (outcome) => {
        recover.mockResolvedValue(outcome)
        const { admin } = fakeAdmin({ error: null, data: [] }, LOST)
        const res = await performRenewalSubmit(admin, INPUT(), OPTS)
        expect(res).toEqual({ error: CHANGED, submissionMayExist: true })
        expect(audit).not.toHaveBeenCalled()
        expect(stamp).not.toHaveBeenCalled()
      })
    })
  })

  it('every attempt generates a fresh id', async () => {
    const a = fakeAdmin({ error: null }, LOST)
    const b = fakeAdmin({ error: null }, LOST)
    await performRenewalSubmit(a.admin, INPUT(), OPTS)
    await performRenewalSubmit(b.admin, INPUT(), OPTS)
    expect(a.inserts[0].id).not.toBe(b.inserts[0].id)
  })

  // Two unique indexes can refuse the insert (uq_drs_pending, uq_drs_file_path) and Postgres reports only one
  // when a racing submit violates both, so the constraint name cannot say whether the scan is someone else's:
  // after ANY 23505 the path owner is looked up. Nothing of ours committed, so there is never a rollback.
  const PENDING_DUP = { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_drs_pending"' }, status: 409 }
  const FREE = { data: null, error: null }
  const ALREADY_PENDING = 'A renewal for this document is already awaiting review.'
  const IN_USE = 'That file is already attached to another submission — choose the file again.'

  it('23505 on uq_drs_pending, and NO row owns the scan path: already awaiting review, no flag (the client may delete its scan)', async () => {
    const { admin, deleted, pathReads } = fakeAdmin({ error: null }, PENDING_DUP, [FREE, FREE])
    const res = await performRenewalSubmit(admin, INPUT(), OPTS)
    expect(res).toEqual({ error: ALREADY_PENDING })
    expect('submissionMayExist' in res).toBe(false)
    // the pre-check and the owner lookup both key on the scan path
    expect(pathReads).toEqual([
      ['file_path', 'renewals/emp-1/neuro_psych/abc-scan.pdf'],
      ['file_path', 'renewals/emp-1/neuro_psych/abc-scan.pdf'],
    ])
    expect(deleted).toEqual([])
    expect(stamp).not.toHaveBeenCalled()
  })

  it('BOTH indexes violated but Postgres reports uq_drs_pending (racing submit, same doc AND same scan): the path owner is found → SCAN_IN_USE, keep the scan', async () => {
    const { admin, deleted } = fakeAdmin({ error: null }, PENDING_DUP, [FREE, { data: { id: 'their-sub' }, error: null }])
    expect(await performRenewalSubmit(admin, INPUT(), OPTS)).toEqual({ error: IN_USE, submissionMayExist: true, scanInUse: true })
    expect(deleted).toEqual([])
  })

  it('23505 and the owner lookup fails → SAVE_FAILED, keep the scan — both file_path reads happened', async () => {
    const { admin, deleted, pathReads } = fakeAdmin({ error: null }, { data: null, error: { code: '23505', message: 'duplicate key' }, status: 409 }, [FREE, { data: null, error: { message: 'timeout' } }])
    expect(await performRenewalSubmit(admin, INPUT(), OPTS)).toEqual({ error: SAVE_ERR, submissionMayExist: true })
    // the pre-check (free) and then the owner lookup after the 23505 (fails) — both key on the scan path
    expect(pathReads).toEqual([
      ['file_path', 'renewals/emp-1/neuro_psych/abc-scan.pdf'],
      ['file_path', 'renewals/emp-1/neuro_psych/abc-scan.pdf'],
    ])
    expect(deleted).toEqual([])
  })

  it('23505 on uq_drs_file_path (a racing submit took the scan): SCAN_IN_USE, keep the scan, no rollback', async () => {
    const { admin, deleted } = fakeAdmin({ error: null }, { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_drs_file_path"' }, status: 409 }, [FREE, { data: { id: 'their-sub' }, error: null }])
    expect(await performRenewalSubmit(admin, INPUT(), OPTS)).toEqual({ error: IN_USE, submissionMayExist: true, scanInUse: true })
    expect(deleted).toEqual([])
  })
})

describe('performRenewalSubmit marker-failure rollback', () => {
  it('rollback delete succeeds: plain { error }, no submissionMayExist, delete targeted the new row', async () => {
    stamp.mockResolvedValue({ error: 'Could not mark the record.' })
    const { admin, deleted, inserts } = fakeAdmin({ error: null })
    const res = await performRenewalSubmit(admin, INPUT(), OPTS)
    expect(res).toEqual({ error: 'Could not mark the record.' })
    expect('submissionMayExist' in res).toBe(false)
    expect(deleted).toEqual([inserts[0].id])
  })

  it('rollback delete is limited to a still-pending submission (an import-confirmed one is never deleted)', async () => {
    stamp.mockResolvedValue({ error: 'Could not mark the record.' })
    const { admin, deleteEqs, inserts } = fakeAdmin({ error: null })
    await performRenewalSubmit(admin, INPUT(), OPTS)
    // ... and only the revision its own insert created (rev 1): a reject / reopen / promise edit / merge bumps rev, so a stamp that failed
    // and an undo that arrives after any of those misses instead of deleting the later state (R4b).
    expect(deleteEqs).toEqual([['id', inserts[0].id], ['status', 'pending'], ['rev', 1]])
  })

  // Catches: a zero-row undo (the import confirmed it, a reject or a promise edit moved it on) leaving a pending row without its marker, or
  // telling the guard the save simply failed. The recovery stamp repairs; the answer is neutral either way and the scan stays.
  describe('rollback delete matches ZERO rows (the row moved on meanwhile)', () => {
    const CHANGED = 'This renewal changed while it was being saved — refresh to see where it stands.'
    it.each(['stamped', 'already_stamped', 'not_pending', 'not_found', 'marker_taken', 'failed'])('recovery %s: the neutral "changed" answer + submissionMayExist, never a plain retry error', async (outcome) => {
      stamp.mockResolvedValue({ error: 'Could not mark the record.' })
      recover.mockResolvedValue(outcome)
      const { admin, inserts } = fakeAdmin({ error: null, data: [] })
      const res = await performRenewalSubmit(admin, INPUT(), OPTS)
      expect(res).toEqual({ error: CHANGED, submissionMayExist: true })
      expect(recover).toHaveBeenCalledTimes(1)
      expect(recover).toHaveBeenCalledWith(admin, { submissionId: inserts[0].id, actorUserId: 'user-1' })
      expect(audit).not.toHaveBeenCalled()
    })
  })

  it('rollback delete fails: { error, submissionMayExist: true }', async () => {
    stamp.mockResolvedValue({ error: 'Could not mark the record.' })
    const { admin, deleted, inserts } = fakeAdmin({ error: { message: 'connection reset' } })
    const res = await performRenewalSubmit(admin, INPUT(), OPTS)
    expect(res).toEqual({ error: 'Could not mark the record.', submissionMayExist: true })
    expect(deleted).toEqual([inserts[0].id])
    expect(recover).not.toHaveBeenCalled() // an error is not a zero-row miss: only a proven miss triggers the recovery
  })

  it('rollback delete throws: still flagged (the row may survive), no recovery', async () => {
    stamp.mockResolvedValue({ error: 'Could not mark the record.' })
    const { admin } = fakeAdmin('throw')
    const res = await performRenewalSubmit(admin, INPUT(), OPTS)
    expect(res).toEqual({ error: 'Could not mark the record.', submissionMayExist: true })
    expect(recover).not.toHaveBeenCalled()
  })

  it('pre-insert error returns never carry the flag', async () => {
    const { admin, deleted } = fakeAdmin({ error: null })
    const res = await performRenewalSubmit(admin, { ...INPUT(), docKey: 'bogus' as never }, OPTS)
    expect(res).toEqual({ error: 'Unknown document type.' })
    expect(deleted).toEqual([])
  })

  it('success is unchanged and never carries the flag', async () => {
    stamp.mockResolvedValue({ ok: true })
    const { admin, deleted, inserts } = fakeAdmin({ error: null })
    const res = await performRenewalSubmit(admin, INPUT(), OPTS)
    expect(res).toMatchObject({ ok: true, submissionId: inserts[0].id })
    expect('submissionMayExist' in res).toBe(false)
    expect(deleted).toEqual([])
  })
})

// The withdraw core's "list is stale" returns carry `stale: true`: the clients repaint once on it
// (nothing was written, but the rows on screen are wrong). Authorisation errors never carry it.
describe('performRenewalWithdraw stale flag', () => {
  function withdrawAdmin(sub: { status: string } | null, updated: { id: string } | null) {
    return {
      from() {
        const q: Record<string, unknown> = {}
        q.select = () => q
        q.eq = () => q
        q.update = () => q
        q.maybeSingle = async () => ({ data: sub ?? updated, error: null })
        return q
      },
    }
  }
  const allow = () => ({ ok: true as const })

  it('an authorisation error is not stale', async () => {
    const res = await performRenewalWithdraw(withdrawAdmin({ status: 'pending' }, null), 's', () => ({ error: 'Not authorised.' }))
    expect(res).toEqual({ error: 'Not authorised.' })
    expect('stale' in res).toBe(false)
  })
  it('not found', async () => {
    expect(await performRenewalWithdraw(withdrawAdmin(null, null), 's', allow)).toEqual({ error: 'Submission not found.', stale: true })
  })
  it('not pending', async () => {
    expect(await performRenewalWithdraw(withdrawAdmin({ status: 'approved' }, null), 's', allow))
      .toEqual({ error: 'Only pending submissions can be withdrawn.', stale: true })
  })
  it('already decided (guarded update matched nothing)', async () => {
    let n = 0
    const admin = {
      from() {
        const q: Record<string, unknown> = {}
        q.select = () => q
        q.eq = () => q
        q.update = () => q
        q.maybeSingle = async () => (n++ === 0 ? { data: { status: 'pending' } } : { data: null, error: null })
        return q
      },
    }
    expect(await performRenewalWithdraw(admin, 's', allow)).toEqual({ error: 'This submission was already decided.', stale: true })
  })
})

// Since Task 7 the nightly sweeper (/api/cron/renewal-scan-sweep, get_orphan_renewal_scans) is the ONLY place a
// renewal scan is deleted: a withdraw-time delete races a delayed same-path insert. The sweeper's 48h clock
// reads updated_at, and no trigger moves it on this table, so the withdraw UPDATE must set it itself.
describe('performRenewalWithdraw keeps the scan', () => {
  function keepAdmin() {
    const removes: string[][] = []
    const updates: Array<Record<string, unknown>> = []
    let reads = 0
    const admin = {
      storage: { from: () => ({ remove: (paths: string[]) => { removes.push(paths); return Promise.resolve({ data: null, error: null }) } }) },
      from() {
        const q: Record<string, unknown> = {}
        q.select = () => q
        q.eq = () => q
        q.update = (payload: Record<string, unknown>) => { updates.push(payload); return q }
        q.maybeSingle = async () => (reads++ === 0
          ? { data: { id: 's', status: 'pending', employee_id: 'emp-1', file_path: 'renewals/emp-1/neuro_psych/abc-scan.pdf' }, error: null }
          : { data: { id: 's' }, error: null })
        return q
      },
    }
    return { admin, removes, updates }
  }

  it('a successful withdraw never removes the scan, and the result is unchanged', async () => {
    const { admin, removes } = keepAdmin()
    const res = await performRenewalWithdraw(admin, 's', () => ({ ok: true }))
    expect(res).toMatchObject({ ok: true, sub: { id: 's', file_path: 'renewals/emp-1/neuro_psych/abc-scan.pdf' } })
    expect(removes).toEqual([])
  })

  it('the withdraw UPDATE sets status, decided_at and updated_at (the sweeper reads updated_at)', async () => {
    const { admin, updates } = keepAdmin()
    await performRenewalWithdraw(admin, 's', () => ({ ok: true }))
    expect(updates).toHaveLength(1)
    expect(updates[0]).toMatchObject({ status: 'withdrawn' })
    expect(updates[0].updated_at).toEqual(expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/))
    expect(updates[0].decided_at).toEqual(expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/))
  })
})
