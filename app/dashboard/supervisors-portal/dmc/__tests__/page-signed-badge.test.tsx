// Supervisor DMC page "DMC signed" badge (#2540). Since sa_dmc_print the session read of dmc_documents only
// admits a viewer through dmc_viewer_detachment_ids(). The portal's own gate (detachment_supervisors rows of the
// resolved employee) can admit a viewer that helper does not: a login linked to two primary employee rows (the
// portal takes the lowest id, the helper picks none). Such a supervisor read nothing and saw "DMC not signed"
// for a signed DMC. The badge now reads the status with the service client, for a detachment the portal's own
// access check admitted, and (non-admin) only a row of the store's CURRENT client, as the policy does.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'

type Json = Record<string, any>

const state = vi.hoisted(() => ({
  access: { detachmentIds: ['det-1'], detachments: [] as Json[], supervisors: [] as Json[], isAdmin: false, isSupervisor: true, userId: 'u-1' },
  adminDmcDoc: null as Json | null,
  adminDmcError: null as unknown,
  sessionDmcDoc: null as Json | null,
  adminReads: [] as { table: string; select: string; eqs: Record<string, unknown> }[],
  sessionDmcReads: 0,
}))

vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdminPage: async () => state.access }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => null }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-05' }))
vi.mock('@/components/reports/dmc/DtrPivotTable', () => ({ default: () => <div data-testid="pivot" /> }))
vi.mock('@/lib/dmc/guard-pool', () => ({ loadDmcGuardPool: async () => [] }))
vi.mock('@/lib/dmc/dar-context', () => ({ loadDarContext: async () => ({ error: null, ownedByDet: new Map() }) }))
vi.mock('@/lib/dmc/load-soundoff-anchor-rows', () => ({ loadSoundoffAnchorRows: async () => [] }))
vi.mock('@/lib/dmc/decorate-dar-blocks', () => ({
  decorateDarBlocks: () => ({ darConflictCount: 0 }),
  joinDarNotices: () => null,
}))
vi.mock('@/lib/dar-scope', () => ({ darAmendableDates: async () => ({ byDetachment: new Map(), error: null }) }))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: async () => [] }))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectInChunks: async () => [] }))

function chain(table: string, onDmcRead: (eqs: Json, select: string) => Json | null, dmcError: () => unknown = () => null) {
  const eqs: Json = {}
  let selected = ''
  const b: Json = {}
  for (const m of ['in', 'lte', 'gte', 'or', 'not', 'order', 'is', 'limit']) b[m] = () => b
  b.select = (s: string) => { selected = s; return b }
  b.eq = (col: string, val: unknown) => { eqs[col] = val; return b }
  b.maybeSingle = async () => {
    if (table === 'payroll_periods') return { data: { period_code: '2026-12A' }, error: null }
    if (table === 'dmc_documents') { const data = onDmcRead(eqs, selected); return { data, error: dmcError() } }
    return { data: null, error: null }
  }
  b.then = (resolve: (v: unknown) => void) =>
    resolve({ data: table === 'detachments' ? [{ id: 'det-1', name: 'Site 1', batch_id: null, client_id: 'c-1' }] : [], error: null })
  return b
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => chain(table, () => { state.sessionDmcReads += 1; return state.sessionDmcDoc }),
  }),
}))
// The own-employee lookup (the viewer's own DTR cells) is irrelevant here and would read through the mocked service-role client.
vi.mock('@/lib/dtr/own-record', () => ({ viewerOwnEmployeeIds: async () => [] }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => chain(table, (eqs, select) => {
      state.adminReads.push({ table, select, eqs })
      return state.adminDmcError ? null : state.adminDmcDoc
    }, () => state.adminDmcError),
  }),
}))

import SupervisorDmcPage from '../page'

async function render(search: Json) {
  const el: any = await SupervisorDmcPage({ searchParams: Promise.resolve(search) })
  // The page wraps DmcContent in <Suspense>; renderToStaticMarkup cannot suspend, so call it directly.
  const content = el.props?.children
  if (content && typeof content.type === 'function') return renderToStaticMarkup(await content.type(content.props))
  return renderToStaticMarkup(el)
}

beforeEach(() => {
  state.access = { detachmentIds: ['det-1'], detachments: [], supervisors: [], isAdmin: false, isSupervisor: true, userId: 'u-1' }
  state.adminDmcDoc = null
  state.adminDmcError = null
  state.sessionDmcDoc = null
  state.adminReads = []
  state.sessionDmcReads = 0
})

describe('supervisor DMC page — signed badge', () => {
  it('a supervisor the portal admits but whose session read of dmc_documents returns nothing (RLS helper resolves no store) still sees "DMC signed" for a signed DMC', async () => {
    state.sessionDmcDoc = null // RLS: dmc_viewer_detachment_ids() does not include this store
    state.adminDmcDoc = { signed_at: '2026-12-04T03:00:00Z', sign_method: 'wet', client_id: 'c-1', detachments: { client_id: 'c-1' } }
    const html = await render({ det: 'det-1' })
    expect(html).toContain('DMC signed')
    expect(html).not.toContain('DMC not signed')
    expect(html).toContain('(wet)')
    // Only the status fields (plus client_id for the current-client check), for the shown detachment, never the document itself.
    expect(state.adminReads).toEqual([
      { table: 'dmc_documents', select: 'signed_at, sign_method, client_id, detachments!detachment_id(client_id)', eqs: expect.objectContaining({ detachment_id: 'det-1', period_code: '2026-12A', period_type: 'payroll' }) },
    ])
    expect(state.sessionDmcReads).toBe(0)
  })

  it('a non-admin never sees a signed status of a PREVIOUS client of a store that moved clients', async () => {
    state.adminDmcDoc = { signed_at: '2026-12-04T03:00:00Z', sign_method: 'wet', client_id: 'c-old', detachments: { client_id: 'c-new' } }
    const html = await render({ det: 'det-1' })
    expect(html).toContain('DMC not signed')
    expect(html).not.toContain('(wet)')
  })

  // The store's current client comes back IN the status query (same statement as the policy's own check). If it cannot
  // be established the viewer must not be told "not signed" (a signed row compared with an unknown client).
  it('a non-admin whose row comes back without the store\'s current client sees "DMC status unavailable", never "not signed"', async () => {
    state.adminDmcDoc = { signed_at: '2026-12-04T03:00:00Z', sign_method: 'wet', client_id: 'c-1' }
    const html = await render({ det: 'det-1' })
    expect(html).toContain('DMC status unavailable')
    expect(html).not.toContain('DMC not signed')
  })

  it('a failed status read shows a neutral "DMC status unavailable", never "DMC not signed", and the chart still renders', async () => {
    state.adminDmcError = { message: 'boom' }
    const html = await render({ det: 'det-1' })
    expect(html).toContain('DMC status unavailable')
    expect(html).not.toContain('DMC not signed')
    expect(html).toContain('data-testid="pivot"')
  })

  it('a detachment outside access.detachmentIds is denied and triggers no service-client read', async () => {
    state.adminDmcDoc = { signed_at: '2026-12-04T03:00:00Z', sign_method: 'wet' }
    const html = await render({ det: 'det-other' })
    expect(html).toContain('Access denied')
    expect(state.adminReads).toEqual([])
  })
})
