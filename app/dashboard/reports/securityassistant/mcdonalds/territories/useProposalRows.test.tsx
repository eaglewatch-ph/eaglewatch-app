// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import type { ProposalRow } from '@/lib/sa-territories/proposals'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
const actions = vi.hoisted(() => ({
  setProposalRow: vi.fn(),
  clearProposalRows: vi.fn(),
  rebaseProposalRows: vi.fn(),
  revalidateTerritories: vi.fn(),
}))
vi.mock('./actions', () => actions)

import { useProposalRows } from './useProposalRows'

const sel = (id: string, rows: ProposalRow[] = []) => ({ proposal: { id }, rows })
const row: ProposalRow = { detachmentId: 's1', proposedEmployeeId: 'b', proposedSaLabel: null, baseEmployeeIds: ['a'] }

beforeEach(() => {
  for (const fn of Object.values(actions)) fn.mockReset()
  actions.revalidateTerritories.mockResolvedValue({ ok: true, data: { revalidated: true } })
  refresh.mockReset()
  toast.error.mockReset()
  stubPing()
})
afterEach(() => {
  cleanup()
  resetSafeRefresh()
})

describe('useProposalRows rejected calls (h34)', () => {
  it('a rejected write refreshes once through the safe refresh when the server answers', async () => {
    actions.setProposalRow.mockRejectedValue(new Error('boom'))
    const selected = sel('p1')
    const { result } = renderHook(() => useProposalRows(selected, 'p1'))
    await act(async () => {
      expect(await result.current.setRow('s1', { employeeId: 'b' })).toBe(false)
    })
    expect(result.current.error?.message).toMatch(/failed/)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected write with the server unreachable does not refresh: the connection toast shows and the error text stays', async () => {
    stubPing({ reachable: false })
    actions.setProposalRow.mockRejectedValue(new Error('boom'))
    const selected = sel('p1')
    const { result } = renderHook(() => useProposalRows(selected, 'p1'))
    await act(async () => {
      expect(await result.current.setRow('s1', { employeeId: 'b' })).toBe(false)
    })
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(result.current.error?.message).toMatch(/It may already be saved/)
  })
})

describe('useProposalRows target guards', () => {
  it('R1-B2: refuses every write while the proposal shown differs from the one whose rows are loaded', async () => {
    const selected = sel('p1')
    const { result } = renderHook(() => useProposalRows(selected, 'p2'))
    await act(async () => {
      expect(await result.current.rebase()).toBeNull()
      expect(await result.current.revert(['s1'], null)).toBe(false)
      expect(await result.current.setRow('s1', { employeeId: 'b' })).toBe(false)
    })
    expect(actions.rebaseProposalRows).not.toHaveBeenCalled()
    expect(actions.clearProposalRows).not.toHaveBeenCalled()
    expect(actions.setProposalRow).not.toHaveBeenCalled()
  })

  it('R1-B2: writes when the shown id matches the loaded one', async () => {
    actions.setProposalRow.mockResolvedValue({ ok: true, data: { proposalId: 'p1', row } })
    const selected = sel('p1')
    const { result } = renderHook(() => useProposalRows(selected, 'p1'))
    await act(async () => {
      expect(await result.current.setRow('s1', { employeeId: 'b' })).toBe(true)
    })
    expect(actions.setProposalRow).toHaveBeenCalledWith(expect.objectContaining({ proposalId: 'p1' }), { revalidate: false })
  })

  it('R1-B1: a write pinned to a proposal id is refused once another proposal is the loaded one', async () => {
    const selected = sel('p2')
    const { result } = renderHook(() => useProposalRows(selected, 'p2'))
    await act(async () => {
      expect(await result.current.setRow('s1', { employeeId: 'b' }, 'p1')).toBe(false)
      expect(result.current.isCurrent('p1')).toBe(false)
      expect(result.current.isCurrent('p2')).toBe(true)
    })
    expect(actions.setProposalRow).not.toHaveBeenCalled()
  })
})
