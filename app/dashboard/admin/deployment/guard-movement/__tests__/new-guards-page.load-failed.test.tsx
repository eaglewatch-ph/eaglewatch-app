// The New Guards PAGE when a read fails: a "Couldn't load the new guards" state with Retry, never the stage chips with three
// zero counts (or every guard as "No record on file") built from a failed read.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { findElement } from '@/lib/__tests__/helpers/fake-profiles-db'

const m = vi.hoisted(() => ({ failTable: 'employees' as string | null }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const o: Record<string, unknown> = new Proxy({}, {
        get: (_t, prop) => {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown) =>
              Promise.resolve(table === m.failTable ? { data: null, error: { code: '08006' }, status: 0 } : { data: table === 'employees' ? [{ id: 'g-1', full_name: 'Guard One', status: 'new_guard', created_at: '2026-11-01T00:00:00Z' }] : [], error: null, status: 200 }).then(res)
          }
          return () => o
        },
      })
      return o
    },
  }),
}))
vi.mock('@/lib/auth', () => ({ getAuthUser: vi.fn(async () => ({ id: 'u1' })) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(async () => ({ isSuperAdmin: true })), canEditSection: () => true, canActOnAutoFiledResignation: () => false }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: vi.fn(async () => new Map()) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-29' }))
vi.mock('@/components/nav/GuardMovementTabBarLive', () => ({ default: () => null }))
vi.mock('@/components/movements/GuardMovementFilterControls', () => ({ default: () => null }))
vi.mock('../new-guards/NewGuardsNewItemsBanner', () => ({ NewGuardsNewItemsBanner: () => null }))
vi.mock('../new-guards/NewGuardsTabContent', () => ({ default: function NewGuardsTabContent() { return null } }))
const refresh = vi.fn(async () => {})
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => refresh }))

import Page from '../new-guards/page'
import NewGuardsTabContent from '../new-guards/NewGuardsTabContent'
import NewGuardsLoadFailed from '../new-guards/NewGuardsLoadFailed'

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('New Guards page — a failed read', () => {
  it.each(['employees', 'detachments', 'guard_movement_reports', 'employees_status_audit'])('a failed %s read shows the failed state, not the chips and list', async (table) => {
    // Catches: a failed read shown as three empty stages.
    m.failTable = table
    const tree = await Page({ searchParams: Promise.resolve({}) })
    expect(findElement(tree, (el) => el.type === NewGuardsLoadFailed)).not.toBeNull()
    expect(findElement(tree, (el) => el.type === NewGuardsTabContent)).toBeNull()
  })
})

describe('New Guards page — every read succeeds', () => {
  it('renders the tab content and no failed state (so the failed-state cases above prove something)', async () => {
    m.failTable = null
    const tree = await Page({ searchParams: Promise.resolve({}) })
    expect(findElement(tree, (el) => el.type === NewGuardsTabContent)).not.toBeNull()
    expect(findElement(tree, (el) => el.type === NewGuardsLoadFailed)).toBeNull()
  })
})

describe('NewGuardsLoadFailed', () => {
  it('says it could not load and offers Retry', () => {
    render(<NewGuardsLoadFailed />)
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load the new guards")
    screen.getByRole('button', { name: 'Retry' }).click()
    expect(refresh).toHaveBeenCalledTimes(1)
    cleanup()
  })
})
