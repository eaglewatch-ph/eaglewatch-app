import { beforeEach, describe, expect, it, vi } from 'vitest'

// Generation compare-and-swap on every file-writing path of lib/employees/documents.ts (plan rev 3 "P1 scan trigger", rev 4 #11,
// P2-6) and scan history (R7-1): the attach helper no longer removes the replaced object.

const GEN = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const FILING = '33333333-3333-4333-8333-333333333333'
// document type ids: canonical uuids (the save action refuses any other spelling)
const T1 = '00000000-0000-4000-8000-0000000000a1'
const T2 = '00000000-0000-4000-8000-0000000000a2'
const TL = '00000000-0000-4000-8000-0000000000a3'
const LESC_TYPE = '00000000-0000-4000-8000-0000000000a4'

const h = vi.hoisted(() => ({
  hrOnlyIds: [] as string[],
  removeSpy: vi.fn(),
  updates: [] as Array<{ table: string; patch: Record<string, unknown>; eqs: Array<[string, unknown]> }>,
  rpcs: [] as Array<{ fn: string; p: any }>,
  // behaviour knobs, set per test
  matchedRows: [{ id: 'rec-1' }] as Array<{ id: string }>,
  prevGeneration: '11111111-1111-4111-8111-111111111111' as string | null,
  prevTypeId: '00000000-0000-4000-8000-0000000000a1',
  licenseGen: '11111111-1111-4111-8111-111111111111' as string | null,
  licenseExpiry: '2027-03-01' as string | null,
  lescRecord: { id: 'rec-lesc' } as { id: string } | null,
  rpcResult: { data: { row: { id: 'rec-new' }, events: 1 } as any, error: null as any, status: 200 },
  // the licence scan-only writer's answer (doc201_license_scan_only_write)
  scanWrite: { data: { status: 'ok' } as any, error: null as any, status: 200 },
  // resignation letter liveness reads (withLetterLiveness): the stored filing, the employee status, the epoch
  filingEpoch: 0 as number, empStatus: 'on_duty', epoch: 0 as number, livenessReadFails: false,
  // the answer of a file-column update (the database's own liveness refusal rides here)
  updateError: null as any,
  // the answer of the letter attach writer (doc201_letter_attach_file)
  letterAttach: { data: 'written' as any, error: null as any, status: 200 },
}))

vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => undefined) }))
vi.mock('@/lib/admin-rbac/document-edit', () => ({ requireDocumentEdit: vi.fn(async () => ({ ok: true, userId: 'u1' })) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(async () => null), canViewSection: vi.fn(() => true) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => undefined) }))
vi.mock('@/lib/doc201/read', () => ({
  getDoc201EventTypeMap: async () => new Map([[T1, 'nbi_clearance'], [LESC_TYPE, 'lesc']]),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: vi.fn(async () => ({ allowed: true })), rateLimitError: () => ({ message: 'limited' }) }))

const TYPE_ROWS = [{ id: T1, key: 'nbi_clearance' }, { id: T2, key: 'police_clearance' }, { id: TL, key: 'resignation_letter' }, { id: LESC_TYPE, key: 'security_license' }]

const pgUuid = (x: string) => x.replaceAll('-', '').toLowerCase()

function makeClient() {
  return {
    from: (table: string) => {
      let mode: 'read' | 'update' = 'read'
      const rec = { table, patch: {} as Record<string, unknown>, eqs: [] as Array<[string, unknown]>, ins: null as string[] | null }
      const q: any = {}
      q.select = () => q
      q.eq = (c: string, v: unknown) => { rec.eqs.push([c, v]); return q }
      q.in = (_c: string, v: string[]) => { rec.ins = v; return q }
      q.update = (patch: Record<string, unknown>) => { mode = 'update'; rec.patch = patch; h.updates.push(rec); return q }
      const readRow = () => {
        if (table === 'document_types' && rec.eqs.some(([c, v]) => c === 'key' && v === 'resignation_letter')) return { id: TL }
        if (table === 'employee_resignation_epochs') return { epoch: h.epoch }
        if (table === 'doc201_scan_history') return { id: 42 }
        if (table === 'employees') return { license_expiry_date: h.licenseExpiry, license_generation: h.licenseGen, status: h.empStatus }
        const isLesc = rec.eqs.some(([c, v]) => c === 'document_type_id' && v === LESC_TYPE)
        if (isLesc) return h.lescRecord
        return { id: 'rec-1', employee_id: 'emp-1', document_type_id: h.prevTypeId, file_path: 'emp-1/old.pdf', expiry_date: null, generation: h.prevGeneration, filing_id: 'f1', filing_epoch: h.filingEpoch }
      }
      q.maybeSingle = async () => ({ data: readRow(), error: null })
      q.then = (resolve: (v: unknown) => unknown) => resolve(table === 'document_types' && rec.ins
        ? { data: TYPE_ROWS.filter((t) => rec.ins!.map(pgUuid).includes(pgUuid(t.id))).map((t) => ({ ...t, hr_only: h.hrOnlyIds.includes(t.id) })), error: null }
        : mode === 'update' ? (h.updateError ? { data: null, error: h.updateError, status: 400 } : { data: h.matchedRows, error: null, status: 200 }) : { data: [readRow()], error: null })
      return q
    },
    rpc: async (fn: string, args: any) => {
      h.rpcs.push({ fn, p: fn === 'doc201_license_scan_only_write' || fn === 'doc201_letter_attach_file' ? args : args.p })
      if (fn === 'doc201_letter_attach_file') return h.letterAttach
      return fn === 'doc201_license_scan_only_write' ? h.scanWrite : h.rpcResult
    },
    storage: { from: () => ({ remove: (paths: string[]) => { h.removeSpy(paths); return Promise.resolve({}) } }) },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => makeClient() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => makeClient() }))

import { attachDocumentFile, upsertDocumentRecord, uploadLicenseScan } from '@/lib/employees/documents'

const STALE = 'This document changed since you opened it — refreshed'
const file = { filePath: 'emp-1/new.pdf', fileName: 'new.pdf', fileSize: 10, mimeType: 'application/pdf' }
// a letter's scan lives in the letter type's own folder: <employee>/<type id>/…
const letterFile = { ...file, filePath: `emp-1/${TL}/new.pdf` }
const attach = (expectedGeneration?: string | null) => attachDocumentFile({ id: 'rec-1', employeeId: 'emp-1', ...file, expectedGeneration })
const lesc = (o: Partial<Parameters<typeof uploadLicenseScan>[0]> = {}) => uploadLicenseScan({
  employeeId: 'emp-1', ...file, expectedLicenseGeneration: GEN, expectedLicenseExpiry: '2027-03-01', ...o,
})

beforeEach(() => {
  h.removeSpy.mockReset(); h.updates = []; h.rpcs = []; h.hrOnlyIds = []
  h.matchedRows = [{ id: 'rec-1' }]; h.prevGeneration = GEN; h.prevTypeId = T1; h.licenseGen = GEN; h.licenseExpiry = '2027-03-01'
  h.lescRecord = { id: 'rec-lesc' }
  h.updateError = null; h.filingEpoch = 0; h.empStatus = 'on_duty'; h.epoch = 0; h.livenessReadFails = false
  h.rpcResult = { data: { row: { id: 'rec-new' }, events: 1 }, error: null, status: 200 }
  h.scanWrite = { data: { status: 'ok' }, error: null, status: 200 }
  h.letterAttach = { data: 'written', error: null, status: 200 }
})

describe('attachDocumentFile — generation CAS', () => {
  it('updates ONLY the file columns, keyed on the generation, stamping file_generation with it', async () => {
    expect(await attach(GEN)).toEqual({ ok: true, data: { id: 'rec-1' } })
    const u = h.updates.find((x) => x.table === 'employee_document_records')!
    expect(u.eqs).toEqual([['id', 'rec-1'], ['generation', GEN]])
    expect(u.patch).toMatchObject({ file_path: 'emp-1/new.pdf', file_generation: GEN })
    // a replaced Security License scan must not keep the old scan's licence stamp (only the licence-token writer may stamp it)
    expect(u.patch).toHaveProperty('file_license_generation', null)
    expect(Object.keys(u.patch).sort()).toEqual(['file_generation', 'file_license_generation', 'file_name', 'file_path', 'file_size', 'mime_type', 'updated_at', 'updated_by'])
  })

  it('a moved generation (no row matched) is stale: definite, never uncertain, nothing removed server-side', async () => {
    h.matchedRows = []
    const res = await attach(OTHER)
    expect(res).toEqual({ ok: false, error: STALE, stale: true })
    expect('uncertain' in res).toBe(false)
    expect(h.removeSpy).not.toHaveBeenCalled()
  })

  it('replacing a file does NOT remove the old object (scan history owns it)', async () => {
    expect((await attach(GEN)).ok).toBe(true)
    expect(h.removeSpy).not.toHaveBeenCalled()
  })

  it('absent generation = the unchecked write, which RESETS file_generation to null so a replaced scan never keeps the old scan\'s verified stamp', async () => {
    expect((await attach(undefined)).ok).toBe(true)
    const u = h.updates.find((x) => x.table === 'employee_document_records')!
    expect(u.eqs).toEqual([['id', 'rec-1']])
    expect(u.patch).toHaveProperty('file_generation', null)
    expect(u.patch).toHaveProperty('file_license_generation', null)
  })

  describe('resignation letter (R2-B2, R3-B4, #2733, #2734, #2738)', () => {
    // no caller-supplied liveness any more: the server decides on every attach
    const attachLetter = () => attachDocumentFile({ id: 'rec-1', employeeId: 'emp-1', ...letterFile, expectedGeneration: GEN, expectedFilingId: FILING })
    it('R3-B4: a scan for a letter whose filing is dead (exit + rehire moved the epoch, not the generation) is refused with nothing written', async () => {
      h.prevTypeId = TL; h.epoch = 1; h.filingEpoch = 0
      const res = await attachLetter()
      expect(res).toMatchObject({ ok: false, stale: true })
      expect(h.updates).toHaveLength(0)
    })
    it('R3-B4: a scan for the letter of a guard who has exited is refused too', async () => {
      h.prevTypeId = TL; h.empStatus = 'resigned'
      expect(await attachLetter()).toMatchObject({ ok: false, stale: true })
      expect(h.updates).toHaveLength(0)
    })
    it('a scan for a letter that is still live saves, through the locked writer with the generation the caller saw (#2765: never a direct update of the record)', async () => {
      h.prevTypeId = TL
      expect((await attachLetter()).ok).toBe(true)
      expect(h.updates.filter((u) => u.table === 'employee_document_records')).toHaveLength(0)
      expect(h.rpcs).toHaveLength(1)
      expect(h.rpcs[0].fn).toBe('doc201_letter_attach_file')
      expect(h.rpcs[0].p).toEqual({
        p_record_id: 'rec-1', p_employee_id: 'emp-1', p_expected_generation: GEN, p_expected_filing_id: FILING, p_actor: 'u1',
        p_file: { file_path: `emp-1/${TL}/new.pdf`, file_name: 'new.pdf', file_size: 10, mime_type: 'application/pdf' },
      })
    })
    it('R1-B1: a letter attach that carries no (or an invalid) filing id sends null to the writer, which answers stale: never a blind write onto a re-filed letter', async () => {
      h.prevTypeId = TL
      await attachDocumentFile({ id: 'rec-1', employeeId: 'emp-1', ...letterFile, expectedGeneration: GEN })
      await attachDocumentFile({ id: 'rec-1', employeeId: 'emp-1', ...letterFile, expectedGeneration: GEN, expectedFilingId: 'not-a-uuid' })
      expect(h.rpcs.map((r) => r.p.p_expected_filing_id)).toEqual([null, null])
    })
    it('#2765: the writer answering stale (the generation moved) is a definite stale refusal', async () => {
      h.prevTypeId = TL; h.letterAttach = { data: 'stale', error: null, status: 200 }
      expect(await attachLetter()).toEqual({ ok: false, error: STALE, stale: true })
    })
    it('#2765: not_found and not_letter get fixed texts; the writer missing (deploy before migration) asks to try again in a minute', async () => {
      h.prevTypeId = TL
      h.letterAttach = { data: 'not_found', error: null, status: 200 }
      expect(await attachLetter()).toEqual({ ok: false, error: 'Document record not found.' })
      h.letterAttach = { data: 'not_letter', error: null, status: 200 }
      expect(await attachLetter()).toEqual({ ok: false, error: 'Could not attach the file — try again.' })
      h.letterAttach = { data: null, error: { code: 'PGRST202', message: 'function not found' }, status: 404 }
      expect(await attachLetter()).toEqual({ ok: false, error: 'Could not attach the file — try again in a minute.' })
    })
    it('R1-B4: an empty answer from the writer (data null, error null) may follow a committed write: uncertain, so the uploaded object is kept', async () => {
      h.prevTypeId = TL; h.letterAttach = { data: null, error: null, status: 200 }
      expect(await attachLetter()).toEqual({ ok: false, error: 'Could not attach the file — try again.', uncertain: true })
    })
    it('#2765: an NBI-style attach still uses the plain file update, never the letter writer', async () => {
      expect((await attach(GEN)).ok).toBe(true)
      expect(h.rpcs.some((r) => r.fn === 'doc201_letter_attach_file')).toBe(false)
      expect(h.updates.filter((u) => u.table === 'employee_document_records')).toHaveLength(1)
    })
    it('#2738: replacing a live letter\'s scan removes nothing (the old scan stays in the admin-only scan history, like every other type)', async () => {
      h.prevTypeId = TL
      expect((await attachDocumentFile({ id: 'rec-1', employeeId: 'emp-1', ...letterFile, expectedGeneration: GEN })).ok).toBe(true)
      expect(h.removeSpy).not.toHaveBeenCalled()
    })
    it('#2734: a scan for a letter outside the letter folder (an ordinary type folder supervisors can read) is refused, nothing written', async () => {
      h.prevTypeId = TL
      const res = await attachDocumentFile({ id: 'rec-1', employeeId: 'emp-1', ...file, filePath: `emp-1/${T1}/x-new.pdf`, expectedGeneration: GEN })
      expect(res).toEqual({ ok: false, error: 'Invalid file location.' })
      expect(h.updates).toHaveLength(0)
    })
    it('#2733: an exit that commits after the app check is refused by the database in the same write: stale, definite', async () => {
      h.prevTypeId = TL
      h.letterAttach = { data: null, error: { code: '22023', message: 'resignation_letter_not_live' }, status: 400 }
      const res = await attachDocumentFile({ id: 'rec-1', employeeId: 'emp-1', ...letterFile, expectedGeneration: GEN })
      expect(res).toMatchObject({ ok: false, stale: true, error: expect.stringContaining('exit or a rehire') })
    })
  })

  it('a malformed generation is refused before any write', async () => {
    const res = await attach('not-a-uuid')
    expect(res.ok).toBe(false)
    expect(h.updates).toHaveLength(0)
  })
})

describe('upsertDocumentRecord — generation CAS', () => {
  const base = { employeeId: 'emp-1', documentTypeId: T1, documentNumber: null, issueDate: null, expiryDate: null, remarks: null, id: 'rec-1' }

  it('sends prev.generation to the writer on an edit', async () => {
    h.rpcResult = { data: { row: { id: 'rec-1' }, events: 0 }, error: null, status: 200 }
    expect((await upsertDocumentRecord({ ...base, ...file, expectedGeneration: GEN })).ok).toBe(true)
    expect(h.rpcs[0].p.prev.generation).toBe(GEN)
  })

  it('a stored generation that moved since the dialog opened is stale (nothing written)', async () => {
    h.prevGeneration = OTHER
    const res = await upsertDocumentRecord({ ...base, ...file, expectedGeneration: GEN })
    expect(res).toEqual({ ok: false, error: STALE, stale: true })
    expect(h.rpcs).toHaveLength(0)
  })

  it('a writer CAS miss that re-reads a moved generation reports stale, not "changed by someone else"', async () => {
    let reads = 0
    const orig = h.prevGeneration
    h.rpcResult = { data: { row: null, events: 0 }, error: null, status: 200 }
    Object.defineProperty(h, 'prevGeneration', { configurable: true, get: () => (reads++ === 0 ? orig : OTHER), set: () => {} })
    const res = await upsertDocumentRecord({ ...base, ...file, expectedGeneration: GEN })
    expect(res).toMatchObject({ ok: false, error: STALE, stale: true })
    Object.defineProperty(h, 'prevGeneration', { configurable: true, writable: true, value: GEN })
  })

  it('a letter edit forwards the liveness the editor saw (seen_letter_live); absent = no key', async () => {
    h.rpcResult = { data: { row: { id: 'rec-1' }, events: 0 }, error: null, status: 200 }
    await upsertDocumentRecord({ ...base, ...file, expectedLetterLive: true })
    expect(h.rpcs[0].p.seen_letter_live).toBe(true)
    await upsertDocumentRecord({ ...base, ...file })
    expect('seen_letter_live' in h.rpcs[1].p).toBe(false)
  })

  it('R3-B1: a letter cannot change type AWAY from the resignation letter (refused up front, nothing written)', async () => {
    h.prevTypeId = TL
    const res = await upsertDocumentRecord({ ...base, documentTypeId: T2 })
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('delete the letter and file it again') })
    expect(h.rpcs).toHaveLength(0)
  })

  it('R3-B1: the database refusal of a type change to or from the letter (a race with another editor) gets the same copy', async () => {
    h.rpcResult = { data: null, error: { code: '22023', message: 'resignation_type_change_forbidden' }, status: 400 }
    const res = await upsertDocumentRecord({ ...base, ...file })
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('delete the letter and file it again') })
  })

  it('#2738: saving a LETTER with a new scan keeps the replaced one (nothing is removed from storage)', async () => {
    h.rpcResult = { data: { row: { id: 'rec-1' }, events: 0 }, error: null, status: 200 }
    h.prevTypeId = TL
    expect((await upsertDocumentRecord({ ...base, documentTypeId: TL, expiryDate: '2027-01-01', ...letterFile })).ok).toBe(true)
    expect(h.removeSpy).not.toHaveBeenCalled()
  })

  it('#2734: creating or editing a letter with a scan outside the letter folder is refused before the writer; the right folder saves', async () => {
    h.rpcResult = { data: { row: { id: 'rec-1' }, events: 0 }, error: null, status: 200 }
    h.prevTypeId = TL
    const wrong = { ...base, documentTypeId: TL, expiryDate: '2027-01-01', ...file, filePath: `emp-1/${T1}/x-new.pdf` }
    expect(await upsertDocumentRecord(wrong)).toEqual({ ok: false, error: 'Invalid file location.' })
    expect(await upsertDocumentRecord({ ...wrong, id: undefined })).toEqual({ ok: false, error: 'Invalid file location.' })
    expect(h.rpcs).toHaveLength(0)
    expect((await upsertDocumentRecord({ ...wrong, ...letterFile })).ok).toBe(true)
    // an ordinary type keeps any folder of the employee
    h.prevTypeId = T1
    expect((await upsertDocumentRecord({ ...base, ...file, filePath: `emp-1/${T2}/x-new.pdf` })).ok).toBe(true)
  })

  it('R1-B3: an upper-case spelling of the letter type id cannot slip a scan into an ordinary folder (the folder check keys on the id Postgres returns)', async () => {
    h.rpcResult = { data: { row: { id: 'rec-1' }, events: 0 }, error: null, status: 200 }
    const res = await upsertDocumentRecord({ ...base, id: undefined, documentTypeId: TL.toUpperCase(), expiryDate: '2027-01-01', ...file, filePath: `emp-1/${T1}/x-new.pdf` })
    expect(res).toEqual({ ok: false, error: 'Invalid file location.' })
    expect(h.rpcs).toHaveLength(0)
  })

  it('no expectedGeneration = no generation key (the old behaviour)', async () => {
    h.rpcResult = { data: { row: { id: 'rec-1' }, events: 0 }, error: null, status: 200 }
    await upsertDocumentRecord({ ...base, ...file })
    expect('generation' in h.rpcs[0].p.prev).toBe(false)
  })
})

describe('uploadLicenseScan', () => {
  it('existing record: scan-only update stamping file_license_generation with the licence token the caller saw', async () => {
    expect(await lesc()).toEqual({ ok: true, data: { id: 'rec-lesc' } })
    // R1-B2: one writer call carries the token; the version check is inside it, not a separate read followed by a plain UPDATE
    expect(h.updates).toHaveLength(0)
    expect(h.rpcs).toHaveLength(1)
    expect(h.rpcs[0]).toMatchObject({
      fn: 'doc201_license_scan_only_write',
      p: { p_record_id: 'rec-lesc', p_employee_id: 'emp-1', p_license_type_id: LESC_TYPE, p_expected_generation: GEN, p_file_path: 'emp-1/new.pdf', p_updated_by: 'u1' },
    })
    expect(h.removeSpy).not.toHaveBeenCalled()
  })

  it('R1-B2: a licence that moves AFTER the pre-read (writer answers stale) is stale and nothing is reported written', async () => {
    h.scanWrite = { data: { status: 'stale' }, error: null, status: 200 }
    expect(await lesc()).toEqual({ ok: false, error: STALE, stale: true })
    expect(h.updates).toHaveLength(0)
  })

  it('a failing scan writer is a write failure, never a success', async () => {
    h.scanWrite = { data: null, error: { code: 'XX000', message: 'boom' }, status: 500 }
    expect((await lesc()).ok).toBe(false)
  })

  it('a licence that moved since the caller loaded it is stale before any write', async () => {
    h.licenseGen = OTHER
    expect(await lesc()).toEqual({ ok: false, error: STALE, stale: true })
    expect(h.updates).toHaveLength(0)
    expect(h.rpcs).toHaveLength(0)
  })

  it('missing record: creates it through the record writer with expiry and baseline frozen together', async () => {
    h.lescRecord = null as unknown as { id: string }
    expect(await lesc()).toEqual({ ok: true, data: { id: 'rec-new', created: true } })
    expect(h.rpcs[0].fn).toBe('doc201_manual_record_write') // uploadLicenseScan keeps the plain writer (a licence is never a resignation letter)
    expect(h.rpcs[0].p).toMatchObject({ op: 'insert', employee_id: 'emp-1', prev_license: { expiry_date: '2027-03-01' }, row: { expiry_date: '2027-03-01', document_type_id: LESC_TYPE, file_path: 'emp-1/new.pdf' } })
  })

  it('missing record and no licence at all: refused before any write unless an expiry is given', async () => {
    h.lescRecord = null as unknown as { id: string }; h.licenseGen = null; h.licenseExpiry = null
    const res = await lesc({ expectedLicenseGeneration: null, expectedLicenseExpiry: null })
    expect(res.ok).toBe(false)
    expect(h.rpcs).toHaveLength(0)
    const ok = await lesc({ expectedLicenseGeneration: null, expectedLicenseExpiry: null, expiryDate: '2028-01-01' })
    expect(ok.ok).toBe(true)
    expect(h.rpcs[0].p).toMatchObject({ prev_license: { expiry_date: null }, row: { expiry_date: '2028-01-01' } })
  })

  it('23505 on the creation: re-reads and attaches the scan to the record that won', async () => {
    h.lescRecord = null as unknown as { id: string }
    h.rpcResult = { data: null as any, error: { code: '23505', message: 'dup' }, status: 409 }
    let reads = 0
    const orig = h.lescRecord as unknown
    Object.defineProperty(h, 'lescRecord', { configurable: true, get: () => (reads++ === 0 ? orig : { id: 'rec-winner' }), set: () => {} })
    const res = await lesc()
    expect(res).toEqual({ ok: true, data: { id: 'rec-winner' } })
    expect(h.rpcs.filter((r) => r.fn === 'doc201_license_scan_only_write').map((r) => [r.p.p_record_id, r.p.p_expected_generation])).toEqual([['rec-winner', GEN]])
    Object.defineProperty(h, 'lescRecord', { configurable: true, writable: true, value: null as unknown as { id: string } })
  })

  it('an uncertain creation failure stays uncertain (the client keeps the scan)', async () => {
    h.lescRecord = null as unknown as { id: string }
    h.rpcResult = { data: null as any, error: { code: '', message: 'reset' }, status: 0 }
    expect(await lesc()).toMatchObject({ ok: false, uncertain: true })
  })
})

describe('upsertDocumentRecord — a resignation letter created with a scan for a guard who has already left', () => {
  const base = { employeeId: 'emp-1', documentTypeId: TL, documentNumber: null, issueDate: null, expiryDate: '2026-12-01', remarks: null }
  const GONE = "This guard has already left, so a scan can't be attached to the letter — save it without the scan."
  const refusal = { data: null, error: { code: '22023', message: 'resignation_letter_not_live' }, status: 400 }

  it('R2-F1: the create is refused with its own sentence (a reload-and-retry message could never succeed), definite', async () => {
    h.rpcResult = refusal
    const res = await upsertDocumentRecord({ ...base, ...letterFile })
    expect(res).toEqual({ ok: false, error: GONE })
  })

  it('R2-F1: an edit refused the same way keeps the "changed since you opened it" text', async () => {
    h.prevTypeId = TL
    h.rpcResult = refusal
    const res = await upsertDocumentRecord({ ...base, id: 'rec-1', ...letterFile, expectedGeneration: GEN })
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining('exit or a rehire') })
  })
})

describe('upsertDocumentRecord — seen_license_generation (manual hand-save proof, #1869 / #1871)', () => {
  const base = { employeeId: 'emp-1', documentNumber: null, issueDate: null, expiryDate: '2027-03-01', remarks: null }
  const edit = { ...base, documentTypeId: LESC_TYPE, id: 'rec-1' }
  const add = { ...base, documentTypeId: LESC_TYPE }
  const sent = () => h.rpcs.find((r) => r.fn === 'doc201_manual_record_write_as' || r.fn === 'doc201_manual_record_write')!.p

  beforeEach(() => {
    h.prevTypeId = LESC_TYPE
    h.rpcResult = { data: { row: { id: 'rec-1' }, events: 0 }, error: null, status: 200 }
  })

  it('a Security License edit that writes a file sends the token the editor saw', async () => {
    expect((await upsertDocumentRecord({ ...edit, ...file, seenLicenseGeneration: GEN })).ok).toBe(true)
    expect(sent().seen_license_generation).toBe(GEN)
  })

  it('a Security License insert that writes a file sends it too', async () => {
    expect((await upsertDocumentRecord({ ...add, ...file, seenLicenseGeneration: GEN })).ok).toBe(true)
    expect(sent()).toMatchObject({ op: 'insert', seen_license_generation: GEN })
  })

  it('"no licence when the editor opened" (null) is sent as JSON null, not dropped', async () => {
    await upsertDocumentRecord({ ...edit, ...file, seenLicenseGeneration: null })
    expect('seen_license_generation' in sent()).toBe(true)
    expect(sent().seen_license_generation).toBeNull()
    h.rpcs = []
    await upsertDocumentRecord({ ...add, ...file, seenLicenseGeneration: null })
    expect(sent().seen_license_generation).toBeNull()
  })

  it('an unknown token (the key is not passed) sends no key', async () => {
    await upsertDocumentRecord({ ...edit, ...file })
    expect('seen_license_generation' in sent()).toBe(false)
    h.rpcs = []
    await upsertDocumentRecord({ ...add, ...file })
    expect('seen_license_generation' in sent()).toBe(false)
  })

  it('a metadata-only Security License save (no file) sends no key', async () => {
    await upsertDocumentRecord({ ...edit, seenLicenseGeneration: GEN })
    expect('seen_license_generation' in sent()).toBe(false)
    h.rpcs = []
    await upsertDocumentRecord({ ...edit, filePath: null, fileName: null, fileSize: null, mimeType: null, seenLicenseGeneration: GEN })
    expect('seen_license_generation' in sent()).toBe(false)
    h.rpcs = []
    await upsertDocumentRecord({ ...add, seenLicenseGeneration: GEN })
    expect('seen_license_generation' in sent()).toBe(false)
  })

  it('another document type never sends it, even with a file and a token', async () => {
    h.prevTypeId = T1
    await upsertDocumentRecord({ ...base, documentTypeId: T1, id: 'rec-1', ...file, seenLicenseGeneration: GEN })
    expect('seen_license_generation' in sent()).toBe(false)
    h.rpcs = []
    await upsertDocumentRecord({ ...base, documentTypeId: T1, ...file, seenLicenseGeneration: GEN })
    expect('seen_license_generation' in sent()).toBe(false)
  })

  it('a malformed token is refused before any write', async () => {
    const res = await upsertDocumentRecord({ ...edit, ...file, seenLicenseGeneration: 'not-a-uuid' })
    expect(res.ok).toBe(false)
    expect(h.rpcs).toHaveLength(0)
  })

  it.each([['edit', edit], ['insert', add]])('%s: the writer raising doc201_license_changed is LICENSE_CHANGED_SINCE_OPEN, definite (the dialog removes the scan)', async (_n, input) => {
    h.rpcResult = { data: null, error: { code: 'P0001', message: 'doc201_license_changed' }, status: 400 }
    const res = await upsertDocumentRecord({ ...input, ...file, seenLicenseGeneration: GEN })
    expect(res).toEqual({ ok: false, error: 'The licence expiry on file changed since you opened this (an import or a renewal) — reload and try again.' })
    expect('uncertain' in res).toBe(false)
    expect(h.rpcs).toHaveLength(1) // not retried
  })

  // R-13: the import locks the employee first and the record later, so a licence file save can lose a deadlock. Postgres aborts the
  // victim's transaction: nothing was written, so the result must be a definite refusal (no `uncertain`) with the fixed retry text.
  it.each([['edit', edit], ['insert', add]])('%s: a 40P01 deadlock is a definite refusal with the fixed retry text (never the raw message)', async (_n, input) => {
    h.rpcResult = { data: null, error: { code: '40P01', message: 'deadlock detected (secret detail)' }, status: 409 }
    const res = await upsertDocumentRecord({ ...input, ...file, seenLicenseGeneration: GEN })
    expect(res).toEqual({ ok: false, error: 'Could not save the document — try again.' })
    expect('uncertain' in res).toBe(false)
  })

  it('uploadLicenseScan\'s creation insert sends the token it was given', async () => {
    h.lescRecord = null as unknown as { id: string }
    await uploadLicenseScan({ employeeId: 'emp-1', ...file, expectedLicenseGeneration: GEN, expectedLicenseExpiry: '2027-03-01' })
    expect(sent().seen_license_generation).toBe(GEN)
    h.rpcs = []
    h.lescRecord = null as unknown as { id: string }; h.licenseGen = null; h.licenseExpiry = null
    await uploadLicenseScan({ employeeId: 'emp-1', ...file, expectedLicenseGeneration: null, expectedLicenseExpiry: null, expiryDate: '2028-01-01' })
    expect(sent().seen_license_generation).toBeNull()
  })
})

describe('HR-only document types: the scan stays in the type\'s own folder', () => {
  const retype = (documentTypeId: string) => upsertDocumentRecord({ id: 'rec-1', employeeId: 'emp-1', documentTypeId, documentNumber: null, issueDate: null, expiryDate: null, remarks: null })

  // Failure caught: an open type's scan is retyped to an HR-only one and stays in the folder a supervisor can still read.
  it('refuses a type change across the HR-only boundary that keeps the scan, and allows one between open types', async () => {
    h.hrOnlyIds = [T2]
    expect(await retype(T2)).toMatchObject({ ok: false, error: expect.stringContaining('HR-only') })
    expect(h.rpcs).toEqual([])
    h.hrOnlyIds = []
    expect((await retype(T2)).ok).toBe(true)
  })

  // Failure caught: a hyphenless spelling of an HR-only type id misses the boundary set, and Postgres still casts it to that type.
  it('refuses a type id that is not a canonical uuid, and reads an upper-case one as the same type', async () => {
    h.hrOnlyIds = [T2]
    expect((await retype(T2.replaceAll('-', ''))).ok).toBe(false)
    expect(h.rpcs).toHaveLength(0)
    expect(await retype(T2.toUpperCase())).toMatchObject({ ok: false, error: expect.stringContaining('HR-only') })
  })

  // Failure caught: a kept scan moved between two HR-only types is refused by the database with a "reload" text that can never succeed.
  it('refuses keeping the scan on a change between two HR-only types, saying to attach it again', async () => {
    h.hrOnlyIds = [T1, T2]
    expect(await retype(T2)).toMatchObject({ ok: false, error: expect.stringContaining('attach the scan again') })
    expect(h.rpcs).toHaveLength(0)
  })

  // Failure caught: a file for an HR-only record attached from outside the type's folder is readable by supervisors.
  it('takes an HR-only record\'s scan only from its own folder', async () => {
    h.hrOnlyIds = [T1]
    expect(await attach(GEN)).toMatchObject({ ok: false, error: 'Invalid file location.' })
    expect(h.updates).toEqual([])
    expect((await attachDocumentFile({ id: 'rec-1', employeeId: 'emp-1', ...file, filePath: `emp-1/${T1}/new.pdf`, expectedGeneration: GEN })).ok).toBe(true)
  })
})
