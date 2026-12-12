import { beforeEach, describe, expect, it, vi } from 'vitest'

// Pre-supplied rows for the two readers; both must label the same event identically.
const h = vi.hoisted(() => ({ rows: [] as unknown[], typeRows: [] as unknown[] }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'eq', 'gte', 'not', 'order']) q[m] = () => q
      if (table === 'document_types') {
        q.then = (resolve: (v: unknown) => void) => resolve({ data: h.typeRows, error: null })
      } else {
        q.range = async () => ({ data: h.rows, count: h.rows.length, error: null })
      }
      return q
    },
  }),
}))
// The scan probe says "available" for every event it is asked about: only a row the loader leaves out of the probe can then read 'none'.
vi.mock('@/lib/doc201/renewal-scan', async (orig) => ({
  ...(await orig<typeof import('@/lib/doc201/renewal-scan')>()),
  probeRenewalScans: async (_db: unknown, events: { id: string }[]) => new Map(events.map((e) => [e.id, 'available'])),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => h.rows }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit: (_n: unknown, handler: (u: { id: string }, ...a: unknown[]) => unknown) =>
    (...a: unknown[]) => handler({ id: 'u-1' }, ...a),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/admin-rbac/require', () => ({ assertSectionView: async () => undefined }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-05' }))

import { loadRenewedPage } from '../queries'
import { exportRenewedRows } from '../renewed-export-actions'
import { DOC201_GRID_SHORT_LABELS } from '@/lib/doc201/expiry'
import { renewedDocLabel } from '../renewed-sort'

const event = (over: Record<string, unknown>) => ({
  id: 'ev', document_type_id: 't-lic', kind: 'renewed', old_expiry: '2026-01-01', new_expiry: '2028-01-01',
  created_at: '2026-11-02T02:00:00Z', submission_id: null,
  employees: { full_name: 'Synthetic Guard', guard_code: 'G-1', detachments: { name: 'Det A' } },
  ...over,
})

beforeEach(() => {
  h.typeRows = [
    { id: 't-nbi', key: 'nbi_clearance' },
    { id: 't-lic', key: 'security_license' },
  ]
  h.rows = [
    event({ id: 'imp', kind: 'renewed' }), // imported licence renewal
    event({ id: 'man', kind: 'manual_edit' }), // hand licence renewal
    event({ id: 'nbi', document_type_id: 't-nbi' }),
  ]
})

describe('Renewed list vs CSV: Security License label parity', () => {
  it('both label imported and hand LESC renewals "LESC" (never NBI), same as every other row', async () => {
    const page = await loadRenewedPage({ windowDays: 14, page: 1 })
    const csv = (await exportRenewedRows(14)) as { document: string; source: string }[]

    expect(page.total).toBe(3) // counts unchanged by the new type
    expect(page.rows.map((r) => r.scan)).toEqual(['available', 'available', 'available'])
    expect(page.rows.map((r) => [r.id, r.docKey, r.source])).toEqual([
      ['imp', 'lesc', 'import'], ['man', 'lesc', 'hand'], ['nbi', 'nbi_clearance', 'import'],
    ])
    expect(page.rows.map((r) => renewedDocLabel(r.docKey))).toEqual(csv.map((r) => r.document))
    expect(csv.map((r) => r.document)).toEqual(['LESC', 'LESC', DOC201_GRID_SHORT_LABELS.nbi_clearance])
    expect(csv.map((r) => r.source)).toEqual(['via import', 'via hand edit', 'via import'])
  })

  it('an unmapped type renders and exports as Unknown document, never NBI', async () => {
    // The loaders used to fall back to nbi_clearance for a type with no grid key, so a renewal of some other document read as an NBI renewal.
    h.rows = [event({ id: 'odd', document_type_id: 't-unmapped' })]
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const page = await loadRenewedPage({ windowDays: 14, page: 1 })
    const csv = (await exportRenewedRows(14)) as { document: string }[]
    expect(page.rows[0].docKey).toBeNull()
    expect(renewedDocLabel(page.rows[0].docKey)).toBe('Unknown document')
    expect(csv.map((r) => r.document)).toEqual(['Unknown document'])
    // The View action refuses an unmapped type, so the row must not offer View (a probe hit on the bare type id would).
    expect(page.rows[0].scan).toBe('none')
    warn.mockRestore()
  })

  it('a pre-supplied record-only map leaves the licence unmapped (why the Renewed reader needs the event map), not mislabelled as NBI', async () => {
    const recordOnly = new Map<string, 'nbi_clearance'>([['t-nbi', 'nbi_clearance']])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const page = await loadRenewedPage({ windowDays: 14, page: 1, typeMapArg: recordOnly })
    expect(page.rows[0].docKey).toBeNull()
    warn.mockRestore()
  })
})
