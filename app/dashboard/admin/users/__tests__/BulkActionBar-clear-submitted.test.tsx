// BulkActionBar clears only the rows a bulk action was SUBMITTED for, once its refresh is issued. The refresh sits behind a reachability probe (and a toast
// Retry), so rows ticked while it is pending must stay selected: a handler that cleared the live selection (onClear, or read selectedIds inside the
// callback) would silently drop rows the admin never acted on.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import { resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { PING_URL } from '@/lib/ui/safe-refresh'

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }) }))

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), dismiss: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

const actions = vi.hoisted(() => ({ bulkDeleteAccounts: vi.fn(), bulkAssignRole: vi.fn(), bulkPromoteToAdmin: vi.fn() }))
vi.mock('../actions', () => actions)

import BulkActionBar from '../BulkActionBar'

const done = { ok: 2, skipped: 0, failed: 0, errors: [] as string[] }
const onClear = vi.fn()
const onClearIds = vi.fn()

// The reachability probe stays pending until the test releases it: the window in which the admin can tick more rows.
let releasePing: () => void
beforeEach(() => {
  vi.clearAllMocks()
  const pending = new Promise<Response>((resolve) => { releasePing = () => resolve({ ok: true, status: 204 } as Response) })
  vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
    if (String(input) === PING_URL) return pending
    throw new TypeError('unexpected fetch')
  }))
  actions.bulkDeleteAccounts.mockResolvedValue(done)
  actions.bulkAssignRole.mockResolvedValue(done)
  actions.bulkPromoteToAdmin.mockResolvedValue(done)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

const bar = (ids: string[], action: 'delete' | 'assign-role') => (
  <BulkActionBar action={action} selectedIds={ids} onClear={onClear} onClearIds={onClearIds} canPromote />
)

describe('BulkActionBar — the selection cleared after a bulk action', () => {
  it.each([
    ['Assign role', 'assign-role', 'Apply', 'Assign role', () => actions.bulkAssignRole, [['A', 'B'], 'guard']],
    ['Make admin', 'assign-role', 'Make admin', 'Make admin', () => actions.bulkPromoteToAdmin, [['A', 'B']]],
    ['Delete', 'delete', 'Delete 2 accounts', 'Delete 2', () => actions.bulkDeleteAccounts, [[{ id: 'A', formSubmittedAt: null }, { id: 'B', formSubmittedAt: null }]]],
  ] as const)('%s: only the submitted rows leave the selection, even when another row was ticked during the probe', async (_n, action, trigger, confirm, fn, sent) => {
    const { rerender } = render(bar(['A', 'B'], action))
    fireEvent.click(screen.getByRole('button', { name: trigger }))
    fireEvent.click(await screen.findByRole('button', { name: confirm }))
    await waitFor(() => expect(fn()).toHaveBeenCalledTimes(1))
    // The action got exactly the rows that were ticked at click time (a handler sending fewer than it later clears would drop un-acted rows).
    expect(fn()).toHaveBeenCalledWith(...sent)
    // The probe is still pending: the admin ticks C.
    rerender(bar(['A', 'B', 'C'], action))
    expect(onClearIds).not.toHaveBeenCalled()
    await act(async () => { releasePing() })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(onClearIds).toHaveBeenCalledTimes(1)
    expect(onClearIds).toHaveBeenCalledWith(['A', 'B'])
    expect(onClear).not.toHaveBeenCalled()
  })
})
