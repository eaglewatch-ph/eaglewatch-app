// Owner decision 2026-10-07: only SAs and the admin tier may FILE an Other Activity. A
// supervisor who is not an SA still VIEWS the list, but the page must hide every way into
// /new: the "+ New Activity" button, the draft-resume pill, and (via canFile) the
// dashboard's empty-state link.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement, ReactNode } from 'react'

let viewerRoles: string[] = ['sa']

vi.mock('@/lib/auth', () => ({ getAuthUser: vi.fn(async () => ({ id: 'u-viewer' })) }))
vi.mock('@/lib/settings/get-display-prefs', () => ({ getCurrentUserRoles: vi.fn(async () => viewerRoles) }))
// The section-view gate (PR C) has its own tests (sa-pages-section-gate + require); here only the page's own logic is under test.
vi.mock('@/lib/admin-rbac/require', async (orig) => ({
  ...(await orig<object>()),
  requireSectionViewPage: vi.fn(async () => ({})),
}))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`) } }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: () => {
      const chain: any = new Proxy({}, {
        get: (_, prop) => prop === 'then'
          ? (res: (v: unknown) => unknown) => res({ data: [], count: 0, error: null })
          : () => chain,
      })
      return chain
    },
  })),
}))
vi.mock('../OtherActivitiesDashboard', () => ({ default: function OtherActivitiesDashboard() { return null } }))
vi.mock('../OtherActivitiesFilterBar', () => ({ default: function OtherActivitiesFilterBar() { return null } }))
vi.mock('@/components/forms/DraftResumePill', () => ({ default: function DraftResumePill() { return null } }))

import SAOtherActivitiesListPage from '../page'

const NEW_HREF = '/dashboard/reports/securityassistant/inspection/other/new'

function walk(node: ReactNode, visit: (el: ReactElement) => void): void {
  if (Array.isArray(node)) { node.forEach((n) => walk(n, visit)); return }
  if (!node || typeof node !== 'object' || !('props' in node)) return
  const el = node as ReactElement<{ children?: ReactNode }>
  visit(el)
  walk(el.props.children, visit)
}

async function render() {
  const tree = await SAOtherActivitiesListPage({ searchParams: Promise.resolve({}) })
  const found = { canFile: undefined as boolean | undefined, newLink: false, pill: false }
  walk(tree, (el) => {
    const p = el.props as Record<string, unknown>
    const name = typeof el.type === 'function' ? el.type.name : ''
    if (name === 'OtherActivitiesDashboard') found.canFile = p.canFile as boolean
    if (name === 'DraftResumePill') found.pill = true
    if (p.href === NEW_HREF && name !== 'DraftResumePill') found.newLink = true
  })
  return found
}

beforeEach(() => { viewerRoles = ['sa'] })

describe('Other Activities list page — filing entry points', () => {
  it.each([[['supervisor']], [['guard', 'supervisor']], [['guard']]])(
    'hides every filing entry point from %j',
    async (roles) => {
      viewerRoles = roles
      expect(await render()).toEqual({ canFile: false, newLink: false, pill: false })
    },
  )

  it.each([[['sa']], [['guard', 'supervisor', 'sa']], [['admin']], [['super_admin']], [['department_manager']]])(
    'shows them to %j',
    async (roles) => {
      viewerRoles = roles
      expect(await render()).toEqual({ canFile: true, newLink: true, pill: true })
    },
  )
})
