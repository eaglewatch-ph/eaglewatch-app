import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

type Row = Record<string, unknown>
const store: { tokens: Row[]; docs: Row[] } = { tokens: [], docs: [] }

// A fake PostgREST builder that honours eq / is / not, so a query that drops a filter returns the rows PostgREST would.
function builder(table: 'dmc_sign_tokens' | 'dmc_documents' | 'clients') {
  const rows = table === 'dmc_sign_tokens' ? store.tokens : table === 'dmc_documents' ? store.docs : [{ id: 'c1', name: 'Client A', logo_url: null }]
  const preds: Array<(r: Row) => boolean> = []
  const q: Record<string, unknown> = {
    select: () => q,
    update: () => q,
    eq: (col: string, v: unknown) => { preds.push((r) => r[col] === v); return q },
    is: (col: string, v: null) => { preds.push((r) => (r[col] ?? null) === v); return q },
    not: (col: string, op: string, v: null) => {
      if (op !== 'is') throw new Error(`fake builder: unsupported not ${op}`)
      preds.push((r) => (r[col] ?? null) !== v)
      return q
    },
    order: () => q,
    range: async () => ({ data: rows.filter((r) => preds.every((p) => p(r))), error: null, status: 200 }),
    maybeSingle: async () => ({ data: rows.filter((r) => preds.every((p) => p(r)))[0] ?? null, error: null }),
    then: (res: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(res),
  }
  return q
}

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ from: builder, storage: { from: () => ({ createSignedUrl: async () => ({ data: null }) }) } }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-11-20T00:00:00Z') }))
vi.mock('@/lib/dmc/sign-token', () => ({ isTokenUsable: () => true }))
vi.mock('@/app/client-portal/dmc/[token]/PortalSignClient', () => ({ PortalSignClient: () => <div>sign client</div> }))

import PortalPage from '@/app/client-portal/dmc/[token]/page'

describe('client portal DMC page: "Nothing to sign" label', () => {
  it('names only signed sheets when a sheet turned unsigned after the pending read', async () => {
    store.tokens = [{ token: 't', client_id: 'c1', period_code: '2026-11A', expires_at: '2999-01-01', revoked_at: null }]
    store.docs = [
      { id: 'd1', client_id: 'c1', period_code: '2026-11A', period_start: '2026-11-01', period_end: '2026-11-15', signed_at: '2026-11-16T00:00:00Z', voided_at: null },
      // Pending by the time the label is read, but not when the first (empty) pending read ran: its dates must not leak into the label.
      { id: 'd2', client_id: 'c1', period_code: '2026-11A', period_start: '2026-12-01', period_end: '2026-12-15', signed_at: null, voided_at: null },
    ]
    // First read of dmc_documents (the pending read) sees nothing, as it did before the sheet turned unsigned.
    const realDocs = store.docs
    let docReads = 0
    Object.defineProperty(store, 'docs', {
      configurable: true,
      get: () => (docReads++ === 0 ? [] : realDocs),
    })

    render(await PortalPage({ params: Promise.resolve({ token: 't' }) }))

    const text = screen.getByRole('main').textContent ?? ''
    expect(text).toContain('Nothing to sign')
    expect(text).toContain('Nov 1, 2026 – Nov 15, 2026')
    expect(text).not.toContain('Dec')
  })
})
