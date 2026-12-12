import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The list page's tag read: filters run in the query and the read pages past PostgREST's 1,000-row response cap.
const db = vi.hoisted(() => ({
  tags: [] as Record<string, unknown>[],
  embedFails: false,
  canEdit: true,
  calls: [] as [string, ...unknown[]][],
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: (t: string) => makeQuery(t) }),
}))
function makeQuery(table: string) {
  let embedded = false
  const q: Record<string, unknown> = {}
  for (const m of ['is', 'not', 'eq', 'order', 'in']) q[m] = (...a: unknown[]) => { db.calls.push([m, ...a]); return q }
  q.select = (cols: string) => { embedded = cols.includes('label:'); return q }
  q.maybeSingle = () => Promise.resolve({ data: null, error: null })
  // Like the real API: one request answers at most max_rows (1,000) rows, whatever .range asks for.
  q.range = (from: number, to: number) => {
    if (table !== 'non_conforming_tags') return Promise.resolve({ data: [], error: null, status: 200 })
    if (embedded && db.embedFails) return Promise.resolve({ data: null, error: { message: 'embed failed' }, status: 400 })
    return Promise.resolve({ data: db.tags.slice(from, Math.min(to + 1, from + 1000)), error: null, status: 200 })
  }
  q.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(res)
  return q
}
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => db.canEdit }))
vi.mock('@/lib/profiles/profile-names', () => ({ loadProfileNames: async () => new Map() }))
vi.mock('../FilterBar', () => ({ default: () => null }))
vi.mock('../NonConformingNewItemsBanner', () => ({ NonConformingNewItemsBanner: () => null }))
vi.mock('../NonConformingTagsTable', () => ({
  default: ({ rows, emptyMessage }: { rows: unknown[]; emptyMessage?: string }) => <div data-testid="table" data-rows={rows.length} data-empty={emptyMessage} />,
}))
vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: ({ what }: { what: string }) => <div role="alert">Couldn&apos;t load {what}</div> }))

import Page from '../page'

const render = async (params: Record<string, string> = {}) => renderToStaticMarkup(await Page({ searchParams: Promise.resolve(params) }))
const tag = (n: number) => ({
  id: `t${n}`, employee_id: `e${n}`, label_id: 'l1', tag_date: '2026-09-01', target_date: null, resolved_at: null, blocks_assignment_orders: false,
  label: { id: 'l1', label: 'Uniform' }, employee: { id: `e${n}`, full_name: `Guard ${n}`, guard_code: `G${n}` },
})

describe('Non-Conforming Tags page read', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    db.tags = []
    db.embedFails = false
    db.canEdit = true
    db.calls = []
  })

  it('1,200 open tags render 1,200, not 1,000', async () => {
    // The unpaged read stopped at PostgREST's 1,000-row cap: the list silently lost the oldest 200 tags.
    db.tags = Array.from({ length: 1200 }, (_, i) => tag(i))
    expect(await render()).toContain('data-rows="1200"')
  })

  it('the status, label, employee and blocks filters run in the query, not in the browser', async () => {
    // Filtering after a capped read would drop matches that sit past the first 1,000 rows.
    await render({ status: 'resolved', label: 'l9', employee: 'e9', blocks: 'true' })
    expect(db.calls).toEqual(expect.arrayContaining([
      ['not', 'resolved_at', 'is', null],
      ['eq', 'label_id', 'l9'],
      ['eq', 'employee_id', 'e9'],
      ['eq', 'blocks_assignment_orders', true],
    ]))
    db.calls = []
    await render()
    expect(db.calls).toContainEqual(['is', 'resolved_at', null])
  })

  it('deny: a viewer who cannot edit is not told to add a tag from the profile (the Add tag link is hidden for them); an editor is', async () => {
    // Without the gate a read-only viewer is sent to a profile page where no Add tag link exists: a dead-end instruction.
    expect(await render()).toContain('To add a tag')
    db.canEdit = false
    const html = await render()
    expect(html).not.toContain('To add a tag')
    expect(html).toContain('No open tags.')
  })

  it('a failed embedded read falls back to lookups and still renders every tag', async () => {
    db.embedFails = true
    db.tags = Array.from({ length: 3 }, (_, i) => tag(i))
    expect(await render()).toContain('data-rows="3"')
  })
})
