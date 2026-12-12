import type { ReactElement, ReactNode } from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Admin tier on the event-stream tabs: besides the Manhour Totals tab (page-admin-tier.test.tsx), the
// Manpower Deviation page passes isAdminTier (isAdminRole) to the Extensions / Undertime / Unmanned shells and
// to the All-streams dashboard, and uses it for the activity-feed LIMIT (10 vs 30) and for skipping the
// accessible-detachment filter on the feed. A department_manager-only / super_admin-only viewer (NO 'admin'
// role) must get all of those; a supervisor (loose isAdmin only) must not.

let viewerRoles: string[] = []

type Call = { op: string; args: unknown[] }
type TableData = (calls: Call[]) => { data?: unknown; count?: number }
let tables: Record<string, TableData> = {}
let auditLimits: unknown[] = []
let auditResourceIds: unknown[][] = []
let reviewedAtReads: { table: string; calls: Call[] }[] = []

vi.mock('@/lib/auth', () => ({ getAuthUser: vi.fn(async () => ({ id: 'u-viewer' })) }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
  notFound: () => { throw new Error('notFound') },
}))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-10-06T00:00:00Z'),
  getRequestTodayPHT: () => '2026-10-06',
}))
// audit_log is refused to session clients (migration 20261224100400), so the feed is read through the admin
// client; both clients share one table-driven fake.
const fakeClient = () => ({
    from: (table: string) => {
      const calls: Call[] = []
      const resolve = () => {
        if (calls.some((c) => c.op === 'order' && c.args[0] === 'reviewed_at')) reviewedAtReads.push({ table, calls })
        const t = tables[table]?.(calls) ?? {}
        return { data: t.data ?? [], count: t.count ?? 0, error: null }
      }
      const chain: any = new Proxy({}, {
        get: (_, prop) => {
          if (prop === 'then') return (res: (v: unknown) => unknown) => res(resolve())
          return (...args: unknown[]) => {
            calls.push({ op: String(prop), args })
            if (table === 'audit_log' && prop === 'limit') auditLimits.push(args[0])
            if (table === 'audit_log' && prop === 'in' && args[0] === 'resource_id') auditResourceIds.push(args[1] as unknown[])
            return chain
          }
        },
      })
      return chain
    },
})
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => fakeClient()) }))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient: () => fakeClient() }))
vi.mock('@/lib/admin-rbac/access', async (orig) => ({
  ...(await orig<object>()),
  getAdminAccess: vi.fn(async () => ({
    userId: 'u-viewer',
    roles: viewerRoles,
    isSuperAdmin: viewerRoles.includes('super_admin'),
    isDepartmentManager: viewerRoles.includes('department_manager'),
    isAdmin: viewerRoles.some((r) => ['admin', 'super_admin', 'department_manager'].includes(r)),
    classifications: [],
    managerClassifications: [],
    restrictions: new Set<string>(),
  })),
}))
vi.mock('@/lib/dashboard/anomalies/rules/idof-hours-drift', () => ({ loadDriftingStores: vi.fn(async () => []) }))
vi.mock('@/lib/unmanned/load-gaps', () => ({ loadUnmannedGaps: vi.fn(async () => []) }))
vi.mock('@/lib/unmanned/materialize', async (orig) => ({
  ...(await orig<object>()),
  materializeUnmannedReviewsForPeriod: vi.fn(async () => ({})),
}))
vi.mock('@/lib/unmanned/materialize-guard', () => ({
  isRecentlyMaterialized: () => false,
  markMaterialized: () => {},
}))
vi.mock('@/app/dashboard/reports/securityassistant/_shared/manhour-deviation-loader', () => ({ loadManhourDeviationData: vi.fn() }))
vi.mock('@/components/reports/ManhoursDeviationView', () => ({ default: function ManhoursDeviationView() { return null } }))
vi.mock('@/components/admin/queue-page/QueueOptimisticContext', () => ({
  QueueOptimisticProvider: function QueueOptimisticProvider({ children }: { children: ReactNode }) { return children },
}))
vi.mock('@/app/dashboard/admin/manhour/manpower-deviation/ManpowerDeviationShellClient', () => ({
  default: function ManpowerDeviationShellClient() { return null },
}))
vi.mock('@/app/dashboard/admin/manhour/manpower-deviation/AllStreamsDashboard', () => ({
  default: function AllStreamsDashboard() { return null },
}))
vi.mock('@/app/dashboard/admin/manhour/manpower-deviation/FilterBar', () => ({ default: function FilterBar() { return null } }))
vi.mock('@/app/dashboard/admin/manhour/manpower-deviation/StreamTabs', () => ({ default: function StreamTabs() { return null } }))

import Page from '../page'

function findByName(node: ReactNode, name: string): ReactElement | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const n of node) { const f = findByName(n, name); if (f) return f }
    return null
  }
  const el = node as ReactElement<{ children?: ReactNode }>
  if (typeof el.type === 'function' && (el.type as { name?: string }).name === name) return el
  return findByName(el.props?.children, name)
}

async function render(roles: string[], type?: string) {
  viewerRoles = roles
  return (await Page({ searchParams: Promise.resolve(type ? { type } : {}) })) as ReactElement
}

async function shellIsAdmin(roles: string[], type: string, stream: string) {
  const el = findByName(await render(roles, type), 'ManpowerDeviationShellClient')
  expect(el, 'shell rendered').not.toBeNull()
  const props = el!.props as { stream: string; isAdmin: boolean }
  expect(props.stream).toBe(stream)
  return props.isAdmin
}

async function dashboard(roles: string[], type?: string) {
  const el = findByName(await render(roles, type), 'AllStreamsDashboard')
  expect(el, 'dashboard rendered').not.toBeNull()
  return el!.props as { isAdmin: boolean; feedEntries: { key: string; targetLabel?: string }[] }
}

beforeEach(() => {
  viewerRoles = []
  auditLimits = []
  auditResourceIds = []
  reviewedAtReads = []
  tables = {
    profiles: () => ({ data: { status: 'active', roles: viewerRoles } }),
    clients: () => ({ data: [{ id: 'c-1', name: 'McDonalds' }] }),
    detachments: () => ({
      data: [{ id: 'd-visible', name: 'Visible Store', client_id: 'c-1', sa_name_raw: null, duty_ds_end: null, duty_ns_end: null, clients: { name: 'McDonalds' } }],
    }),
    // Two feed rows: x1 belongs to a detachment outside the viewer's scope, x2 to the visible one.
    audit_log: () => ({
      data: [
        { id: 'a1', actor_id: null, action: 'deviation.extension.review', resource_type: 'duty_extensions', resource_id: 'x1', created_at: '2026-10-05T10:00:00Z' },
        { id: 'a2', actor_id: null, action: 'deviation.extension.review', resource_type: 'duty_extensions', resource_id: 'x2', created_at: '2026-10-05T09:00:00Z' },
      ],
    }),
    // The scoped candidate read (non-admin feed, #2504) is the only duty_extensions query that uses .not();
    // it returns both ids here so the page's fail-closed enrichment filter still has to drop x1.
    duty_extensions: (calls) => (calls.some((c) => c.op === 'in' && c.args[0] === 'id')
      ? {
          data: [
            { id: 'x1', detachment_id: 'd-hidden', employees: { full_name: 'Hidden Guard' } },
            { id: 'x2', detachment_id: 'd-visible', employees: { full_name: 'Visible Guard' } },
          ],
        }
      : calls.some((c) => c.op === 'not') ? { data: [{ id: 'x1' }, { id: 'x2' }] } : {}),
  }
})

const TIER_ROLES = [['department_manager'], ['super_admin']]

describe('Manpower Deviation page (event-stream tabs) — admin tier is decided by isAdminRole', () => {
  describe.each([
    ['extensions', 'extension'],
    ['undertime', 'undertime'],
    ['unmanned', 'unmanned'],
  ])('?type=%s shell', (type, stream) => {
    it.each(TIER_ROLES)('%s-only (no admin role) gets isAdmin=true', async (role) => {
      expect(await shellIsAdmin([role], type, stream)).toBe(true)
    })

    it('a supervisor gets isAdmin=false', async () => {
      expect(await shellIsAdmin(['supervisor'], type, stream)).toBe(false)
    })
  })

  describe('All-streams dashboard', () => {
    it.each(TIER_ROLES)('%s-only (no admin role) gets isAdmin=true, feed LIMIT 10, and an unfiltered feed', async (role) => {
      const props = await dashboard([role])
      expect(props.isAdmin).toBe(true)
      expect(auditLimits).toEqual([10])
      expect(props.feedEntries.map((e) => e.targetLabel)).toEqual(['Hidden Guard', 'Visible Guard'])
    })

    it('a supervisor gets isAdmin=false, feed LIMIT 30, and only feed rows in their accessible detachments', async () => {
      const props = await dashboard(['supervisor'])
      expect(props.isAdmin).toBe(false)
      expect(auditLimits).toEqual([30])
      expect(auditResourceIds).toEqual([['x1', 'x2']])
      expect(props.feedEntries.map((e) => e.targetLabel)).toEqual(['Visible Guard'])
    })

    // reviewer_id is ON DELETE SET NULL and accounts can be hard-deleted, so requiring a reviewer on the extension and
    // undertime reads drops a deleted reviewer's not-yet-audited reviews from the feed (#2515; their audit events still exist).
    it('a reviewed extension / undertime row whose reviewer was deleted (reviewer_id null) is still a feed candidate', async () => {
      await dashboard(['supervisor'])
      const reads = reviewedAtReads.filter((r) => r.table !== 'unmanned_post_reviews')
      expect(reads.map((r) => r.table).sort()).toEqual(['duty_extensions', 'undertime_reports'])
      for (const r of reads) {
        expect(r.calls, r.table).not.toContainEqual({ op: 'not', args: ['reviewer_id', 'is', null] })
      }
    })

    // The unmanned auto-close stamps reviewed_at with no reviewer_id and no audit event, so 15 auto-closed rows could
    // take every reviewed_at candidate slot and hide an SA's real review from the feed. The exclusion is by the auto-close
    // note marker (null-safe), not by reviewer_id, so a deleted reviewer's real review stays a candidate.
    it('the unmanned reviewed_at candidate read excludes auto-closed rows by their note marker, not by reviewer_id', async () => {
      await dashboard(['supervisor'])
      const r = reviewedAtReads.find((x) => x.table === 'unmanned_post_reviews')!
      expect(r.calls).not.toContainEqual({ op: 'not', args: ['reviewer_id', 'is', null] })
      expect(r.calls).toContainEqual({
        op: 'or',
        args: ['reviewer_id.not.is.null,reviewer_notes.is.null,reviewer_notes.not.like."[auto-close]*"'],
      })
    })

    it('?type=all renders the same dashboard', async () => {
      const props = await dashboard(['department_manager'], 'all')
      expect(props.isAdmin).toBe(true)
      expect(auditLimits).toEqual([10])
    })
  })
})
