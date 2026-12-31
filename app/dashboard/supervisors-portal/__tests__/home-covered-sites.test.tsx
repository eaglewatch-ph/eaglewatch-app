// @vitest-environment node
// The portal Dashboard shows audits to justify for sites a supervisor only covers, and nothing else about them.
import { renderToReadableStream } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const access = {
  isAdmin: false, isSupervisor: true, userId: 'u1', employeeId: 'e1', supervisors: [],
  detachmentIds: [] as string[],
  detachments: [] as { id: string; name: string; status: string; clientId: string | null; clientName: null }[],
}
const own = (...ids: string[]) => {
  access.detachmentIds = ids
  access.detachments = ids.map((id) => ({ id, name: id, status: 'active', clientId: null, clientName: null }))
}
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdminPage: async () => access }))
vi.mock('@/lib/settings/get-display-prefs', () => ({ getCurrentUserRoles: async () => [] }))
vi.mock('@/components/seven-day/ReasonsToFile', () => ({ ReasonsToFile: () => null }))
vi.mock('@/components/dashboard/role-home/RoleHomeHeader', () => ({ RoleHomeHeader: () => null }))
vi.mock('@/components/dashboard/role-home/RoleHomeGrid', () => ({ RoleHomeGrid: () => null }))

// The sites this viewer is covering right now, or a failed read of them.
let coverage: { data: unknown; error: { message: string } | null }
const covering = (...ids: string[]) => ({ data: ids.map((id) => ({ detachment_id: id, detachments: { client_id: null } })), error: null })
function builder() {
  const q: Record<string, unknown> = { then: (done: (r: unknown) => unknown) => done(coverage) }
  for (const m of ['select', 'eq', 'is']) q[m] = () => q
  return q
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: builder }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: builder }) }))

const getTodoRows = vi.fn(async (..._a: unknown[]) => [])
vi.mock('@/lib/supervisors-portal/home-cards', () => ({ getTodoRows: (...a: unknown[]) => getTodoRows(...a) }))

import Page from '../page'

beforeEach(() => {
  own()
  coverage = covering()
  getTodoRows.mockClear()
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

const open = async (params: Record<string, string> = {}) => {
  const stream = await renderToReadableStream(await Page({ searchParams: Promise.resolve(params) }))
  await stream.allReady
  return new Response(stream).text()
}
const expectAuditsOnly = (html: string, headerScope: Record<string, string>) => {
  expect(html).toContain('only manhour audits')
  expect(html).not.toContain('Good to know')
  expect(getTodoRows.mock.calls).toEqual([[[], { access, headerScope, only: ['audits'] }]])
}

describe('portal Dashboard for a site the supervisor only covers', () => {
  // Failure caught: a supervisor with only covered sites told "No detachments in scope" while audits wait for them.
  it('with no site of their own, shows the audits to justify and asks for nothing else', async () => {
    coverage = covering('dC')
    expectAuditsOnly(await open(), {})
  })

  // Failure caught: picking a covered site in the header answering "Access denied".
  it('with a covered site picked, shows the same view', async () => {
    own('dA')
    coverage = covering('dC')
    expectAuditsOnly(await open({ det: 'dC' }), { det: 'dC' })
  })

  // Failure caught: coverage of one site opening the view for a site the supervisor neither owns nor covers.
  it('a pick that is neither their own nor covered still says access denied', async () => {
    own('dA')
    coverage = covering('dC')
    expect(await open({ det: 'dX' })).toContain('Access denied')
    expect(getTodoRows).not.toHaveBeenCalled()
  })

  // Failure caught: a failed coverage read telling the supervisor they have no detachments, so nothing to justify.
  it('a failed coverage read shows the audits view, never "no detachments"', async () => {
    coverage = { data: null, error: { message: 'read failed' } }
    const html = await open()
    expectAuditsOnly(html, {})
    expect(html).not.toContain('No detachments in scope')
  })
})
