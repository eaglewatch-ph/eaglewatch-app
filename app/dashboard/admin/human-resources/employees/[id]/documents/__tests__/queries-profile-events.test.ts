import { describe, expect, it, vi } from 'vitest'

// The cookie client a query reads through: `from(...)` returns whatever chain the test installs (default: nothing).
let cookieClient: unknown = {}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => cookieClient }))

import { getDoc201ProfileEvents, getEmployeeLite, listDocumentAudit, EMPLOYEE_LITE_READ_ERROR } from '../queries'
import { DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from '@/lib/doc201/expiry'

const row = (over: Record<string, unknown>) => ({
  id: 'e', kind: 'new_record', old_expiry: null, new_expiry: '2027-01-01', created_at: '2026-10-30T02:00:00Z',
  document_type_id: 't-1', submission_id: null, ...over,
})
const orders: unknown[][] = []
const selects: string[] = []
const client = (rows: unknown[]) => {
  const ordered = { order: (...a: unknown[]) => { orders.push(a); return ordered }, limit: async () => ({ data: rows, error: null }) }
  return { from: () => ({ select: (cols: string) => { selects.push(cols); return { eq: () => ordered } } }) }
}
const typeMap = new Map<string, Doc201GridKey>([['t-1', 'nbi_clearance'], ['t-lic', 'lesc']])

describe('getDoc201ProfileEvents source', () => {
  it('maps submission_id -> renewal, manual_edit -> hand, else import', async () => {
    const out = await getDoc201ProfileEvents(client([
      row({ id: 'a', kind: 'renewed', submission_id: 's-1' }),
      row({ id: 'b', kind: 'manual_edit' }),
      row({ id: 'c', kind: 'renewed' }),
    ]), 'emp-1', typeMap)
    expect(out!.map((e) => [e.id, e.kind, e.source])).toEqual([
      ['a', 'renewed', 'renewal'], ['b', 'manual_edit', 'hand'], ['c', 'renewed', 'import'],
    ])
    // Newest first, then a unique tiebreak so equal stamps never reorder between renders.
    expect(orders).toEqual([['created_at', { ascending: false }], ['id']])
  })
})

describe('getDoc201ProfileEvents new_issue_date', () => {
  it('selects the column and maps it to newIssueDate (null when absent)', async () => {
    selects.length = 0
    const out = await getDoc201ProfileEvents(client([
      row({ id: 'a', kind: 'renewed', document_type_id: 't-lic', new_issue_date: '2026-11-03' }),
      row({ id: 'b', kind: 'renewed', document_type_id: 't-lic', new_issue_date: null }),
      row({ id: 'c', kind: 'renewed', document_type_id: 't-lic' }),
    ]), 'emp-1', typeMap)
    expect(selects[0]).toContain('new_issue_date')
    expect(out!.map((e) => e.newIssueDate)).toEqual(['2026-11-03', null, null])
  })
})

describe('getDoc201ProfileEvents Security License', () => {
  it('labels imported and hand-edit licence events LESC (not the NBI fallback)', async () => {
    const out = await getDoc201ProfileEvents(client([
      row({ id: 'a', kind: 'new_record', document_type_id: 't-lic' }),
      row({ id: 'b', kind: 'manual_edit', document_type_id: 't-lic' }),
      row({ id: 'c', kind: 'renewed', document_type_id: 't-1' }),
    ]), 'emp-1', typeMap)
    expect(out!.map((e) => [e.id, e.docKey, e.source])).toEqual([
      ['a', 'lesc', 'import'], ['b', 'lesc', 'hand'], ['c', 'nbi_clearance', 'import'],
    ])
    expect(DOC201_GRID_SHORT_LABELS[out![0].docKey]).toBe('LESC')
  })

  it('keeps the nbi_clearance fallback (and warns) for a genuinely unknown type', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const out = await getDoc201ProfileEvents(client([row({ document_type_id: 't-unknown' })]), 'emp-1', typeMap)
    expect(out![0].docKey).toBe('nbi_clearance')
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

// A chain that ends (at any call) in the given response: every builder method returns it, awaiting it yields the response.
const chain = (res: unknown): any => {
  const c: any = new Proxy(() => c, { get: (_t, k) => (k === 'then' ? (ok: (v: unknown) => void) => ok(res) : () => c) })
  return c
}
const failure = { data: null, error: { code: '57014' }, status: 500 }

describe('a read that could not be trusted says so', () => {
  // Catches: a failed read painted as an empty history / "No audit entries." / a non-guard (the 201 panels silently gone).
  it('getDoc201ProfileEvents: a read error is null, not an empty history', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await getDoc201ProfileEvents({ from: () => chain(failure) }, 'emp-1', typeMap)).toBeNull()
    err.mockRestore()
  })

  it('listDocumentAudit: a read error is null; a full page is cut to 50 with `more` set', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    cookieClient = { from: () => chain(failure) }
    expect(await listDocumentAudit('emp-1')).toBeNull()
    err.mockRestore()
    const rows = Array.from({ length: 51 }, (_, i) => ({ id: `a${i}`, op: 'update', changed_at: '2026-11-01T00:00:00Z', changed_fields: null }))
    cookieClient = { from: () => chain({ data: rows, error: null, status: 200 }) }
    const out = await listDocumentAudit('emp-1')
    expect(out?.rows).toHaveLength(50)
    expect(out?.more).toBe(true)
  })

  it('getEmployeeLite: a read error is the read-error marker; a missing row stays null', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await getEmployeeLite({ from: () => chain(failure) }, 'emp-1')).toBe(EMPLOYEE_LITE_READ_ERROR)
    err.mockRestore()
    expect(await getEmployeeLite({ from: () => chain({ data: null, error: null, status: 200 }) }, 'emp-1')).toBeNull()
  })
})
