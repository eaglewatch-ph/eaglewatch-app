import { describe, it, expect, vi, beforeEach } from 'vitest'

// PR #1371 export behaviour, on top of export-loader.test.ts (paging / fail-closed / list presets):
// `active_only=1` (the menu's default CSV) leaves terminated sites out unless a status filter names them; the
// no_commander and no_phone presets; the old `detachment` tab id; the call-list columns (phone + commander).

const mocks = vi.hoisted(() => ({ from: vi.fn(), serverFrom: vi.fn(), pins: vi.fn(), drift: new Map<string, { status: string }>() }))

vi.mock('@/lib/dashboard/actions/my-sites', () => ({ readPinnedDetachmentIds: mocks.pins }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ from: mocks.from })) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({ from: mocks.serverFrom })) }))
vi.mock('@/lib/detachments/drift', () => ({ loadDetachmentDrift: vi.fn(async () => mocks.drift) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-09' }))
vi.mock('@/lib/employees/pii-lookup', () => ({
  loadEmployeePii: vi.fn(async (ids: (string | undefined)[]) =>
    new Map(ids.filter(Boolean).map((id) => [id, { contact_number: `09${id}` }]))),
}))

import { loadAllForExport } from '../export-loader'

type Site = { id: string; name: string; status: string; contact_number: string | null }

const SITES: Site[] = [
  { id: 'a', name: 'Alpha', status: 'operational', contact_number: '0917' },
  { id: 'b', name: 'Bravo', status: 'terminated', contact_number: null },
  { id: 'c', name: 'Charlie', status: 'single_post', contact_number: '0918' },
  { id: 'd', name: 'Delta', status: 'operational', contact_number: '  ' },
]

/** A paged builder over fixed rows (filters recorded, not applied). */
function paged(data: unknown[]) {
  const b: Record<string, unknown> = {}
  for (const k of ['select', 'eq', 'not', 'order', 'in', 'or']) b[k] = vi.fn(() => b)
  b.range = vi.fn(async (from: number, to: number) => ({ data: data.slice(from, to + 1), error: null }))
  return b
}

/**
 * `detachments` applies .eq / .in / the no_phone .or() for real, so the QUERY narrows the rows. The sites (and their
 * phones) are served by the server's client fake.
 */
function fakeDb(opts: { dcs?: { detachment_id: string; employee: string }[] } = {}) {
  const calls: { detachmentsRead: number; statusIn: unknown[]; statusEq: unknown[]; not: unknown[][] } = { detachmentsRead: 0, statusIn: [], statusEq: [], not: [] }
  mocks.from.mockImplementation((table: string) => {
    if (table === 'detachment_supervisors') {
      // Both the DC-covered set (no_commander) and the CSV's commander columns read DC rows.
      return paged((opts.dcs ?? []).map((d, i) => ({
        id: `s${i}`, detachment_id: d.detachment_id,
        employees: { id: d.employee, full_name: `DC ${d.employee}`, status: 'on_duty' },
      })))
    }
    if (table === 'detachments') throw new Error('unexpected read of detachments on the login client')
    return paged([])
  })
  mocks.serverFrom.mockImplementation((table: string) => {
    if (table !== 'detachments') throw new Error(`unexpected server read of ${table}`)
    calls.detachmentsRead++
    let rows = [...SITES]
    const b: Record<string, unknown> = {}
    b.select = vi.fn(() => b)
    b.order = vi.fn(() => b)
    b.eq = vi.fn((col: string, val: unknown) => {
      if (col === 'status') calls.statusEq.push(val)
      rows = rows.filter((r) => (r as Record<string, unknown>)[col] === val)
      return b
    })
    b.in = vi.fn((col: string, vals: unknown[]) => {
      if (col === 'status') calls.statusIn.push(vals)
      rows = rows.filter((r) => vals.includes((r as Record<string, unknown>)[col]))
      return b
    })
    b.not = vi.fn((...args: unknown[]) => { calls.not.push(args); return b })
    b.or = vi.fn((expr: string) => {
      if (expr.startsWith('contact_number.is.null,')) rows = rows.filter((r) => !r.contact_number?.trim())
      return b
    })
    b.range = vi.fn(async (from: number, to: number) => ({
      data: rows.slice(from, to + 1).map((r) => ({ ...r, detachment_id: r.id.toUpperCase(), area: null, city: null, client_id: null, clients: null })),
      error: null,
    }))
    return b
  })
  return calls
}

const ids = (rows: { detachment_id: string }[]) => rows.map((r) => r.detachment_id).sort()

beforeEach(() => {
  mocks.from.mockReset()
  mocks.serverFrom.mockReset()
  mocks.pins.mockReset()
  mocks.drift.clear()
})

describe('loadAllForExport — #1371 behaviour', () => {
  it('exports every status when unfiltered (what the list shows)', async () => {
    fakeDb()
    expect(ids(await loadAllForExport({ searchParams: {} }))).toEqual(['A', 'B', 'C', 'D'])
  })

  it('active_only leaves terminated sites out of an unfiltered export', async () => {
    const calls = fakeDb()
    expect(ids(await loadAllForExport({ searchParams: { active_only: '1' } }))).toEqual(['A', 'C', 'D'])
    expect(calls.statusIn).toEqual([['operational', 'single_post']])
  })

  it('an explicit status filter wins over active_only', async () => {
    const calls = fakeDb()
    expect(ids(await loadAllForExport({ searchParams: { active_only: '1', status: 'terminated' } }))).toEqual(['B'])
    expect(calls.statusIn).toEqual([])
  })

  it('maps the old "detachment" tab id to operational', async () => {
    const calls = fakeDb()
    expect(ids(await loadAllForExport({ searchParams: { status: 'detachment' } }))).toEqual(['A', 'D'])
    expect(calls.statusEq).toEqual(['operational'])
  })

  it('honours no_commander: ACTIVE sites without a Detachment Commander (the ops DC-missing set)', async () => {
    fakeDb({ dcs: [{ detachment_id: 'a', employee: 'e1' }, { detachment_id: 'c', employee: 'e2' }] })
    const rows = await loadAllForExport({ searchParams: { preset: 'no_commander' } })
    expect(ids(rows)).toEqual(['D']) // b has no DC but is terminated
    expect(rows.every((r) => r.commander === '')).toBe(true)
  })

  it('no_commander with an explicit terminated status lists terminated sites without a DC', async () => {
    fakeDb({ dcs: [{ detachment_id: 'a', employee: 'e1' }] })
    expect(ids(await loadAllForExport({ searchParams: { preset: 'no_commander', status: 'terminated' } }))).toEqual(['B'])
  })

  it('honours no_phone (null, empty or whitespace-only)', async () => {
    fakeDb()
    expect(ids(await loadAllForExport({ searchParams: { preset: 'no_phone' } }))).toEqual(['B', 'D'])
  })

  it('passes relation=sub (sub-detachments) to the query alongside the active scope of no_commander', async () => {
    const calls = fakeDb()
    await loadAllForExport({ searchParams: { relation: 'sub', preset: 'no_commander' } })
    expect(calls.not).toContainEqual(['parent_detachment_id', 'is', null])
    expect(calls.statusIn).toEqual([['operational', 'single_post']])
  })

  it('treats data_gap as the map-only lens it is on the list (no filtering)', async () => {
    fakeDb()
    expect(ids(await loadAllForExport({ searchParams: { preset: 'data_gap' } }))).toEqual(['A', 'B', 'C', 'D'])
  })

  it('honours drifting', async () => {
    fakeDb()
    mocks.drift.set('c', { status: 'drift' })
    mocks.drift.set('a', { status: 'in_sync' })
    const rows = await loadAllForExport({ searchParams: { preset: 'drifting' } })
    expect(ids(rows)).toEqual(['C'])
    expect(rows[0].drift).toBe('Drift')
  })

  it('fills the call-list columns: site phone (trimmed) and the commander name + mobile', async () => {
    fakeDb({ dcs: [{ detachment_id: 'a', employee: 'e1' }] })
    const rows = await loadAllForExport({ searchParams: {} })
    const a = rows.find((r) => r.detachment_id === 'A')!
    expect(a.commander).toBe('DC e1')
    expect(a.commander_contact).toBe('09e1')
    expect(a.phone).toBe('0917')
    expect(rows.find((r) => r.detachment_id === 'D')!.phone).toBe('')
  })
})
