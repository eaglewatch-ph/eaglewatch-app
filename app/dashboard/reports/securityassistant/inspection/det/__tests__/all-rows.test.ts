import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement } from 'react'

// The "Other Detachments" inspection list shows ALL its rows — it must not hide
// rows whose detachment is no longer `operational` (terminated / single_post).
// The only rows it leaves out are Planet Sports sites: those live on the
// Planet Sports detachment list.

const PS = 'client-ps'
const OTHER = 'client-other'

let tableData: Record<string, unknown> = {}
const calls: { table: string; method: string; args: unknown[] }[] = []

// The SA pages now call requireSectionViewPage; this file is about the page wiring, not the gate.
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => ({ isAdmin: false, roles: [] })) }))
vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => ({ id: 'u-viewer' })),
}))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
}))

function client() {
  return {
    from: (table: string) => {
      const chain: any = new Proxy({}, {
        get: (_, prop) => {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown) => res({ data: tableData[table] ?? null, error: null })
          }
          return (...args: unknown[]) => { calls.push({ table, method: String(prop), args }); return chain }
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
}))
vi.mock('@/components/nav/SoundoffInspectionHeader', () => ({ default: () => null }))
vi.mock('@/components/forms/DraftResumePill', () => ({ default: () => null }))
vi.mock('@/components/reports/inspection/DetInspectionDashboard', () => ({ default: () => null }))
vi.mock('@/app/dashboard/admin/reports-trash/actions', () => ({ softDeleteInspectionsDet: vi.fn() }))

import SAInspectionDetListPage, { metadata } from '../page'
import SoundoffInspectionHeader from '@/components/nav/SoundoffInspectionHeader'

type El = ReactElement<Record<string, unknown>>

function findSection(node: unknown): El | null {
  if (Array.isArray(node)) {
    for (const n of node) { const f = findSection(n); if (f) return f }
    return null
  }
  if (!node || typeof node !== 'object' || !('props' in node)) return null
  const el = node as El
  if (typeof el.type === 'function' && el.type.name === 'DashboardSection') return el
  return findSection(el.props?.children) ?? findSection(el.props?.fallback)
}

function hasElementType(node: unknown, type: unknown): boolean {
  if (Array.isArray(node)) return node.some((n) => hasElementType(n, type))
  if (!node || typeof node !== 'object' || !('props' in node)) return false
  const el = node as El
  return el.type === type || hasElementType(el.props?.children, type)
}

function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (!node || typeof node !== 'object' || !('props' in node)) return ''
  return textOf((node as El).props?.children)
}

async function renderDashboardProps() {
  const section = findSection(await SAInspectionDetListPage())
  expect(section).not.toBeNull()
  const dash = (await (section!.type as (p: unknown) => Promise<El>)(section!.props)) as El
  return dash.props as {
    records: { id: string }[]
    detachmentOptions: { id: string; name: string }[]
  }
}

const row = (id: string, detachment_id: string | null, det: { name: string; client_id: string } | null) => ({
  id, detachment_id, detachments: det, submitted_at: '2026-10-01T00:00:00Z', submitted_by: 'u-x',
})

beforeEach(() => {
  calls.length = 0
  tableData = {
    profiles: { roles: ['admin'], status: 'active' },
    clients: { id: PS },
    // Only d-op is operational; the options query returns just that.
    detachments: [{ id: 'd-op', name: 'Alpha Site', client_id: OTHER }],
    sa_inspections_det: [
      row('r-op', 'd-op', { name: 'Alpha Site', client_id: OTHER }),
      row('r-terminated', 'd-term', { name: 'Zulu Site', client_id: OTHER }),
      row('r-ps', 'd-ps', { name: 'PS Site', client_id: PS }),
      row('r-nosite', null, null),
    ],
  }
})

describe('Other Detachments inspection list — all rows', () => {
  it('keeps a row at a non-operational site', async () => {
    const { records } = await renderDashboardProps()
    expect(records.map((r) => r.id)).toContain('r-terminated')
  })

  it('offers the non-operational site in the site filter', async () => {
    const { detachmentOptions } = await renderDashboardProps()
    expect(detachmentOptions).toEqual([
      { id: 'd-op', name: 'Alpha Site' },
      { id: 'd-term', name: 'Zulu Site' },
    ])
  })

  it('leaves out rows at a Planet Sports site', async () => {
    const { records, detachmentOptions } = await renderDashboardProps()
    expect(records.map((r) => r.id)).not.toContain('r-ps')
    expect(detachmentOptions.map((d) => d.id)).not.toContain('d-ps')
  })

  it('keeps a row with no detachment', async () => {
    const { records } = await renderDashboardProps()
    expect(records.map((r) => r.id)).toContain('r-nosite')
  })

  it('shows every row when there is no Planet Sports client', async () => {
    tableData.clients = null
    const { records } = await renderDashboardProps()
    expect(records.map((r) => r.id)).toEqual(['r-op', 'r-terminated', 'r-ps', 'r-nosite'])
  })
})

describe('Other Detachments inspection list — Sound-off & Inspection tab', () => {
  it('renders the shared Sound-off & Inspection header and drops the old "Looking for McDonald\'s" notice', async () => {
    const page = await SAInspectionDetListPage()
    expect(hasElementType(page, SoundoffInspectionHeader)).toBe(true)
    expect(textOf(page)).not.toContain('Looking for McDonald')
  })

  it('titles the page like the other Sound-off & Inspection tabs', () => {
    expect(metadata.title).toBe('Sound-off & Inspection — Other Detachments')
  })

  it('reads the visit columns and orders by the generated inspected_at, then id (a dated row sorts at its visit)', async () => {
    await renderDashboardProps()
    const det = calls.filter((c) => c.table === 'sa_inspections_det')
    const select = det.find((c) => c.method === 'select')!.args[0] as string
    for (const col of ['inspected_at', 'visit_date', 'end_date', 'time_in', 'time_out']) expect(select).toContain(col)
    expect(det.filter((c) => c.method === 'order').map((c) => c.args[0])).toEqual(['inspected_at', 'id'])
  })
})
