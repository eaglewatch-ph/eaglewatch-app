import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IN_CHUNK_SIZE } from '@/lib/supabase/chunked-in'

// Cohort-facet path of the Employees list page: the cohort's employees are read in chunks of IN_CHUNK_SIZE ids.
const db = vi.hoisted(() => ({
  ids: [] as string[],
  // How the chunk holding the LAST id answers: 'ok' | 'error' | 'status0'.
  lastChunk: 'ok' as 'ok' | 'error' | 'status0',
  clientProps: null as null | Record<string, unknown>,
}))

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (t: string) => makeQuery(t) }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: async () => ({ data: [], error: null }) }),
}))
function makeQuery(table: string) {
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'order', 'neq', 'eq', 'not', 'or', 'ilike', 'range']) q[m] = () => q
  q.in = (_col: string, chunk: string[]) => {
    if (table !== 'v_employees_with_effective_detachment') return Promise.resolve({ data: [], error: null, status: 200 })
    if (chunk.includes(db.ids[db.ids.length - 1])) {
      if (db.lastChunk === 'error') return Promise.resolve({ data: null, error: { message: 'canceling statement' }, status: 500 })
      if (db.lastChunk === 'status0') return Promise.resolve({ data: null, error: null, status: 0 })
    }
    return Promise.resolve({ data: chunk.map(row), error: null, status: 200 })
  }
  q.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null, count: 0 }).then(res)
  return q
}
const row = (id: string) => ({
  id, full_name: `Guard ${id}`, guard_code: `G-${id}`, previous_guard_codes: [], employee_type: 'guard', position: null,
  status: 'on_duty', is_non_confirming: false, start_date: null, end_date: null, detachment_id: null,
  effective_detachment_id: null, effective_detachment_name: null, awol_notice_sequence: null,
})

vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('@/lib/queue-views/page-defaults', () => ({ resolvePageDefaultRedirect: async () => null }))
vi.mock('@/lib/deployment-soundoff/overlay', () => ({ getOpenArrivalOverlay: async () => new Map() }))
vi.mock('@/lib/awol/rehire-flag', () => ({
  listFlaggedEmployeeIds: async () => new Set(db.ids),
  isRehireContext: () => true,
}))
vi.mock('@/lib/medical/expiry-flag', () => ({ listExpiredMedicalIds: async () => new Set(db.ids) }))
vi.mock('../EmployeesNewItemsBanner', () => ({ EmployeesNewItemsBanner: () => null }))
vi.mock('../EmployeesHeadingActions', () => ({ EmployeeAddButton: () => null, EmployeeExportButton: () => null, EmployeeDashboardLink: () => null, EmployeeNoLoginLink: () => null }))
vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: () => null }))
vi.mock('../EmployeesListClient', () => ({
  default: (props: Record<string, unknown>) => { db.clientProps = props; return null },
}))

import Page from '../page'

const render = async (params: Record<string, string>) => {
  renderToStaticMarkup(await Page({ searchParams: Promise.resolve(params) }))
  return db.clientProps as {
    sections: { loadFailed?: boolean; rows: unknown[]; totalRows: number }[]
    bulkEligibleMatching: number | null
  }
}

describe('Employees list: cohort facet spanning several employee chunks', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    // Two chunks: a full one, and a short one holding the last id.
    db.ids = Array.from({ length: IN_CHUNK_SIZE + 5 }, (_, i) => `e${i}`)
    db.lastChunk = 'ok'
    db.clientProps = null
  })

  it('allow: every chunk read fine, so the full cohort is listed and the bulk count is a number', async () => {
    const p = await render({ rehiredAwol: '1', group: 'tier', pageSize: '100' })
    expect(p.sections.some((s) => s.loadFailed)).toBe(false)
    expect(p.bulkEligibleMatching).toBe(IN_CHUNK_SIZE + 5)
  })

  it.each([
    ['an error', 'error'],
    ['an error-less status 0 reply', 'status0'],
  ] as const)('deny: one chunk failing with %s fails every section and hides the bulk count, never a half-loaded list', async (_label, mode) => {
    // Before: a permissive chunked read swallowed the failed chunk and the page showed the first chunk's guards as the whole cohort.
    db.lastChunk = mode
    for (const params of [
      { rehiredAwol: '1', group: 'tier' },
      { medicalExpired: '1' },
    ] as Record<string, string>[]) {
      const p = await render(params)
      expect(p.sections.length).toBeGreaterThan(0)
      expect(p.sections.every((s) => s.loadFailed && s.rows.length === 0 && s.totalRows === 0)).toBe(true)
      expect(p.bulkEligibleMatching).toBeNull()
    }
  })
})
