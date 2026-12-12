// "SAs DO Overdue" card -> Sound-off tab, pre-filtered to one SA via ?sa_id=.
// The page validates the param, appends the SA to the dropdown options when
// they are not on duty (so the link never silently shows everyone), and hands
// the dashboard `initialSaId` + a `key` so a changed param remounts it. The
// server queries are NOT narrowed by SA: the stat cards stay global.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactElement } from 'react'

const ON_DUTY = [
  { id: 'aaaaaaaa-1111-4111-8111-111111111111', full_name: 'Ana On-Duty', area: 'NCR' },
]
const OFF_DUTY_SA = { id: 'bbbbbbbb-2222-4222-8222-222222222222', full_name: 'Berto Off-Duty', area: null }

let lookupRow: typeof OFF_DUTY_SA | null = OFF_DUTY_SA
const eqCalls: Array<[string, unknown]> = []
const otherCalls: Array<[string, string, unknown[]]> = []

// The section gate has its own tests (require-section-view-page, sa-pages-section-gate);
// this file is about the page's own role / scope behaviour.
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => ({ isAdmin: false, roles: [] })) }))
vi.mock('@/lib/auth', () => ({
  getAuthUser: vi.fn(async () => ({ id: 'u-admin' })),
  getMyProfile: vi.fn(async () => ({ id: 'u-admin', roles: ['admin'] })),
  getMyActiveRoles: vi.fn(async () => ['admin']),
  requireSaOrAdminPage: vi.fn(async () => ({ userId: 'u-admin', isAdmin: true })),
}))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`) },
}))

// Every builder chain resolves to the table's list; `.maybeSingle()` (the
// single-SA lookup) resolves to `lookupRow`.
function client() {
  return {
    from: (table: string) => {
      const list = table === 'employees' ? ON_DUTY : []
      const chain: any = new Proxy({}, {
        get: (_, prop) => {
          if (prop === 'then') return (res: (v: unknown) => unknown) => res({ data: list, error: null })
          if (prop === 'maybeSingle') return async () => ({ data: lookupRow, error: null })
          if (prop === 'eq') return (col: string, val: unknown) => { eqCalls.push([`${table}.${col}`, val]); return chain }
          if (prop === 'in' || prop === 'not') return (...args: unknown[]) => { otherCalls.push([table, String(prop), args]); return chain }
          return () => chain
        },
      })
      return chain
    },
  }
}
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => client()) }))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-10-05T00:00:00Z'),
  getRequestTodayPHT: () => '2026-10-05',
}))
vi.mock('@/components/nav/SoundoffInspectionHeader', () => ({ default: () => null }))
vi.mock('@/components/forms/DraftResumePill', () => ({ default: () => null }))
vi.mock('../SoundoffDashboard', () => ({ default: function SoundoffDashboard() { return null } }))

import SoundoffPage from '../(tabs)/page'
import { PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'

type Found = { props: Record<string, any>; key: string | null }
function findDashboard(node: unknown): Found | null {
  if (!node || typeof node !== 'object') return null
  const el = node as ReactElement<any>
  if (typeof el.type === 'function' && (el.type as { name?: string }).name === 'SoundoffDashboard') {
    return { props: el.props, key: el.key }
  }
  const kids = (el.props as { children?: unknown } | undefined)?.children
  for (const k of Array.isArray(kids) ? kids : [kids]) {
    const hit = findDashboard(k)
    if (hit) return hit
  }
  return null
}

const opts = (p: Record<string, any>) =>
  (p.saOptions as { id: string; full_name: string | null }[]).map(({ id, full_name }) => ({ id, full_name }))

async function render(sa_id?: string | string[]) {
  const tree = await SoundoffPage({ searchParams: Promise.resolve(sa_id === undefined ? {} : { sa_id }) })
  const found = findDashboard(tree)
  if (!found) throw new Error('SoundoffDashboard not found in page tree')
  return found
}

beforeEach(() => {
  lookupRow = OFF_DUTY_SA
  eqCalls.length = 0
  otherCalls.length = 0
})

describe('Sound-off page ?sa_id= pre-filter', () => {
  it('no param: no initial SA, options are just the on-duty SAs', async () => {
    const { props, key } = await render()
    expect(props.initialSaId).toBeUndefined()
    expect(opts(props)).toEqual([{ id: ON_DUTY[0].id, full_name: 'Ana On-Duty' }])
    expect(key).toBe('')
  })

  it('a valid sa_id that is already in the options seeds the filter without a lookup', async () => {
    const { props, key } = await render(ON_DUTY[0].id)
    expect(props.initialSaId).toBe(ON_DUTY[0].id)
    expect(props.saOptions).toHaveLength(1)
    expect(key).toBe(ON_DUTY[0].id)
    expect(eqCalls.some(([c]) => c === 'employees.id')).toBe(false)
  })

  it('a valid sa_id for an SA who is not on duty is appended to the options', async () => {
    const { props, key } = await render(OFF_DUTY_SA.id)
    expect(props.initialSaId).toBe(OFF_DUTY_SA.id)
    expect(opts(props)).toEqual([
      { id: ON_DUTY[0].id, full_name: 'Ana On-Duty' },
      { id: OFF_DUTY_SA.id, full_name: 'Berto Off-Duty' },
    ])
    expect(key).toBe(OFF_DUTY_SA.id)
    // the lookup is restricted to SAs
    expect(eqCalls).toContainEqual(['employees.id', OFF_DUTY_SA.id])
    expect(eqCalls).toContainEqual(['employees.employee_type', 'sa'])
  })

  it('a uuid that is not an SA is ignored', async () => {
    lookupRow = null
    const { props, key } = await render('33333333-3333-4333-8333-333333333333')
    expect(props.initialSaId).toBeUndefined()
    expect(props.saOptions).toHaveLength(1)
    expect(key).toBe('')
  })

  it.each([
    ['garbage', 'not-a-uuid'],
    ['sql-ish', "x' or 1=1 --"],
    ['empty', ''],
    ['repeated param', [ON_DUTY[0].id, OFF_DUTY_SA.id]],
  ])('%s is ignored (and never reaches a query)', async (_n, raw) => {
    const { props, key } = await render(raw as string | string[])
    expect(props.initialSaId).toBeUndefined()
    expect(props.saOptions).toHaveLength(1)
    expect(key).toBe('')
    expect(eqCalls.some(([c]) => c === 'employees.id')).toBe(false)
  })

  it('does not narrow the server queries by SA (stat cards stay global)', async () => {
    await render(OFF_DUTY_SA.id)
    // no .eq on sa_id, and no .in/.not on sa_id other than the pairing step's
    // own .in('sa_id', <ids of the 500 fetched starts>) which is derived from
    // the (unfiltered) starts, not from the linked SA
    expect(eqCalls.filter(([c]) => c.startsWith('sa_soundoffs.') && c.endsWith('sa_id'))).toEqual([])
    const saFilters = otherCalls.filter(([, , args]) => args[0] === 'sa_id')
    // Search every argument, flattened: .in('sa_id', [id]) carries it at [1],
    // but .not('sa_id', 'neq', id) / .filter('sa_id', 'eq', id) carry it at [2].
    const carriesLinkedId = (args: unknown[]) => args.flat(Infinity).includes(OFF_DUTY_SA.id)
    expect(saFilters.filter(([, , args]) => carriesLinkedId(args as unknown[]))).toEqual([])
    // the only queries that touch the linked id are the employees lookup
    expect(eqCalls.filter(([, v]) => v === OFF_DUTY_SA.id).map(([c]) => c)).toEqual(['employees.id'])
  })

  it('stat population (statSaOptions) is the on-duty list with or without a linked off-duty SA', async () => {
    const plain = await render()
    const linked = await render(OFF_DUTY_SA.id)
    const ids = (p: Record<string, any>) => (p.statSaOptions as { id: string }[]).map((o) => o.id)
    expect(ids(plain.props)).toEqual([ON_DUTY[0].id])
    expect(ids(linked.props)).toEqual([ON_DUTY[0].id])
    // ...while the dropdown still carries the linked SA
    expect(opts(linked.props).map((o) => o.id)).toEqual([ON_DUTY[0].id, OFF_DUTY_SA.id])
  })

  it('an uppercase uuid for an on-duty SA seeds the filter, with no duplicate option', async () => {
    const { props, key } = await render(ON_DUTY[0].id.toUpperCase())
    expect(props.initialSaId).toBe(ON_DUTY[0].id)
    expect(opts(props).map((o) => o.id)).toEqual([ON_DUTY[0].id])
    expect(key).toBe(ON_DUTY[0].id)
    expect(eqCalls.some(([c]) => c === 'employees.id')).toBe(false)
  })

  it('a mixed-case uuid for an off-duty SA is looked up lowercase and appended once', async () => {
    const mixed = OFF_DUTY_SA.id.slice(0, 10).toUpperCase() + OFF_DUTY_SA.id.slice(10)
    const { props } = await render(mixed)
    expect(eqCalls).toContainEqual(['employees.id', OFF_DUTY_SA.id])
    expect(props.initialSaId).toBe(OFF_DUTY_SA.id)
    expect(opts(props).map((o) => o.id)).toEqual([ON_DUTY[0].id, OFF_DUTY_SA.id])
  })

  it('the off-duty lookup excludes permanently separated SAs', async () => {
    await render(OFF_DUTY_SA.id)
    expect(otherCalls).toContainEqual([
      'employees', 'not', ['status', 'in', PERMANENT_OUT_STATUS_IN_LIST],
    ])
  })
})
