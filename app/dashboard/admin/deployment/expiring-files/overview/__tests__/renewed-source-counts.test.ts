import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { DOC201_RENEWAL_READ_KINDS } from '@/lib/doc201/renewal-events'

// One fake client: the list query records its `gte` arg, the RPC records its args and answers from h.rpc.
const h = vi.hoisted(() => ({
  gte: [] as unknown[][],
  rpcCalls: [] as { fn: string; args: unknown }[],
  rpc: { data: [{ total: 12, by_hand: 5, by_import: 4, by_renewal: 3 }], error: null } as { data: unknown; error: unknown },
  rpcThrows: false,
  access: { userId: 'u-1' } as { userId: string } | null,
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async (fn: string, args: unknown) => {
      h.rpcCalls.push({ fn, args })
      if (h.rpcThrows) throw new Error('fetch failed')
      return h.rpc
    },
    from: (table: string) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'eq', 'not', 'is', 'order']) q[m] = () => q
      q.gte = (...args: unknown[]) => { h.gte.push(args); return q }
      if (table === 'document_types') {
        q.then = (resolve: (v: unknown) => void) => resolve({ data: [{ id: 't-nbi', key: 'nbi_clearance' }], error: null })
      } else {
        q.range = async () => ({ data: [], count: 0, error: null })
      }
      return q
    },
  }),
}))
vi.mock('@/lib/rate-limit/wrap', () => ({
  gate: async () => ({ allowed: true }),
  rateLimitError: () => ({ message: 'rate' }),
}))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => h.access, canViewSection: () => !!h.access }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-05' }))

import { loadRenewedPage, loadRenewedSourceCounts } from '../queries'
import { loadRenewedPageAction } from '../renewed-actions'

beforeEach(() => {
  h.gte.length = 0; h.rpcCalls.length = 0
  h.rpc = { data: [{ total: 12, by_hand: 5, by_import: 4, by_renewal: 3 }], error: null }
  h.rpcThrows = false
  h.access = { userId: 'u-1' }
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('loadRenewedSourceCounts', () => {
  it('maps the one RPC row to total / hand / import / renewal', async () => {
    expect(await loadRenewedSourceCounts(14)).toEqual({ total: 12, hand: 5, import: 4, renewal: 3 })
    expect(h.rpcCalls).toHaveLength(1)
    expect(h.rpcCalls[0].fn).toBe('doc201_renewed_source_counts')
  })

  it('passes the SAME window start the list filters on (Manila midnight of today - windowDays)', async () => {
    await loadRenewedPage({ windowDays: 14, page: 1 })
    await loadRenewedSourceCounts(14)
    const listSince = h.gte.find((a) => a[0] === 'created_at')?.[1]
    expect(listSince).toBe('2026-10-21T16:00:00.000Z') // 2026-10-22 00:00 +08
    expect(h.rpcCalls[0].args).toEqual({ p_since: listSince })
  })

  it('coerces numeric strings (bigint over the wire)', async () => {
    h.rpc = { data: [{ total: '7', by_hand: '1', by_import: '2', by_renewal: '4' }], error: null }
    expect(await loadRenewedSourceCounts(7)).toEqual({ total: 7, hand: 1, import: 2, renewal: 4 })
  })

  it.each([
    ['an RPC error', { data: null, error: { message: 'boom' } }],
    ['no rows', { data: [], error: null }],
    ['a malformed row', { data: [{ total: null, by_hand: 'x' }], error: null }],
  ])('returns null on %s (the page keeps today\'s chips)', async (_n, res) => {
    h.rpc = res
    expect(await loadRenewedSourceCounts(14)).toBeNull()
  })

  it('returns null, never throws, when the call itself rejects', async () => {
    h.rpcThrows = true
    await expect(loadRenewedSourceCounts(30)).resolves.toBeNull()
  })
})

describe('loadRenewedPageAction carries the counts for the chosen window', () => {
  it('returns rows, total and counts together', async () => {
    const res = await loadRenewedPageAction(30, 1, 'hand')
    expect(res).toMatchObject({ ok: true, total: 0, counts: { total: 12, hand: 5, import: 4, renewal: 3 } })
    expect((h.rpcCalls[0].args as { p_since: string }).p_since).toBe('2026-10-05T16:00:00.000Z') // 30 days back
  })

  it('a failed counts read still returns the page, with counts null', async () => {
    h.rpc = { data: null, error: { message: 'boom' } }
    const res = await loadRenewedPageAction(14, 1)
    expect(res).toMatchObject({ ok: true, counts: null })
  })

  it('withCounts=false skips the counts RPC and omits `counts` from the result', async () => {
    const res = await loadRenewedPageAction(30, 2, 'import', undefined, undefined, false)
    expect(res).toMatchObject({ ok: true, total: 0 })
    expect(res).not.toHaveProperty('counts')
    expect(h.rpcCalls).toHaveLength(0)
  })

  it('reads the counts by default and for anything but an explicit false (strict coercion)', async () => {
    for (const arg of [undefined, true, null as unknown as boolean, 0 as unknown as boolean, 'false' as unknown as boolean]) {
      h.rpcCalls.length = 0
      const res = await loadRenewedPageAction(14, 1, null, undefined, undefined, arg)
      expect(res).toMatchObject({ ok: true, counts: { total: 12, hand: 5, import: 4, renewal: 3 } })
      expect(h.rpcCalls).toHaveLength(1)
    }
  })

  it('keeps the Deployment access gate: no access, no reads', async () => {
    h.access = null
    const res = await loadRenewedPageAction(14, 1)
    expect(res).toEqual({ error: 'You do not have access to Deployment records.' })
    expect(h.rpcCalls).toHaveLength(0)
  })
})

// The RPC restates two of the list's filters in SQL (it cannot import TS constants). Pin them to the TS source of truth so a
// change to either side fails here instead of silently desynchronising the breakdown from the list.
describe('migration 20261108140300 stays in step with the list filters', () => {
  const sql = readFileSync(join(process.cwd(), 'supabase/migrations/20261108140300_doc201_renewed_source_counts.sql'), 'utf8')
  const body = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION'))
  const squash = (s: string) => s.replace(/\s+/g, ' ')

  it('excludes exactly EMPLOYEE_INACTIVE_STATUSES', () => {
    const m = /emp\.status NOT IN \(([^)]*)\)/.exec(body)
    expect(m, 'status filter not found').not.toBeNull()
    const listed = m![1].split(',').map((s) => s.trim().replace(/^'|'$/g, ''))
    expect([...listed].sort()).toEqual([...EMPLOYEE_INACTIVE_STATUSES].sort())
  })

  it('reads the same event kinds as the list and uses the shared renewal predicate', () => {
    const kinds = /e\.kind IN \(([^)]*)\)/.exec(body)
    expect(kinds![1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).sort()).toEqual([...DOC201_RENEWAL_READ_KINDS].sort())
    expect(squash(body)).toContain('AND public.doc201_is_renewal(e)')
    expect(body).not.toMatch(/old_expiry|AT TIME ZONE/) // the predicate is called, not restated
  })

  it('maps sources like renewalSourceOf: manual_edit = hand; renewed + submission = renewal; renewed without = import', () => {
    const b = squash(body)
    expect(b).toContain("FILTER (WHERE e.kind = 'manual_edit')")
    expect(b).toContain("FILTER (WHERE e.kind = 'renewed' AND e.submission_id IS NULL)")
    expect(b).toContain("FILTER (WHERE e.kind = 'renewed' AND e.submission_id IS NOT NULL)")
  })

  it('is an invoker with an empty search_path, closed to anon, open to authenticated and service_role', () => {
    expect(sql).toContain('SECURITY INVOKER')
    expect(sql).not.toMatch(/SECURITY DEFINER/)
    expect(sql).toContain("SET search_path = ''")
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.doc201_renewed_source_counts(timestamptz) FROM PUBLIC, anon;')
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION public.doc201_renewed_source_counts(timestamptz) TO authenticated, service_role;')
  })
})
