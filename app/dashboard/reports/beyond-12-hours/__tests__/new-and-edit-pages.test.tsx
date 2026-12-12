import type { ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The two reports-side pages after the supervisor form: `new` only redirects staff to the portal form (keeping ?det=, encoded) and
// tells guards they no longer file; `edit` shows the reason a report cannot be changed, or the form.

let staff = true
let view: unknown = null
let rosterError: unknown = null
const redirect = vi.fn((url: string) => { throw new Error(`REDIRECT:${url}`) })
const notFound = vi.fn(() => { throw new Error('NEXT_NOT_FOUND') })

vi.mock('next/navigation', () => ({ redirect: (u: string) => redirect(u), notFound: () => notFound() }))
vi.mock('next/link', () => ({ default: () => null }))
vi.mock('@/lib/auth', () => ({
  getAuthUser: async () => ({ id: 'user-1' }),
  requireSupervisorOrAdmin: async () => { if (!staff) throw new Error('Forbidden') },
  requireSupervisorOrAdminPage: async () => ({ isAdmin: false, detachmentIds: [] }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-14' }))
vi.mock('@/components/offline/ShellOwnerGate', () => ({ default: () => null }))
vi.mock('@/components/beyond-12/Beyond12Form', () => ({ default: () => null }))
vi.mock('@/components/supervisors-portal/EmptyState', () => ({ default: () => null }))
vi.mock('@/lib/beyond-12/read', () => ({ getBeyond12ForView: async () => view }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'in', 'order']) c[m] = () => c
      c.then = (res: (v: unknown) => unknown) => res({ data: [{ id: 'g-1', full_name: 'Synthetic Cruz', guard_code: null }], error: rosterError })
      return c
    },
  }),
}))

import NewPage from '../new/page'
import EditPage from '../[id]/edit/page'
import ShellOwnerGate from '@/components/offline/ShellOwnerGate'
import Beyond12Form from '@/components/beyond-12/Beyond12Form'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { BEYOND_12_GUARD_MESSAGE, BEYOND_12_MESSAGES } from '@/lib/beyond-12/action-types'
import { BEYOND_12_NEW_PATH } from '@/lib/beyond-12/paths'

beforeEach(() => { staff = true; view = null; rosterError = null; redirect.mockClear(); notFound.mockClear() })

describe('reports new page', () => {
  it('a supervisor or admin is sent to the portal form', async () => {
    await expect(NewPage({})).rejects.toThrow(`REDIRECT:${BEYOND_12_NEW_PATH}`)
    await expect(NewPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(`REDIRECT:${BEYOND_12_NEW_PATH}`)
  })

  it('keeps ?det=, URL-encoded', async () => {
    await expect(NewPage({ searchParams: Promise.resolve({ det: 'a b&c=d' }) })).rejects.toThrow(`REDIRECT:${BEYOND_12_NEW_PATH}?det=a%20b%26c%3Dd`)
  })

  it('a guard sees the "no longer file" message and is not redirected', async () => {
    staff = false
    const tree = await NewPage({ searchParams: Promise.resolve({ det: 'x' }) })
    expect(redirect).not.toHaveBeenCalled()
    expect(JSON.stringify(tree)).toContain(BEYOND_12_GUARD_MESSAGE)
  })
})

const ROW = {
  id: 'b-1', stage: 'final', filed_via: 'supervisor', detachment_id: 'd-1', deployment_ack_at: null, manhour_ack_at: null,
  report_type: 'beyond_12_hours', guard_id: 'g-1', incident_date: '2026-11-14', shift: 'night', post_assigned: 'Gate 2', reason: null,
  regular_end_at: null, time_out_at: null, recalled_guard_id: null, recalled_at: null, recalled_time_in_at: null, recalled_duty_end_at: null,
  unmanned_from_at: null, hazard_pay: null, reported_by_name: 'Synthetic Supervisor',
}
const makeView = (row: Record<string, unknown>, canEdit: boolean) => ({
  row: { ...ROW, ...row }, canEdit, guardName: 'Synthetic Cruz', recalledGuardName: null, detachmentName: 'Synthetic Site', updatedAt: '2026-11-15T01:00:00.123456+00:00',
})
const edit = () => EditPage({ params: Promise.resolve({ id: 'b-1' }) }) as Promise<ReactElement<any>>
const gated = (tree: ReactElement<any>) => { expect(tree.type).toBe(ShellOwnerGate); return tree.props.children as ReactElement<any> }

describe('reports edit page', () => {
  it.each([
    ['a legacy guard row', { filed_via: 'guard' }, BEYOND_12_MESSAGES.legacy],
    ['a closed (acknowledged by both) report', { deployment_ack_at: 't', manhour_ack_at: 't' }, BEYOND_12_MESSAGES.locked],
    ['a report of a detachment the caller does not cover', {}, "You don't cover this detachment, so you can't change this report."],
  ])('%s shows its own reason', async (_n, row, body) => {
    view = makeView(row, false)
    const child = gated(await edit())
    expect(child.type).toBe(EmptyState)
    expect(child.props.title).toBe("This report can't be changed")
    expect(child.props.body).toBe(body)
  })

  it('an editable report renders the form with the stored values and the report\'s own detachment roster', async () => {
    view = makeView({}, true)
    const child = gated(await edit())
    expect(child.type).toBe(Beyond12Form)
    expect(child.props).toMatchObject({
      mode: 'edit', detachmentId: 'd-1', detachmentName: 'Synthetic Site', userId: 'user-1', defaultReportedBy: 'Synthetic Supervisor',
      rosterGuards: [{ id: 'g-1', full_name: 'Synthetic Cruz', guard_code: null }],
      initial: { id: 'b-1', updated_at: '2026-11-15T01:00:00.123456+00:00', stage: 'final', guard_name: 'Synthetic Cruz', post_assigned: 'Gate 2' },
    })
  })

  it('a report that is not visible is a 404, and a roster error throws a fixed message', async () => {
    await expect(edit()).rejects.toThrow('NEXT_NOT_FOUND')
    view = makeView({}, true); rosterError = { message: 'secret' }
    await expect(edit()).rejects.toThrow('Could not load the guards of this detachment.')
  })
})
