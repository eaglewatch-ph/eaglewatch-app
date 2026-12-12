import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'

// setClientExamPeriodOpen no longer revalidatePath — ExamSummaryClient.toggleQuarter's
// router.refresh() is the ONLY repaint on the one path that writes (res.ok); a returned
// error (pre-write / upsert failed) shows the message and does not refresh.
const { setOpen, saveCell, refresh, push } = vi.hoisted(() => ({
  setOpen: vi.fn(), saveCell: vi.fn(), refresh: vi.fn(), push: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push }),
  usePathname: () => '/dashboard/reports/securityassistant/mcdonalds/exam-summary',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/link', () => ({ default: (p: { href: string; children: React.ReactNode }) => <a href={p.href}>{p.children}</a> }))
vi.mock('../actions', () => ({ saveClientExamCell: saveCell, setClientExamPeriodOpen: setOpen }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
vi.mock('@/components/shortcuts/ShortcutsContext', () => ({ useShortcutSection: () => {} }))
vi.mock('@/components/print/PrintOnlyHeader', () => ({ default: () => null }))

import ExamSummaryClient from '../ExamSummaryClient'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'
import type { ExamSummaryPayload } from '@/lib/client-exams/types'

const payload = {
  periodKey: '2026-Q3', periodLabel: '3rd QTR 2026', quarterKeys: ['2026-Q2', '2026-Q3'], closedRequest: null,
  closedRequestLabel: null, canManagePeriods: true, manageableQuarters: ['2026-Q2', '2026-Q3'], defs: [], groups: [],
  stats: {
    guards: 0, encodedComplete: 0, gadcAvgPct: null, gadcPassRate: null, gadcEncodedCells: 0, appTakenGuards: 0,
    appAvgPct: null, appPassRate: null, gapGuards: 0, noAccountGuards: 0,
  },
  supervisors: [], supervisedStoreCounts: {}, saFilter: 'all', rowFilter: 'all', isAdmin: true, canEdit: true,
  scopedStoreCount: 0, totalStoreCount: 0, emptyScope: false,
} as unknown as ExamSummaryPayload

// Click inside an awaited act(): the handler's async continuation (the mocked action resolving,
// busy flags, the message) then lands inside act instead of between awaits.
async function click(el: HTMLElement) {
  await act(async () => { fireEvent.click(el) })
}

async function openManager() {
  render(<ExamSummaryClient payload={payload} />)
  await click(screen.getByRole('button', { name: /Manage quarters/ }))
  // Q2 row: "Close" (two quarters open, so not blocked).
  const list = await screen.findByText('Quarters shown on this page')
  return list.closest('div') as HTMLElement
}

beforeEach(() => { vi.clearAllMocks(); stubPing() })
afterEach(() => { resetSafeRefresh() })

describe('ExamSummaryClient.toggleQuarter refresh', () => {
  it('toggle ok → refresh ×1', async () => {
    setOpen.mockResolvedValue({ ok: true, message: '2nd QTR 2026 closed.', openPeriods: ['2026-Q3'] })
    await openManager()
    await click(screen.getAllByRole('button', { name: 'Close' })[0])
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(setOpen).toHaveBeenCalledWith({ period: '2026-Q2', isOpen: false })
    await waitFor(() => expect(screen.queryByText('…')).toBeNull())
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('toggle returns an error → message shown, refresh ×0', async () => {
    setOpen.mockResolvedValue({ error: 'Could not close that quarter. Please try again.' })
    await openManager()
    await click(screen.getAllByRole('button', { name: 'Close' })[0])
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Could not close that quarter/))
    expect(refresh).not.toHaveBeenCalled()
  })

  // The action returns the raw rateLimitError shape ({ error: 'rate_limit_exceeded', message, retryAfter }): the readable text must show, never the code (#2485).
  it('toggle is rate limited → the readable message shows, never the raw code, refresh ×0', async () => {
    setOpen.mockResolvedValue({ error: 'rate_limit_exceeded', message: 'Try again in 5 minutes.', retryAfter: 300 })
    await openManager()
    await click(screen.getAllByRole('button', { name: 'Close' })[0])
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Try again in 5 minutes.'))
    expect(screen.getByRole('alert').textContent).not.toContain('rate_limit_exceeded')
    expect(refresh).not.toHaveBeenCalled()
  })

  // A REJECTED call (network drop / deploy / crash) may already have written the quarter
  // flag, and the action no longer revalidates: message, busy cleared, repaint once.
  it('toggle REJECTS → message shown, busy cleared, buttons re-enabled, refresh ×1', async () => {
    setOpen.mockRejectedValue(new Error('network down'))
    await openManager()
    await click(screen.getAllByRole('button', { name: 'Close' })[0])
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Quarter change failed — check your connection and try again\./))
    await waitFor(() => expect(screen.queryByText('…')).toBeNull())
    for (const b of screen.getAllByRole('button', { name: 'Close' })) expect((b as HTMLButtonElement).disabled).toBe(false)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('toggle REJECTS as signed out → the signed-out note shows, busy cleared, refresh ×0 (a signed-out refresh would redirect to /login)', async () => {
    setOpen.mockRejectedValue(new Error(SIGNED_OUT_BODY))
    await openManager()
    await click(screen.getAllByRole('button', { name: 'Close' })[0])
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(SIGNED_OUT_NOTE))
    await waitFor(() => expect(screen.queryByText('…')).toBeNull())
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('toggle REJECTS with the server unreachable → message stays, no refresh, the connection toast shows', async () => {
    stubPing({ reachable: false })
    setOpen.mockRejectedValue(new Error('network down'))
    await openManager()
    await click(screen.getAllByRole('button', { name: 'Close' })[0])
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Quarter change failed — check your connection and try again\./))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toMatch(/Quarter change failed/)
  })
})
