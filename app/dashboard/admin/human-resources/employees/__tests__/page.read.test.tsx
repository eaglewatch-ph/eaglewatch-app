import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The hub's three reads (field counts, office count, detachments): a failed read must show as a failure, not as zeros.
const db = vi.hoisted(() => ({
  counts: { data: [] as unknown, error: null as unknown },
  office: { data: [] as unknown, error: null as unknown },
  dets: { data: [] as unknown, error: null as unknown },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: () => ({ select: () => ({ order: () => Promise.resolve(db.dets) }) }) }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: (_name: string, args?: { p_cohort?: string }) => Promise.resolve(args?.p_cohort === 'office' ? db.office : db.counts),
  }),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: ({ what }: { what: string }) => <div role="alert">Couldn&apos;t load {what}</div> }))

import Page from '../page'

const render = async () => renderToStaticMarkup(await Page())

describe('Employees hub reads', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    db.counts = { data: [{ status: 'on_duty', total: 12, non_confirming: 0 }], error: null }
    db.office = { data: [{ status: 'office_staff', total: 13 }], error: null }
    db.dets = { data: [{ id: 'd1', name: 'Alpha Detachment' }], error: null }
  })

  it('a failed status-counts read shows the load-failed alert, not a list of 0 counts', async () => {
    // Before: every status silently read 0, so a database blip looked like an empty workforce.
    db.counts = { data: null, error: { code: '57014', message: 'timeout' } }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the headcounts')
    expect(html).not.toContain('>0<')
    expect(html).not.toContain('list?status=on_duty')
  })

  it('a failed office-count read still offers Office staff, just without a number', async () => {
    // Before: the button vanished, leaving the head-office records unreachable from HR.
    db.office = { data: null, error: { code: '57014', message: 'timeout' } }
    const html = await render()
    expect(html).toContain('Office staff')
    expect(html).not.toContain('(0)')
    expect(html).not.toContain('(13)')
  })

  it('allow: healthy reads show the counts, the office count and the detachments', async () => {
    const html = await render()
    expect(html).toContain('list?status=on_duty')
    expect(html).toContain('Office staff')
    expect(html).toContain('(13)')
    expect(html).toContain('Alpha Detachment')
    expect(html).not.toContain('role="alert"')
  })
})
