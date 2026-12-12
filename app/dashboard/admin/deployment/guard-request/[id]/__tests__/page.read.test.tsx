import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The request detail page's three reads. A failed read must say so, never read as an empty or missing result.
const db = vi.hoisted(() => ({
  request: { data: null as unknown, error: null as unknown },
  audit: { data: [] as unknown[], error: null as unknown },
  comments: { data: [] as unknown[], error: null as unknown },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: (t: string) => makeQuery(t) }),
}))
function makeQuery(table: string) {
  const result = () => (table === 'guard_requests' ? db.request : table === 'guard_request_audit' ? db.audit : table === 'guard_request_comments' ? db.comments : { data: null, error: null })
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'order']) q[m] = () => q
  // Like PostgREST: single() on zero rows is an error, maybeSingle() is a clean empty result.
  q.single = () => {
    const r = result()
    return Promise.resolve(r.data === null && !r.error ? { data: null, error: { code: 'PGRST116', message: 'no rows' } } : r)
  }
  q.maybeSingle = () => Promise.resolve(result())
  q.insert = () => Promise.resolve({ data: null, error: null })
  q.then = (res: (v: unknown) => unknown) => Promise.resolve(result()).then(res)
  return q
}
vi.mock('next/headers', () => ({ headers: async () => new Headers() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}), getAuthUser: async () => ({ id: 'admin-1' }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('@/lib/profiles/profile-names', () => ({ loadProfileNames: async () => new Map() }))
vi.mock('@/lib/page-titles', () => ({ requestGuardNameForTitle: async () => null }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('../actions', () => ({ postComment: vi.fn() }))
vi.mock('../DetailHeader', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/shared/DetachmentDetailsPanel', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/shared/GuardDetailsPanel', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/shared/RecruitBenefitBlock', () => ({ default: () => null }))
vi.mock('@/components/guard-requests/forms/shared/CoguardsModal', () => ({ default: () => null }))
vi.mock('@/components/training/TrainingEligibilityWarning', () => ({ default: () => null }))
vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: ({ what }: { what: string }) => <div role="alert">Couldn&apos;t load {what}</div> }))

import Page from '../page'

const REQ_ID = '11111111-1111-4111-8111-111111111111'
const render = async (id = REQ_ID) =>
  renderToStaticMarkup(await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) }))

const REQUEST = {
  id: REQ_ID, request_type: 'vacation_leave', status: 'pending', subject_guard_id: 'g1', detachment_id: 'd1',
  start_date: '2026-12-20', end_date: '2026-12-22', date_submitted: '2026-12-10', reason: null, location_during_leave: null,
  request_letter_url: null, proof_ticket_url: null, approved_at: null, materialized_movement_id: null,
  employees: { full_name: 'Juan Dela Cruz', guard_code: 'G1' }, detachments: { name: 'Det One', area: 'A' },
}

describe('guard request detail page reads', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    db.request = { data: REQUEST, error: null }
    db.audit = { data: [], error: null }
    db.comments = { data: [], error: null }
  })

  it('a failed request read shows the load-failed alert, not "Request not found"', async () => {
    // A network or RLS error looked identical to a deleted request, so an admin was told the request was gone.
    db.request = { data: null, error: { message: 'network down' } }
    const html = await render()
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('Request not found')
  })

  it('a missing request id still says "Request not found" (no alert)', async () => {
    db.request = { data: null, error: null }
    const html = await render()
    expect(html).toContain('Request not found')
    expect(html).not.toContain('role="alert"')
  })

  it('a malformed request id says "Request not found", not a Retry alert', async () => {
    // Postgres rejects a non-uuid id, so a mistyped link showed a Retry that can never succeed.
    db.request = { data: null, error: { code: '22P02', message: 'invalid input syntax for type uuid' } }
    const html = await render('req-1')
    expect(html).toContain('Request not found')
    expect(html).not.toContain('role="alert"')
  })

  it('a failed audit read shows the alert, not "No activity yet."', async () => {
    // An empty-looking Activity panel told the admin nothing had happened on a request that has a history.
    db.audit = { data: null as never, error: { message: 'audit read failed' } }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the activity')
    expect(html).not.toContain('No activity yet.')
  })

  it('a failed comments read shows the alert and no composer, not "No comments yet." with a live box', async () => {
    // The admin could post a reply into a thread they could not see, unaware earlier comments exist.
    db.comments = { data: null as never, error: { message: 'comments read failed' } }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the comments')
    expect(html).not.toContain('No comments yet.')
    expect(html).not.toContain('id="comment-body"')
  })

  it('allow: when the reads work the empty states and the composer show as before', async () => {
    const html = await render()
    expect(html).toContain('No activity yet.')
    expect(html).toContain('No comments yet.')
    expect(html).toContain('id="comment-body"')
    expect(html).not.toContain('role="alert"')
  })
})
