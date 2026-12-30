import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IN_CHUNK_SIZE } from '@/lib/supabase/chunked-in'

// Issue #96. With a cohort facet on (here "Rehired after AWOL"), the page reads the flagged employees in chunks of IN_CHUNK_SIZE ids. When one chunk
// answers and another fails, a short list must never show as the answer: every section is marked failed and the "Select all N matching" count is
// withheld (null). A permissive chunk reader (swallowing the error) or a dropped facetFailed flag would show the answered chunk's rows as the list.
type Res = { data: unknown[] | null; error: unknown }
const db = vi.hoisted(() => ({ chunks: [] as unknown[], used: 0, savedDefault: null as string | null }))

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (t: string) => makeQuery(t) }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: () => Promise.resolve({ data: [], error: null }) }) }))
function makeQuery(table: string) {
  let chunk: unknown = undefined
  const q: Record<string, unknown> = {}
  // Every builder method chains; only the facet's `.in('id', chunk)` picks which scripted answer this query gets.
  const chain = new Proxy(q, {
    get: (_t, prop) => {
      if (prop === 'then') {
        return (res: (v: unknown) => unknown) => Promise.resolve(chunk !== undefined ? chunk : { data: [], count: 0, error: null }).then(res)
      }
      if (prop === 'in') return (col: string) => { if (col === 'id' && table === 'v_employees_with_effective_detachment') chunk = db.chunks[db.used++]; return chain }
      return () => chain
    },
  })
  return chain
}
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`REDIRECT ${to}`) } }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('@/lib/queue-views/page-defaults', () => ({ resolvePageDefaultRedirect: async () => db.savedDefault }))
vi.mock('@/lib/deployment-soundoff/overlay', () => ({ getOpenArrivalOverlay: async () => new Map() }))
// Enough flagged ids to span two chunks.
vi.mock('@/lib/awol/rehire-flag', () => ({
  listFlaggedEmployeeIds: async () => new Set(Array.from({ length: IN_CHUNK_SIZE + 5 }, (_, i) => `e${i}`)),
  isRehireContext: () => true,
}))
vi.mock('@/lib/medical/expiry-flag', () => ({ listExpiredMedicalIds: async () => new Set<string>() }))
vi.mock('../EmployeesNewItemsBanner', () => ({ EmployeesNewItemsBanner: () => null }))
vi.mock('../EmployeesHeadingActions', () => ({ EmployeeAddButton: () => null, EmployeeExportButton: () => null, EmployeeDashboardLink: () => null, EmployeeNoLoginLink: () => null }))
vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: ({ what }: { what: string }) => <div role="alert">Couldn&apos;t load {what}</div> }))
// The client wrapper is heavy; print what the page hands it.
vi.mock('../EmployeesListClient', () => ({
  default: (p: { sections: Array<{ sectionId: string; totalRows: number; loadFailed?: boolean }>; bulkEligibleMatching: number | null }) => (
    <div>
      {p.sections.map((s) => <p key={s.sectionId}>{`section ${s.sectionId}: ${s.loadFailed ? 'FAILED' : s.totalRows}`}</p>)}
      <p>{`bulk eligible: ${p.bulkEligibleMatching === null ? 'NULL' : p.bulkEligibleMatching}`}</p>
    </div>
  ),
}))

import Page from '../page'

const render = async (sp: Record<string, string>) => renderToStaticMarkup(await Page({ searchParams: Promise.resolve(sp) }))
const rows = (n: number): Res => ({
  data: Array.from({ length: n }, (_, i) => ({ id: `e${i}`, full_name: `Guard ${i}`, status: 'active', employee_type: 'guard' })),
  error: null,
})

describe('employees list page: a cohort facet read over several chunks', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    db.used = 0
    db.savedDefault = null
  })

  it('one chunk answers and one fails: every section is failed and the select-all count is withheld', async () => {
    db.chunks = [rows(IN_CHUNK_SIZE), { data: null, error: { code: '08006', message: 'network down' } }]
    const html = await render({ rehiredAwol: '1' })
    expect(db.used).toBe(2) // both chunks were really asked
    expect(html).toContain('section all: FAILED')
    expect(html).toContain('bulk eligible: NULL')
    expect(html).not.toContain('section all: 50')
  })

  it('every chunk answers: the sections carry the rows and the count', async () => {
    db.chunks = [rows(IN_CHUNK_SIZE), rows(5)]
    const html = await render({ rehiredAwol: '1' })
    expect(html).toContain('section all: 55')
    expect(html).toContain('bulk eligible: 55')
  })

  // The list has no saved-view control any more, so a saved default could never be unset: clearing the last filter must show the bare list.
  it('a saved default view never redirects a filter-free URL (Clear filters would bounce straight back to it)', async () => {
    db.savedDefault = 'status=active'
    db.chunks = []
    await expect(render({})).resolves.toContain('section all:')
  })
})
