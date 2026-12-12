import { beforeEach, describe, expect, it, vi } from 'vitest'

const E1 = '11111111-1111-4111-8111-111111111111'
const EVENT = '22222222-2222-4222-8222-222222222222'

const h = vi.hoisted(() => ({
  requireAdmin: vi.fn(async () => undefined),
  access: { userId: 'u1' } as Record<string, unknown> | null,
  sections: new Set<string>(['deployment']),
  gate: vi.fn(async (..._a: unknown[]) => ({ allowed: true })),
  event: { data: null as unknown, error: null as unknown },
  tables: {} as Record<string, Record<string, unknown>[]>,
  sign: vi.fn(async (..._a: unknown[]) => ({ data: { signedUrl: 'https://signed.example/f' } as { signedUrl: string } | null, error: null as unknown })),
  throwOnEvent: false,
}))

vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn() }))
vi.mock('@/lib/auth', () => ({ requireAdmin: h.requireAdmin }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => h.access,
  canViewSection: (a: unknown, key: string) => !!a && h.sections.has(key),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: h.gate, rateLimitError: () => ({ message: 'Too many requests.' }) }))
vi.mock('@/lib/doc201/read', () => ({ getDoc201EventTypeMap: async () => new Map([['t-nbi', 'nbi_clearance']]) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      let rows = h.tables[table] ?? []
      const q: any = {
        select: () => q,
        eq: () => q,
        not: () => q,
        in: (col: string, vals: unknown[]) => {
          const [c, k] = col.split('->>')   // 'old_row->>generation' reads a jsonb field as text, like PostgREST
          rows = rows.filter((r: any) => vals.includes(k ? (r[c]?.[k] ?? null) : r[c])); return q
        },
        is: () => q,
        order: () => q,
        range: (a: number, b: number) => { rows = rows.slice(a, b + 1); return q },   // fetchAllRows pages every read
        or: () => q,   // the history read's type narrowing; the type match itself is decided in code
        maybeSingle: async () => { if (h.throwOnEvent) throw new Error('secret db detail'); return h.event },
        then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(res, rej),
      }
      return q
    },
    storage: { from: () => ({ createSignedUrl: h.sign }) },
  }),
}))

import { getRenewalScanUrl } from '../renewal-scan-actions'

const event = (over: Record<string, unknown> = {}) => ({
  id: EVENT, employee_id: E1, document_type_id: 't-nbi', new_expiry: '2029-01-01', submission_id: null, ...over,
})
const record = (over: Record<string, unknown> = {}) => ({
  id: 'rec-cur', employee_id: E1, document_type_id: 't-nbi', expiry_date: '2029-01-01', file_path: `${E1}/nbi/new.pdf`, file_name: 'new.pdf',
  mime_type: 'application/pdf', generation: 'g', file_generation: 'g', file_license_generation: null, ...over,
})

beforeEach(() => {
  h.requireAdmin.mockReset(); h.requireAdmin.mockResolvedValue(undefined)
  h.access = { userId: 'u1' }; h.sections = new Set(['deployment'])
  h.gate.mockReset(); h.gate.mockResolvedValue({ allowed: true })
  h.event = { data: event(), error: null }
  h.tables = { employee_document_records: [record()] }
  h.sign.mockReset(); h.sign.mockResolvedValue({ data: { signedUrl: 'https://signed.example/f' }, error: null })
  h.throwOnEvent = false
})

describe('getRenewalScanUrl', () => {
  it('returns the signed URL, mime type and file name of the renewal\'s own scan', async () => {
    const r = await getRenewalScanUrl(EVENT)
    expect(r).toEqual({ ok: true, data: { url: 'https://signed.example/f', mimeType: 'application/pdf', fileName: 'new.pdf' } })
    expect(h.sign).toHaveBeenCalledWith(`${E1}/nbi/new.pdf`, 3600, undefined)
  })

  it('download: true signs an attachment URL named after the file', async () => {
    await getRenewalScanUrl(EVENT, { download: true })
    expect(h.sign).toHaveBeenCalledWith(`${E1}/nbi/new.pdf`, 3600, { download: 'new.pdf' })
  })

  it('gate denial: a non-admin makes requireAdmin throw (nothing is read or signed)', async () => {
    h.requireAdmin.mockRejectedValue(new Error('Forbidden: admin role required'))
    await expect(getRenewalScanUrl(EVENT)).rejects.toThrow('Forbidden')
    expect(h.sign).not.toHaveBeenCalled()
  })

  it('gate denial: an admin without the Deployment section (or no access) gets a denial, nothing is signed', async () => {
    h.sections = new Set(['human-resources'])
    expect(await getRenewalScanUrl(EVENT)).toEqual({ error: 'You do not have access to Deployment records.' })
    h.access = null
    expect(await getRenewalScanUrl(EVENT)).toEqual({ error: 'You do not have access to Deployment records.' })
    expect(h.sign).not.toHaveBeenCalled()
  })

  it('is rate-limited per user with the rate-limit message', async () => {
    h.gate.mockResolvedValue({ allowed: false })
    expect(await getRenewalScanUrl(EVENT)).toEqual({ error: 'Too many requests.' })
    expect(h.gate).toHaveBeenCalledWith('default_server_action', 'user:u1', expect.objectContaining({ userId: 'u1' }))
    expect(h.sign).not.toHaveBeenCalled()
  })

  it('rejects a malformed event id without reading anything', async () => {
    expect(await getRenewalScanUrl('not-a-uuid')).toEqual({ error: 'No scan for this renewal' })
    expect(h.sign).not.toHaveBeenCalled()
  })

  it('an event the Renewed table would not list (or that is gone) opens nothing', async () => {
    h.event = { data: null, error: null }
    expect(await getRenewalScanUrl(EVENT)).toEqual({ error: 'No scan for this renewal' })
  })

  it('an old-generation file on the record is not offered for an import renewal: "No scan for this renewal"', async () => {
    // the audit row that wrote the current file proves it was filed for ANOTHER expiry, so the current-file path must not offer it either
    h.tables = {
      employee_document_records: [record({ file_generation: 'older' })],
      employee_document_records_audit: [{ document_record_id: 'rec-cur', op: 'insert', changed_fields: null, new_row: { file_path: `${E1}/nbi/new.pdf`, document_type_id: 't-nbi', expiry_date: '2027-01-01' } }],
    }
    expect(await getRenewalScanUrl(EVENT)).toEqual({ error: 'No scan for this renewal' })
    expect(h.sign).not.toHaveBeenCalled()
  })

  it('history hit: opens the scan filed for that expiry after the record moved on', async () => {
    h.tables = {
      employee_document_records: [record({ expiry_date: '2031-01-01' })],
      doc201_scan_history: [{
        id: 9, employee_id: E1, document_type_id: 't-nbi', doc_key: 'nbi_clearance', for_expiry: '2029-01-01', file_path: `${E1}/nbi/old.png`,
        file_name: 'old.png', mime_type: 'image/png', superseded_at: '2030-01-01T00:00:00Z', purge_state: null, record_id: 'rec-1', file_generation: 'gA',
      }],
      // the audit row that wrote the file proves the record had that expiry when the scan was filed
      employee_document_records_audit: [{ document_record_id: 'rec-1', op: 'insert', changed_fields: null, new_row: { file_path: `${E1}/nbi/old.png`, document_type_id: 't-nbi', expiry_date: '2029-01-01' } }],
    }
    expect(await getRenewalScanUrl(EVENT)).toEqual({ ok: true, data: { url: 'https://signed.example/f', mimeType: 'image/png', fileName: 'old.png' } })
    expect(h.sign).toHaveBeenCalledWith(`${E1}/nbi/old.png`, 3600, undefined)
  })

  it('a document type outside the 201 map opens nothing: no borrowing another type\'s scan (R1-F1)', async () => {
    h.event = { data: event({ document_type_id: 't-unmapped' }), error: null }
    h.tables = {
      employee_document_records: [],
      // an archived NBI scan for the same expiry, with a proven version: the old fallback key (nbi_clearance) would have offered it
      doc201_scan_history: [{
        id: 9, employee_id: E1, document_type_id: null, doc_key: 'nbi_clearance', for_expiry: '2029-01-01', file_path: `${E1}/nbi/old.png`,
        file_name: 'old.png', mime_type: 'image/png', superseded_at: '2030-01-01T00:00:00Z', purge_state: null, record_id: 'rec-1', file_generation: 'gA',
      }],
      employee_document_records_audit: [{ document_record_id: 'rec-1', op: 'insert', changed_fields: null, new_row: { file_path: `${E1}/nbi/old.png`, expiry_date: '2029-01-01' } }],
    }
    expect(await getRenewalScanUrl(EVENT)).toEqual({ error: 'No scan for this renewal' })
    expect(h.sign).not.toHaveBeenCalled()
  })

  it('submission fallback: a submission-backed renewal with nothing else opens the submission\'s upload', async () => {
    h.event = { data: event({ submission_id: 'sub-1' }), error: null }
    h.tables = { employee_document_records: [], doc201_renewal_submissions: [{ id: 'sub-1', employee_id: E1, file_path: `renewals/${E1}/u.jpg`, file_name: 'u.jpg', mime_type: 'image/jpeg' }] }
    expect(await getRenewalScanUrl(EVENT)).toMatchObject({ ok: true, data: { fileName: 'u.jpg', mimeType: 'image/jpeg' } })
  })

  it('a failed event read is "Scan unavailable", never "No scan"', async () => {
    h.event = { data: null, error: { message: 'boom' } }
    expect(await getRenewalScanUrl(EVENT)).toEqual({ error: 'Scan unavailable' })
  })

  it('a signed-URL failure is the fixed "Scan no longer available" (no storage error text)', async () => {
    h.sign.mockResolvedValue({ data: null, error: { message: 'Object not found: employee-documents/secret/path' } })
    const r = await getRenewalScanUrl(EVENT)
    expect(r).toEqual({ error: 'Scan no longer available' })
    expect(JSON.stringify(r)).not.toContain('secret')
  })

  it('an unexpected throw becomes the fixed unavailable text, never the exception text', async () => {
    h.throwOnEvent = true
    const r = await getRenewalScanUrl(EVENT)
    expect(r).toEqual({ error: 'Scan unavailable' })
    expect(JSON.stringify(r)).not.toContain('secret db detail')
  })
})
