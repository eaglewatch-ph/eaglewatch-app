import { describe, it, expect, vi } from 'vitest'

// The Manpower page's "Add branch" button sends ?client_id= with no inquiry. The page only read that param next to
// from_inquiry, so the form opened with a blank client picker.
const LISTED = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(), getAuthUser: vi.fn().mockResolvedValue({ id: 'u1' }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn().mockResolvedValue({}), canEditSection: () => true }))
vi.mock('../../DetachmentForm', () => ({ default: function DetachmentForm() { return null } }))
vi.mock('../../actions', () => ({ createDetachment: vi.fn() }))
vi.mock('../InquiryConversionBanner', () => ({ default: function InquiryConversionBanner() { return null } }))
vi.mock('@/lib/detachments/single-post-clients', () => ({ loadSinglePostDominantClientIds: async () => [] }))
vi.mock('@/lib/option-lists/load', () => ({ loadOptionListOrEmpty: async () => ({ options: [], perms: {}, degraded: false }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const rows = table === 'clients'
        ? [{ id: LISTED, name: 'Demo Client', client_number: 1 }, { id: OTHER, name: 'Other Client', client_number: 2 }]
        : []
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'order', 'eq']) c[m] = () => c
      c.maybeSingle = async () => ({ data: { id: 'inq1', company: 'Other Client', num_guards: 2 }, error: null })
      c.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(res, rej)
      return c
    },
  }),
}))

import NewDetachmentPage from '../page'
import DetachmentForm from '../../DetachmentForm'

function findElement(node: unknown, type: unknown): { props: Record<string, unknown> } | null {
  if (!node || typeof node !== 'object') return null
  const el = node as { type?: unknown; props?: Record<string, unknown> }
  if (el.type === type) return el as { props: Record<string, unknown> }
  for (const v of Object.values(el.props ?? {})) {
    for (const k of Array.isArray(v) ? v : [v]) { const f = findElement(k, type); if (f) return f }
  }
  return null
}

const defaultsFor = async (params: { client_id?: string; from_inquiry?: string }) =>
  findElement(await NewDetachmentPage({ searchParams: Promise.resolve(params) }), DetachmentForm)!
    .props.defaultValues as { client_id?: string } | undefined

describe('Add Detachment preset client', () => {
  it('a listed client id in the address reaches the form as its default', async () => {
    expect(await defaultsFor({ client_id: LISTED })).toEqual({ client_id: LISTED })
  })

  it.each(['33333333-3333-4333-8333-333333333333', 'not-an-id'])('an id that is not in the client list is ignored (%s)', async (clientId) => {
    expect(await defaultsFor({ client_id: clientId })).toBeUndefined()
  })

  it('an inquiry still decides: its matched client, not a bare preset', async () => {
    const defaults = await defaultsFor({ from_inquiry: 'inq1' })
    expect(defaults?.client_id).toBe(OTHER)
    expect(Object.keys(defaults ?? {}).length).toBeGreaterThan(1)
  })
})
