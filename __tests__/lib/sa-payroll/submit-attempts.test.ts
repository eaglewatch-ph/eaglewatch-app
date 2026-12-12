import { describe, it, expect, vi } from 'vitest'
import { AUDIT_ACTIONS } from '@/lib/audit-log'
import {
  latestRefusalByDmc, showRefusalPill, loadSubmitAttempts, SUBMIT_ATTEMPT_COLUMNS, type AttemptEvent,
} from '@/lib/sa-payroll/submit-attempts'

const REFUSED = AUDIT_ACTIONS.sa_payroll.submit_refused
const SUBMITTED = AUDIT_ACTIONS.sa_payroll.submitted

const ev = (dmc: string, at: string, action: string, n: number | null = 2): AttemptEvent =>
  ({ created_at: at, resource_id: dmc, action, open_duty_count: action === REFUSED ? n : null })

describe('latestRefusalByDmc', () => {
  it('keeps the latest refusal per DMC', () => {
    const m = latestRefusalByDmc([ev('A', '2026-05-16T01:00:00+00:00', REFUSED, 3), ev('A', '2026-05-16T02:00:00Z', REFUSED, 1)])
    expect(m.get('A')).toEqual({ at: '2026-05-16T02:00:00Z', openDutyCount: 1 })
  })
  it('a later submit event cancels it (refused → submitted → withdrawn stays hidden)', () => {
    const m = latestRefusalByDmc([ev('A', '2026-05-16T01:00:00Z', REFUSED), ev('A', '2026-05-16T03:00:00Z', SUBMITTED)])
    expect(m.has('A')).toBe(false)
  })
  it("A's refusals do not touch B", () => {
    const m = latestRefusalByDmc([ev('A', '2026-05-16T01:00:00Z', REFUSED), ev('B', '2026-05-16T03:00:00Z', SUBMITTED)])
    expect(m.has('A')).toBe(true)
    expect(m.has('B')).toBe(false)
  })
  it('compares instants, not strings (+00:00 vs Z)', () => {
    const m = latestRefusalByDmc([ev('A', '2026-05-16T03:00:00+00:00', REFUSED), ev('A', '2026-05-16T02:59:59Z', SUBMITTED)])
    expect(m.has('A')).toBe(true)
  })
  it('an unreadable open-duty count is null, not 0', () => {
    const m = latestRefusalByDmc([ev('A', '2026-05-16T01:00:00Z', REFUSED, null)])
    expect(m.get('A')).toEqual({ at: '2026-05-16T01:00:00Z', openDutyCount: null })
  })
})

describe('showRefusalPill', () => {
  const r = { at: '2026-05-16T02:00:00Z', openDutyCount: 2 }
  it('refused then submitted (row now submitted) → hidden', () => {
    expect(showRefusalPill({ submitted_at: '2026-05-16T05:00:00Z', reviewed_at: null }, r)).toBe(false)
  })
  it('sent back after the refusal → hidden', () => {
    expect(showRefusalPill({ submitted_at: null, reviewed_at: '2026-05-17T00:00:00Z' }, r)).toBe(false)
  })
  it('refusal after a send-back → shown', () => {
    expect(showRefusalPill({ submitted_at: null, reviewed_at: '2026-05-15T00:00:00Z' }, r)).toBe(true)
  })
  it('never reviewed, draft → shown; no refusal → hidden', () => {
    expect(showRefusalPill({ submitted_at: null, reviewed_at: null }, r)).toBe(true)
    expect(showRefusalPill({ submitted_at: null, reviewed_at: null }, undefined)).toBe(false)
  })
})

/** Fake service-role client: records every table, projection and filter. */
function fakeAdmin(result: { data?: unknown[]; error?: unknown; pages?: unknown[][] }) {
  let page = 0
  const selects: string[] = []
  const filters: Array<[string, ...unknown[]]> = []
  const tables: string[] = []
  const chain: Record<string, unknown> = {}
  const rec = (name: string) => (...a: unknown[]) => { filters.push([name, ...a]); return chain }
  chain.select = (cols: string) => { selects.push(cols); return chain }
  chain.in = rec('in'); chain.eq = rec('eq'); chain.order = rec('order')
  chain.range = (...a: unknown[]) => {
    filters.push(['range', ...a])
    const data = result.pages ? (result.pages[page++] ?? []) : (result.data ?? [])
    return Promise.resolve({ data, error: result.error ?? null })
  }
  const admin = { from: (t: string) => { tables.push(t); return chain } }
  return { admin, selects, filters, tables }
}

describe('loadSubmitAttempts', () => {
  it('the REAL projection passed to .select() never carries PII or whole-metadata columns', async () => {
    const f = fakeAdmin({ data: [] })
    await loadSubmitAttempts(f.admin, ['A'])
    expect(f.tables).toEqual(['audit_log'])
    expect(f.selects).toHaveLength(1)
    const sent = f.selects[0]
    expect(sent).toBe(SUBMIT_ATTEMPT_COLUMNS)
    const cols = sent.split(',').map((c) => c.trim())
    expect(cols).toEqual(['created_at', 'resource_id', 'action', 'open_duty_count:metadata->openDutyCount'])
    for (const banned of ['actor_email', 'actor_id', 'ip', 'user_agent', 'id']) expect(cols).not.toContain(banned)
    expect(sent).not.toMatch(/metadata(?!->openDutyCount)/)
  })

  it('reads only this resource and the two submit actions, for exactly the DMCs asked', async () => {
    const f = fakeAdmin({ data: [] })
    await loadSubmitAttempts(f.admin, ['A', 'B', 'A'])
    expect(f.filters).toContainEqual(['eq', 'resource_type', 'sa_payroll_dmcs'])
    expect(f.filters).toContainEqual(['in', 'action', [REFUSED, SUBMITTED]])
    expect(f.filters).toContainEqual(['in', 'resource_id', ['A', 'B']])
  })

  it('pages with a stable order: order(id) then range(0, 999), then order(id) then range(1000, 1999); page 2 rows are used', async () => {
    const page1 = Array.from({ length: 1000 }, (_, i) => ev(`P${i}`, '2026-05-16T01:00:00Z', SUBMITTED))
    const page2 = [ev('LATE', '2026-05-16T02:00:00Z', REFUSED, 7)]
    const f = fakeAdmin({ pages: [page1, page2] })
    const r = await loadSubmitAttempts(f.admin, ['A'])
    const paging = f.filters.filter(([n]) => n === 'order' || n === 'range')
    expect(paging).toEqual([
      ['order', 'id', { ascending: true }], ['range', 0, 999],
      ['order', 'id', { ascending: true }], ['range', 1000, 1999],
    ])
    expect(r).toEqual({ ok: true, byDmc: new Map([['LATE', { at: '2026-05-16T02:00:00Z', openDutyCount: 7 }]]) })
  })

  it('returns the latest-refusal map from the rows it reads', async () => {
    const f = fakeAdmin({ data: [ev('A', '2026-05-16T02:00:00Z', REFUSED, 4)] })
    const r = await loadSubmitAttempts(f.admin, ['A'])
    expect(r).toEqual({ ok: true, byDmc: new Map([['A', { at: '2026-05-16T02:00:00Z', openDutyCount: 4 }]]) })
  })

  it('no ids → ok and no query at all', async () => {
    const f = fakeAdmin({ data: [] })
    expect(await loadSubmitAttempts(f.admin, [])).toEqual({ ok: true, byDmc: new Map() })
    expect(f.tables).toEqual([])
  })

  it('a failed read is { ok: false } — unknown, never an empty "no refusals"', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {})
    const f = fakeAdmin({ error: { message: 'boom' } })
    expect(await loadSubmitAttempts(f.admin, ['A'])).toEqual({ ok: false })
    warn.mockRestore()
  })
})
