import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const list = vi.fn()
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-14' }))
vi.mock('@/lib/post-proposals/read', () => ({
  listProposals: (...a: unknown[]) => list(...a),
  mapProposalItemRows: () => [],
  mapLivePostRow: (r: unknown) => r,
  LIVE_POST_COLUMNS: 'id',
}))
vi.mock('./ProposalQueueClient', () => ({
  default: ({ sections }: { sections: { rows: unknown[] }[] }) => (
    <div data-testid="queue" data-rows={sections.reduce((n, s) => n + s.rows.length, 0)} />
  ),
}))
vi.mock('./guide/GuideTab', () => ({ default: () => null }))

import Page from './page'

const render = async () => renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }))

describe('Post proposals queue page', () => {
  beforeEach(() => {
    list.mockReset()
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('a failed read shows an honest alert and no rows, instead of crashing or an empty-looking queue', async () => {
    list.mockRejectedValue(new Error('boom'))
    const html = await render()
    expect(html).toContain('role="alert"')
    expect(html).toContain('Couldn&#x27;t load the post proposals')
    expect(html).toContain('data-rows="0"')
    expect(console.error).toHaveBeenCalledWith('[post-proposals] list failed', { error: expect.any(Error) })
  })

  it('a good read shows no alert', async () => {
    list.mockResolvedValue([])
    const html = await render()
    expect(html).not.toContain('role="alert"')
  })
})
