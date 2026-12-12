// findIdofNumberMatches: gates, input validation, exact (wildcard-safe) case-insensitive match, scoping, limits.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { requireAdmin, requireSectionEdit, createClient } = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  requireSectionEdit: vi.fn(),
  createClient: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit }))
vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/server', () => ({ after: (fn: () => void) => fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient }))
vi.mock('@/lib/allowance/tier-crossing-orchestrator', () => ({ snapshotStandards: vi.fn(), notifyAfterIDOFWrite: vi.fn() }))
vi.mock('@/lib/idof/accounting-notify', () => ({ notifyAccountingAfterIdofWrite: vi.fn(), idofCountsChanged: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { idof: {} } }))

import { findIdofNumberMatches } from './actions'

const DET = '11111111-1111-4111-8111-111111111111'
const OTHER = '33333333-3333-4333-8333-333333333333'
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

type Row = { id: string; detachment_id: string; idof_number: string | null; post_assignment: string; start_date: string | null }

/** Emulates PostgREST's ilike: case-insensitive LIKE where % and _ are wildcards and \ escapes. */
function likeToRegExp(pattern: string): RegExp {
  let src = ''
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]
    if (c === '\\' && i + 1 < pattern.length) { src += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); continue }
    if (c === '%') src += '.*'
    else if (c === '_') src += '.'
    else src += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${src}$`, 'is')
}

function makeDb(rows: Row[], opts: { error?: boolean } = {}) {
  const queries: { pattern: string | null; eq: Record<string, unknown>; neq: Record<string, unknown>; limit: number | null }[] = []
  function from(table: string) {
    expect(table).toBe('idof_entries')
    const state = { pattern: null as string | null, eq: {} as Record<string, unknown>, neq: {} as Record<string, unknown>, limit: null as number | null }
    const b: Record<string, unknown> = {}
    b.select = () => b
    b.ilike = (_c: string, p: string) => { state.pattern = p; return b }
    b.eq = (c: string, v: unknown) => { state.eq[c] = v; return b }
    b.neq = (c: string, v: unknown) => { state.neq[c] = v; return b }
    b.order = () => b
    b.limit = (n: number) => { state.limit = n; return b }
    b.then = (resolve: (v: unknown) => unknown) => {
      queries.push(state)
      if (opts.error) return resolve({ data: null, count: null, error: { message: 'boom', code: 'XX000' } })
      const re = state.pattern === null ? null : likeToRegExp(state.pattern)
      const hit = rows.filter((r) =>
        (re === null || (r.idof_number !== null && re.test(r.idof_number)))
        && Object.entries(state.eq).every(([k, v]) => (r as Record<string, unknown>)[k] === v)
        && Object.entries(state.neq).every(([k, v]) => (r as Record<string, unknown>)[k] !== v))
      hit.sort((a, b) => (b.start_date ?? '').localeCompare(a.start_date ?? '') || a.id.localeCompare(b.id))
      const page = hit.slice(0, state.limit ?? hit.length).map((r) => ({
        id: r.id, detachment_id: r.detachment_id, post_assignment: r.post_assignment, start_date: r.start_date,
        detachment: { name: r.detachment_id === DET ? 'Alpha Site' : 'Bravo Site' },
      }))
      return resolve({ data: page, count: hit.length, error: null })
    }
    return b
  }
  return { client: { from }, queries }
}

const row = (n: number, over: Partial<Row> = {}): Row => ({
  id: uuid(n), detachment_id: DET, idof_number: '2026-017', post_assignment: `Post ${n}`, start_date: `2026-10-${String(n).padStart(2, '0')}`, ...over,
})

beforeEach(() => {
  vi.clearAllMocks()
  requireAdmin.mockResolvedValue(undefined)
  requireSectionEdit.mockResolvedValue({ ok: true })
})

async function run(rows: Row[], num: string, exclude?: string | null, opts: { error?: boolean } = {}) {
  const db = makeDb(rows, opts)
  createClient.mockResolvedValue(db.client)
  const res = await findIdofNumberMatches(DET, num, exclude)
  return { res, db }
}

describe('findIdofNumberMatches', () => {
  it('runs both gates and returns the gate error without querying', async () => {
    requireSectionEdit.mockResolvedValue({ ok: false, error: 'No access.' })
    const { res, db } = await run([row(1)], '2026-017')
    expect(requireAdmin).toHaveBeenCalled()
    expect(requireSectionEdit).toHaveBeenCalledWith('clients')
    expect(res).toEqual({ error: 'No access.' })
    expect(db.queries).toHaveLength(0)
  })

  it('does not query when requireAdmin rejects', async () => {
    requireAdmin.mockRejectedValue(new Error('NEXT_REDIRECT'))
    const db = makeDb([row(1)])
    createClient.mockResolvedValue(db.client)
    await expect(findIdofNumberMatches(DET, '2026-017')).rejects.toThrow('NEXT_REDIRECT')
    expect(db.queries).toHaveLength(0)
  })

  it('empty or whitespace number: empty result, no query', async () => {
    for (const n of ['', '   ', '\t\n']) {
      const { res, db } = await run([row(1)], n)
      expect(res).toEqual({ foreign: [], foreignTotal: 0, local: [], localTotal: 0 })
      expect(db.queries).toHaveLength(0)
    }
  })

  it('bad uuid shapes and an over-long number: error, no query', async () => {
    const db = makeDb([row(1)])
    createClient.mockResolvedValue(db.client)
    expect(await findIdofNumberMatches('not-a-uuid', '1')).toHaveProperty('error')
    expect(await findIdofNumberMatches(DET, '1', 'nope')).toHaveProperty('error')
    expect(await findIdofNumberMatches(DET, 'x'.repeat(101))).toHaveProperty('error')
    expect(db.queries).toHaveLength(0)
    // exactly 100 is allowed
    expect(await findIdofNumberMatches(DET, 'x'.repeat(100))).not.toHaveProperty('error')
  })

  it('splits foreign from local and shapes each match (post, start date, edit href, detachment name)', async () => {
    const { res } = await run([row(1), row(2, { detachment_id: OTHER, post_assignment: 'Gate 2' })], '2026-017')
    expect(res).toEqual({
      local: [{
        id: uuid(1), detachmentId: DET, detachmentName: 'Alpha Site', post: 'Post 1', startDate: '2026-10-01',
        href: `/dashboard/admin/clients/detachments/${DET}/idofs/${uuid(1)}`,
      }],
      localTotal: 1,
      foreign: [{
        id: uuid(2), detachmentId: OTHER, detachmentName: 'Bravo Site', post: 'Gate 2', startDate: '2026-10-02',
        href: `/dashboard/admin/clients/detachments/${OTHER}/idofs/${uuid(2)}`,
      }],
      foreignTotal: 1,
    })
  })

  it('excludeId drops the row being edited from both groups', async () => {
    const { res } = await run([row(1), row(2), row(3, { detachment_id: OTHER })], '2026-017', uuid(2))
    if ('error' in res) throw new Error(res.error)
    expect(res.local.map((m) => m.id)).toEqual([uuid(1)])
    expect(res.localTotal).toBe(1)
    expect(res.foreignTotal).toBe(1)
    const { res: res2 } = await run([row(1)], '2026-017', uuid(1))
    expect(res2).toEqual({ foreign: [], foreignTotal: 0, local: [], localTotal: 0 })
  })

  it('trims the number and matches case-insensitively', async () => {
    const { res } = await run([row(1, { idof_number: 'ABC-12' })], '  abc-12  ')
    if ('error' in res) throw new Error(res.error)
    expect(res.localTotal).toBe(1)
  })

  it('is an exact match: a prefix, suffix or longer number does not match', async () => {
    const rows = [row(1, { idof_number: 'ABC-12' }), row(2, { idof_number: 'ABC-123' }), row(3, { idof_number: 'XABC-12' })]
    const { res } = await run(rows, 'abc-12')
    if ('error' in res) throw new Error(res.error)
    expect(res.local.map((m) => m.id)).toEqual([uuid(1)])
  })

  it('treats % and _ literally, not as wildcards', async () => {
    const rows = [row(1, { idof_number: 'A%B' }), row(2, { idof_number: 'AxxB' }), row(3, { idof_number: 'A_B' }), row(4, { idof_number: 'AzB' }), row(5, { idof_number: 'A\\B' })]
    const pct = await run(rows, 'A%B')
    if ('error' in pct.res) throw new Error(pct.res.error)
    expect(pct.res.local.map((m) => m.id)).toEqual([uuid(1)])
    const us = await run(rows, 'a_b')
    if ('error' in us.res) throw new Error(us.res.error)
    expect(us.res.local.map((m) => m.id)).toEqual([uuid(3)])
    const bs = await run(rows, 'A\\B')
    if ('error' in bs.res) throw new Error(bs.res.error)
    expect(bs.res.local.map((m) => m.id)).toEqual([uuid(5)])
    const only = await run(rows, '%')
    if ('error' in only.res) throw new Error(only.res.error)
    expect(only.res.localTotal).toBe(0)
  })

  it('caps each group at 3 with exact totals, ordered start_date desc then id', async () => {
    const locals = [1, 2, 3, 4, 5, 6, 7].map((n) => row(n, { start_date: `2026-10-${String(n).padStart(2, '0')}` }))
    const foreigns = [10, 11, 12, 13].map((n) => row(n, { detachment_id: OTHER, start_date: '2026-09-01' }))
    const { res, db } = await run([...locals, ...foreigns], '2026-017')
    if ('error' in res) throw new Error(res.error)
    expect(res.localTotal).toBe(7)
    expect(res.local.map((m) => m.id)).toEqual([uuid(7), uuid(6), uuid(5)])
    expect(res.foreignTotal).toBe(4)
    expect(res.foreign.map((m) => m.id)).toEqual([uuid(10), uuid(11), uuid(12)]) // equal dates fall back to id
    expect(db.queries.every((q) => q.limit === 3)).toBe(true)
  })

  it('6+ local and 1 foreign: foreignTotal 1 and local capped at 3', async () => {
    const locals = [1, 2, 3, 4, 5, 6, 7].map((n) => row(n))
    const { res } = await run([...locals, row(20, { detachment_id: OTHER })], '2026-017')
    if ('error' in res) throw new Error(res.error)
    expect(res.foreignTotal).toBe(1)
    expect(res.foreign).toHaveLength(1)
    expect(res.local).toHaveLength(3)
    expect(res.localTotal).toBe(7)
  })

  it('a query error returns { error } without leaking the DB message', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { res } = await run([row(1)], '2026-017', undefined, { error: true })
    expect(res).toEqual({ error: "Couldn't check this IDOF number." })
    expect(JSON.stringify(res)).not.toContain('boom')
    spy.mockRestore()
  })
})
