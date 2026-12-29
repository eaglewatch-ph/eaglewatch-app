import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const list = vi.fn()
// Rows per table for the queue's chunked reads; a table left out reads as empty.
let tables: Record<string, unknown[]> = {}
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: (table: string) => ({ select: () => ({ in: async () => tables[table] ?? [] }) }) }),
}))
vi.mock('@/lib/supabase/chunked-in', () => ({
  selectAllInChunks: async (ids: string[], read: (chunk: string[]) => Promise<unknown[]>) => (ids.length ? read(ids) : []),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-14' }))
vi.mock('@/lib/post-proposals/read', () => ({
  listProposals: (...a: unknown[]) => list(...a),
  mapProposalItemRows: (rows: unknown[]) => rows,
  mapLivePostRow: (r: unknown) => r,
  LIVE_POST_COLUMNS: 'id',
}))
vi.mock('./ProposalQueueClient', () => ({
  default: ({ sections }: { sections: { rows: { gateKey: string | null }[] }[] }) => (
    <div data-testid="queue" data-rows={sections.reduce((n, s) => n + s.rows.length, 0)} data-gates={sections.flatMap(s => s.rows.map(r => r.gateKey)).join(',')} />
  ),
}))
vi.mock('./guide/GuideTab', () => ({ default: () => null }))

import Page from './page'

const render = async () => renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }))

describe('Post proposals queue page', () => {
  beforeEach(() => {
    list.mockReset()
    tables = {}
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

  // Catches: a submitted request with no changes showing "ready", so it gets ticked for approval.
  it('a submitted request with no items is "empty", never ready', async () => {
    list.mockResolvedValue([{ id: 'p', status: 'submitted', detachmentId: 'd', itemCount: 0, idofEntryId: null }])
    expect(await render()).toContain('data-gates="empty"')
  })

  // Catches: a request that leaves a DAR site with no active post showing "ready", so it is ticked for bulk approval and refused.
  it.each([
    // a queue approval never turns DAR on, so the stored flag blocks nothing
    { name: 'DAR off, stored flag set', darOn: false, enableDar: true, gate: 'ready' },
    { name: 'DAR already on, tick off', darOn: true, enableDar: false, gate: 'needs-posts' },
    { name: 'DAR off, tick off', darOn: false, enableDar: false, gate: 'ready' },
  ])('a request that deactivates every post, $name, is "$gate"', async ({ darOn, enableDar, gate }) => {
    list.mockResolvedValue([{ id: 'p', status: 'submitted', detachmentId: 'd', itemCount: 1, idofEntryId: null, enableDar }])
    tables = {
      detachment_post_proposal_items: [{ proposal_id: 'p', op: 'deactivate', post_id: 'post', post_code: 'P1', post_name: 'Gate', note: 'closing' }],
      detachment_posts: [{
        id: 'post', detachment_id: 'd', is_active: true, post_code: 'P1', post_name: 'Gate', post_type: 'permanent', shift_filter: 'DS',
        days_active: ['monday'], command_role: null, ds_start: null, ds_end: null, ns_start: null, ns_end: null,
      }],
      detachments: [{ id: 'd', is_dar_enabled: darOn }],
    }
    expect(await render()).toContain(`data-gates="${gate}"`)
  })

  it('a good read shows no alert', async () => {
    list.mockResolvedValue([])
    const html = await render()
    expect(html).not.toContain('role="alert"')
  })
})
