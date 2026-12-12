import type { ReactElement } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// The list and detail pages after the supervisor form: what each viewer sees, the guard message, the text card and its recipients.

let roles: string[] = ['supervisor']
let view: unknown = null
const listBeyond12 = vi.fn()
const notFound = vi.fn(() => { throw new Error('NEXT_NOT_FOUND') })

vi.mock('next/navigation', () => ({ redirect: vi.fn(), notFound: () => notFound() }))
vi.mock('next/link', () => ({ default: () => null }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'user-1' }) }))
vi.mock('@/components/reports/ReportStatusBadge', () => ({ default: () => null }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/components/datetime/PhtDateTime', () => ({ PhtDateTime: () => null }))
vi.mock('@/lib/beyond-12/actions', () => ({ acknowledgeBeyond12: vi.fn(), reopenBeyond12: vi.fn() }))
vi.mock('@/lib/beyond-12/read', async (orig) => ({
  ...(await orig<object>()),
  listBeyond12: (...a: unknown[]) => listBeyond12(...a),
  getBeyond12ForView: async () => view,
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const data = table === 'profiles' ? { roles, status: 'active' } : []
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'single']) c[m] = () => c
      c.then = (res: (v: unknown) => unknown) => res({ data, error: null })
      return c
    },
  }),
}))

import ListPage from '../page'
import DetailPage from '../[id]/page'
import AckChips from '@/components/beyond-12/AckChips'
import SendTextCard from '@/components/beyond-12/SendTextCard'

function find(node: unknown, visit: (el: ReactElement<any>) => boolean): ReactElement<any> | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const n of node) { const h = find(n, visit); if (h) return h } return null }
  const el = node as ReactElement<any>
  if (visit(el)) return el
  return find(el.props?.children, visit)
}

const GUIDE_ROW = {
  id: 'b-1', report_type: 'beyond_12_hours', stage: 'final', filed_via: 'supervisor', review_status: 'pending', created_at: '2026-11-15T01:00:00Z',
  incident_date: '2026-11-14', shift: 'night', post_assigned: 'Gate 2', reason: 'Relief did not arrive', detachment_id: 'd-1', guard_id: 'g-1',
  regular_end_at: '2026-11-14T23:00:00Z', time_out_at: '2026-11-14T23:34:00Z', recalled_guard_id: 'g-2', recalled_at: null,
  recalled_time_in_at: '2026-11-14T23:34:00Z', recalled_duty_end_at: null, unmanned_from_at: null, hazard_pay: true, reported_by_name: 'Synthetic Supervisor',
  deployment_ack_at: null, manhour_ack_at: null, start_time: null, end_time: null,
}
const makeView = (over: Record<string, unknown> = {}, canAck: string[] = []) => ({
  row: { ...GUIDE_ROW, ...over }, guardName: 'SG Cruz, Ramon', recalledGuardName: 'SG Garcia, Leo', detachmentName: 'Test Detachment Alpha',
  ackNames: { deployment: null, manhour: null }, updatedAt: '2026-11-15T01:00:00.123456+00:00', canEdit: false, canAck, canReopen: false,
  report: { ...GUIDE_ROW, ...over, guard_name: 'SG Cruz, Ramon', detachment_name: 'Test Detachment Alpha', recalled_guard_name: 'SG Garcia, Leo' },
})
const sp = { searchParams: Promise.resolve({}) }

beforeEach(() => { roles = ['supervisor']; view = null; listBeyond12.mockReset(); listBeyond12.mockResolvedValue({ rows: [], truncated: false }); notFound.mockClear() })

describe('beyond-12-hours list page', () => {
  it('a guard sees the guard message and no "+ New Report", narrowed to their own rows', async () => {
    roles = ['guard']
    const tree = await ListPage(sp)
    expect(find(tree, (el) => el.props?.href === '/dashboard/supervisors-portal/daily-reports/beyond-12-hours/new')).toBeNull()
    expect(find(tree, (el) => el.props?.role === 'note')?.props.children).toContain('Guards no longer file this report')
    expect(listBeyond12).toHaveBeenCalledWith(expect.anything(), { submittedBy: 'user-1' })
  })

  it('a supervisor gets "+ New Report" pointing at the portal form', async () => {
    const tree = await ListPage(sp)
    expect(find(tree, (el) => el.props?.href === '/dashboard/supervisors-portal/daily-reports/beyond-12-hours/new')).not.toBeNull()
    expect(listBeyond12).toHaveBeenCalledWith(expect.anything(), {})
  })

  it('says so when the row limit cut the list', async () => {
    listBeyond12.mockResolvedValue({ rows: [], truncated: true })
    const tree = await ListPage(sp)
    expect(JSON.stringify(tree)).toContain('Showing the newest ')
    expect(JSON.stringify(tree)).toContain('"children":["Showing the newest ",200,')
  })
})

describe('beyond-12-hours detail page', () => {
  it('?sent=1 opens the text card with both recipients and a FINAL text', async () => {
    view = makeView()
    const tree = await DetailPage({ params: Promise.resolve({ id: 'b-1' }), searchParams: Promise.resolve({ sent: '1' }) })
    const card = find(tree, (el) => el.type === SendTextCard)!
    expect(card.props.initiallyOpen).toBe(true)
    expect(String(card.props.text).startsWith('BEYOND 12 HOURS REPORT (FINAL)')).toBe(true)
    expect(card.props.recipients.map((r: { label: string }) => r.label)).toEqual(['Post Deployment', 'Manhour: DMC Auditor'])
  })

  it('without ?sent=1 the card is closed; the Acknowledge buttons come from canAck', async () => {
    view = makeView({}, ['deployment'])
    const tree = await DetailPage({ params: Promise.resolve({ id: 'b-1' }), searchParams: Promise.resolve({}) })
    expect(find(tree, (el) => el.type === SendTextCard)!.props.initiallyOpen).toBe(false)
    expect(find(tree, (el) => el.type === AckChips)!.props.canAck).toEqual(['deployment'])
    expect(find(tree, (el) => el.type === AckChips)!.props.updatedAt).toBe('2026-11-15T01:00:00.123456+00:00')
  })

  it('an old guard report shows its old fields, no text card, and "Old guard report" chips', async () => {
    view = makeView({ filed_via: 'guard', start_time: '19:00', end_time: '07:00' })
    const tree = await DetailPage({ params: Promise.resolve({ id: 'b-1' }), searchParams: Promise.resolve({}) })
    expect(JSON.stringify(tree)).toContain('Filed by the guard (old form)')
    expect(find(tree, (el) => el.type === SendTextCard)).toBeNull()
    expect(find(tree, (el) => el.type === AckChips)!.props.legacy).toBe('pending')
  })

  it('the stage badge reads Final for a supervisor report but "Old guard report" (as in the list) for a guard row, never a green Final', async () => {
    const badge = async () => {
      const tree = await DetailPage({ params: Promise.resolve({ id: 'b-1' }), searchParams: Promise.resolve({}) })
      return find(tree, (el) => el.props?.['data-testid'] === 'stage-badge')!.props
    }
    view = makeView()
    expect((await badge()).children).toBe('Final')
    expect((await badge()).className).toContain('bg-green-100')
    view = makeView({ filed_via: 'guard', stage: 'final', start_time: '19:00', end_time: '07:00' })
    expect((await badge()).children).toBe('Old guard report')
    expect((await badge()).className).not.toContain('green')
  })

  it('calls notFound when no report is visible', async () => {
    view = null
    await expect(DetailPage({ params: Promise.resolve({ id: 'nope' }), searchParams: Promise.resolve({}) })).rejects.toThrow('NEXT_NOT_FOUND')
  })
})
