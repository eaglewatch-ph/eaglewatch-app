import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement } from 'react'

// #3342 R1-B1: the own End edit page asks the report question from the prescribed hours of the End's ANCHORED work date (its open Start's day),
// the date the action and the database judge it on. Fails if the page goes back to the End's own day: an overnight End that crosses a post's
// IDOF start date then shows no question and the save is refused as "reason missing" until the 30 minutes run out.

const SUBMITTED_AT = '2027-03-01T22:00:00Z' // Tuesday 2027-03-02 06:00 PHT: the End of a night shift that started on Monday 2027-03-01
const START_AT = '2027-03-01T14:00:00Z' // Monday 2027-03-01 22:00 PHT

const record = {
  id: 'so-end', submitted_by: 'u-guard', filed_on_behalf: false, guard_id: 'g-1', type: 'end', shift: 'NS', hours_rendered: 12,
  detachment_id: 'd-1', submitted_at: SUBMITTED_AT, updated_at: null, employees: { full_name: 'Test Guard' },
}
let rows: { id: string; type: string; submitted_at: string; detachment_id: string | null }[] | null = null
const matrixDates: string[] = []
let storeStatus = 'operational'

const chainOf = (result: unknown): unknown => {
  const chain: unknown = new Proxy({}, { get: (_, prop) => (prop === 'then' ? (res: (v: unknown) => unknown) => res(result) : () => chain) })
  return chain
}

vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
  notFound: () => { throw new Error('notFound') },
}))
vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => ({ id: 'u-guard' })),
  activeRoles: (p: { roles?: string[] } | null) => p?.roles ?? [],
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: (table: string) => chainOf(
      table === 'guard_soundoffs' ? { data: record, error: null }
      : table === 'profiles' ? { data: { roles: ['guard'], status: 'active' }, error: null }
      : table === 'detachments' ? { data: [{ id: 'd-1', name: 'Store One', status: storeStatus }], error: null }
      : { data: [], error: null }),
  })),
}))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => true,
  createAdminClient: () => ({ from: () => chainOf({ data: [], error: null }) }),
}))
vi.mock('@/lib/soundoff/own-site-scope', () => ({ getOwnSiteDetachmentIds: vi.fn(async () => []) }))
vi.mock('@/lib/sa-payroll/own-employees', () => ({ loadOwnEmployeeIds: vi.fn(async () => ({ ok: true, ids: new Set(['g-1']) })) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse(SUBMITTED_AT) + 5 * 60_000 }))
vi.mock('@/lib/soundoff/prescribed-matrix-cache', () => ({
  getPrescribedHoursMatrix: vi.fn(async (_c: unknown, date: string) => {
    matrixDates.push(date)
    // Monday prescribes 8 h, Tuesday 12 h at the post: the two days answer differently on purpose
    // like the real matrix, a closed store is left out
    return storeStatus === 'terminated' ? [] : [{ detachment_id: 'd-1', shift: 'NS', hours: date === '2027-03-01' ? 8 : 12 }]
  }),
  getStorePrescribedHours: vi.fn(async (_c: unknown, _id: string, date: string) => ({ prescribed_ds: null, prescribed_ns: date === '2027-03-01' ? 8 : 12 })),
}))
vi.mock('@/lib/soundoff/edit-lock', async (orig) => ({ ...(await orig<typeof import('@/lib/soundoff/edit-lock')>()), loadGuardStartEndRows: vi.fn(async () => rows) }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('../[id]/edit/EditGuardSoundoffForm', () => ({ default: function EditGuardSoundoffForm() { return null } }))
vi.mock('../[id]/edit/StaffSoundoffEditForm', () => ({ default: function StaffSoundoffEditForm() { return null } }))

import EditGuardSoundoffPage from '../[id]/edit/page'

type Props = { readOnly: boolean; detachments: { id: string; prescribed_ds?: number | null; prescribed_ns?: number | null }[] }
function findForm(node: unknown): Props | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const n of node) { const f = findForm(n); if (f) return f } return null }
  const el = node as ReactElement<{ children?: unknown } & Partial<Props>>
  if (typeof el.type === 'function' && el.type.name === 'EditGuardSoundoffForm') return el.props as Props
  return findForm(el.props?.children)
}
const render = async () => findForm(await EditGuardSoundoffPage({ params: Promise.resolve({ id: 'so-end' }) }))

beforeEach(() => {
  matrixDates.length = 0
  storeStatus = 'operational'
  rows = [
    { id: 'so-start', type: 'start', submitted_at: START_AT, detachment_id: 'd-1' },
    { id: 'so-end', type: 'end', submitted_at: SUBMITTED_AT, detachment_id: 'd-1' },
  ]
})

describe('own End edit page: prescribed hours of the anchored work date', () => {
  it('loads the matrix for the open Start\'s day, not the End\'s own day', async () => {
    const form = await render()
    expect(matrixDates).toEqual(['2027-03-01'])
    expect(form?.readOnly).toBe(false)
    expect(form?.detachments[0]?.prescribed_ns).toBe(8)
  })

  // Fails if a closed store's End can be corrected (the action allows it) but the form gets no prescribed hours: no report question, so every save that owes one is refused.
  it('still gets the prescribed hours when the End\'s store has since closed', async () => {
    storeStatus = 'terminated'
    const form = await render()
    expect(form?.detachments[0]?.prescribed_ns).toBe(8)
  })

  it('fails closed (read-only, no guessed date) when the guard\'s Start / End rows cannot be read', async () => {
    rows = null
    const form = await render()
    expect(matrixDates).toEqual([])
    expect(form?.readOnly).toBe(true)
  })
})
