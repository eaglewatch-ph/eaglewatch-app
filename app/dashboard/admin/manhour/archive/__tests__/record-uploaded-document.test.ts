import { describe, expect, it, vi, beforeEach } from 'vitest'

// recordUploadedDocument is idempotent on the dialog's per-file client id: a retry after a lost
// response returns the row that landed instead of inserting a second one, and a transport-class
// failure (the insert, or the idempotency lookup itself) is reported as `mayExist` so the dialog
// keeps the stored object.
const h = vi.hoisted(() => ({
  audit: vi.fn(),
  existing: null as { id: string; detachment_id?: string; doc_type?: string; period_label?: string } | null,
  existingError: null as { message: string; code?: string } | null,
  reselect: null as { id: string; detachment_id?: string; doc_type?: string; period_label?: string } | null,
  reselectError: null as { message: string; code?: string } | null,
  insertResult: { data: null, error: null } as { data: { id: string } | null; error: { code?: string; message: string } | null; status?: number },
  inserted: [] as Record<string, unknown>[],
  selectFilters: [] as [string, unknown][],
  selectCalls: 0,
}))

vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  requireSectionView: async () => ({ ok: true }),
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canViewSection: () => true }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'limited' }),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: h.audit,
  AUDIT_ACTIONS: { manhour: { archive_upload: 'manhour.archive_upload', archive_void: 'manhour.archive_void' } },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: (table: string) => {
      expect(table).toBe('manhour_documents')
      return {
        select: () => {
          const chain = {
            eq: (col: string, val: unknown) => { h.selectFilters.push([col, val]); return chain },
            maybeSingle: async () => {
              h.selectCalls += 1
              if (h.selectCalls === 1) return { data: h.existing, error: h.existingError }
              return { data: h.reselect, error: h.reselectError }
            },
          }
          return chain
        },
        insert: (row: Record<string, unknown>) => {
          h.inserted.push(row)
          return { select: () => ({ single: async () => h.insertResult }) }
        },
      }
    },
  }),
}))

import { recordUploadedDocument } from '../actions'

const CSID = '0b6f6a52-3a4d-4c2e-9d55-8c1f4b7a2e10'
const INPUT = {
  detachmentId: 'det-1', docType: 'dmc' as const, periodLabel: 'P1', periodStart: null, periodEnd: null,
  filePath: `det-1/dmc/${CSID}-a.pdf`, originalFilename: 'a.pdf', notes: null, clientSubmissionId: CSID,
}
const UNCERTAIN = 'Upload failed — check your connection and try again.'
// The metadata the found record carries when the retry asks for the same thing (INPUT's own).
const SAME = { detachment_id: 'det-1', doc_type: 'dmc', period_label: 'P1' }

beforeEach(() => {
  h.audit.mockReset()
  h.existing = null
  h.existingError = null
  h.reselect = null
  h.reselectError = null
  h.insertResult = { data: null, error: null }
  h.inserted = []
  h.selectFilters = []
  h.selectCalls = 0
})

describe('recordUploadedDocument — idempotent on clientSubmissionId', () => {
  it('a csid already recorded by this user → returns that row, no insert, no audit', async () => {
    h.existing = { id: 'doc-1', ...SAME }
    expect(await recordUploadedDocument(INPUT)).toEqual({ ok: true, data: { id: 'doc-1' } })
    expect(h.inserted).toEqual([])
    expect(h.audit).not.toHaveBeenCalled()
    expect(h.selectFilters).toContainEqual(['client_submission_id', CSID])
    expect(h.selectFilters).toContainEqual(['uploaded_by', 'u1'])
  })

  it('fresh → inserts with client_submission_id, audits once', async () => {
    h.existing = null
    h.insertResult = { data: { id: 'doc-2' }, error: null }
    expect(await recordUploadedDocument(INPUT)).toEqual({ ok: true, data: { id: 'doc-2' } })
    expect(h.inserted[0]).toMatchObject({ client_submission_id: CSID, file_path: INPUT.filePath })
    expect(h.audit).toHaveBeenCalledTimes(1)
  })

  it('23505 on the csid index (a concurrent replay won) → re-select, ok, no audit', async () => {
    h.existing = null
    h.reselect = { id: 'doc-3', ...SAME }
    h.insertResult = {
      data: null,
      error: { code: '23505', message: 'duplicate key value violates unique constraint "manhour_documents_client_submission_id_key"' },
    }
    expect(await recordUploadedDocument(INPUT)).toEqual({ ok: true, data: { id: 'doc-3' } })
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('23505 on the csid index but the re-select finds nothing → mayExist (never claim success blind)', async () => {
    h.existing = null
    h.reselect = null
    h.insertResult = {
      data: null,
      error: { code: '23505', message: 'duplicate key value violates unique constraint "manhour_documents_client_submission_id_key"' },
    }
    expect(await recordUploadedDocument(INPUT)).toEqual({ ok: false, error: UNCERTAIN, mayExist: true })
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('23505 on the csid index and the re-select itself errors → mayExist, no second insert, no audit', async () => {
    h.existing = null
    h.reselectError = { message: 'timeout', code: '57014' }
    h.insertResult = {
      data: null,
      error: { code: '23505', message: 'duplicate key value violates unique constraint "manhour_documents_client_submission_id_key"' },
    }
    expect(await recordUploadedDocument(INPUT)).toEqual({ ok: false, error: UNCERTAIN, mayExist: true })
    expect(h.inserted).toHaveLength(1)
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('a non-uuid csid is refused before any write', async () => {
    expect(await recordUploadedDocument({ ...INPUT, clientSubmissionId: 'nope' })).toEqual({
      ok: false, error: 'Missing upload id — reload the page and try again.',
    })
    expect(h.inserted).toEqual([])
    expect(h.selectCalls).toBe(0)
  })

  it.each([
    ['status 0 (network)', { message: 'fetch failed', code: '' }, 0],
    ['connection class 08006', { message: 'connection lost', code: '08006' }, 503],
    ['gateway PGRST000', { message: 'pool timeout', code: 'PGRST000' }, 503],
  ])('a transport-class insert error (%s) → mayExist, no audit', async (_n, err, status) => {
    h.existing = null
    h.insertResult = { data: null, error: err, status }
    expect(await recordUploadedDocument(INPUT)).toEqual({ ok: false, error: UNCERTAIN, mayExist: true })
    expect(h.audit).not.toHaveBeenCalled()
  })

  it('the idempotency lookup itself fails → mayExist, and NO insert (absence is unproven)', async () => {
    h.existingError = { message: 'timeout', code: '57014' }
    expect(await recordUploadedDocument(INPUT)).toEqual({ ok: false, error: UNCERTAIN, mayExist: true })
    expect(h.inserted).toEqual([])
  })

  it('other insert errors keep the server text (returned error)', async () => {
    h.existing = null
    h.insertResult = { data: null, error: { code: '23503', message: 'detachment missing' }, status: 409 }
    expect(await recordUploadedDocument(INPUT)).toEqual({ ok: false, error: 'detachment missing' })
  })

  it('a different 23505 (not the csid index) is a real failure, not "already saved"', async () => {
    h.existing = null
    h.insertResult = { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "manhour_documents_file_path_key"' }, status: 409 }
    expect(await recordUploadedDocument(INPUT)).toEqual({
      ok: false, error: 'duplicate key value violates unique constraint "manhour_documents_file_path_key"',
    })
  })

  // A retry after a lost record response keeps the row's id and storage key, but the admin may have edited the
  // detachment / type / period in between. If the first record DID commit, the found row carries the OLD
  // metadata: say where the file was filed instead of reporting a success that is filed somewhere else.
  describe('a found record whose metadata differs from this request', () => {
    const refusal = (where: string) => ({
      ok: false,
      error: `This file was already recorded under ${where}. Open it in the archive list.`,
    })
    it('different period → plain refusal naming the period and type; no insert, no audit, no mayExist', async () => {
      h.existing = { id: 'doc-1', detachment_id: 'det-1', doc_type: 'dmc', period_label: 'P0' }
      const res = await recordUploadedDocument(INPUT)
      expect(res).toEqual(refusal('P0 — DMC'))
      expect(res).not.toHaveProperty('mayExist')
      expect(h.inserted).toEqual([])
      expect(h.audit).not.toHaveBeenCalled()
    })
    it('different document type → refused, naming the stored type', async () => {
      h.existing = { id: 'doc-1', detachment_id: 'det-1', doc_type: 'dar', period_label: 'P1' }
      expect(await recordUploadedDocument(INPUT)).toEqual(refusal('P1 — DAR'))
      expect(h.inserted).toEqual([])
    })
    it('only the detachment differs → refused with a message that names the detachment, not the (matching) period', async () => {
      h.existing = { id: 'doc-1', detachment_id: 'det-9', doc_type: 'dmc', period_label: 'P1' }
      const res = await recordUploadedDocument(INPUT)
      expect(res).toEqual({ ok: false, error: 'This file was already recorded under a different detachment. Open it in the archive list.' })
      expect(res).not.toHaveProperty('mayExist')
      expect(h.inserted).toEqual([])
      expect(h.audit).not.toHaveBeenCalled()
    })
    it('the detachment AND the period differ → the period/type wording (the detachment-only message is for the detachment-only case)', async () => {
      h.existing = { id: 'doc-1', detachment_id: 'det-9', doc_type: 'dmc', period_label: 'P0' }
      expect(await recordUploadedDocument(INPUT)).toEqual(refusal('P0 — DMC'))
    })
    it('the detachment AND the type differ (same period) → the period/type wording', async () => {
      h.existing = { id: 'doc-1', detachment_id: 'det-9', doc_type: 'dar', period_label: 'P1' }
      expect(await recordUploadedDocument(INPUT)).toEqual(refusal('P1 — DAR'))
    })
    it('only the detachment differs on the 23505 re-lookup → the same detachment wording', async () => {
      h.existing = null
      h.reselect = { id: 'doc-3', detachment_id: 'det-9', doc_type: 'dmc', period_label: 'P1' }
      h.insertResult = {
        data: null,
        error: { code: '23505', message: 'duplicate key value violates unique constraint "manhour_documents_client_submission_id_key"' },
      }
      expect(await recordUploadedDocument(INPUT)).toEqual({ ok: false, error: 'This file was already recorded under a different detachment. Open it in the archive list.' })
    })
    it('the request period is compared trimmed (the insert trims it)', async () => {
      h.existing = { id: 'doc-1', ...SAME }
      expect(await recordUploadedDocument({ ...INPUT, periodLabel: '  P1 ' })).toEqual({ ok: true, data: { id: 'doc-1' } })
    })
    it('the 23505 re-lookup applies the same comparison (a concurrent replay with other metadata won)', async () => {
      h.existing = null
      h.reselect = { id: 'doc-3', detachment_id: 'det-1', doc_type: 'other', period_label: 'P1' }
      h.insertResult = {
        data: null,
        error: { code: '23505', message: 'duplicate key value violates unique constraint "manhour_documents_client_submission_id_key"' },
      }
      const res = await recordUploadedDocument(INPUT)
      expect(res).toEqual(refusal('P1 — Other'))
      expect(res).not.toHaveProperty('mayExist')
      expect(h.audit).not.toHaveBeenCalled()
    })
  })
})
