// gm_file_movement (20261108120000): the pure half of the atomic filing path. `buildFileMovementPayload` shapes the one RPC
// argument; `mapFileMovementResult` reads the reply. The mapper's whole value is its PRECEDENCE (plan §4 item 1, D15, as amended
// by Rev 2.2 item 2): a transport failure / status 0 / throw / unrecognised reply is `unknown` first; a Postgres SQLSTATE that proves
// the transaction rolled back is `busy` whatever the HTTP status (PostgREST maps classes 40/55/57 to 5xx, which the 4xx-only
// `isDefiniteDbRejection` would call unknown); a 4xx WITH a code is a definite rejection (`refused`); everything else is `unknown`.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

// status-transitions.ts (which owns the shared classifier + messages) imports server-only modules; none is exercised here.
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/movements/duplicate', () => ({ findDuplicateMovement: async () => null, DUP_AUTOFLAG_NOTES: 'dup' }))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { movement: { review: 'movement.review' } }, logAuditEvent: vi.fn(async () => undefined) }))
vi.mock('@/lib/movements/notifications', () => ({ fireFilerMovementNotification: vi.fn(), movementNotificationEventForEdge: () => null }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import {
  buildFileMovementPayload,
  buildReliefCoveragePayload,
  classifyRpcError,
  FILE_OUTCOME_UNKNOWN_MESSAGE,
  fileMovementViaRpc,
  GUARD_HAS_STORE_MESSAGE,
  GUARD_RECORD_BUSY_MESSAGE,
  GUARD_STATUS_CHANGED_MESSAGE,
  mapFileMovementResult,
  RELIEF_OTHER_LOAN_MESSAGE,
} from './file-movement'
import * as transitions from './status-transitions'
import { COMMIT_REFUSED_MESSAGE, GUARD_RECORD_NOT_UPDATED_MESSAGE, isRolledBackDbError, statusForMovement } from './status-transitions'
import { RETIRED_REF_RETRY_TEXT, RETIRED_REF_TEXT } from '@/lib/storage/retired-ref-error'

const ID = '11111111-1111-4111-8111-111111111111'
const DUP = '22222222-2222-4222-8222-222222222222'

const map = (error: { code?: unknown; message?: string } | null, status: number | null | undefined, data: unknown = null) =>
  mapFileMovementResult({ data, error, status })
const err = (code: string | undefined, message = 'sql text that must never reach a user') => ({ code, message })

describe('message constants (owner-confirmed Q3, byte-exact; the dash is U+2014 and the apostrophe is ASCII)', () => {
  it('GUARD_STATUS_CHANGED_MESSAGE', () => {
    expect(GUARD_STATUS_CHANGED_MESSAGE).toBe("The guard's status changed while you were filing — nothing was saved. Check the guard and file again.")
  })
  it('GUARD_RECORD_BUSY_MESSAGE', () => {
    expect(GUARD_RECORD_BUSY_MESSAGE).toBe(
      "This guard's record is being updated (for example by the roster import) — nothing was saved. Try again in a minute.",
    )
  })
  it('FILE_OUTCOME_UNKNOWN_MESSAGE', () => {
    expect(FILE_OUTCOME_UNKNOWN_MESSAGE).toBe("Outcome unknown — check the guard's movements before filing again.")
  })
  it('the first two are declared in status-transitions.ts and re-exported here (the reverse import would be a cycle)', () => {
    expect(GUARD_STATUS_CHANGED_MESSAGE).toBe(transitions.GUARD_STATUS_CHANGED_MESSAGE)
    expect(GUARD_RECORD_BUSY_MESSAGE).toBe(transitions.GUARD_RECORD_BUSY_MESSAGE)
  })
})

describe('isRolledBackDbError', () => {
  it('is true for exactly the four SQLSTATEs that prove the transaction rolled back', () => {
    for (const code of ['55P03', '40P01', '40001', '57014']) expect(isRolledBackDbError({ code }), code).toBe(true)
  })
  it('is false for every other code, a missing code and a non-string code', () => {
    for (const code of ['23505', '42501', '22023', 'P0001', 'P0002', 'PGRST202', 'XX000', '55P02', '57P01', '40002', '', ' 55P03', '55p03']) {
      expect(isRolledBackDbError({ code }), code).toBe(false)
    }
    expect(isRolledBackDbError({})).toBe(false)
    expect(isRolledBackDbError({ code: 55003 })).toBe(false)
    expect(isRolledBackDbError(null)).toBe(false)
    expect(isRolledBackDbError(undefined)).toBe(false)
  })
})

describe('buildFileMovementPayload', () => {
  const row = {
    guard_id: 'g-1', movement_type: 'on_duty_borrowed', detachment_id: 'd-1', effective_date: '2026-11-06',
    borrowed_to_detachment_id: 'd-2', notes: null, photo_urls: ['https://x/a.jpg'], training_warning: null,
  }

  it('is exactly { row, expected_status, dup_notes }: no employee patch, no review status, nothing the RPC owns', () => {
    const p = buildFileMovementPayload({ row, expectedStatus: 'on_duty', dupNotes: 'Auto-flagged: same guard, type and date' })
    expect(Object.keys(p).sort()).toEqual(['dup_notes', 'expected_status', 'row'])
    expect(p).toEqual({ row, expected_status: 'on_duty', dup_notes: 'Auto-flagged: same guard, type and date' })
    for (const k of ['employee', 'apply_review_status', 'review_status', 'applied_to_status', 'prior_status', 'submitted_by']) {
      expect(p).not.toHaveProperty(k)
    }
  })

  it('keeps nulls in the row (the RPC drops them so column defaults apply) and does not mutate or copy-strip it', () => {
    const p = buildFileMovementPayload({ row, expectedStatus: 'on_duty', dupNotes: 'n' })
    expect(p.row).toBe(row)
    expect(p.row).toHaveProperty('notes', null)
    expect(p.row).toHaveProperty('training_warning', null)
  })

  it('expected_status null means "the guard had no status" and stays null; dup_notes defaults to null, never undefined', () => {
    expect(buildFileMovementPayload({ row, expectedStatus: null, dupNotes: 'n' }).expected_status).toBeNull()
    for (const dupNotes of [undefined, null]) {
      const p = buildFileMovementPayload({ row, expectedStatus: 'on_duty', dupNotes })
      expect(p.dup_notes).toBeNull()
      expect(JSON.parse(JSON.stringify(p))).toHaveProperty('dup_notes', null)
    }
  })
})

describe('mapFileMovementResult: replies with no error', () => {
  it('committed: the new movement, applied', () => {
    expect(map(null, 200, { status: 'committed', id: ID, duplicate_of: null, applied: true })).toEqual({
      kind: 'committed', id: ID, duplicateOf: null, applied: true,
    })
  })

  it('committed and parked as a duplicate: duplicate_of set, nothing applied', () => {
    expect(map(null, 200, { status: 'committed', id: ID, duplicate_of: DUP, applied: false })).toEqual({
      kind: 'committed', id: ID, duplicateOf: DUP, applied: false,
    })
  })

  it('conflict: nothing was written; carries the status the database found', () => {
    expect(map(null, 200, { status: 'conflict', current_status: 'on_leave' })).toEqual({
      kind: 'conflict', currentStatus: 'on_leave', message: GUARD_STATUS_CHANGED_MESSAGE,
    })
    expect(map(null, 200, { status: 'conflict', current_status: null })).toEqual({
      kind: 'conflict', currentStatus: null, message: GUARD_STATUS_CHANGED_MESSAGE,
    })
    // a conflict is a conflict even if the status field were dropped
    expect(map(null, 200, { status: 'conflict' })).toEqual({ kind: 'conflict', currentStatus: null, message: GUARD_STATUS_CHANGED_MESSAGE })
  })

  it('a reply that is not a recognisable committed / conflict body is unknown (the commit may have happened)', () => {
    const bad: unknown[] = [
      null, undefined, '', 'committed', 7, true, [], {}, { status: 'weird' }, { status: 'COMMITTED', id: ID }, { status: 'ok', id: ID },
      { id: ID }, { status: ['committed'] },
      // committed but unusable: no id, a non-string id, an empty id
      { status: 'committed' }, { status: 'committed', duplicate_of: null, applied: true },
      { status: 'committed', id: 7, duplicate_of: null, applied: true }, { status: 'committed', id: '', duplicate_of: null, applied: true },
      // committed with a malformed duplicate_of / applied, or the two disagreeing
      { status: 'committed', id: ID, duplicate_of: 7, applied: false }, { status: 'committed', id: ID, duplicate_of: '', applied: false },
      { status: 'committed', id: ID, duplicate_of: null },
      { status: 'committed', id: ID, duplicate_of: null, applied: 'true' },
      { status: 'committed', id: ID, duplicate_of: null, applied: false },
      { status: 'committed', id: ID, duplicate_of: DUP, applied: true },
    ]
    for (const data of bad) {
      expect(map(null, 200, data), JSON.stringify(data)).toEqual({ kind: 'unknown', message: FILE_OUTCOME_UNKNOWN_MESSAGE, code: null })
    }
  })
})

describe('mapFileMovementResult: precedence (code before HTTP status; transport failure first)', () => {
  const ROLLED_BACK = ['55P03', '40P01', '40001', '57014']
  const busy = (code: string) => ({ kind: 'busy', message: GUARD_RECORD_BUSY_MESSAGE, code })
  const unknown = (code: string | null = null) => ({ kind: 'unknown', message: FILE_OUTCOME_UNKNOWN_MESSAGE, code })

  it('a rolled-back SQLSTATE is busy at EVERY real HTTP status (PostgREST relays it as 5xx, sometimes 4xx)', () => {
    for (const code of ROLLED_BACK) {
      for (const status of [400, 404, 409, 422, 500, 502, 503, 504]) {
        expect(map(err(code), status), `${code} @ ${status}`).toEqual(busy(code))
      }
    }
  })

  it('status 0 (supabase-js resolves a lost reply as { error, status: 0 }) beats every code: unknown, never busy', () => {
    for (const code of [...ROLLED_BACK, '22023', '42501', 'P0002', undefined]) {
      expect(map(err(code), 0), `${code} @ 0`).toEqual(unknown(code ?? null))
    }
    // and with no error at all a reply at status 0 is not trusted, whatever its body says
    expect(map(null, 0, { status: 'committed', id: ID, duplicate_of: null, applied: true })).toEqual(unknown())
    expect(map(null, 0, { status: 'conflict', current_status: 'on_duty' })).toEqual(unknown())
  })

  it('a code that proves the rollback beats the 4xx rule: 40001 at 400 is busy, not refused', () => {
    expect(map(err('40001'), 400)).toEqual(busy('40001'))
    expect(map(err('55P03'), 409)).toEqual(busy('55P03'))
  })

  it('a 4xx WITH a code is a definite rejection (refused); the same code on a 5xx / 0 is unknown (a gateway reply can follow a commit)', () => {
    for (const code of ['22023', '42501']) {
      expect(map(err(code), 400)).toEqual({ kind: 'refused', message: COMMIT_REFUSED_MESSAGE, code })
      expect(map(err(code), 403)).toEqual({ kind: 'refused', message: COMMIT_REFUSED_MESSAGE, code })
      for (const status of [500, 502, 503, 504]) expect(map(err(code), status), `${code} @ ${status}`).toEqual(unknown(code))
    }
  })

  it('classifyRpcError carries the same precedence on its own (PR 4b reuses it for two more RPCs)', () => {
    expect(classifyRpcError({ error: err('55P03'), status: 503 })).toEqual({ kind: 'busy', code: '55P03' })
    expect(classifyRpcError({ error: err('55P03'), status: 0 })).toEqual({ kind: 'unknown', code: '55P03' })
    expect(classifyRpcError({ error: err('42501'), status: 403 })).toEqual({ kind: 'rejected', code: '42501' })
    expect(classifyRpcError({ error: err('42501'), status: 500 })).toEqual({ kind: 'unknown', code: '42501' })
    expect(classifyRpcError({ error: { message: 'fetch failed' }, status: 0 })).toEqual({ kind: 'unknown', code: null })
    expect(classifyRpcError({ error: err(undefined), status: 400 })).toEqual({ kind: 'unknown', code: null })
  })
})

// The REAL replies (PR 4 T12). Observed 2026-11-06 on a private local stack (project pr4-atomic-probe; PostgREST 16.5 behind Kong 2.8.1,
// the same role settings as prod: authenticated statement_timeout 8 s, authenticator lock_timeout 8 s), calling POST /rest/v1/rpc/<fn>
// through Kong with a REAL admin session (GoTrue password grant, no forged JWT). The guard's employees row was held FOR UPDATE by a
// second psql session; for 57014 the `authenticated` statement_timeout was lowered to 2 s on the private stack only (NOTIFY pgrst,
// 'reload config') and restored. gm_file_movement (payload: on_sick_leave for an on_duty guard) and gm_commit_transition (pending ->
// acknowledged with an employee patch, so its FIRST lock is the same employees row) answered with byte-identical status / headers /
// body. After each probe the movement was still pending, the guard's status unchanged and no row had been added: rolled back.
//   55P03  HTTP 500 after 5.05 s (the function's own SET lock_timeout = '5s'), Proxy-Status: PostgREST; error=55P03
//   57014  HTTP 500 after 2.05 s (the lowered role statement_timeout),          Proxy-Status: PostgREST; error=57014
// Both are a 500 with a JSON body, NOT a 4xx / 408 / 504: that is why the code is read before the HTTP status (a status-first mapper,
// or the 4xx-only isDefiniteDbRejection, would have called a proven rollback `unknown`).
const REAL_POSTGREST_REPLIES = [
  {
    code: '55P03',
    cause: 'lock_timeout (5 s) while the guard row was locked by another session',
    http: 500,
    contentType: 'application/json; charset=utf-8',
    body: '{"code":"55P03","details":null,"hint":null,"message":"canceling statement due to lock timeout"}',
  },
  {
    code: '57014',
    cause: 'statement_timeout (2 s probe setting) while the guard row was locked by another session',
    http: 500,
    contentType: 'application/json; charset=utf-8',
    body: '{"code":"57014","details":null,"hint":null,"message":"canceling statement due to statement timeout"}',
  },
] as const

describe('mapFileMovementResult: the real PostgREST replies for 55P03 and 57014 (PR 4 T12, observed on a local stack)', () => {
  // supabase-js resolves a non-2xx reply as { data: null, error: <the parsed JSON body>, status: <HTTP status> }.
  const replyFor = (f: (typeof REAL_POSTGREST_REPLIES)[number]) => ({ data: null, error: JSON.parse(f.body) as { code: string; message: string }, status: f.http })

  it.each(REAL_POSTGREST_REPLIES)('$code ($cause): HTTP $http with a JSON body => busy, carrying the code', (f) => {
    expect(f.contentType).toBe('application/json; charset=utf-8')
    const reply = replyFor(f)
    expect(Object.keys(reply.error).sort()).toEqual(['code', 'details', 'hint', 'message'])
    expect(reply.error.code).toBe(f.code)
    expect(mapFileMovementResult(reply)).toEqual({ kind: 'busy', message: GUARD_RECORD_BUSY_MESSAGE, code: f.code })
    expect(classifyRpcError({ error: reply.error, status: reply.status })).toEqual({ kind: 'busy', code: f.code })
  })

  it.each(REAL_POSTGREST_REPLIES)('$code: the real status is a 5xx, so busy comes from the CODE (the 4xx-only isDefiniteDbRejection says no)', (f) => {
    const reply = replyFor(f)
    expect(reply.status).toBeGreaterThanOrEqual(500)
    expect(transitions.isDefiniteDbRejection(reply.error, reply.status)).toBe(false)
    expect(isRolledBackDbError(reply.error)).toBe(true)
  })

  it.each(REAL_POSTGREST_REPLIES)('$code through fileMovementViaRpc: ONE call, busy text, never the SQL message', async (f) => {
    const rpc = vi.fn(async () => replyFor(f))
    const outcome = await fileMovementViaRpc({ rpc }, { row: { guard_id: 'g-1' }, expectedStatus: 'on_duty' })
    expect(outcome).toEqual({ kind: 'busy', message: GUARD_RECORD_BUSY_MESSAGE, code: f.code })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(outcome)).not.toContain('canceling statement')
  })

  it('the same bodies with the reply lost (status 0) or from a gateway (502 / 504) are NOT trusted: only the code at a real status is', () => {
    for (const f of REAL_POSTGREST_REPLIES) {
      expect(map(JSON.parse(f.body), 0).kind, `${f.code} @ 0`).toBe('unknown')
    }
    expect(map({ message: '<html>504 Gateway Time-out</html>' }, 504).kind).toBe('unknown')
  })
})

describe('mapFileMovementResult: the plan §6D fixtures', () => {
  const unknown = (code: string | null = null) => ({ kind: 'unknown', message: FILE_OUTCOME_UNKNOWN_MESSAGE, code })

  it('HTTP 500 + 55P03 => busy; 500 + 57014 => busy', () => {
    expect(map(err('55P03'), 500)).toEqual({ kind: 'busy', message: GUARD_RECORD_BUSY_MESSAGE, code: '55P03' })
    expect(map(err('57014'), 500)).toEqual({ kind: 'busy', message: GUARD_RECORD_BUSY_MESSAGE, code: '57014' })
  })

  it('40001 and 40P01 => busy', () => {
    expect(map(err('40001'), 409)).toEqual({ kind: 'busy', message: GUARD_RECORD_BUSY_MESSAGE, code: '40001' })
    expect(map(err('40P01'), 500)).toEqual({ kind: 'busy', message: GUARD_RECORD_BUSY_MESSAGE, code: '40P01' })
  })

  it('502 with an HTML body and no code => unknown', () => {
    expect(map({ message: '<html><body>502 Bad Gateway</body></html>' }, 502)).toEqual(unknown())
  })

  it('504 with no code => unknown', () => {
    expect(map({ message: '<html>504</html>' }, 504)).toEqual(unknown())
  })

  it('400 with no code => unknown (a 4xx that proves nothing about the database)', () => {
    expect(map({ message: 'bad request' }, 400)).toEqual(unknown())
    expect(map(err(''), 400)).toEqual(unknown())
  })

  it('500 + XX000 => unknown; a PGRST 5xx => unknown', () => {
    expect(map(err('XX000'), 500)).toEqual(unknown('XX000'))
    expect(map(err('PGRST000'), 503)).toEqual(unknown('PGRST000'))
  })

  it('a transport failure (status 0, no code) and a missing / non-numeric status => unknown', () => {
    expect(map({ message: 'TypeError: fetch failed' }, 0)).toEqual(unknown())
    expect(map({ message: 'x' }, null)).toEqual(unknown())
    expect(map({ message: 'x' }, undefined)).toEqual(unknown())
  })

  it('404 PGRST202 (the function is missing) => refused with COMMIT_REFUSED_MESSAGE, nothing saved (Rev 2.2 item 2)', () => {
    expect(map(err('PGRST202', 'Could not find the function public.gm_file_movement(p) in the schema cache'), 404)).toEqual({
      kind: 'refused', message: COMMIT_REFUSED_MESSAGE, code: 'PGRST202',
    })
  })

  it('P0002 (the guard record was not updated) => its own fixed text', () => {
    expect(map(err('P0002'), 400)).toEqual({ kind: 'refused', message: GUARD_RECORD_NOT_UPDATED_MESSAGE, code: 'P0002' })
  })

  it('22023 / 42501 / 22P02 / 23xxx => COMMIT_REFUSED_MESSAGE, never the SQL text', () => {
    for (const code of ['22023', '42501', '22P02', '23502', '23503', '23505', '23514']) {
      expect(map(err(code), 400), code).toEqual({ kind: 'refused', message: COMMIT_REFUSED_MESSAGE, code })
    }
  })

  it('P0001 (a plain RAISE EXCEPTION from a status trigger) keeps its authored text; with no text it falls back to the fixed one', () => {
    expect(map(err('P0001', 'The guard is offboarded.'), 400)).toEqual({ kind: 'refused', message: 'The guard is offboarded.', code: 'P0001' })
    expect(map(err('P0001', '  '), 400)).toEqual({ kind: 'refused', message: COMMIT_REFUSED_MESSAGE, code: 'P0001' })
    expect(map({ code: 'P0001' }, 400)).toEqual({ kind: 'refused', message: COMMIT_REFUSED_MESSAGE, code: 'P0001' })
  })

  it('the storage retirement codes keep their own fixed text (EW410 retired attachment, EW411 isolation), never the SQL text', () => {
    expect(map(err('EW410', 'storage_ref_retired: movement-documents/abc.pdf'), 400)).toEqual({ kind: 'refused', message: RETIRED_REF_TEXT, code: 'EW410' })
    expect(map(err('EW411', 'storage_ref_isolation'), 400)).toEqual({ kind: 'refused', message: RETIRED_REF_RETRY_TEXT, code: 'EW411' })
    // On a 5xx the outcome is unknown whatever the code: the commit may have happened.
    expect(map(err('EW410'), 500)).toEqual({ kind: 'unknown', message: FILE_OUTCOME_UNKNOWN_MESSAGE, code: 'EW410' })
  })

  it('a raised EWL01 (the licence trigger safety net) gets the licence sentence, never the generic could-not-save text', () => {
    expect(map(err('EWL01', 'Licence expired on 3 Mar 2026'), 400)).toEqual({ kind: 'refused', message: 'Licence expired on 3 Mar 2026', code: 'EWL01' })
    expect(map(err('EWL01'), 400)).toEqual({
      kind: 'refused', message: "This person's security licence is expired or has no date, so this could not be applied.", code: 'EWL01',
    })
  })

  it('any other 4xx code is refused with the fixed text (the database text names tables and columns)', () => {
    expect(map(err('42883', 'function foo(uuid) does not exist'), 404)).toEqual({ kind: 'refused', message: COMMIT_REFUSED_MESSAGE, code: '42883' })
    expect(map(err('PGRST116', 'JSON object requested, multiple (or no) rows returned'), 406)).toEqual({
      kind: 'refused', message: COMMIT_REFUSED_MESSAGE, code: 'PGRST116',
    })
  })

  it('only the unknown outcome carries the unknown text, and every non-committed outcome carries a fixed message', () => {
    const fixtures: Array<[Parameters<typeof map>[0], number | null | undefined, unknown]> = [
      [null, 200, { status: 'conflict', current_status: 'x' }],
      [null, 200, { status: 'weird' }],
      [err('55P03'), 500, null], [err('57014'), 500, null], [err('40001'), 409, null], [err('40P01'), 500, null],
      [err('42501'), 403, null], [err('P0002'), 400, null], [err('PGRST202'), 404, null],
      [{ message: '<html>' }, 502, null], [{ message: 'x' }, 400, null], [err('XX000'), 500, null], [err('55P03'), 0, null], [{ message: 'x' }, 0, null],
    ]
    for (const [error, status, data] of fixtures) {
      const o = map(error, status, data)
      expect(o.kind).not.toBe('committed')
      if (o.kind === 'committed') continue
      expect(o.kind === 'unknown', JSON.stringify([error, status, data])).toBe(o.message === FILE_OUTCOME_UNKNOWN_MESSAGE)
    }
  })
})

describe('fileMovementViaRpc', () => {
  const args = {
    row: { guard_id: 'g-1', movement_type: 'suspended', detachment_id: 'd-1', effective_date: '2026-11-06' },
    expectedStatus: 'on_duty',
    dupNotes: 'dup',
  }
  const committed = { status: 'committed', id: ID, duplicate_of: null, applied: true }

  it('makes exactly ONE rpc call to gm_file_movement with { p: payload } and maps the reply', async () => {
    const rpc = vi.fn(async () => ({ data: committed, error: null, status: 200 }))
    await expect(fileMovementViaRpc({ rpc }, args)).resolves.toEqual({ kind: 'committed', id: ID, duplicateOf: null, applied: true })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('gm_file_movement', { p: buildFileMovementPayload(args) })
  })

  it('maps a conflict reply and a database error through the same mapper (and never retries)', async () => {
    const conflict = vi.fn(async () => ({ data: { status: 'conflict', current_status: 'on_leave' }, error: null, status: 200 }))
    await expect(fileMovementViaRpc({ rpc: conflict }, args)).resolves.toMatchObject({ kind: 'conflict', currentStatus: 'on_leave' })
    expect(conflict).toHaveBeenCalledTimes(1)

    const timeout = vi.fn(async () => ({ data: null, error: err('55P03'), status: 500 }))
    await expect(fileMovementViaRpc({ rpc: timeout }, args)).resolves.toMatchObject({ kind: 'busy' })
    expect(timeout).toHaveBeenCalledTimes(1)
  })

  it('a throw or a rejected promise is unknown (the request may have reached the database), not an exception', async () => {
    const thrown = vi.fn(() => {
      throw new Error('socket hang up')
    })
    await expect(fileMovementViaRpc({ rpc: thrown }, args)).resolves.toEqual({ kind: 'unknown', message: FILE_OUTCOME_UNKNOWN_MESSAGE, code: null })
    const rejected = vi.fn(async () => {
      throw new Error('boom')
    })
    await expect(fileMovementViaRpc({ rpc: rejected }, args)).resolves.toEqual({ kind: 'unknown', message: FILE_OUTCOME_UNKNOWN_MESSAGE, code: null })
    expect(thrown).toHaveBeenCalledTimes(1)
    expect(rejected).toHaveBeenCalledTimes(1)
  })

  it('an empty / undefined reply is unknown', async () => {
    const empty = vi.fn(async () => undefined as unknown as { data: unknown; error: null; status: number })
    await expect(fileMovementViaRpc({ rpc: empty }, args)).resolves.toEqual({ kind: 'unknown', message: FILE_OUTCOME_UNKNOWN_MESSAGE, code: null })
  })
})

describe('requireNoStore (R1-B1): gm_file_movement_if_unassigned', () => {
  const args = { row: { guard_id: 'g-1', movement_type: 'assignment_order', detachment_id: 'd-1', effective_date: '2026-11-14' }, expectedStatus: 'on_duty', requireNoStore: true }

  it('calls the if-unassigned RPC (one call, same payload shape); without the option the plain gm_file_movement is called', async () => {
    const rpc = vi.fn(async (_fn: string, _args: unknown) => ({ data: { status: 'committed', id: ID, duplicate_of: null, applied: true } as unknown, error: null, status: 200 }))
    await fileMovementViaRpc({ rpc }, args)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('gm_file_movement_if_unassigned', { p: buildFileMovementPayload(args) })
    await fileMovementViaRpc({ rpc }, { ...args, requireNoStore: undefined })
    expect(rpc).toHaveBeenLastCalledWith('gm_file_movement', expect.anything())
  })

  it('a store_set conflict maps to its own fixed outcome (nothing written); a plain status conflict keeps its own', () => {
    expect(mapFileMovementResult({ data: { status: 'conflict', reason: 'store_set', current_status: 'on_duty' }, error: null, status: 200 }))
      .toEqual({ kind: 'store_set', currentStatus: 'on_duty', message: GUARD_HAS_STORE_MESSAGE })
    expect(mapFileMovementResult({ data: { status: 'conflict', current_status: 'suspended' }, error: null, status: 200 }))
      .toMatchObject({ kind: 'conflict', currentStatus: 'suspended', message: GUARD_STATUS_CHANGED_MESSAGE })
  })
})

describe('the SQL status derivation matches statusForMovement (TypeScript side of the mirror; the pgTAP loop covers the live CHECK)', () => {
  // The literal table: assignment_order -> on_duty, on_duty_borrowed -> borrowed, request_back_to_duty -> none, others themselves.
  const TABLE: Record<string, string | null> = {
    assignment_order: 'on_duty',
    on_duty_borrowed: 'borrowed',
    request_back_to_duty: null,
    suspended: 'suspended',
    on_sick_leave: 'on_sick_leave',
    on_vacation_leave: 'on_vacation_leave',
    new_guard: 'new_guard',
    floating: 'floating',
    awol_unverified: 'awol_unverified',
    awol_notice_sent: 'awol_notice_sent',
    awol_confirmed: 'awol_confirmed',
    awol_permanent: 'awol_permanent',
    resigned: 'resigned',
    dismissed: 'dismissed',
    backout: 'backout',
    deceased: 'deceased',
  }

  it('statusForMovement returns the literal table', () => {
    for (const [type, status] of Object.entries(TABLE)) expect(statusForMovement(type), type).toBe(status)
  })

  it('the CASE in the migration derives the same status for every type in the table', () => {
    const sql = readFileSync(join(process.cwd(), 'supabase/migrations/20261108120000_gm_file_movement.sql'), 'utf8')
    const block = /v_target := CASE v_type([\s\S]*?)END;/.exec(sql)
    expect(block, 'v_target CASE not found in 20261108120000_gm_file_movement.sql').not.toBeNull()
    const arms = [...block![1].matchAll(/WHEN '([a-z_]+)'\s+THEN\s+(NULL|'[a-z_]+')/g)]
    expect(arms.length).toBe(3)
    expect(block![1]).toMatch(/ELSE v_type/)
    const fromSql = (type: string): string | null => {
      const arm = arms.find((a) => a[1] === type)
      if (!arm) return type
      return arm[2] === 'NULL' ? null : arm[2].slice(1, -1)
    }
    for (const type of Object.keys(TABLE)) expect(fromSql(type), type).toBe(TABLE[type])
  })
})

describe('mapFileMovementResult: store_closed (closed-store guard, #1778)', () => {
  const reply = { status: 'conflict', reason: 'store_closed', detachment_id: DUP, detachment_name: 'Alpha Mall', end_date: '2026-10-31' }

  it('maps the refusal to a store_closed outcome with the apply copy; nothing was saved', () => {
    expect(map(null, 200, reply)).toEqual({
      kind: 'store_closed',
      code: 'store_closed',
      detachmentId: DUP,
      detachmentName: 'Alpha Mall',
      endDate: '2026-10-31',
      message: "Alpha Mall, which closed on October 31, 2026, can't take this guard. Pick an open store or cancel this movement.",
    })
  })

  it('tolerates a store with no name and no end date', () => {
    expect(map(null, 200, { status: 'conflict', reason: 'store_closed' })).toMatchObject({
      kind: 'store_closed',
      message: "That store, which is closed, can't take this guard. Pick an open store or cancel this movement.",
    })
  })

  it('a bare conflict (the guard status moved) is still the status-changed conflict', () => {
    expect(map(null, 200, { status: 'conflict', current_status: 'resigned' })).toMatchObject({ kind: 'conflict', currentStatus: 'resigned' })
  })

  it('a transport status 0 is still unknown, whatever the body says', () => {
    expect(map(null, 0, reply)).toMatchObject({ kind: 'unknown' })
  })
})

// ---- PR 4b: gm_file_relief_coverage (coverage mode) ------------------------------------------------------------------------------
describe('buildReliefCoveragePayload', () => {
  const input = {
    darEntryId: 'dar-1',
    reliefGuardId: 'g-1',
    sourceDetachmentId: 'd-1',
    sourcePostId: 'p-1',
    reliefDispatchedAt: '2026-11-06T01:00:00.000Z',
    reliefExpectedAt: '2026-11-06T02:00:00.000Z',
    reliefArrivedAt: '2026-11-06T02:10:00.000Z',
    reliefDepartedAt: null,
    notes: 'n',
  }
  it('maps to the snake_case columns the RPC accepts', () => {
    expect(buildReliefCoveragePayload(input)).toEqual({
      dar_entry_id: 'dar-1',
      relief_guard_id: 'g-1',
      source_detachment_id: 'd-1',
      source_post_id: 'p-1',
      relief_dispatched_at: '2026-11-06T01:00:00.000Z',
      relief_expected_at: '2026-11-06T02:00:00.000Z',
      relief_arrived_at: '2026-11-06T02:10:00.000Z',
      relief_departed_at: null,
      notes: 'n',
    })
  })
  it('has snake_case keys only and none of the RPC-owned keys (22023 if sent)', () => {
    const keys = Object.keys(buildReliefCoveragePayload(input))
    for (const k of keys) expect(k, k).toMatch(/^[a-z]+(_[a-z]+)*$/)
    for (const owned of ['id', 'relief_movement_id', 'created_by', 'relief_lateness_minutes', 'relief_lateness_reason', 'created_at']) {
      expect(keys).not.toContain(owned)
    }
  })
  it('absent optional fields become null, never undefined', () => {
    const p = buildReliefCoveragePayload({ ...input, sourcePostId: undefined, reliefDispatchedAt: undefined, reliefExpectedAt: undefined, notes: undefined })
    expect(p.source_post_id).toBeNull()
    expect(p.relief_dispatched_at).toBeNull()
    expect(p.relief_expected_at).toBeNull()
    expect(p.notes).toBeNull()
    expect(p.relief_departed_at).toBeNull()
  })
})

describe('coverage mode: mapFileMovementResult(reply, { coverage: true })', () => {
  const COV = '66666666-6666-4666-8666-666666666666'
  const mapC = (data: unknown, error: { code?: unknown; message?: string } | null = null, status: number | null | undefined = 200) =>
    mapFileMovementResult({ data, error, status }, { coverage: true })
  const committed = { status: 'committed', id: ID, duplicate_of: null, applied: true, coverage_id: COV, relinked: false }

  it('a committed reply passes coverage_id and relinked through', () => {
    expect(mapC(committed)).toEqual({ kind: 'committed', id: ID, duplicateOf: null, applied: true, coverageId: COV, relinked: false })
    expect(mapC({ ...committed, relinked: true })).toMatchObject({ kind: 'committed', coverageId: COV, relinked: true })
  })
  it('a parked duplicate keeps its shape in coverage mode', () => {
    expect(mapC({ ...committed, duplicate_of: DUP, applied: false })).toMatchObject({ kind: 'committed', duplicateOf: DUP, applied: false, coverageId: COV })
  })
  it('outside coverage mode a committed reply is unchanged (no coverage keys)', () => {
    expect(map(null, 200, { status: 'committed', id: ID, duplicate_of: null, applied: true })).toEqual({
      kind: 'committed',
      id: ID,
      duplicateOf: null,
      applied: true,
    })
  })
  it('already_recorded maps in coverage mode and is unknown outside it', () => {
    const body = { status: 'already_recorded', id: ID, coverage_id: COV }
    expect(mapC(body)).toEqual({ kind: 'already_recorded', id: ID, coverageId: COV })
    expect(map(null, 200, body)).toEqual({ kind: 'unknown', message: FILE_OUTCOME_UNKNOWN_MESSAGE, code: null })
  })
  it('an already_recorded body without ids is unknown', () => {
    expect(mapC({ status: 'already_recorded', id: ID })).toMatchObject({ kind: 'unknown' })
    expect(mapC({ status: 'already_recorded', coverage_id: COV })).toMatchObject({ kind: 'unknown' })
  })
  it('other_open_loan is the fixed relief refusal in coverage mode and unknown outside it', () => {
    expect(mapC({ status: 'other_open_loan' })).toEqual({ kind: 'refused', message: RELIEF_OTHER_LOAN_MESSAGE, code: 'other_open_loan' })
    expect(map(null, 200, { status: 'other_open_loan' })).toMatchObject({ kind: 'unknown' })
  })
  it('conflict passes through unchanged', () => {
    expect(mapC({ status: 'conflict', current_status: 'on_leave' })).toEqual({
      kind: 'conflict',
      currentStatus: 'on_leave',
      message: GUARD_STATUS_CHANGED_MESSAGE,
    })
  })
  it('P0001 gets the fixed refused text, never the database text (P2-8)', () => {
    const o = mapC(null, { code: 'P0001', message: 'secret trigger text' }, 400)
    expect(o).toEqual({ kind: 'refused', message: COMMIT_REFUSED_MESSAGE, code: 'P0001' })
    // outside coverage mode a P0001 status-trigger text still passes through (authored for the user)
    expect(map({ code: 'P0001', message: 'Guard is suspended' }, 400)).toMatchObject({ kind: 'refused', message: 'Guard is suspended' })
  })
  it('P0002, 55P03 and a lost reply map as before', () => {
    expect(mapC(null, { code: 'P0002', message: 'x' }, 400)).toMatchObject({ kind: 'refused', message: GUARD_RECORD_NOT_UPDATED_MESSAGE })
    expect(mapC(null, { code: '55P03', message: 'x' }, 500)).toMatchObject({ kind: 'busy' })
    expect(mapC(committed, null, 0)).toMatchObject({ kind: 'unknown' })
  })
})

describe('fileMovementViaRpc with coverage', () => {
  const args = {
    row: { guard_id: 'g-1', movement_type: 'on_duty_borrowed', detachment_id: 'd-1', effective_date: '2026-11-06' },
    expectedStatus: 'on_duty',
    dupNotes: null,
  }
  const coverage = buildReliefCoveragePayload({
    darEntryId: 'dar-1',
    reliefGuardId: 'g-1',
    sourceDetachmentId: 'd-1',
    sourcePostId: null,
    reliefDispatchedAt: null,
    reliefExpectedAt: null,
    reliefArrivedAt: '2026-11-06T02:10:00.000Z',
    reliefDepartedAt: null,
    notes: null,
  })

  it('makes ONE call to gm_file_relief_coverage with { p_movement, p_coverage } and maps in coverage mode', async () => {
    const rpc = vi.fn(async () => ({
      data: { status: 'committed', id: ID, duplicate_of: null, applied: true, coverage_id: DUP, relinked: true },
      error: null,
      status: 200,
    }))
    await expect(fileMovementViaRpc({ rpc }, { ...args, coverage })).resolves.toEqual({
      kind: 'committed',
      id: ID,
      duplicateOf: null,
      applied: true,
      coverageId: DUP,
      relinked: true,
    })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith('gm_file_relief_coverage', { p_movement: buildFileMovementPayload(args), p_coverage: coverage })
  })
  it('without coverage it still calls gm_file_movement with { p }', async () => {
    const rpc = vi.fn(async () => ({ data: { status: 'already_recorded', id: ID, coverage_id: DUP }, error: null, status: 200 }))
    await expect(fileMovementViaRpc({ rpc }, args)).resolves.toMatchObject({ kind: 'unknown' })
    expect(rpc).toHaveBeenCalledWith('gm_file_movement', { p: buildFileMovementPayload(args) })
  })
  it('other_open_loan is refused with the relief text; a throw is unknown; never retries', async () => {
    const rpc = vi.fn(async () => ({ data: { status: 'other_open_loan' }, error: null, status: 200 }))
    await expect(fileMovementViaRpc({ rpc }, { ...args, coverage })).resolves.toMatchObject({ kind: 'refused', message: RELIEF_OTHER_LOAN_MESSAGE })
    expect(rpc).toHaveBeenCalledTimes(1)
    const thrown = vi.fn(() => {
      throw new Error('boom')
    })
    await expect(fileMovementViaRpc({ rpc: thrown }, { ...args, coverage })).resolves.toMatchObject({ kind: 'unknown' })
  })
})

describe('assign_ao_control_no (#1751)', () => {
  const row = { guard_id: 'g-1', movement_type: 'assignment_order', detachment_id: 'd-1', effective_date: '2026-11-06' }

  it('fileMovementViaRpc omits the key when not asked (every other caller sends the byte-identical payload) and sends exactly true when asked', async () => {
    const rpc = vi.fn(async (_fn: string, _args: unknown) => ({ data: { status: 'committed', id: ID, duplicate_of: null, applied: true } as unknown, error: null, status: 200 }))
    await fileMovementViaRpc({ rpc }, { row, expectedStatus: 'on_duty' })
    expect(rpc.mock.calls[0][1]).toEqual({ p: { row, expected_status: 'on_duty', dup_notes: null } })
    expect(JSON.stringify(rpc.mock.calls[0][1])).not.toContain('assign_ao_control_no')
    await fileMovementViaRpc({ rpc }, { row, expectedStatus: 'on_duty', assignAoControlNo: true })
    expect((rpc.mock.calls[1][1] as { p: Record<string, unknown> }).p).toHaveProperty('assign_ao_control_no', true)
  })

  it('the committed outcome carries the number the reply names; a reply without one leaves it absent (other callers unchanged)', () => {
    expect(map(null, 200, { status: 'committed', id: ID, duplicate_of: null, applied: true, ao_control_no: '26-11-06-3' })).toEqual({
      kind: 'committed', id: ID, duplicateOf: null, applied: true, aoControlNo: '26-11-06-3',
    })
    expect(map(null, 200, { status: 'committed', id: ID, duplicate_of: null, applied: true, ao_control_no: null })).toEqual({
      kind: 'committed', id: ID, duplicateOf: null, applied: true,
    })
  })
})
