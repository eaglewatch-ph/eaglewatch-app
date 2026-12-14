import React from 'react'
import { describe, it, expect, vi } from 'vitest'

// Drives the page's ?tab=accessibility branch with a table-aware fake Supabase and reads the props the page hands to
// AccessibilityTab. Nothing is rendered: the tab and the profile shell are mocks that only carry their props.
const h = vi.hoisted(() => {
  const state = { count: { count: 0 as number | null, error: null as unknown, status: 200 } }
  const employee = { id: 'e1', full_name: 'Sample Guard', employee_type: 'guard', status: 'on_duty', guard_code: 'G1', user_id: null, linked_user_ids: [] }
  const fake = () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'neq', 'in', 'is', 'or', 'gte', 'lte', 'lt', 'gt', 'ilike', 'order', 'limit', 'range', 'not', 'contains', 'overlaps']) chain[m] = () => chain
      chain.maybeSingle = async () => ({ data: table === 'employees' ? employee : null, error: null, status: 200 })
      chain.single = chain.maybeSingle
      chain.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
        Promise.resolve(table === 'accessibility_reports' ? { data: null, ...state.count } : { data: [], error: null, status: 200, count: 0 }).then(ok, bad)
      return chain
    },
    rpc: async () => ({ data: [], error: null, status: 200 }),
  })
  return { state, fake }
})

vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('notFound') } }))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined, getAuthUser: async () => null }))
vi.mock('@/lib/page-titles', () => ({ employeeNameForTitle: async () => 'Sample Guard' }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => h.fake() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => h.fake() }))
vi.mock('../EmployeeProfile', () => ({ default: () => null }))
vi.mock('../accessibility/AccessibilityTab', () => ({ default: () => null }))
vi.mock('@/lib/employees/edit-history', () => ({ readEmployeeEditHistory: async () => ({ ok: true, entries: [], hasMore: false }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({ isAdmin: true, isSuperAdmin: false }), canEditSection: () => false, canViewSection: () => true }))
vi.mock('@/lib/accessibility/address-check/hr-loader', () => ({ loadAddressCheckHistory: async () => [] }))

import Page from '../page'
import AccessibilityTab from '../accessibility/AccessibilityTab'
import EmployeeProfile from '../EmployeeProfile'

type El = { type: unknown; props: Record<string, unknown> }
const findEl = (node: unknown, type: unknown): El | null => {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const c of node) { const f = findEl(c, type); if (f) return f } return null }
  const el = node as El
  if (el.type === type) return el
  return findEl(el.props?.children, type)
}

const accessibilityProps = async () => {
  const tree = await Page({ params: Promise.resolve({ id: 'e1' }), searchParams: Promise.resolve({ tab: 'accessibility' }) })
  const shell = findEl(tree, EmployeeProfile)
  const tab = findEl(shell?.props.accessibilityPanel, AccessibilityTab)
  if (!tab) throw new Error('page did not build the accessibility panel')
  return tab.props
}

// Failure caught: a head-count reply with no count (or one that never reached the server) read as "0 reports, Never
// confirmed, Overdue" instead of the load-failed state, because the null count was coerced to 0.
describe('profile page accessibility tab status', () => {
  it('deny: a head-count reply with count null (no error, status 200) sets statusFailed', async () => {
    h.state.count = { count: null, error: null, status: 200 }
    expect((await accessibilityProps()).statusFailed).toBe(true)
  })
  it('allow: a real zero count with status 200 is a confirmed zero, not a failure', async () => {
    h.state.count = { count: 0, error: null, status: 200 }
    const p = await accessibilityProps()
    expect(p.statusFailed).toBe(false)
    expect(p.reportCount).toBe(0)
  })
})
