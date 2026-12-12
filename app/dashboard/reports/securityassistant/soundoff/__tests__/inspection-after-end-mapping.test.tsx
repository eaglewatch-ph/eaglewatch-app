// The Sound-off page's per-store "visited after this duty ended" count: only DATED reports whose visit started strictly after the End of
// the duty they sit under. Placement and counts must not move: a late dated visit still sits under the duty it started in.
import { describe, it, expect, vi } from 'vitest'
import type { ReactElement } from 'react'

const SA = 'aaaaaaaa-1111-4111-8111-111111111111'
const sa = { full_name: 'Ana On-Duty', area: null }
const START = { id: 's1', sa_id: SA, type: 'start', status: 'on_duty', submitted_at: '2026-10-04T01:00:00+00:00', sa }
const END = { id: 'e1', sa_id: SA, type: 'end', status: 'off_duty', submitted_at: '2026-10-04T10:00:00.250000+00:00', sa }
const NEXT_START = { id: 's2', sa_id: SA, type: 'start', status: 'on_duty', submitted_at: '2026-10-05T01:00:00+00:00', sa }

type Insp = {
  id: string; sa_id: string; submitted_at: string; inspected_at: string | null; visit_date: string | null
  store_id: string | null; overall_score: number | null; detachment: { name: string | null } | null
}
const insp = (id: string, p: Partial<Insp>): Insp => ({
  id, sa_id: SA, submitted_at: '2026-10-06T00:00:00+00:00', inspected_at: '2026-10-04T05:00:00+00:00', visit_date: '2026-10-04',
  store_id: 'st-a', overall_score: null, detachment: { name: 'Store A' }, ...p,
})

let timeline = [START, END, NEXT_START]
let mcdo: Insp[] = []
let ps: Insp[] = []
const selects: Record<string, string> = {}

vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => ({ isAdmin: false, roles: [] })) }))
vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => ({ id: 'u-admin' })),
  getMyProfile: vi.fn(async () => ({ id: 'u-admin', roles: ['admin'] })),
  getMyActiveRoles: vi.fn(async () => ['admin']),
  requireSaOrAdminPage: vi.fn(async () => ({ userId: 'u-admin', isAdmin: true })),
}))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`) } }))

function client() {
  return {
    from: (table: string) => {
      let isStartList = false
      let isTimeline = false
      let isDayOff = false
      const chain: any = new Proxy({}, {
        get: (_, prop) => {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown) => {
              let data: unknown[] = []
              if (table === 'sa_soundoffs') {
                if (isStartList) data = [START]
                else if (isTimeline) data = timeline
                else if (isDayOff) data = []
              } else if (table === 'sa_inspections_sp') data = mcdo
              else if (table === 'sa_inspections_planet_sports_sp') data = ps
              return res({ data, error: null })
            }
          }
          return (...args: unknown[]) => {
            if (prop === 'select') selects[table] = String(args[0])
            if (prop === 'eq' && args[0] === 'type' && args[1] === 'start') isStartList = true
            if (prop === 'eq' && args[0] === 'status' && args[1] === 'day_off') isDayOff = true
            if (prop === 'in' && args[0] === 'sa_id' && table === 'sa_soundoffs') isTimeline = true
            return chain
          }
        },
      })
      return chain
    },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => client()) }))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-10-05T00:00:00Z'),
  getRequestTodayPHT: () => '2026-10-05',
}))
vi.mock('@/components/nav/SoundoffInspectionHeader', () => ({ default: () => null }))
vi.mock('@/components/forms/DraftResumePill', () => ({ default: () => null }))
vi.mock('../SoundoffDashboard', () => ({ default: function SoundoffDashboard() { return null } }))

import SoundoffPage from '../(tabs)/page'
import type { PairedRow } from '../SoundoffDashboard'

function findDashboard(node: unknown): Record<string, any> | null {
  if (!node || typeof node !== 'object') return null
  const el = node as ReactElement<any>
  if (typeof el.type === 'function' && (el.type as { name?: string }).name === 'SoundoffDashboard') return el.props
  const kids = (el.props as { children?: unknown } | undefined)?.children
  for (const k of Array.isArray(kids) ? kids : [kids]) {
    const hit = findDashboard(k)
    if (hit) return hit
  }
  return null
}

async function dutyRow(): Promise<PairedRow> {
  const props = findDashboard(await SoundoffPage({ searchParams: Promise.resolve({}) }))
  if (!props) throw new Error('SoundoffDashboard not found in page tree')
  return (props.pairedRows as PairedRow[])[0]
}
const afterEnd = (row: PairedRow) => Object.fromEntries(row.inspectionsByStore.map((b) => [`${b.name}/${b.client}`, b.visitedAfterEnd]))

describe('Sound-off page: visited-after-End count per store', () => {
  it('reads visit_date on both inspection tables', async () => {
    mcdo = []; ps = []
    await dutyRow()
    expect(selects.sa_inspections_sp).toContain('visit_date')
    expect(selects.sa_inspections_planet_sports_sp).toContain('visit_date')
  })

  it('counts a dated visit after the End, not one during the duty, at the End (microseconds), or an undated legacy report', async () => {
    mcdo = [
      insp('late', { inspected_at: '2026-10-04T12:00:00+00:00' }),                       // after the End: counted
      insp('late-2', { inspected_at: '2026-10-04T10:00:00.250001+00:00' }),               // one microsecond after: counted
      insp('at-end', { inspected_at: '2026-10-04T10:00:00.250000+00:00', store_id: 'st-b', detachment: { name: 'Store B' } }),
      insp('during', { inspected_at: '2026-10-04T05:00:00+00:00', store_id: 'st-b', detachment: { name: 'Store B' } }),
      // legacy: no visit date, placed by filing time, which is after the End
      insp('legacy', { visit_date: null, inspected_at: '2026-10-04T12:30:00+00:00', submitted_at: '2026-10-04T12:30:00+00:00', store_id: 'st-c', detachment: { name: 'Store C' } }),
    ]
    ps = [insp('ps-late', { inspected_at: '2026-10-04T11:00:00+00:00', store_id: 'st-d', detachment: { name: 'Store D' } })]
    const row = await dutyRow()
    expect(afterEnd(row)).toEqual({ 'Store A/mcdo': 2, 'Store B/mcdo': 0, 'Store C/mcdo': 0, 'Store D/planet_sports': 1 })
    // placement and counts unchanged: every one of them still sits under this duty
    expect(row.inspectionCount).toBe(6)
  })

  it('a duty with no End counts nothing', async () => {
    timeline = [START, NEXT_START]
    mcdo = [insp('late', { inspected_at: '2026-10-04T12:00:00+00:00' })]
    ps = []
    const row = await dutyRow()
    timeline = [START, END, NEXT_START]
    expect(row.end).toBeNull()
    expect(afterEnd(row)).toEqual({ 'Store A/mcdo': 0 })
    expect(row.inspectionCount).toBe(1)
  })
})
