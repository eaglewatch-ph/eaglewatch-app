import { describe, expect, it, vi, beforeEach } from 'vitest'

// upsertDocumentRecord over its WHOLE action (every attempt, including the retry): the stale-dialog rule (originalExpiry)
// and the Security License licence sync (prev_license, expectedLicenseExpiry). The SQL side is the pgTAP / sql-arms
// proofs; here the admin client is a fake that records every read and rpc. Unlike documents-manual-edit-events.test.ts,
// lib/doc201/read is NOT mocked: the widened document_types read must really be ONE query.
vi.mock('server-only', () => ({}))

type Resp = { data?: unknown; error?: unknown; status?: number }

const h = vi.hoisted(() => ({
  rpcQueue: [] as unknown[],
  readQueue: [] as unknown[],
  rpcCalls: [] as { fn: string; p: Record<string, any> }[],
  typeReads: [] as string[][],
  licenseReads: 0,
  license: { data: { license_expiry_date: null as string | null }, error: null as unknown } as { data: unknown; error: unknown },
  order: [] as string[],
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canViewSection: () => true }))
vi.mock('@/lib/admin-rbac/document-edit', () => ({ requireDocumentEdit: async () => ({ ok: true, userId: 'user-1' }) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: async () => {} }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => new Error('limited') }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    storage: { from: () => ({ remove: () => Promise.resolve({}) }) },
    rpc: (fn: string, args: { p: Record<string, any> }) => {
      h.rpcCalls.push({ fn, p: args.p })
      h.order.push('rpc')
      if (h.rpcQueue.length === 0) throw new Error('no scripted rpc response')
      return Promise.resolve(h.rpcQueue.shift())
    },
    from: (table: string) => {
      if (table === 'document_types') {
        const rows = [
          { id: T_NBI, key: 'nbi_clearance' }, { id: T_DRUG, key: 'drug_test' }, { id: T_LESC, key: 'security_license' },
          { id: 'type-other', key: 'not_a_201_type' },
        ]
        const q: any = { select: () => q }
        q.in = (col: string, vals: string[]) => {
          h.order.push('read.types')
          if (col === 'key') {
            h.typeReads.push(vals)
            return Promise.resolve({ data: rows.filter((r) => vals.includes(r.key)), error: null })
          }
          return Promise.resolve({ data: rows.filter((r) => vals.includes(r.id)), error: null }) // typeKeysOf (a type change)
        }
        return q
      }
      if (table === 'employees') {
        const q: any = { select: () => q, eq: () => q }
        q.maybeSingle = () => { h.licenseReads++; h.order.push('read.license'); return Promise.resolve(h.license) }
        return q
      }
      if (table !== 'employee_document_records') throw new Error(`unexpected table ${table}`)
      const b: any = {}
      for (const m of ['select', 'eq']) b[m] = () => b
      b.maybeSingle = () => {
        if (h.readQueue.length === 0) throw new Error('no scripted pre-read')
        h.order.push('read.record')
        return Promise.resolve(h.readQueue.shift())
      }
      return b
    },
  }),
}))

const T_NBI = '00000000-0000-4000-8000-0000000000c1'
const T_DRUG = '00000000-0000-4000-8000-0000000000c2'
const T_LESC = '00000000-0000-4000-8000-0000000000c3'

import { upsertDocumentRecord } from '../documents'

const EMP = 'emp-1'
const ISSUE_STALE = 'The issue date was changed by someone else since you opened this form. Refresh and try again.'
const STALE = "This document's expiry changed since you opened it — reload and try again."
const LICENSE_CHANGED = 'The licence expiry on file changed since you opened this (an import or a renewal) — reload and try again.'
const RETRY = 'Could not save the document — try again.'
const MAYBE_SAVED = 'Save failed — check your connection and try again. It may already be saved.'
const CHANGED_BY_OTHER = 'This document was just changed by someone else — reload and try again.'
const LESC_REFUSED = "Security License records can't change type here."
const DUPLICATE = 'This employee already has a record for that document type — edit it instead.'

const rpcRead = (...r: Resp[]) => { h.rpcQueue.push(...r) }
const pre = (...r: Resp[]) => { h.readQueue.push(...r) }
const prevRow = (expiry: string | null, type = T_NBI, over: Record<string, unknown> = {}) =>
  ({ data: { expiry_date: expiry, employee_id: EMP, document_type_id: type, ...over } })
const wrote = (extra: Record<string, unknown> = {}) => ({ data: { row: { id: 'rec-1' }, events: 1, ...extra } })
const casMiss = { data: { row: null } }
const licenseIs = (v: string | null) => { h.license = { data: { license_expiry_date: v }, error: null } }

const input = (over: Record<string, unknown> = {}) => ({
  id: 'rec-1', employeeId: EMP, documentTypeId: T_NBI, documentNumber: 'N-1', issueDate: '2025-01-01', expiryDate: '2027-01-01', remarks: 'r', ...over,
})
const lescInput = (over: Record<string, unknown> = {}) => input({ documentTypeId: T_LESC, ...over })
const insertInput = (over: Record<string, unknown> = {}) => lescInput({ id: undefined, ...over })

beforeEach(() => {
  h.rpcQueue = []
  h.readQueue = []
  h.rpcCalls = []
  h.typeReads = []
  h.licenseReads = 0
  h.order = []
  licenseIs(null)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('type read', () => {
  it('is ONE document_types query (8 types + Security License); doc201_type_ids stays the 8 (no lesc id)', async () => {
    pre(prevRow('2026-01-01', T_LESC))
    rpcRead(wrote())
    await upsertDocumentRecord(lescInput({ expiryDate: '2026-01-01' }))
    expect(h.typeReads).toHaveLength(1)
    expect(h.typeReads[0]).toContain('security_license')
    expect(h.typeReads[0]).toHaveLength(9)
    const ids = h.rpcCalls[0].p.doc201_type_ids as string[]
    expect(ids).toContain(T_NBI)
    expect(ids).not.toContain(T_LESC)
    expect(ids).not.toContain('type-other')
  })
})

describe('D0: originalExpiry on a stale dialog (any document type)', () => {
  it('metadata-only edit after a renewal moved the expiry keeps the NEWER stored date, no reminder reset', async () => {
    pre(prevRow('2028-06-01'))
    rpcRead(wrote())
    const res = await upsertDocumentRecord(input({ originalExpiry: '2027-01-01', expiryDate: '2027-01-01', documentNumber: 'N-2' }))
    expect(res).toEqual({ ok: true, data: { id: 'rec-1' } })
    const p = h.rpcCalls[0].p
    expect(p.row.expiry_date).toBe('2028-06-01')
    expect(p.row.document_number).toBe('N-2')
    expect(p.prev.expiry_date).toBe('2028-06-01')
    expect(p.reset_reminders).toBe(false)
    expect(p).not.toHaveProperty('prev_license')
  })

  it('an edited expiry on a record whose stored expiry moved since the dialog opened is refused: no rpc', async () => {
    pre(prevRow('2028-06-01'))
    const res = await upsertDocumentRecord(input({ originalExpiry: '2026-01-01', expiryDate: '2029-01-01' }))
    expect(res).toEqual({ ok: false, error: STALE })
    expect(h.rpcCalls).toHaveLength(0)
  })

  it('clearing the date on a moved record is an edit too: refused', async () => {
    pre(prevRow('2028-06-01'))
    expect(await upsertDocumentRecord(input({ originalExpiry: '2026-01-01', expiryDate: null }))).toEqual({ ok: false, error: STALE })
    expect(h.rpcCalls).toHaveLength(0)
  })

  it('an edited expiry on an UNMOVED record writes the input and resets reminders when later', async () => {
    pre(prevRow('2026-01-01'))
    rpcRead(wrote())
    await upsertDocumentRecord(input({ originalExpiry: '2026-01-01', expiryDate: '2027-01-01' }))
    expect(h.rpcCalls[0].p.row.expiry_date).toBe('2027-01-01')
    expect(h.rpcCalls[0].p.reset_reminders).toBe(true)
  })

  it('null original + blank input is not an edit (even if the stored date has since appeared)', async () => {
    pre(prevRow('2028-06-01'))
    rpcRead(wrote())
    await upsertDocumentRecord(input({ originalExpiry: null, expiryDate: null }))
    expect(h.rpcCalls[0].p.row.expiry_date).toBe('2028-06-01')
    expect(h.rpcCalls[0].p.reset_reminders).toBe(false)
  })

  it("'' counts as no date (blank input, null original)", async () => {
    pre(prevRow(null))
    rpcRead(wrote())
    await upsertDocumentRecord(input({ originalExpiry: null, expiryDate: '' }))
    expect(h.rpcCalls[0].p.row.expiry_date).toBeNull()
  })

  it('metadata-only save after another writer SHORTENED the expiry keeps reminded_thresholds (reset_reminders false)', async () => {
    pre(prevRow('2026-03-01'))
    rpcRead(wrote())
    await upsertDocumentRecord(input({ originalExpiry: '2027-01-01', expiryDate: '2027-01-01' }))
    expect(h.rpcCalls[0].p.row.expiry_date).toBe('2026-03-01')
    expect(h.rpcCalls[0].p.reset_reminders).toBe(false)
  })

  it('same, shortened BETWEEN attempt 1 and its retry: the retry writes the fresh stored date, reset false', async () => {
    pre(prevRow('2027-01-01'), prevRow('2026-03-01'))
    rpcRead(casMiss, wrote())
    await upsertDocumentRecord(input({ originalExpiry: '2027-01-01', expiryDate: '2027-01-01' }))
    expect(h.rpcCalls).toHaveLength(2)
    expect(h.rpcCalls[0].p.row.expiry_date).toBe('2027-01-01')
    expect(h.rpcCalls[1].p.row.expiry_date).toBe('2026-03-01')
    expect(h.rpcCalls[1].p.prev.expiry_date).toBe('2026-03-01')
    expect(h.rpcCalls[1].p.reset_reminders).toBe(false)
  })

  it('an expiry moved between attempt 1 and its retry turns the retry into a stale refusal', async () => {
    pre(prevRow('2026-01-01'), prevRow('2028-01-01'))
    rpcRead(casMiss)
    const res = await upsertDocumentRecord(input({ originalExpiry: '2026-01-01', expiryDate: '2027-01-01' }))
    expect(res).toEqual({ ok: false, error: STALE })
    expect(h.rpcCalls).toHaveLength(1)
  })

  it('a type change still resets reminders on its own, independent of the (unedited) expiry', async () => {
    pre(prevRow('2027-01-01'))
    rpcRead(wrote())
    await upsertDocumentRecord(input({ documentTypeId: T_DRUG, originalExpiry: '2027-01-01', expiryDate: '2027-01-01' }))
    expect(h.rpcCalls[0].p.reset_reminders).toBe(true)
    expect(h.rpcCalls[0].p.row.expiry_date).toBe('2027-01-01')
  })

  it('the pending-marker refusal still fires with originalExpiry (before any rpc)', async () => {
    pre(prevRow('2027-01-01', T_NBI, { pending_renewal_id: 'ren-1' }))
    const res = await upsertDocumentRecord(input({ documentTypeId: T_DRUG, originalExpiry: '2027-01-01' }))
    expect(res).toEqual({ ok: false, error: 'A renewal for this document is awaiting review — approve or reject it before changing the type.' })
    expect(h.rpcCalls).toHaveLength(0)
  })

  it('the Security License type-change refusal still fires with originalExpiry', async () => {
    pre(prevRow('2027-01-01', T_LESC))
    const res = await upsertDocumentRecord(input({ documentTypeId: T_NBI, originalExpiry: '2027-01-01' }))
    expect(res).toEqual({ ok: false, error: LESC_REFUSED })
    expect(h.rpcCalls).toHaveLength(0)
  })

  it('originalExpiry absent keeps today: the input expiry is written even when the stored one differs', async () => {
    pre(prevRow('2028-06-01'))
    rpcRead(wrote())
    await upsertDocumentRecord(input())
    expect(h.rpcCalls[0].p.row.expiry_date).toBe('2027-01-01')
    expect(h.rpcCalls[0].p.reset_reminders).toBe(false)
  })
})

describe('non-LESC payloads', () => {
  it('never carry prev_license and never read the licence (update and insert, expiry edited)', async () => {
    pre(prevRow('2026-01-01'))
    rpcRead(wrote(), wrote())
    await upsertDocumentRecord(input({ originalExpiry: '2026-01-01', expectedLicenseExpiry: '2025-01-01' }))
    await upsertDocumentRecord(input({ id: undefined }))
    expect(h.rpcCalls[0].p).not.toHaveProperty('prev_license')
    expect(h.rpcCalls[1].p).not.toHaveProperty('prev_license')
    expect(h.licenseReads).toBe(0)
  })
})

describe('Security License: prev_license (edit intent only)', () => {
  it('update with the expiry edited sends prev_license = expectedLicenseExpiry (no licence read)', async () => {
    pre(prevRow('2026-01-01', T_LESC))
    rpcRead(wrote({ license_synced: true }))
    const res = await upsertDocumentRecord(lescInput({ originalExpiry: '2026-01-01', expiryDate: '2027-01-01', expectedLicenseExpiry: '2025-12-01' }))
    expect(res).toEqual({ ok: true, data: { id: 'rec-1', licenseSynced: true } })
    expect(h.rpcCalls[0].p.prev_license).toEqual({ expiry_date: '2025-12-01' })
    expect(h.licenseReads).toBe(0)
  })

  it('a NULL licence is a real baseline: expectedLicenseExpiry null is sent as {expiry_date: null}', async () => {
    pre(prevRow(null, T_LESC))
    rpcRead(wrote({ license_synced: true }))
    await upsertDocumentRecord(lescInput({ originalExpiry: null, expiryDate: '2027-01-01', expectedLicenseExpiry: null }))
    expect(h.rpcCalls[0].p.prev_license).toEqual({ expiry_date: null })
    expect(h.licenseReads).toBe(0)
  })

  it('metadata-only edit (expiry not edited): no prev_license, no licence read', async () => {
    pre(prevRow('2027-01-01', T_LESC))
    rpcRead(wrote())
    await upsertDocumentRecord(lescInput({ originalExpiry: '2027-01-01', expiryDate: '2027-01-01', expectedLicenseExpiry: '2025-12-01' }))
    expect(h.rpcCalls[0].p).not.toHaveProperty('prev_license')
    // No expectedLicenseExpiry either: still no read, because nothing is being synced.
    pre(prevRow('2027-01-01', T_LESC))
    rpcRead(wrote())
    expect((await upsertDocumentRecord(lescInput({ originalExpiry: '2027-01-01', expiryDate: '2027-01-01' }))).ok).toBe(true)
    expect(h.rpcCalls[1].p).not.toHaveProperty('prev_license')
    expect(h.licenseReads).toBe(0)
  })

  it('clearing the date sends no prev_license', async () => {
    pre(prevRow('2027-01-01', T_LESC))
    rpcRead(wrote())
    await upsertDocumentRecord(lescInput({ originalExpiry: '2027-01-01', expiryDate: null, expectedLicenseExpiry: '2025-12-01' }))
    expect(h.rpcCalls[0].p).not.toHaveProperty('prev_license')
  })

  it('an insert without an expiry sends no prev_license and reads no licence', async () => {
    rpcRead({ data: { row: { id: 'rec-9' }, events: 0, license_synced: false } })
    const res = await upsertDocumentRecord(insertInput({ expiryDate: null }))
    expect(res).toEqual({ ok: true, data: { id: 'rec-9' } })
    expect(h.rpcCalls[0].p).not.toHaveProperty('prev_license')
    expect(h.licenseReads).toBe(0)
  })

  it('a missing license_synced reads as false (old function): success, no licenseSynced flag', async () => {
    rpcRead({ data: { row: { id: 'rec-9' }, events: 1 } })
    const res = await upsertDocumentRecord(insertInput({ expectedLicenseExpiry: null }))
    expect(res).toEqual({ ok: true, data: { id: 'rec-9' } })
    expect((res as any).data.licenseSynced).toBeUndefined()
  })

  it('license_synced false reads as false', async () => {
    pre(prevRow('2026-01-01', T_LESC))
    rpcRead(wrote({ license_synced: false }))
    const res = await upsertDocumentRecord(lescInput({ originalExpiry: '2026-01-01', expectedLicenseExpiry: '2027-01-01' }))
    expect(res).toEqual({ ok: true, data: { id: 'rec-1' } })
  })
})

describe('Security License: the licence baseline read', () => {
  it('bulk-attach-style insert (no expectedLicenseExpiry) reads the licence ONCE, before the write, and sends it', async () => {
    licenseIs('2025-12-01')
    rpcRead({ data: { row: { id: 'rec-9' }, events: 1, license_synced: true } })
    const res = await upsertDocumentRecord(insertInput())
    expect(res).toEqual({ ok: true, data: { id: 'rec-9', licenseSynced: true } })
    expect(h.licenseReads).toBe(1)
    expect(h.rpcCalls[0].p.prev_license).toEqual({ expiry_date: '2025-12-01' })
    expect(h.order.indexOf('read.license')).toBeLessThan(h.order.indexOf('rpc'))
  })

  it('a NULL licence on file reads as a real null baseline', async () => {
    licenseIs(null)
    rpcRead({ data: { row: { id: 'rec-9' }, events: 1, license_synced: true } })
    await upsertDocumentRecord(insertInput())
    expect(h.rpcCalls[0].p.prev_license).toEqual({ expiry_date: null })
  })

  it('update without expectedLicenseExpiry reads it once at the start', async () => {
    licenseIs('2025-12-01')
    pre(prevRow('2026-01-01', T_LESC))
    rpcRead(wrote({ license_synced: true }))
    await upsertDocumentRecord(lescInput({ originalExpiry: '2026-01-01', expiryDate: '2027-01-01' }))
    expect(h.licenseReads).toBe(1)
    expect(h.order.indexOf('read.license')).toBeLessThan(h.order.indexOf('read.record'))
    expect(h.rpcCalls[0].p.prev_license).toEqual({ expiry_date: '2025-12-01' })
  })

  it('a record CAS miss retry keeps the SAME licence baseline and never re-reads it', async () => {
    licenseIs('2025-12-01')
    pre(prevRow('2026-01-01', T_LESC), prevRow('2026-01-01', T_LESC))
    rpcRead(casMiss, wrote({ license_synced: true }))
    const res = await upsertDocumentRecord(lescInput({ originalExpiry: '2026-01-01', expiryDate: '2027-01-01' }))
    expect(res.ok).toBe(true)
    expect(h.rpcCalls).toHaveLength(2)
    expect(h.rpcCalls[0].p.prev_license).toEqual({ expiry_date: '2025-12-01' })
    expect(h.rpcCalls[1].p.prev_license).toEqual({ expiry_date: '2025-12-01' })
    expect(h.licenseReads).toBe(1)
  })

  it('an unreadable licence (error) refuses the save with nothing written', async () => {
    h.license = { data: null, error: { message: 'boom', code: 'XX000' } }
    const res = await upsertDocumentRecord(insertInput())
    expect(res).toEqual({ ok: false, error: RETRY })
    expect(h.rpcCalls).toHaveLength(0)
  })

  it('an unreadable licence (no employee row) refuses the save with nothing written', async () => {
    h.license = { data: null, error: null }
    const res = await upsertDocumentRecord(lescInput({ originalExpiry: null, expiryDate: '2027-01-01' }))
    expect(res).toEqual({ ok: false, error: RETRY })
    expect(h.rpcCalls).toHaveLength(0)
    expect(h.readQueue).toHaveLength(0)
  })

  it('the refusal never logs the raw message', async () => {
    h.license = { data: null, error: { message: 'RAW-SECRET', code: 'XX000' } }
    await upsertDocumentRecord(insertInput())
    const logged = JSON.stringify((console.error as any).mock.calls.map((c: any[]) => c.map((x) => (typeof x === 'string' ? x : Object.keys(x)))))
    expect(logged).not.toContain('RAW-SECRET')
  })
})

describe('doc201_license_changed / doc201_lesc_type_change', () => {
  const licenseChanged = { error: { code: 'P0001', message: 'doc201_license_changed' }, status: 400 }

  it('update: immediate definite refusal, NO second rpc, baseline never re-read, no uncertain flag', async () => {
    pre(prevRow('2026-01-01', T_LESC), prevRow('2026-01-01', T_LESC))
    rpcRead(licenseChanged, wrote())
    const res = await upsertDocumentRecord(lescInput({ originalExpiry: '2026-01-01', expectedLicenseExpiry: '2025-12-01' }))
    expect(res).toEqual({ ok: false, error: LICENSE_CHANGED })
    expect('uncertain' in res).toBe(false)
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.licenseReads).toBe(0)
    expect(h.readQueue).toHaveLength(1) // the retry's re-read never happened
  })

  it('update with a baseline read up front: still one read, one rpc', async () => {
    licenseIs('2025-12-01')
    pre(prevRow('2026-01-01', T_LESC))
    rpcRead(licenseChanged)
    expect(await upsertDocumentRecord(lescInput({ originalExpiry: '2026-01-01' }))).toEqual({ ok: false, error: LICENSE_CHANGED })
    expect(h.licenseReads).toBe(1)
    expect(h.rpcCalls).toHaveLength(1)
  })

  it('insert: the same definite refusal, matched before the 23505 branch', async () => {
    rpcRead(licenseChanged)
    const res = await upsertDocumentRecord(insertInput({ expectedLicenseExpiry: '2025-12-01' }))
    expect(res).toEqual({ ok: false, error: LICENSE_CHANGED })
    expect(h.rpcCalls).toHaveLength(1)
  })

  it('matched on code AND message: a P0001 with another message goes through the generic path (no licence text)', async () => {
    rpcRead({ error: { code: 'P0001', message: 'something else' }, status: 400 })
    const res = await upsertDocumentRecord(insertInput({ expectedLicenseExpiry: null }))
    expect((res as any).error).not.toBe(LICENSE_CHANGED)
    expect(res.ok).toBe(false)
  })

  it('matched on code AND message: the message under another code (23505) is the duplicate path', async () => {
    rpcRead({ error: { code: '23505', message: 'doc201_license_changed' }, status: 409 })
    expect(await upsertDocumentRecord(insertInput({ expectedLicenseExpiry: null }))).toEqual({ ok: false, error: DUPLICATE })
  })

  it('a transport failure carrying the same code stays uncertain (status 0)', async () => {
    rpcRead({ error: { code: 'P0001', message: 'doc201_license_changed' }, status: 0 })
    const res = await upsertDocumentRecord(insertInput({ expectedLicenseExpiry: null }))
    expect(res).toEqual({ ok: false, error: MAYBE_SAVED, uncertain: true })
  })

  it('a connection-class failure on the update path stays uncertain and is not reported as a licence change', async () => {
    pre(prevRow('2026-01-01', T_LESC))
    rpcRead({ error: { code: '08006', message: 'connection failure' }, status: 503 })
    const res = await upsertDocumentRecord(lescInput({ originalExpiry: '2026-01-01', expectedLicenseExpiry: null }))
    expect(res).toEqual({ ok: false, error: MAYBE_SAVED, uncertain: true })
    expect(h.rpcCalls).toHaveLength(1)
  })

  it('doc201_lesc_type_change (22023) maps to the existing Security License refusal', async () => {
    pre(prevRow('2026-01-01', T_LESC))
    rpcRead({ error: { code: '22023', message: 'doc201_lesc_type_change' }, status: 400 })
    expect(await upsertDocumentRecord(lescInput({ originalExpiry: '2026-01-01' }))).toEqual({ ok: false, error: LESC_REFUSED })
  })

  it('a 22023 with another message is not mapped', async () => {
    pre(prevRow('2026-01-01', T_LESC))
    rpcRead({ error: { code: '22023', message: 'other' }, status: 400 })
    const res = await upsertDocumentRecord(lescInput({ originalExpiry: '2026-01-01' }))
    expect((res as any).error).not.toBe(LESC_REFUSED)
  })
})

describe('races proved by the sql-arms', () => {
  it('a renewal approval moved the record date: the hand UPDATE gets {row: null}; the retry then refuses as stale (D0)', async () => {
    pre(prevRow('2026-01-01', T_LESC), prevRow('2028-01-01', T_LESC))
    rpcRead(casMiss)
    const res = await upsertDocumentRecord(lescInput({ originalExpiry: '2026-01-01', expiryDate: '2027-01-01', expectedLicenseExpiry: '2025-12-01' }))
    expect(res).toEqual({ ok: false, error: STALE })
    expect(h.rpcCalls).toHaveLength(1)
  })

  it('no originalExpiry and two CAS misses: the existing changed-by-someone-else message', async () => {
    pre(prevRow('2026-01-01', T_LESC), prevRow('2028-01-01', T_LESC))
    rpcRead(casMiss, casMiss)
    expect(await upsertDocumentRecord(lescInput({ expectedLicenseExpiry: null }))).toEqual({ ok: false, error: CHANGED_BY_OTHER })
  })

  it('a hand INSERT after an approval created the record (23505): the existing duplicate message', async () => {
    rpcRead({ error: { code: '23505', message: 'duplicate key' }, status: 409 })
    expect(await upsertDocumentRecord(insertInput({ expectedLicenseExpiry: null }))).toEqual({ ok: false, error: DUPLICATE })
  })
})

// Extra A: the issue date the form opened with rides to the writer as issue_date_original, so the history event can tell "the
// user typed/changed it in this form" from "the old prefilled value was re-sent" (Codex recheck P1, case 3b).
describe('A: issue_date_original (the form-intent provenance of the event issue date)', () => {
  it('3b: a stale form re-sending the prefilled old issue date does not resurrect it: the stored date (here cleared) is written and is its own original', async () => {
    pre(prevRow('2026-10-01', T_LESC))
    rpcRead(wrote({ license_synced: true }))
    // another admin cleared the stored issue date meanwhile; this form still carries the one it opened with, untouched
    await upsertDocumentRecord(lescInput({
      issueDate: '2021-10-01', originalIssueDate: '2021-10-01', originalExpiry: '2026-10-01', expiryDate: '2031-12-10', expectedLicenseExpiry: '2026-10-01',
    }))
    const p = h.rpcCalls[0].p
    expect(p.row.issue_date).toBeNull()
    expect(p.issue_date_original).toBeNull()
    expect(p.prev.issue_date).toBeNull()
    expect(p.prev_license).toEqual({ expiry_date: '2026-10-01' })
  })

  it('an issue date typed in this form (differs from the original) is sent with the original beside it', async () => {
    pre(prevRow('2026-10-01', T_NBI, { issue_date: '2021-10-01' }))
    rpcRead(wrote())
    await upsertDocumentRecord(input({ issueDate: '2026-11-20', originalIssueDate: '2021-10-01', originalExpiry: '2026-10-01', expiryDate: '2031-12-10' }))
    expect(h.rpcCalls[0].p.row.issue_date).toBe('2026-11-20')
    expect(h.rpcCalls[0].p.issue_date_original).toBe('2021-10-01')
  })

  it('an Add form (original null): the insert sends JSON null, not an absent key', async () => {
    rpcRead(wrote())
    await upsertDocumentRecord(input({ id: undefined, issueDate: '2026-11-20', originalIssueDate: null }))
    expect(h.rpcCalls[0].p.op).toBe('insert')
    expect(h.rpcCalls[0].p).toHaveProperty('issue_date_original', null)
  })

  it("'' counts as no date: the original is sent as null", async () => {
    pre(prevRow('2026-10-01'))
    rpcRead(wrote())
    await upsertDocumentRecord(input({ originalIssueDate: '', originalExpiry: '2026-10-01', expiryDate: '2031-12-10' }))
    expect(h.rpcCalls[0].p).toHaveProperty('issue_date_original', null)
  })

  it('a caller that cannot supply it (bulk attach, other mounts) sends NO key: the writer records no issue date', async () => {
    pre(prevRow('2026-10-01'))
    rpcRead(wrote(), wrote())
    await upsertDocumentRecord(input({ originalExpiry: '2026-10-01', expiryDate: '2031-12-10' }))
    await upsertDocumentRecord(input({ id: undefined }))
    expect(h.rpcCalls[0].p).not.toHaveProperty('issue_date_original')
    expect(h.rpcCalls[1].p).not.toHaveProperty('issue_date_original')
  })

  it('the retry resends the same frozen original (never recomputed from the fresh read)', async () => {
    pre(prevRow('2026-10-01', T_NBI, { issue_date: '2021-10-01' }), prevRow('2026-10-01', T_NBI, { issue_date: '2021-10-01' }))
    rpcRead({ error: { message: 'network' }, status: 0 }, wrote())
    await upsertDocumentRecord(input({ issueDate: '2026-11-20', originalIssueDate: '2021-10-01', originalExpiry: '2026-10-01', expiryDate: '2031-12-10' }))
    const sent = h.rpcCalls.map((c) => c.p.issue_date_original)
    expect(sent.length).toBeGreaterThan(0)
    expect(new Set(sent)).toEqual(new Set(['2021-10-01']))
  })
})

// R4: the issue date is compare-and-swap too, bound to the FROZEN form baseline (originalIssueDate), never to a baseline adopted from
// the fresh read. The writer's own predicate (prev.issue_date) is proved in supabase/tests/doc201_record_write_issue_cas.test.sql.
describe('R4: issue-date compare-and-swap (originalIssueDate present)', () => {
  const stored = (issue: string | null, expiry: string | null = '2026-10-01') => prevRow(expiry, T_NBI, { issue_date: issue })

  it('an UNMOVED edited issue date: sends the input, prev.issue_date = the stored date, the original beside it', async () => {
    pre(stored('2021-10-01'))
    rpcRead(wrote())
    expect(await upsertDocumentRecord(input({ issueDate: '2026-11-20', originalIssueDate: '2021-10-01', originalExpiry: '2026-10-01', expiryDate: '2031-12-10' })))
      .toEqual({ ok: true, data: { id: 'rec-1' } })
    const p = h.rpcCalls[0].p
    expect(p.prev.issue_date).toBe('2021-10-01')
    expect(p.row.issue_date).toBe('2026-11-20')
    expect(p.issue_date_original).toBe('2021-10-01')
  })

  it('interleaving 1: B saved a new issue date elsewhere, the stale form edits the issue date => ISSUE_CHANGED_SINCE_OPEN, no rpc, no retry', async () => {
    pre(stored('2022-02-02'))
    const res = await upsertDocumentRecord(input({ issueDate: '2026-11-20', originalIssueDate: '2021-10-01', originalExpiry: '2026-10-01', expiryDate: '2031-12-10' }))
    expect(res).toEqual({ ok: false, error: ISSUE_STALE })
    expect(h.rpcCalls).toHaveLength(0)
    expect(h.readQueue).toHaveLength(0)
  })

  it('interleaving 1b: the date moves BETWEEN the read and the write (CAS miss): the re-read refuses the edited form, never adopting the new baseline', async () => {
    pre(stored('2021-10-01'), stored('2022-02-02'))
    rpcRead(casMiss)
    const res = await upsertDocumentRecord(input({ issueDate: '2026-11-20', originalIssueDate: '2021-10-01', originalExpiry: '2026-10-01', expiryDate: '2031-12-10' }))
    expect(res).toEqual({ ok: false, error: ISSUE_STALE })
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.rpcCalls[0].p.prev.issue_date).toBe('2021-10-01')
  })

  it('interleaving 2: B saved a new issue date elsewhere, the stale form edits ONLY the expiry => B is kept, provenance null', async () => {
    pre(stored('2022-02-02'))
    rpcRead(wrote())
    expect(await upsertDocumentRecord(input({ issueDate: '2021-10-01', originalIssueDate: '2021-10-01', originalExpiry: '2026-10-01', expiryDate: '2031-12-10' })))
      .toEqual({ ok: true, data: { id: 'rec-1' } })
    const p = h.rpcCalls[0].p
    expect(p.row.issue_date).toBe('2022-02-02')
    expect(p.prev.issue_date).toBe('2022-02-02')
    expect(p.issue_date_original).toBe('2022-02-02')
    expect(p.row.expiry_date).toBe('2031-12-10')
  })

  it('an untouched form that loses the CAS race retries with the NEW stored date (and the new original), then lands', async () => {
    pre(stored('2021-10-01'), stored('2022-02-02'))
    rpcRead(casMiss, wrote())
    expect(await upsertDocumentRecord(input({ issueDate: '2021-10-01', originalIssueDate: '2021-10-01', originalExpiry: '2026-10-01', expiryDate: '2031-12-10' })))
      .toEqual({ ok: true, data: { id: 'rec-1' } })
    expect(h.rpcCalls).toHaveLength(2)
    expect(h.rpcCalls[0].p.row.issue_date).toBe('2021-10-01')
    expect(h.rpcCalls[1].p.prev.issue_date).toBe('2022-02-02')
    expect(h.rpcCalls[1].p.row.issue_date).toBe('2022-02-02')
    expect(h.rpcCalls[1].p.issue_date_original).toBe('2022-02-02')
  })

  it('untouched + stored NULL: prev.issue_date is an explicit null (the key is PRESENT in the serialized payload) and the original is null', async () => {
    pre(stored(null))
    rpcRead(wrote())
    await upsertDocumentRecord(input({ issueDate: null, originalIssueDate: null, originalExpiry: '2026-10-01', expiryDate: '2031-12-10' }))
    const p = h.rpcCalls[0].p
    expect(p.prev).toHaveProperty('issue_date', null)
    expect(JSON.parse(JSON.stringify(p)).prev).toHaveProperty('issue_date', null)
    expect(p.row.issue_date).toBeNull()
    expect(p.issue_date_original).toBeNull()
  })

  it('a read row with NO issue_date column value (undefined) still serializes prev.issue_date as null', async () => {
    pre(prevRow('2026-10-01'))
    rpcRead(wrote())
    await upsertDocumentRecord(input({ issueDate: null, originalIssueDate: null, originalExpiry: '2026-10-01', expiryDate: '2031-12-10' }))
    expect(JSON.parse(JSON.stringify(h.rpcCalls[0].p)).prev).toHaveProperty('issue_date', null)
  })

  it('edited from NULL (Add-like): the typed date is sent, original null, prev.issue_date null', async () => {
    pre(stored(null))
    rpcRead(wrote())
    await upsertDocumentRecord(input({ issueDate: '2026-11-20', originalIssueDate: null, originalExpiry: '2026-10-01', expiryDate: '2031-12-10' }))
    const p = h.rpcCalls[0].p
    expect(p.prev.issue_date).toBeNull()
    expect(p.row.issue_date).toBe('2026-11-20')
    expect(p.issue_date_original).toBeNull()
  })

  it('clearing the issue date on a moved record is an edit too: refused', async () => {
    pre(stored('2022-02-02'))
    expect(await upsertDocumentRecord(input({ issueDate: null, originalIssueDate: '2021-10-01', originalExpiry: '2026-10-01', expiryDate: '2026-10-01' })))
      .toEqual({ ok: false, error: ISSUE_STALE })
    expect(h.rpcCalls).toHaveLength(0)
  })

  it("'' counts as no date on both sides (blank input and null original is not an edit)", async () => {
    pre(stored(null))
    rpcRead(wrote())
    await upsertDocumentRecord(input({ issueDate: '', originalIssueDate: null, originalExpiry: '2026-10-01', expiryDate: '2031-12-10' }))
    expect(h.rpcCalls[0].p.prev.issue_date).toBeNull()
    expect(h.rpcCalls[0].p.row.issue_date).toBeNull()
  })

  it('the issue-date refusal and the expiry refusal are different messages (expiry checked independently)', async () => {
    pre(stored('2021-10-01', '2028-06-01'))
    expect(await upsertDocumentRecord(input({ issueDate: '2021-10-01', originalIssueDate: '2021-10-01', originalExpiry: '2026-10-01', expiryDate: '2029-01-01' })))
      .toEqual({ ok: false, error: STALE })
  })

  it('NO originalIssueDate (bulk attach, old callers): exactly today\'s payload - no prev.issue_date key, no issue_date_original, the input issue date written, no issue_date read', async () => {
    pre(prevRow('2026-10-01'))
    rpcRead(wrote())
    await upsertDocumentRecord(input({ issueDate: '2026-11-20', originalExpiry: '2026-10-01', expiryDate: '2031-12-10' }))
    const p = h.rpcCalls[0].p
    expect(p.prev).toEqual({ employee_id: EMP, document_type_id: T_NBI, expiry_date: '2026-10-01' })
    expect(p).not.toHaveProperty('issue_date_original')
    expect(p.row.issue_date).toBe('2026-11-20')
  })

  it('NO originalIssueDate: a stored issue date is never consulted, so a moved date cannot refuse the write', async () => {
    pre(stored('2022-02-02'))
    rpcRead(wrote())
    expect(await upsertDocumentRecord(input({ issueDate: '2026-11-20', originalExpiry: '2026-10-01', expiryDate: '2031-12-10' })))
      .toEqual({ ok: true, data: { id: 'rec-1' } })
  })

  it('the insert path is unchanged (no prev, original rides as before)', async () => {
    rpcRead(wrote())
    await upsertDocumentRecord(input({ id: undefined, issueDate: '2026-11-20', originalIssueDate: null }))
    const p = h.rpcCalls[0].p
    expect(p).not.toHaveProperty('prev')
    expect(p.row.issue_date).toBe('2026-11-20')
    expect(p.issue_date_original).toBeNull()
  })
})
