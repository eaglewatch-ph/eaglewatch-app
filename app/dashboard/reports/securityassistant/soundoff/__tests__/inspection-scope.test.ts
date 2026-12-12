import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement } from 'react'

// The inspection tabs open to the whole admin tier (isAdminRole: admin,
// super_admin, department_manager). "Which rows" (the submitted_by filter) and
// the "All submissions." label must follow that same tier — the Sound-off tab
// already does — and a supervisor keeps the elevated read scope on purpose
// (spec §4), even though canOpenSoundoffInspection redirects them away first.

let viewerRoles: string[] = ['sa']
// Every builder call made against each table: [method, ...args].
let calls: Record<string, unknown[][]> = {}
// Optional scripted rows per table: a query ending in .range(from, to) resolves to that slice (so paging can be exercised), and
// `failRangeFrom` makes every page starting at or after it fail with an error carrying text that must never reach the screen.
let tableRows: Record<string, unknown[]> = {}
let failRangeFrom: number | null = null
// Makes the unpaged `clients` lookup (the page's client id read) fail with the same kind of text.
let failClientsRead = false

// The section gate has its own tests (require-section-view-page, sa-pages-section-gate);
// this file is about the page's own role / scope behaviour.
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => ({ isAdmin: false, roles: [] })) }))
vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => ({ id: 'u-viewer' })),
  getMyProfile: vi.fn(async () => ({ id: 'u-viewer', roles: viewerRoles })),
  requireSaOrAdmin: vi.fn(),
}))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
}))

function client() {
  return {
    from: (table: string) => {
      let single = false
      let range: [number, number] | null = null
      const log = (calls[table] ??= [])
      const chain: any = new Proxy({}, {
        get: (_, prop) => {
          if (prop === 'then') {
            if (failClientsRead && table === 'clients') {
              return (res: (v: unknown) => unknown) => res({ data: null, error: { message: 'boom-secret-text', code: 'XX000' }, status: 500 })
            }
            if (tableRows[table] && range) {
              const [from, to] = range
              if (failRangeFrom !== null && from >= failRangeFrom) {
                return (res: (v: unknown) => unknown) => res({ data: null, error: { message: 'boom-secret-text', code: 'XX000' }, status: 500 })
              }
              return (res: (v: unknown) => unknown) => res({ data: tableRows[table].slice(from, to + 1), error: null, status: 200 })
            }
            const result = table === 'profiles' && single
              ? { data: { status: 'active', roles: viewerRoles }, error: null }
              : { data: null, error: null, count: 0 }
            return (res: (v: unknown) => unknown) => res(result)
          }
          return (...args: unknown[]) => {
            if (prop === 'single' || prop === 'maybeSingle') single = true
            if (prop === 'range') range = [args[0] as number, args[1] as number]
            log.push([String(prop), ...args])
            return chain
          }
        },
      })
      return chain
    },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => client()) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => client()) }))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-10-05T00:00:00Z'),
  getRequestTodayPHT: () => '2026-10-05',
}))
vi.mock('@/components/nav/SoundoffInspectionHeader', () => ({ default: () => null }))
vi.mock('@/components/forms/DraftResumePill', () => ({ default: () => null }))
vi.mock('@/components/reports/InspectionDashboard', () => ({ default: () => null }))

import InspectionLoadFailed from '@/components/reports/InspectionLoadFailed'
import McdoTab from '../inspection/mcdonalds/page'
import PsTab from '../inspection/planet-sports/page'
import PsDetList from '../inspection/planet-sports/detachments/page'

const TABLES = {
  mcdo: 'sa_inspections_sp',
  ps: 'sa_inspections_planet_sports_sp',
  psDet: 'sa_inspections_planet_sports_det',
} as const

type El = ReactElement<Record<string, unknown>>

/** Depth-first walk of a returned element tree (does not execute components). */
function walk(node: unknown, visit: (el: El) => void) {
  if (Array.isArray(node)) { node.forEach((n) => walk(n, visit)); return }
  if (!node || typeof node !== 'object' || !('props' in node)) return
  const el = node as El
  visit(el)
  walk(el.props?.children, visit)
}

/** Every text node in the tree. */
function texts(tree: unknown): string[] {
  const out: string[] = []
  const rec = (n: unknown) => {
    if (typeof n === 'string') out.push(n)
    else if (Array.isArray(n)) n.forEach(rec)
    else if (n && typeof n === 'object' && 'props' in n) rec((n as El).props?.children)
  }
  rec(tree)
  return out
}

/** Run the page's async DashboardSection(s) so their Supabase queries execute. */
async function runDashboardSections(tree: unknown) {
  const sections: El[] = []
  walk(tree, (el) => {
    if (typeof el.type === 'function' && el.props && 'isElevated' in el.props && 'filters' in el.props) sections.push(el)
    else if (typeof el.type === 'function' && el.type.name === 'DashboardSection') sections.push(el)
  })
  expect(sections.length).toBeGreaterThan(0)
  for (const s of sections) await (s.type as (p: unknown) => Promise<unknown>)(s.props)
}

const ownRowFilter = (table: string) =>
  (calls[table] ?? []).some(([m, col, val]) => m === 'eq' && col === 'submitted_by' && val === 'u-viewer')

beforeEach(() => {
  viewerRoles = ['sa']
  calls = {}
  tableRows = {}
  failRangeFrom = null
  failClientsRead = false
})

const PAGES = [
  ['McDonald\'s', () => McdoTab({ searchParams: Promise.resolve({}) }), TABLES.mcdo],
  ['Planet Sports', () => PsTab({ searchParams: Promise.resolve({}) }), TABLES.ps],
  ['PS detachments', () => PsDetList(), TABLES.psDet],
] as const

describe.each(PAGES)('%s tab — read scope follows the admin tier', (_name, render, table) => {
  it('an SA sees only their own submissions', async () => {
    viewerRoles = ['sa']
    const tree = await render()
    expect(texts(tree)).toContain('Your submissions.')
    await runDashboardSections(tree)
    expect(ownRowFilter(table)).toBe(true)
  })

  it.each([['department_manager'], ['super_admin'], ['admin']])(
    'a %s (no sa role) gets all submissions: no submitted_by filter and the "All submissions." label',
    async (role) => {
      viewerRoles = [role]
      const tree = await render()
      expect(texts(tree)).toContain('All submissions.')
      expect(texts(tree)).not.toContain('Your submissions.')
      await runDashboardSections(tree)
      expect((calls[table] ?? []).length).toBeGreaterThan(0)
      expect(ownRowFilter(table)).toBe(false)
    },
  )
})

// ── the server-read date range and the complete row set ──────────────────────────────────────────────────────────────────────

/** Run the page's DashboardSection and return the element it renders. */
async function sectionElement(tree: unknown): Promise<El> {
  const found: El[] = []
  walk(tree, (el) => {
    if (typeof el.type === 'function' && el.type.name === 'DashboardSection') found.push(el)
  })
  expect(found.length).toBe(1)
  return (await (found[0].type as (p: unknown) => Promise<unknown>)(found[0].props)) as El
}

const FROM = '2026-10-01T01:00:00.123456Z'
const TO = '2026-10-02T09:00:00.654321+08:00'
const RANGE_PAGES = [
  ["McDonald's", (sp: Record<string, string>) => McdoTab({ searchParams: Promise.resolve(sp) }), TABLES.mcdo],
  ['Planet Sports', (sp: Record<string, string>) => PsTab({ searchParams: Promise.resolve(sp) }), TABLES.ps],
] as const

describe.each(RANGE_PAGES)('%s tab — rows are read for the URL range, with the same scope as before', (_name, render, table) => {
  it('keeps submitted_by, sa_id, store_id, the exact duty window and deleted_at null; adds [start, day-after-end) on inspected_at', async () => {
    const tree = await render({ sa_id: 'sa-1', store_id: 'st-1', from: FROM, to: TO, start: '2026-07-01', end: '2026-07-31' })
    await sectionElement(tree)
    const c = calls[table] ?? []
    const has = (...a: unknown[]) => c.some((x) => x.length === a.length && x.every((v, i) => v === a[i]))
    expect(has('eq', 'submitted_by', 'u-viewer')).toBe(true)
    expect(has('eq', 'sa_id', 'sa-1')).toBe(true)
    expect(has('eq', 'store_id', 'st-1')).toBe(true)
    expect(has('is', 'deleted_at', null)).toBe(true)
    // the duty window: exact instants, [from, to), unchanged (microseconds kept)
    expect(has('gte', 'inspected_at', FROM)).toBe(true)
    expect(has('lt', 'inspected_at', TO)).toBe(true)
    expect(has('lte', 'inspected_at', TO)).toBe(false)
    // the calendar range: PHT midnight of start (inclusive) .. PHT midnight of the day after end (exclusive)
    expect(has('gte', 'inspected_at', '2026-06-30T16:00:00.000Z')).toBe(true)
    expect(has('lt', 'inspected_at', '2026-07-31T16:00:00.000Z')).toBe(true)
    // it is a paged read (fetchAllRows), not the old newest-500 cap
    expect(c.some(([m]) => m === 'limit')).toBe(false)
    expect(c.some(([m, a, b]) => m === 'range' && a === 0 && b === 999)).toBe(true)
  })

  // Failure it catches: an old bookmarked ?start= (or the retired "All" chip) sending no lower bound, so the page reads every inspection ever filed.
  it('with no start/end the default range (14 days through today) is applied; an empty end is open, an empty start is floored at 12 months', async () => {
    await sectionElement(await render({}))
    let c = calls[table] ?? []
    expect(c.some(([m, col, v]) => m === 'gte' && col === 'inspected_at' && v === '2026-09-20T16:00:00.000Z')).toBe(true) // 2026-09-21 00:00 PHT
    expect(c.some(([m, col, v]) => m === 'lt' && col === 'inspected_at' && v === '2026-10-05T16:00:00.000Z')).toBe(true)  // 2026-10-06 00:00 PHT
    calls = {}
    await sectionElement(await render({ start: '', end: '' }))
    c = calls[table] ?? []
    expect(c.some(([m, col, v]) => m === 'gte' && col === 'inspected_at' && v === '2025-10-04T16:00:00.000Z')).toBe(true) // 2025-10-05 00:00 PHT: today minus 12 months
    expect(c.some(([m, col]) => m === 'lt' && col === 'inspected_at')).toBe(false) // the open end stays open
  })

  it('orders by visit time, filing time, then the unique id on every page', async () => {
    tableRows[table] = Array.from({ length: 1500 }, (_, i) => ({ id: `r${i}` }))
    await sectionElement(await render({}))
    const c = (calls[table] ?? []).filter(([m]) => m === 'order').map(([, col, o]) => [col, (o as { ascending: boolean }).ascending])
    expect(c).toEqual([
      ['inspected_at', false], ['submitted_at', false], ['id', true],
      ['inspected_at', false], ['submitted_at', false], ['id', true],
    ])
  })

  it('pages past 1,000 rows and hands the dashboard every row (not the newest 500, not the first 1,000)', async () => {
    tableRows[table] = Array.from({ length: 2345 }, (_, i) => ({ id: `r${i}`, sa_id: null }))
    const el = await sectionElement(await render({}))
    expect((el.props.allRecords as unknown[]).length).toBe(2345)
    expect((calls[table] ?? []).filter(([m]) => m === 'range').map(([, a, b]) => [a, b])).toEqual([[0, 999], [1000, 1999], [2000, 2999]])
  })

  it('a failed second page shows the fixed retry message, never zeros and never the exception text', async () => {
    tableRows[table] = Array.from({ length: 1500 }, (_, i) => ({ id: `r${i}` }))
    failRangeFrom = 1000
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const el = await sectionElement(await render({}))
    err.mockRestore()
    expect(el.type).toBe(InspectionLoadFailed)
    expect(JSON.stringify(el.props)).not.toContain('boom-secret-text')
  })
})

describe.each(RANGE_PAGES)('%s tab — a failed client-id read', (name, render) => {
  it('shows the fixed retry message and logs an Error object (FetchAllRowsError), never the raw PostgREST object', async () => {
    failClientsRead = true
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const el = await sectionElement(await render({}))
    const logged = err.mock.calls.map((c) => (c[2] as { error?: unknown } | undefined)?.error ?? (c[1] as { error?: unknown } | undefined)?.error)
    err.mockRestore()
    expect(el.type).toBe(InspectionLoadFailed)
    expect(JSON.stringify(el.props)).not.toContain('boom-secret-text')
    expect(logged.length).toBe(1)
    expect(logged[0]).toBeInstanceOf(Error)
    expect((logged[0] as Error).name).toBe('FetchAllRowsError')
  })
})
