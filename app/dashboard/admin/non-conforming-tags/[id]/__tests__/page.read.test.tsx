import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The tag detail page's reads: a failed read must say so, never read as "not found" or "no history".
type Res = { data: unknown; error: unknown }
const { CREATOR_ID } = vi.hoisted(() => ({ CREATOR_ID: '22222222-2222-4222-8222-222222222222' }))
const db = vi.hoisted(() => ({
  tag: { data: null, error: null } as Res,
  audits: { data: [], error: null } as Res,
  labels: { data: [], error: null } as Res,
  actors: { data: [], error: null } as Res,
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (t: string) => {
      const q: Record<string, unknown> = {}
      const pick = () =>
        t === 'non_conforming_tags' ? db.tag
        : t === 'non_conforming_tag_audits' ? db.audits
        : t === 'non_conforming_tag_labels' ? db.labels
        : db.actors
      for (const m of ['select', 'eq', 'order', 'in']) q[m] = () => q
      q.maybeSingle = () => Promise.resolve(pick())
      q.single = () => Promise.resolve({ data: null, error: null })
      q.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(pick()).then(res, rej)
      return q
    },
  }),
}))
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND') } }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/profiles/profile-names', () => ({ loadProfileNames: async (_s: unknown, ids: (string | null)[]) => new Map(ids.includes(CREATOR_ID) ? [[CREATOR_ID, 'Creator One']] : []) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('@/lib/option-lists/active', () => ({ isActiveAccount: async () => true }))
vi.mock('../../load-label-options', () => ({ loadNctLabelOptions: async () => ({ options: [], degraded: false }) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-12-12' }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('../../NonConformingTagForm', () => ({ default: ({ taggedByLabel }: { taggedByLabel: string }) => <div data-testid="form" data-added-by={taggedByLabel} /> }))
vi.mock('../ResolveReopenButton', () => ({ default: () => <div data-testid="resolve" /> }))
vi.mock('../../actions', () => ({ updateNonConformingTag: vi.fn() }))
vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: ({ what }: { what: string }) => <div role="alert">Couldn&apos;t load {what}</div> }))

import Page from '../page'

const TAG_ID = '11111111-1111-4111-8111-111111111111'
const render = async (id = TAG_ID) => renderToStaticMarkup(await Page({ params: Promise.resolve({ id }) }))
const TAG = {
  id: TAG_ID, tagged_by: CREATOR_ID, label_id: 'l1', resolved_at: null, target_date: null, tag_date: '2026-12-01', action_taken: null,
  person_responsible: null, remarks: null, blocks_assignment_orders: false,
  label: { id: 'l1', label: 'Uniform' }, employee: { id: 'e1', full_name: 'Guard One', guard_code: 'G1' },
}
const AUDIT = { id: 'a1', action: 'create', changed_at: '2026-12-01T01:00:00Z', changed_by: 'u1', before_data: null, after_data: null }

describe('Non-Conforming Tag detail page reads', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    db.tag = { data: TAG, error: null }
    db.audits = { data: [AUDIT], error: null }
    db.labels = { data: [{ id: 'l1', label: 'Uniform' }], error: null }
    db.actors = { data: [{ id: 'u1', full_name: 'Admin One' }], error: null }
  })

  it('a failed tag read shows the load-failed alert, not the 404', async () => {
    // A network or RLS error was shown as "Page not found": staff would think the tag was deleted.
    db.tag = { data: null, error: { message: 'boom' } }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load')
    expect(html).toContain('role="alert"')
  })

  it('a tag that does not exist is still a 404', async () => {
    db.tag = { data: null, error: null }
    await expect(render()).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('a malformed id is a 404, not the connection alert', async () => {
    // A malformed id errors in the database; the alert's Retry could never work for it.
    db.tag = { data: null, error: { message: 'invalid input syntax for type uuid' } }
    await expect(render('not-a-uuid')).rejects.toThrow('NEXT_NOT_FOUND')
  })

  it('"Added by" names the person who saved the tag, a dash when unknown, never the viewer', async () => {
    // The form named the viewing admin, so two screens showed different people for one tag.
    expect(await render()).toContain('data-added-by="Creator One"')
    db.tag = { data: { ...TAG, tagged_by: null }, error: null }
    expect(await render()).toContain('data-added-by="—"')
  })

  it('a failed history read shows the alert, not "No history yet."', async () => {
    // The failed audit read looked like a tag with no history: an edit trail that silently vanished.
    db.audits = { data: null, error: { message: 'boom' } }
    const html = await render()
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('No history yet.')
  })

  it.each(['labels', 'actors'] as const)('a failed %s read shows the alert in history, not raw ids or a blank "by"', async (which) => {
    db[which] = { data: null, error: { message: 'boom' } }
    const html = await render()
    expect(html).toContain('role="alert"')
  })

  it('all reads fine: the history lists the action and the actor, no alert', async () => {
    const html = await render()
    expect(html).toContain('Admin One')
    expect(html).not.toContain('role="alert"')
  })
})
