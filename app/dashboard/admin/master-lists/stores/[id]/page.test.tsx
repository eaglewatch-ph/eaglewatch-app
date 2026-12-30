import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The failure caught: a failed clients / batches read (or an INACTIVE current batch) made the store form show "— None —", and Save wrote
// client_id / batch_id = null over the store's real values.
type Res = { data: unknown; error: unknown; status?: number }
const results: Record<string, Res> = {}
const eqCalls: unknown[][] = []
const builder = (table: string) => {
  const b: Record<string, unknown> = {}
  for (const m of ['select', 'order', 'range', 'maybeSingle']) b[m] = () => b
  b.eq = (...a: unknown[]) => { eqCalls.push([table, ...a]); return b }
  b.then = (resolve: (r: Res) => unknown) => resolve(results[table])
  return b
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (t: string) => builder(t) }) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => {} }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('@/lib/option-lists/active', () => ({ isActiveAccount: async () => true }))
vi.mock('../../store-types/load-store-type-options', () => ({ loadStoreTypeOptions: async () => ({ options: [], degraded: false }) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2027-02-01' }))
vi.mock('@/lib/page-titles', () => ({ storeNameForTitle: async () => 'S' }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('../actions', () => ({ updateStore: async () => ({}) }))
// The load-failed alert's Retry needs a router.
vi.mock('next/navigation', async (importOriginal) => ({ ...(await importOriginal<object>()), useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('../StoreForm', () => ({
  default: ({ batches, idofToday }: { batches: { id: string; active?: boolean }[]; idofToday?: { covers: boolean } }) => (
    <div data-testid="form" data-batches={batches.map((b) => `${b.id}:${b.active}`).join(',')} data-idof={idofToday ? String(idofToday.covers) : 'none'} />
  ),
}))

import Page from './page'

const render = async (id = 's1') => renderToStaticMarkup(await Page({ params: Promise.resolve({ id }) }))
const UUID = '3c2b1a00-0000-4000-8000-0000000000a1'
const NOT_FOUND = { digest: 'NEXT_HTTP_ERROR_FALLBACK;404' }
const ok = (data: unknown): Res => ({ data, error: null })

beforeEach(() => {
  eqCalls.length = 0
  vi.spyOn(console, 'error').mockImplementation(() => {})
  results.stores = ok({ id: 's1', name: 'S', batch_id: 'b-old', client_id: 'c1', store_types: null })
  results.clients = ok([{ id: 'c1', name: 'Client' }])
  results.payroll_batches = ok([
    { id: 'b-1', batch_number: 1, active: true },
    { id: 'b-old', batch_number: 2, active: false },
    { id: 'b-other-old', batch_number: 3, active: false },
  ])
  results.idof_entries = ok([])
})

describe('Edit store page', () => {
  it('a failed payroll batches read shows no form, so Save cannot blank batch_id', async () => {
    results.payroll_batches = { data: null, error: { code: '57014', message: 'timeout' } }
    const html = await render()
    expect(html).not.toContain('data-testid="form"')
    expect(html).toContain('role="alert"')
  })

  it('a failed clients read shows no form, so Save cannot blank client_id', async () => {
    results.clients = { data: null, error: { code: '57014', message: 'timeout' } }
    const html = await render()
    expect(html).not.toContain('data-testid="form"')
    expect(html).toContain('role="alert"')
  })

  it('an error-free null clients reply is a failed read too: no form, so Save cannot write client_id = null', async () => {
    results.clients = { data: null, error: null }
    const html = await render()
    expect(html).not.toContain('data-testid="form"')
    expect(html).toContain('role="alert"')
  })

  it("an error-free empty batches reply for a store that has a batch shows no form, so Save cannot blank batch_id", async () => {
    results.payroll_batches = ok([])
    const html = await render()
    expect(html).not.toContain('data-testid="form"')
    expect(html).toContain('role="alert"')
  })

  it("a clients reply that lacks the store's own client shows no form, so Save cannot blank client_id", async () => {
    results.clients = ok([{ id: 'c-other', name: 'Other' }])
    const html = await render()
    expect(html).not.toContain('data-testid="form"')
    expect(html).toContain('role="alert"')
  })

  it("lists the store's own inactive batch (so Save keeps it) but not other inactive ones", async () => {
    const html = await render()
    expect(html).toContain('data-batches="b-1:true,b-old:false"')
  })

  // The IDOF rows are keyed by detachment: read by the store's own id they never matched, so every store said "No permanent IDOF".
  it("reads the IDOF rows with the store's detachment id; a store with no detachment reads none and shows no note", async () => {
    results.stores = ok({ id: 's1', name: 'S', detachment_id: 'd1', batch_id: null, client_id: null, store_types: null })
    expect(await render()).toContain('data-idof="false"')
    expect(eqCalls.filter(([t]) => t === 'idof_entries')).toEqual([['idof_entries', 'detachment_id', 'd1']])

    eqCalls.length = 0
    results.stores = ok({ id: 's1', name: 'S', detachment_id: null, batch_id: null, client_id: null, store_types: null })
    expect(await render()).toContain('data-idof="none"')
    expect(eqCalls.filter(([t]) => t === 'idof_entries')).toEqual([])
  })

  // A dropped store read left `data` null, so an outage showed "not found" and the editor thought the store was gone.
  it.each([
    ['an error', { data: null, error: { code: '57014', message: 'timeout' }, status: 500 }],
    ['no reply (status 0)', { data: null, error: null, status: 0 }],
  ])('a store read lost to %s says it did not load, not "not found", and shows no form', async (_name, lost) => {
    results.stores = lost
    const html = await render(UUID)
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('data-testid="form"')
  })

  it('no such store is still "not found", and so is an id that is not a uuid (its read errors with 22P02)', async () => {
    results.stores = { data: null, error: null, status: 200 }
    await expect(render(UUID)).rejects.toMatchObject(NOT_FOUND)
    results.stores = { data: null, error: { code: '22P02', message: 'invalid input syntax for type uuid' }, status: 400 }
    await expect(render('not-a-uuid')).rejects.toMatchObject(NOT_FOUND)
  })
})
