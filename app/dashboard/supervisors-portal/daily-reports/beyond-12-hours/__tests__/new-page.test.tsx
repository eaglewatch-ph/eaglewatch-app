import type { ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The portal "new Beyond 12 report" page: every branch renders inside ShellOwnerGate (the service worker caches this path by
// pathname), a detachment outside the caller's coverage is refused BEFORE any query runs, a covered one gets the form for it.

const DET = '11111111-1111-4111-8111-111111111111'
const OTHER = '99999999-9999-4999-8999-999999999999'
const from = vi.fn()
let detRow: { id: string; name: string } | null
let rosterError: unknown

vi.mock('@/lib/auth', () => ({
  requireSupervisorOrAdminPage: async () => ({ isAdmin: false, detachmentIds: [DET] }),
  getAuthUser: async () => ({ id: 'user-1' }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-14', getRequestNow: () => 1_763_085_600_000 }))
vi.mock('@/components/offline/ShellOwnerGate', () => ({ default: () => null }))
vi.mock('@/components/beyond-12/Beyond12Form', () => ({ default: () => null }))
vi.mock('@/components/supervisors-portal/EmptyState', () => ({ default: () => null }))
vi.mock('@/components/supervisors-portal/PickDetachment', () => ({ default: () => null }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      from(table)
      const data = table === 'detachments' ? detRow : table === 'employees' ? [{ id: 'g-1', full_name: 'Synthetic Cruz', guard_code: 'G-1' }] : { full_name: 'Synthetic Supervisor' }
      const c: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'in', 'order']) c[m] = () => c
      c.single = async () => ({ data, error: null })
      c.maybeSingle = async () => ({ data, error: null })
      c.then = (res: (v: unknown) => unknown) => res({ data, error: table === 'employees' ? rosterError : null })
      return c
    },
  }),
}))

import Page from '../new/page'
import ShellOwnerGate from '@/components/offline/ShellOwnerGate'
import Beyond12Form from '@/components/beyond-12/Beyond12Form'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import PickDetachment from '@/components/supervisors-portal/PickDetachment'

const render = (det?: string) => Page({ searchParams: Promise.resolve(det ? { det } : {}) }) as Promise<ReactElement<any>>
const inner = (tree: ReactElement<any>) => {
  expect(tree.type).toBe(ShellOwnerGate) // EVERY branch sits inside the gate
  expect(tree.props.userId).toBe('user-1')
  return tree.props.children as ReactElement<any>
}

beforeEach(() => { from.mockClear(); detRow = { id: DET, name: 'Synthetic Site' }; rosterError = null })

describe('portal new Beyond 12 page', () => {
  it('no detachment picked: the picker, inside the gate, and no query', async () => {
    const child = inner(await render())
    expect(child.type).toBe(PickDetachment)
    expect(from).not.toHaveBeenCalled()
  })

  it('a detachment outside the caller\'s coverage: Access denied inside the gate, and neither the detachment nor the roster is queried', async () => {
    const child = inner(await render(OTHER))
    expect(child.type).toBe(EmptyState)
    expect(child.props.title).toBe('Access denied')
    expect(from).not.toHaveBeenCalled()
  })

  it('a covered detachment that cannot be read: "Detachment not found" inside the gate, no roster query', async () => {
    detRow = null
    const child = inner(await render(DET))
    expect(JSON.stringify(child)).toContain('Detachment not found.')
    expect(from).not.toHaveBeenCalledWith('employees')
  })

  it('a covered detachment renders the form for that detachment, with its roster and the filer\'s name', async () => {
    const child = inner(await render(DET))
    expect(child.type).toBe(Beyond12Form)
    expect(child.props).toMatchObject({
      mode: 'new', detachmentId: DET, detachmentName: 'Synthetic Site', userId: 'user-1', todayPht: '2026-11-14', nowMs: 1_763_085_600_000,
      defaultReportedBy: 'Synthetic Supervisor', rosterGuards: [{ id: 'g-1', full_name: 'Synthetic Cruz', guard_code: 'G-1' }],
    })
    expect(from).toHaveBeenCalledWith('employees')
  })

  it('a roster read error throws a fixed message', async () => {
    rosterError = { message: 'secret' }
    await expect(render(DET)).rejects.toThrow('Could not load the guards of this detachment.')
  })
})
