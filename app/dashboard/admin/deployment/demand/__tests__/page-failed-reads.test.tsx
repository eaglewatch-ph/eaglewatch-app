import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

// The Demand Chart page reads the day's snapshot, the live detachments and the supervisor links. A failed read must say so
// (with Retry), never pass for "nothing yet", an empty grid or a quietly regrouped one.

type Result = { data: unknown; error: { message: string } | null; status: number }
const ok = (data: unknown): Result => ({ data, error: null, status: 200 })
const bad: Result = { data: null, error: { message: 'boom' }, status: 500 }

const h = vi.hoisted(() => ({
  results: {} as Record<string, unknown>,
  tables: [] as string[],
  ranged: [] as string[],
  snapshotDates: [] as string[],
}))

// Every builder method returns the chain; `.range()` (fetchAllRows), `.single()` (profile) and a bare await (SA names) each settle with the table's result.
function chain(table: string) {
  const c: Record<string, unknown> = {}
  // PostgREST rejects a snapshot_date that is not a date (an empty or hand-edited ?date=), whatever the table's canned result.
  let badDate = false
  const settle = () => Promise.resolve(badDate ? bad : h.results[table])
  for (const m of ['select', 'or', 'neq', 'in', 'order']) c[m] = () => c
  c.eq = (col: string, val: string) => {
    if (col === 'snapshot_date') {
      h.snapshotDates.push(val)
      // A real calendar day, like Postgres' date type: 2026-02-30 is rejected too, and so is year 0000 (Postgres has no year 0).
      const d = new Date(`${val}T12:00:00Z`)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(val) || val.startsWith('0000-') || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== val) badDate = true
    }
    return c
  }
  c.range = () => { h.ranged.push(table); return settle() }
  c.single = () => settle()
  c.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => settle().then(res, rej)
  return c
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: (t: string) => { h.tables.push(t); return chain(t) } }),
}))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'u-1' }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({ isAdmin: true }), canEditSection: () => true }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-10' }))
vi.mock('next/navigation', () => ({ redirect: vi.fn(), useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('../DemandTable', () => ({ default: () => <div data-testid="grid" /> }))
vi.mock('../DatePicker', () => ({ default: () => null }))
vi.mock('../SnapshotNowButton', () => ({ default: () => <button type="button">Snapshot now</button> }))

import Page from '../page'

const SNAP = { detachment_id: 'd-1', snapshot_date: '2026-12-10', pool_detachment_id: null }
const DET = { id: 'd-1', name: 'Alpha', area: 'NCR', reliever_ratio: '4:1', end_date: null, status: 'active', city: null, client_id: null, parent_detachment_id: null, clients: null }
const LINK = { detachment_id: 'd-1', employee_id: 'e-1', position: 'Security Assistant', employees: { employee_type: 'SA' } }

async function renderPage(date?: string) {
  render(await Page({ searchParams: Promise.resolve(date === undefined ? {} : { date }) }))
}

beforeEach(() => {
  h.tables = []
  h.ranged = []
  h.snapshotDates = []
  h.results = {
    profiles: ok({ roles: ['admin'], status: 'active' }),
    demand_snapshots: ok([SNAP]),
    detachments: ok([DET]),
    detachment_supervisors: ok([LINK]),
    employees: ok([{ id: 'e-1', full_name: 'Sam SA' }]),
  }
  vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('Demand Chart page failed reads', () => {
  it('control: healthy reads show the grid and no alert', async () => {
    await renderPage()
    expect(screen.getByTestId('grid')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('snapshot read fails: Retry alert, not "No demand snapshot" (which invites a second snapshot)', async () => {
    h.results.demand_snapshots = bad
    await renderPage()
    expect(screen.getByRole('alert').textContent).toMatch(/Couldn.t load the demand numbers/)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy()
    expect(screen.queryByText(/No demand snapshot/)).toBeNull()
    expect(screen.queryByTestId('grid')).toBeNull()
  })

  it('detachment read fails: alert, not a blank grid over real snapshot rows', async () => {
    h.results.detachments = bad
    await renderPage()
    expect(screen.getByRole('alert').textContent).toMatch(/Couldn.t load the demand numbers/)
    expect(screen.queryByTestId('grid')).toBeNull()
  })

  it('supervisor-link read fails: alert, not silently ungrouped multi-store rows', async () => {
    h.results.detachment_supervisors = bad
    await renderPage()
    expect(screen.getByRole('alert').textContent).toMatch(/Couldn.t load the demand numbers/)
    expect(screen.queryByTestId('grid')).toBeNull()
  })

  it('supervisor links are paged through fetchAllRows (the 1,000-row cap)', async () => {
    await renderPage()
    expect(h.ranged).toContain('detachment_supervisors')
  })

  it('SA-name read fails: the grid stays, with one warning that names fall back to store names', async () => {
    h.results.employees = bad
    await renderPage()
    expect(screen.getByTestId('grid')).toBeTruthy()
    expect(screen.getByRole('status').textContent).toMatch(/Couldn.t load supervisor names/)
  })

  it('no snapshot yet (healthy read, zero rows): the empty state, no alert', async () => {
    h.results.demand_snapshots = ok([])
    await renderPage()
    expect(screen.getByText(/No demand snapshot for/)).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([[''], ['foo'], ['2026-12-1'], ['2026-02-30'], ['9999-99-99'], ['0000-01-01']])('a cleared or malformed ?date=%j reads today, not a load failure whose Retry can never work', async (date) => {
    await renderPage(date)
    expect(h.snapshotDates).toEqual(['2026-12-10'])
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByTestId('grid')).toBeTruthy()
  })
})
