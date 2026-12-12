// The Guard Movements PAGE (server component) when the guard-search lookup fails: fail closed — no section is queried
// or sent, the client gets `searchFailed` (the "Search failed — try again" card) — instead of the whole queue
// throwing to app/dashboard/admin/error.tsx. A working search is unchanged.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'

const m = vi.hoisted(() => ({
  fromCalls: [] as string[],
  searchError: true,
  /** the queue view's already-on-duty count read (the one filtered on guard_status) fails */
  failOnDuty: false,
  /** every read of the queue view fails */
  failQueue: false,
  /** like PostgREST: a queue-view read whose range starts past the total is a 416 / PGRST103 (no rows, no count) */
  total: null as number | null,
  rangeStarts: [] as number[],
  Client: vi.fn(() => null),
  TabBar: vi.fn(() => null),
}))

vi.mock('next/navigation', () => ({ redirect: vi.fn() }))
vi.mock('next/headers', () => ({ headers: async () => new Headers() }))
vi.mock('@/lib/queue-views/page-defaults', () => ({ resolvePageDefaultRedirect: async () => null }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'u1' }) }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({ isSuperAdmin: false }),
  canEditSection: () => true,
  canActOnAutoFiledResignation: () => false,
}))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => new Map() }))
vi.mock('@/lib/deployment-soundoff/overlay', () => ({ getOpenArrivalOverlay: async () => null }))
vi.mock('@/lib/detachments/coverage', () => ({ getCoverageForDetachments: async () => null, coverageFiguresOf: (e: unknown) => e }))
vi.mock('../GuardMovementClient', () => ({ default: m.Client }))
vi.mock('@/components/nav/GuardMovementTabBarLive', () => ({ default: m.TabBar }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const result = (table: string, searchedCodes: boolean, onDutyFilter: boolean, offset: number) =>
      table === 'v_guard_movement_queue' && m.total !== null && offset >= m.total && offset > 0
        ? { data: null, count: null, error: { code: 'PGRST103' }, status: 416 }
        : table === 'v_guard_movement_queue' && m.total !== null
          ? { data: [], count: m.total, error: null }
          : table === 'employees' && searchedCodes && m.searchError
        ? { data: null, error: { code: '08006' }, status: 0 }
        : table === 'v_guard_movement_queue' && (m.failQueue || (m.failOnDuty && onDutyFilter))
          ? { data: null, count: null, error: { code: '08006' }, status: 0 }
          : { data: [], count: 0, error: null }
    const from = (table: string) => {
      m.fromCalls.push(table)
      let searchedCodes = false
      let onDutyFilter = false
      let offset = 0
      const o: Record<string, unknown> = new Proxy({}, {
        get: (_t, prop) => {
          if (prop === 'then') return (res: (v: unknown) => unknown) => Promise.resolve(result(table, searchedCodes, onDutyFilter, offset)).then(res)
          if (prop === 'range') return (from: number) => ((offset = from), table === 'v_guard_movement_queue' && m.rangeStarts.push(from), o)
          if (prop === 'ilike') return () => ((searchedCodes = true), o)
          if (prop === 'in') return (col: string) => ((onDutyFilter ||= col === 'guard_status'), o)
          return () => o
        },
      })
      return o
    }
    return { from, rpc: async () => ({ data: [], error: null }) }
  },
}))

import GuardMovementPage from '../page'

async function clientProps(sp: Record<string, string>) {
  const el = (await GuardMovementPage({ searchParams: Promise.resolve(sp) })) as ReactElement<{ children: ReactElement[] }>
  const kids = ([] as ReactElement[]).concat(el.props.children)
  const client = kids.find((k) => k && k.type === m.Client)
  expect(client).toBeTruthy()
  return client!.props as Record<string, unknown> & { sections: unknown[] }
}

beforeEach(() => {
  m.fromCalls.length = 0
  m.searchError = true
  m.failOnDuty = false
  m.failQueue = false
  m.total = null
  m.rangeStarts.length = 0
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('Guard Movements page — guard search lookup failure', () => {
  it('renders the page (no throw) with searchFailed, NO sections, no bulk "select all", and never queries the queue view', async () => {
    const props = await clientProps({ q: 'cruz' })
    expect(props.searchFailed).toBe(true)
    expect(props.sections).toEqual([])
    expect(props.selectAllMatching).toBeUndefined()
    // the count tiles read nothing either: unavailable (a dash), never a 0 beside the "Search failed" card
    expect((props.tiles as Array<{ key: string; value: string }>).map((t) => t.value)).toEqual(['—', '—', '—', '—'])
    // fail closed: not one unfiltered (or name-only) section read
    expect(m.fromCalls).not.toContain('v_guard_movement_queue')
    // the tab bar is still rendered
    const el = (await GuardMovementPage({ searchParams: Promise.resolve({ q: 'cruz' }) })) as ReactElement<{ children: ReactElement[] }>
    expect(([] as ReactElement[]).concat(el.props.children).some((k) => k && k.type === m.TabBar)).toBe(true)
  })

  it('a working search is unchanged: sections are sent, the queue view is read, searchFailed is false', async () => {
    m.searchError = false
    const props = await clientProps({ q: 'cruz' })
    expect(props.searchFailed).toBe(false)
    expect(props.sections).toHaveLength(12)
    expect(props.selectAllMatching).toBeTruthy()
    // 12 sections + back_to_duty (parent-leave resolution) + the already-on-duty count + 3 oldest-waiting reads
    expect(m.fromCalls.filter((t) => t === 'v_guard_movement_queue')).toHaveLength(17)
  })

  it('no search at all never touches the lookup and never fails', async () => {
    const props = await clientProps({})
    expect(props.searchFailed).toBe(false)
    expect(props.sections).toHaveLength(12)
  })
})

describe('Guard Movements page — count tiles when a read fails', () => {
  type Tile = { key: string; value: string }
  const tiles = (p: Record<string, unknown>) => p.tiles as Tile[]
  const val = (p: Record<string, unknown>, key: string) => tiles(p).find((t) => t.key === key)!.value

  // Catches: a failed already-on-duty count reading as 0, so every approved return is counted as still needing an Assignment Order.
  it('a failed already-on-duty count makes only the Approved tile unavailable', async () => {
    m.searchError = false
    m.failOnDuty = true
    const props = await clientProps({})
    expect(val(props, 'approved')).toBe('—')
    expect(val(props, 'waiting')).toBe('0')
    expect(val(props, 'flagged')).toBe('0')
  })

  // Catches: a failed queue read showing "0 waiting" / "Nothing else is waiting" as if the queue were empty.
  it('failed queue reads mark every section as not loaded and every tile as unavailable', async () => {
    m.searchError = false
    m.failQueue = true
    const props = await clientProps({})
    const sections = props.sections as Array<{ loadFailed?: boolean }>
    expect(sections).toHaveLength(12)
    expect(sections.every((s) => s.loadFailed === true)).toBe(true)
    expect(tiles(props).map((t) => t.value)).toEqual(['—', '—', '—', '—'])
  })

  // Catches: a stale ?pending_page=3 (a date filter or a bulk approve left fewer rows than the offset) answering PGRST103 and
  // showing "Couldn't load this section" with dashed tiles on every reload, instead of page 1.
  it('an out-of-range section page re-reads page 1 and is not marked failed', async () => {
    m.searchError = false
    m.total = 3
    const props = await clientProps({ pending_page: '3' })
    const pending = (props.sections as Array<{ taxonomy: { id: string }; loadFailed?: boolean; totalRows: number; page: number }>).find((s) => s.taxonomy.id === 'pending')!
    expect(pending.loadFailed).toBeFalsy()
    expect(pending.page).toBe(1)
    expect(pending.totalRows).toBe(3)
    expect(m.rangeStarts).toContain(20)
    expect(['waiting', 'approved', 'flagged'].map((k) => val(props, k))).not.toContain('—')
  })

  it('healthy reads mark no section as failed', async () => {
    m.searchError = false
    const props = await clientProps({})
    expect((props.sections as Array<{ loadFailed?: boolean }>).some((s) => s.loadFailed)).toBe(false)
  })
})

describe('Guard Movements page — Done sections a link points at start open', () => {
  type Sec = { taxonomy: { id: string; defaultCollapsed?: boolean } }
  const collapsed = async (sp: Record<string, string>) => {
    m.searchError = false
    const props = await clientProps(sp)
    return Object.fromEntries((props.sections as Sec[]).map((s) => [s.taxonomy.id, !!s.taxonomy.defaultCollapsed]))
  }

  it('no range in the URL: the Done lists stay folded', async () => {
    const c = await collapsed({})
    expect(c).toMatchObject({ acknowledged: true, deployed: true, borrowed: true, cancelled: true, withdrawn: true })
  })

  // Catches: a Deployment Stats day link (?from=&to=) landing on a folded Acknowledged header above an all-clear.
  it('an explicit Acknowledged range opens Acknowledged only', async () => {
    const c = await collapsed({ from: '2026-10-09', to: '2026-10-09' })
    expect(c).toMatchObject({ acknowledged: false, deployed: true, borrowed: true })
  })

  it('an explicit Deployed range opens Deployed only', async () => {
    const c = await collapsed({ deployed_from: '2026-10-09' })
    expect(c).toMatchObject({ acknowledged: true, deployed: false, borrowed: true })
  })

  // Catches: the roster-import-returns link landing on folded lists (it only matches import-filed Assignment Order / borrowed rows).
  it('the roster-import-returns filter opens the lists its rows land in', async () => {
    const c = await collapsed({ source: 'roster-import-returns', created_from: '2026-10-09T00:00:00.000Z', created_to: '2026-10-09T23:59:59.000Z' })
    expect(c).toMatchObject({ acknowledged: false, deployed: false, borrowed: false, cancelled: true, withdrawn: true })
  })
})
