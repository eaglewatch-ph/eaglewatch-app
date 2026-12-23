import { describe, expect, it, vi, beforeEach } from 'vitest'

// upsertDocumentRecord / deleteDocumentRecord save through the doc201_manual_record_write database function (record
// + `manual_edit` history in one transaction; the SQL side is covered by its pgTAP test). Here the admin client is a
// fake: `rpc` pops the next scripted response and records its payload, the pre-read pops a scripted row, and storage
// removal is recorded so call ORDER can be asserted.
const T201 = '00000000-0000-4000-8000-0000000000b1'
const T_B = '00000000-0000-4000-8000-0000000000b2'
const T_LESC = '00000000-0000-4000-8000-0000000000b3'
const T_LETTER = '00000000-0000-4000-8000-0000000000b4'
vi.mock('server-only', () => ({}))

type Resp = { data?: unknown; error?: unknown; status?: number }

const h = vi.hoisted(() => ({
  rpcQueue: [] as unknown[],
  readQueue: [] as unknown[],
  rpcCalls: [] as { fn: string; args: { p: Record<string, any> } }[],
  removeSpy: vi.fn(),
  order: [] as string[],
  typeMap: vi.fn(),
  typeKeysError: null as unknown,
  typeKeysReads: 0,
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canViewSection: () => true }))
vi.mock('@/lib/admin-rbac/document-edit', () => ({ requireDocumentEdit: async () => ({ ok: true, userId: 'user-1' }) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: async () => {} }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => new Error('limited') }))
vi.mock('@/lib/doc201/read', () => ({ getDoc201EventTypeMap: h.typeMap }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    storage: { from: () => ({ remove: (paths: string[]) => { h.order.push('storage.remove'); h.removeSpy(paths); return Promise.resolve({}) } }) },
    rpc: (fn: string, args: { p: Record<string, any> }) => {
      h.rpcCalls.push({ fn, args })
      h.order.push(`rpc.${args.p.op}`)
      if (h.rpcQueue.length === 0) throw new Error('no scripted rpc response')
      return Promise.resolve(h.rpcQueue.shift())
    },
    from: (table: string) => {
      if (table === 'document_types') {
        // The Security License check on a type change: key rows for the requested ids.
        const keys: Record<string, string> = { [T201]: 'nbi_clearance', [T_B]: 'drug_test', [T_LESC]: 'security_license', [T_LETTER]: 'resignation_letter' }
        const q: any = { select: () => q, eq: () => q, maybeSingle: () => Promise.resolve({ data: { id: T_LETTER }, error: null }) }
        q.in = (_col: string, ids: string[]) => {
          h.typeKeysReads++
          h.order.push('read.types')
          return Promise.resolve(h.typeKeysError
            ? { data: null, error: h.typeKeysError }
            : { data: ids.filter((i) => keys[i]).map((i) => ({ id: i, key: keys[i] })), error: null })
        }
        return q
      }
      if (table !== 'employee_document_records') throw new Error(`unexpected table ${table}`)
      const b: any = {}
      for (const m of ['select', 'eq']) b[m] = () => b
      b.maybeSingle = () => {
        if (h.readQueue.length === 0) throw new Error('no scripted pre-read')
        h.order.push('read')
        return Promise.resolve(h.readQueue.shift())
      }
      return b
    },
  }),
}))

import { upsertDocumentRecord, deleteDocumentRecord } from '../documents'

const EMP = 'emp-1'
const RETRY = 'Could not save the document — try again.'
const DUPLICATE = 'This employee already has a record for that document type — edit it instead.'
const PENDING_LOCK = 'A renewal for this document is awaiting review — approve or reject it before changing the type.'
const PENDING_TARGET = 'A renewal for that document type is awaiting review — decide it first.'
const LESC_REFUSED = "Security License records can't change type here."
const rpcCalls = () => h.rpcCalls
const rpcRead = (...r: Resp[]) => { h.rpcQueue.push(...r) }
const pre = (...r: Resp[]) => { h.readQueue.push(...r) }

const input = (over: Record<string, unknown> = {}) => ({
  id: 'rec-1', employeeId: EMP, documentTypeId: T201, documentNumber: 'N-1', issueDate: '2025-01-01', expiryDate: '2027-01-01', remarks: 'r', ...over,
})
const prevRow = (expiry: string | null, over: Record<string, unknown> = {}) => ({ data: { expiry_date: expiry, employee_id: EMP, document_type_id: T201, ...over } })
const wrote = (over: Record<string, unknown> = {}) => ({ data: { row: { id: 'rec-1', employee_id: EMP, document_type_id: T201, expiry_date: '2027-01-01', updated_at: 'ts', ...over }, events: 1 } })
const casMiss = { data: { row: null } }

beforeEach(() => {
  h.rpcQueue = []
  h.readQueue = []
  h.rpcCalls = []
  h.removeSpy.mockReset()
  h.order = []
  h.typeKeysError = null
  h.typeKeysReads = 0
  h.typeMap.mockReset()
  h.typeMap.mockResolvedValue(new Map([[T201, 'nbi_clearance'], [T_B, 'drug_test']]))
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('upsertDocumentRecord (update path)', () => {
  it('sends one update call: CAS prev from the pre-read, the type ids, the allowlisted row, no file columns', async () => {
    pre(prevRow('2026-01-01'))
    rpcRead(wrote())
    const res = await upsertDocumentRecord(input())
    expect(res).toEqual({ ok: true, data: { id: 'rec-1' } })
    expect(rpcCalls()).toHaveLength(1)
    expect(rpcCalls()[0].fn).toBe('doc201_manual_record_write_as')
    const p = rpcCalls()[0].args.p
    expect(p).toEqual({
      op: 'update', id: 'rec-1', doc201_type_ids: [T201, T_B],
      prev: { employee_id: EMP, document_type_id: T201, expiry_date: '2026-01-01' },
      row: { document_type_id: T201, document_number: 'N-1', issue_date: '2025-01-01', expiry_date: '2027-01-01', remarks: 'r', updated_by: 'user-1' },
      reset_reminders: true,
    })
    // The type map is read before the write.
    expect(h.typeMap).toHaveBeenCalledTimes(1)
  })

  it('adds the four file columns only when filePath is given (null clears them)', async () => {
    pre(prevRow('2026-01-01'), prevRow('2026-01-01'))
    rpcRead(wrote(), wrote())
    await upsertDocumentRecord(input({ filePath: `${EMP}/scan.pdf`, fileName: 'scan.pdf', fileSize: 1000, mimeType: 'application/pdf' }))
    expect(rpcCalls()[0].args.p.row).toMatchObject({ file_path: `${EMP}/scan.pdf`, file_name: 'scan.pdf', file_size: 1000, mime_type: 'application/pdf' })
    await upsertDocumentRecord(input({ filePath: null }))
    expect(rpcCalls()[1].args.p.row).toMatchObject({ file_path: null, file_name: null, file_size: null, mime_type: null })
  })

  it('sends a null previous expiry as null and resets reminders for a first date', async () => {
    pre(prevRow(null))
    rpcRead(wrote())
    await upsertDocumentRecord(input())
    expect(rpcCalls()[0].args.p.prev.expiry_date).toBeNull()
    expect(rpcCalls()[0].args.p.reset_reminders).toBe(true)
  })

  it('does not reset reminders when the expiry did not move later', async () => {
    pre(prevRow('2027-01-01'))
    rpcRead(wrote())
    await upsertDocumentRecord(input())
    expect(rpcCalls()[0].args.p.reset_reminders).toBe(false)
  })

  it('CAS miss (row null) -> re-read -> second call: prev AND reset_reminders come from the FRESH read', async () => {
    // First read says 2026-12-01 (a later input would reset); someone moved it to 2028-01-01 meanwhile, so the
    // input 2027-01-01 is EARLIER than the fresh value and must not reset.
    pre(prevRow('2026-12-01'), prevRow('2028-01-01'))
    rpcRead(casMiss, wrote())
    const res = await upsertDocumentRecord(input())
    expect(res).toEqual({ ok: true, data: { id: 'rec-1' } })
    expect(rpcCalls()).toHaveLength(2)
    expect(rpcCalls()[0].args.p.reset_reminders).toBe(true)
    expect(rpcCalls()[1].args.p.prev.expiry_date).toBe('2028-01-01')
    expect(rpcCalls()[1].args.p.reset_reminders).toBe(false)
  })

  it('two CAS misses -> conflict error', async () => {
    pre(prevRow('2026-01-01'), prevRow('2026-06-01'))
    rpcRead(casMiss, casMiss)
    const res = await upsertDocumentRecord(input())
    expect(res).toEqual({ ok: false, error: 'This document was just changed by someone else — reload and try again.' })
    expect(rpcCalls()).toHaveLength(2)
  })

  it('row deleted before the pre-read -> deleted error, no write', async () => {
    pre({ data: null })
    const res = await upsertDocumentRecord(input())
    expect(res).toEqual({ ok: false, error: 'This document was deleted by someone else — close and reload.' })
    expect(rpcCalls()).toHaveLength(0)
  })

  it('row deleted mid-edit (CAS miss, re-read finds nothing) -> deleted error', async () => {
    pre(prevRow('2026-01-01'), { data: null })
    rpcRead(casMiss)
    const res = await upsertDocumentRecord(input())
    expect(res).toEqual({ ok: false, error: 'This document was deleted by someone else — close and reload.' })
    expect(rpcCalls()).toHaveLength(1)
  })

  it('refuses a record that belongs to a different employee, writing nothing', async () => {
    pre(prevRow('2026-01-01', { employee_id: 'emp-2' }))
    const res = await upsertDocumentRecord(input())
    expect(res).toEqual({ ok: false, error: 'That record belongs to a different employee.' })
    expect(rpcCalls()).toHaveLength(0)
  })

  it('pre-read error -> save-failure result, no write', async () => {
    pre({ error: { code: '42501', message: 'denied' }, status: 403 })
    const res = await upsertDocumentRecord(input())
    expect(res.ok).toBe(false)
    expect(rpcCalls()).toHaveLength(0)
  })

  it('rpc error (e.g. lock timeout) -> fixed retry text, never the raw message', async () => {
    pre(prevRow('2026-01-01'))
    rpcRead({ error: { code: '55P03', message: 'canceling statement due to lock timeout SECRET' }, status: 400 })
    const res = await upsertDocumentRecord(input())
    expect(res).toEqual({ ok: false, error: RETRY })
    expect(JSON.stringify(res)).not.toContain('SECRET')
  })

  it('definite 23505 (type changed to one the employee already has) -> the duplicate message, no retry', async () => {
    pre(prevRow('2026-01-01'), { data: { pending_renewal_id: null } })
    rpcRead({ error: { code: '23505', message: 'duplicate key' }, status: 409 })
    const res = await upsertDocumentRecord(input({ documentTypeId: T_B }))
    expect(res).toEqual({ ok: false, error: DUPLICATE })
    expect(rpcCalls()).toHaveLength(1)
  })

  it('23505 without a real response (status 0) is uncertain -> uncertain save failure, not the duplicate message', async () => {
    pre(prevRow('2026-01-01'))
    rpcRead({ error: { code: '23505', message: 'duplicate key' }, status: 0 })
    const res = await upsertDocumentRecord(input({ documentTypeId: T_B }))
    expect(res).toMatchObject({ ok: false, uncertain: true })
    expect((res as { error: string }).error).not.toBe(DUPLICATE)
  })

  describe('type change', () => {
    it('moves the type: rpc carries the new type id and reset_reminders true even when the expiry did not move later', async () => {
      pre(prevRow('2027-01-01'))
      rpcRead(wrote({ document_type_id: T_B }))
      const res = await upsertDocumentRecord(input({ documentTypeId: T_B }))
      expect(res).toEqual({ ok: true, data: { id: 'rec-1' } })
      expect(rpcCalls()).toHaveLength(1)
      const p = rpcCalls()[0].args.p
      expect(p.row.document_type_id).toBe(T_B)
      expect(p.prev.document_type_id).toBe(T201)
      expect(p.reset_reminders).toBe(true)
    })

    it('R3-B1..B3: a type change INTO the resignation letter is refused, with or without a scan; nothing is written', async () => {
      pre(prevRow('2027-01-01', { file_path: `${EMP}/${T201}/old.pdf` }), prevRow('2027-01-01', { file_path: null }))
      for (const withScan of [false, true]) {
        const res = await upsertDocumentRecord(input({ documentTypeId: T_LETTER, ...(withScan ? { filePath: `${EMP}/${T_LETTER}/new.pdf`, fileName: 'n.pdf', fileSize: 1, mimeType: 'application/pdf' } : {}) }))
        expect(res).toMatchObject({ ok: false, error: 'Leave this document as it is and file a separate resignation letter.' })
      }
      expect(rpcCalls()).toHaveLength(0)
    })

    it('a same-type edit never reads the type keys', async () => {
      pre(prevRow('2027-01-01'))
      rpcRead(wrote())
      await upsertDocumentRecord(input())
      expect(h.typeKeysReads).toBe(0)
    })

    it('record awaiting a renewal review: refuses with the lock message, no rpc', async () => {
      pre(prevRow('2026-01-01', { pending_renewal_id: 'sub-1' }))
      const res = await upsertDocumentRecord(input({ documentTypeId: T_B }))
      expect(res).toEqual({ ok: false, error: PENDING_LOCK })
      expect(rpcCalls()).toHaveLength(0)
    })

    it('a same-type edit of a record with a pending renewal still saves', async () => {
      pre(prevRow('2026-01-01', { pending_renewal_id: 'sub-1' }))
      rpcRead(wrote())
      const res = await upsertDocumentRecord(input())
      expect(res.ok).toBe(true)
      expect(rpcCalls()).toHaveLength(1)
    })

    it('CAS miss, then the re-read shows a renewal landed -> the lock message, not "changed by someone else"', async () => {
      pre(prevRow('2026-01-01'), prevRow('2026-01-01', { pending_renewal_id: 'sub-1' }))
      rpcRead(casMiss)
      const res = await upsertDocumentRecord(input({ documentTypeId: T_B }))
      expect(res).toEqual({ ok: false, error: PENDING_LOCK })
      expect(rpcCalls()).toHaveLength(1)
    })

    it('CAS miss twice with no marker on a type change -> the generic conflict message', async () => {
      pre(prevRow('2026-01-01'), prevRow('2026-01-01'))
      rpcRead(casMiss, casMiss)
      const res = await upsertDocumentRecord(input({ documentTypeId: T_B }))
      expect(res).toEqual({ ok: false, error: 'This document was just changed by someone else — reload and try again.' })
    })

    it('changing INTO Security License is refused, no rpc', async () => {
      pre(prevRow('2026-01-01'))
      const res = await upsertDocumentRecord(input({ documentTypeId: T_LESC }))
      expect(res).toEqual({ ok: false, error: LESC_REFUSED })
      expect(rpcCalls()).toHaveLength(0)
    })

    it('changing OUT OF Security License is refused, no rpc', async () => {
      pre(prevRow('2026-01-01', { document_type_id: T_LESC }))
      const res = await upsertDocumentRecord(input({ documentTypeId: T201 }))
      expect(res).toEqual({ ok: false, error: LESC_REFUSED })
      expect(rpcCalls()).toHaveLength(0)
    })

    it('unreadable type keys -> the fixed save-failure text, no rpc (fails closed)', async () => {
      h.typeKeysError = { message: 'boom' }
      pre(prevRow('2026-01-01'))
      const res = await upsertDocumentRecord(input({ documentTypeId: T_B }))
      expect(res).toEqual({ ok: false, error: RETRY })
      expect(rpcCalls()).toHaveLength(0)
    })

    it('23505 onto a record that awaits a renewal review -> the "decide it first" message', async () => {
      pre(prevRow('2026-01-01'), { data: { pending_renewal_id: 'sub-9' } })
      rpcRead({ error: { code: '23505', message: 'duplicate key' }, status: 409 })
      const res = await upsertDocumentRecord(input({ documentTypeId: T_B }))
      expect(res).toEqual({ ok: false, error: PENDING_TARGET })
    })

    it('23505 onto a plain record -> the duplicate message', async () => {
      pre(prevRow('2026-01-01'), { data: { pending_renewal_id: null } })
      rpcRead({ error: { code: '23505', message: 'duplicate key' }, status: 409 })
      const res = await upsertDocumentRecord(input({ documentTypeId: T_B }))
      expect(res).toEqual({ ok: false, error: DUPLICATE })
    })

    it('23505 and the conflicting-row read fails -> the duplicate message', async () => {
      pre(prevRow('2026-01-01'), { error: { code: '42501', message: 'denied' }, status: 403 })
      rpcRead({ error: { code: '23505', message: 'duplicate key' }, status: 409 })
      const res = await upsertDocumentRecord(input({ documentTypeId: T_B }))
      expect(res).toEqual({ ok: false, error: DUPLICATE })
    })
  })

  it('type map unreadable -> save fails with the fixed text, no read and no rpc', async () => {
    h.typeMap.mockRejectedValue(new Error('document_types read failed'))
    const res = await upsertDocumentRecord(input())
    expect(res).toEqual({ ok: false, error: RETRY })
    expect(rpcCalls()).toHaveLength(0)
    expect(h.order).toEqual([])
  })
})

describe('upsertDocumentRecord (insert path)', () => {
  it('sends an insert call with the employee, created_by and the type ids; returns the new id', async () => {
    rpcRead({ data: { row: { id: 'rec-9' }, events: 1 } })
    const res = await upsertDocumentRecord(input({ id: undefined }))
    expect(res).toEqual({ ok: true, data: { id: 'rec-9' } })
    expect(rpcCalls()[0].args.p).toEqual({
      op: 'insert', doc201_type_ids: [T201, T_B], employee_id: EMP,
      row: { document_type_id: T201, document_number: 'N-1', issue_date: '2025-01-01', expiry_date: '2027-01-01', remarks: 'r', updated_by: 'user-1', created_by: 'user-1' },
    })
    expect(rpcCalls()[0].args.p).not.toHaveProperty('prev')
  })

  it('includes the file columns on insert only when filePath is given', async () => {
    rpcRead({ data: { row: { id: 'rec-9' }, events: 0 } })
    await upsertDocumentRecord(input({ id: undefined, filePath: `${EMP}/scan.pdf`, fileName: 'scan.pdf', fileSize: 10, mimeType: 'image/png' }))
    expect(rpcCalls()[0].args.p.row).toMatchObject({ file_path: `${EMP}/scan.pdf`, file_name: 'scan.pdf', file_size: 10, mime_type: 'image/png' })
  })

  it('definite 23505 -> the duplicate message', async () => {
    rpcRead({ error: { code: '23505', message: 'duplicate key' }, status: 409 })
    const res = await upsertDocumentRecord(input({ id: undefined }))
    expect(res).toEqual({ ok: false, error: DUPLICATE })
  })

  it('other rpc error -> fixed retry text, never the raw message', async () => {
    rpcRead({ error: { code: '23514', message: 'check constraint SECRET' }, status: 400 })
    const res = await upsertDocumentRecord(input({ id: undefined }))
    expect(res).toEqual({ ok: false, error: RETRY })
  })

  it('type map unreadable -> no rpc', async () => {
    h.typeMap.mockRejectedValue(new Error('boom'))
    const res = await upsertDocumentRecord(input({ id: undefined }))
    expect(res).toEqual({ ok: false, error: RETRY })
    expect(rpcCalls()).toHaveLength(0)
  })
})

describe('deleteDocumentRecord', () => {
  it('calls the delete op with the type ids and does NOT remove the file (scan history owns it, R7-1)', async () => {
    rpcRead({ data: { row: { id: 'rec-1', file_path: `${EMP}/scan.pdf` }, events: 1 } })
    const res = await deleteDocumentRecord('rec-1')
    expect(res).toEqual({ ok: true })
    expect(rpcCalls()[0].args.p).toEqual({ op: 'delete', id: 'rec-1', doc201_type_ids: [T201, T_B] })
    expect(h.removeSpy).not.toHaveBeenCalled()
    expect(h.order).toEqual(['rpc.delete'])
  })

  it('a deleted row without a file -> no storage call', async () => {
    rpcRead({ data: { row: { id: 'rec-1', file_path: null }, events: 0 } })
    expect(await deleteDocumentRecord('rec-1')).toEqual({ ok: true })
    expect(h.removeSpy).not.toHaveBeenCalled()
  })

  it('zero rows deleted -> no storage call, still ok', async () => {
    rpcRead({ data: { row: null, events: 0 } })
    const res = await deleteDocumentRecord('rec-1')
    expect(res).toEqual({ ok: true })
    expect(h.removeSpy).not.toHaveBeenCalled()
  })

  it('rpc error -> failure result with fixed text, NO storage call', async () => {
    rpcRead({ error: { code: '55P03', message: 'lock timeout SECRET' }, status: 400 })
    const res = await deleteDocumentRecord('rec-1')
    expect(res).toEqual({ ok: false, error: 'Could not delete the document — try again.' })
    expect(JSON.stringify(res)).not.toContain('SECRET')
    expect(h.removeSpy).not.toHaveBeenCalled()
  })

  // Catches: deleting a record that carries a pending renewal's marker (the submission would stay pending with no marker, never confirmed by the
  // import). The database refuses with P0001 + DETAIL doc201_pending_renewal; the action answers the fixed sentence, keyed on the DETAIL, never on the message.
  it('the database refuses a record marked by a pending renewal (DETAIL doc201_pending_renewal) -> the fixed sentence, nothing removed', async () => {
    rpcRead({ data: null, error: { code: 'P0001', message: 'text from the database', details: 'doc201_pending_renewal' }, status: 400 })
    const res = await deleteDocumentRecord('rec-1')
    expect(res).toEqual({ ok: false, error: 'A renewal for this document is awaiting review — approve or reject it before deleting the document.' })
    expect(h.removeSpy).not.toHaveBeenCalled()
  })

  it('any other P0001 keeps its own handling: the DETAIL is what marks the pending-renewal refusal', async () => {
    rpcRead({ data: null, error: { code: 'P0001', message: 'doc201_something_else', details: 'other' }, status: 400 })
    const res = await deleteDocumentRecord('rec-1')
    expect(res).not.toEqual({ ok: false, error: 'A renewal for this document is awaiting review — approve or reject it before deleting the document.' })
  })

  it('type map unreadable -> no rpc, no storage call', async () => {
    h.typeMap.mockRejectedValue(new Error('boom'))
    const res = await deleteDocumentRecord('rec-1')
    expect(res.ok).toBe(false)
    expect(rpcCalls()).toHaveLength(0)
    expect(h.removeSpy).not.toHaveBeenCalled()
  })
})

describe('upsertDocumentRecord — the resignation wrapper (#2607)', () => {
  const NOT_THERE = { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.doc201_manual_record_write_as' }, status: 404 }
  it('goes through doc201_manual_record_write_as with the signed-in user as the actor', async () => {
    pre(prevRow('2026-01-01'))
    rpcRead(wrote())
    expect((await upsertDocumentRecord(input())).ok).toBe(true)
    expect(rpcCalls().map((c) => c.fn)).toEqual(['doc201_manual_record_write_as'])
    expect((rpcCalls()[0].args as any).p_actor).toBe('user-1')
  })
  it('deploy before migration (PGRST202): the ordinary writer is called ONCE and the save succeeds', async () => {
    pre(prevRow('2026-01-01'), { data: { document_type_id: T201 } })   // the second read is the fallback's look at the stored record's type
    rpcRead(NOT_THERE, wrote())
    expect((await upsertDocumentRecord(input())).ok).toBe(true)
    expect(rpcCalls().map((c) => c.fn)).toEqual(['doc201_manual_record_write_as', 'doc201_manual_record_write'])
  })
  it('... but the fallback refuses a resignation letter payload (no actor, no lock order): try again in a minute, nothing written', async () => {
    pre(prevRow('2026-01-01', { document_type_id: T_LETTER }), { data: { document_type_id: T_LETTER } })
    rpcRead(NOT_THERE)
    expect(await upsertDocumentRecord(input({ documentTypeId: T_LETTER }))).toEqual({ ok: false, error: 'Try again in a minute.' })
    expect(rpcCalls().map((c) => c.fn)).toEqual(['doc201_manual_record_write_as'])
  })
  it('a letter without a last day and a switched-off type show their fixed sentences', async () => {
    pre(prevRow('2026-01-01'))
    rpcRead({ data: null, error: { code: '22023', message: 'resignation_last_day_required' }, status: 400 })
    expect(await upsertDocumentRecord(input())).toEqual({ ok: false, error: 'Enter the last working day.' })
    pre(prevRow('2026-01-01'))
    rpcRead({ data: null, error: { code: '22023', message: 'resignation_type_inactive' }, status: 400 })
    expect(await upsertDocumentRecord(input())).toEqual({ ok: false, error: "Resignation letters aren't switched on yet." })
  })
})
