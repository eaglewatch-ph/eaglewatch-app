import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, act, fireEvent, screen, waitFor } from '@testing-library/react'
import { dialog, dialogBtn, clickWhenEnabled } from '@/__tests__/helpers/confirm-dialog'
import { OVERDUE_TAXONOMY } from '@/lib/accessibility/config'

const push = vi.fn()
const replace = vi.fn()
const refresh = vi.fn()
const noteServerReached = vi.fn()
const safeRefresh = vi.fn()
// useSearchParams stays on the OLD query for the whole test: that is the lag a pending navigation causes.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace, refresh }),
  usePathname: () => '/dashboard/admin/deployment/accessibility',
  useSearchParams: () => new URLSearchParams('tab=overdue&detachment=d1&q=cruz'),
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('@/lib/ui/safe-refresh', async (orig) => ({ ...(await orig<typeof import('@/lib/ui/safe-refresh')>()), noteServerReached: () => noteServerReached(), useSafeRefresh: () => safeRefresh }))
vi.mock('../nudge-actions', () => ({ nudgeOverdueUsers: vi.fn(), nudgeOneOverdueUser: vi.fn() }))
vi.mock('@/components/admin/queue-page/ExportCsvButton', () => ({ default: () => null }))
vi.mock('@/components/admin/queue-page/BulkResultDialog', () => ({ default: () => null }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))

import OverdueTabClient from '../OverdueTabClient'
import { nudgeOverdueUsers, nudgeOneOverdueUser } from '../nudge-actions'
import type { OverdueRow } from '@/lib/accessibility/loader'

const row = (over: Partial<OverdueRow> = {}): OverdueRow => ({
  id: 'a1', email: 'g1@example.test', accountIds: ['a1'], accountEmails: ['g1@example.test'], guardName: 'Test Guard', guardCode: 'G-001',
  detachmentId: null, detachmentName: 'Alpha', lastSubmittedAt: '2026-10-01T00:00:00Z', daysOverdue: 40, lastNudgedAt: null, emailFailed: false,
  status: 'overdue', employeeId: null, lastSeenAt: null, lastSignInAt: null, lastSignInUnknown: false, ...over,
})
const section = (rows: OverdueRow[]) => ({ taxonomy: OVERDUE_TAXONOMY[1], rows, totalRows: rows.length, page: 1, perPage: 15, prevHref: null, nextHref: null })
const base = { totalOverdue: 2, sort: null, q: '', canEdit: false, canViewEmployees: false, activeDetachment: null, activeDetachmentName: null }
const renderClient = (over: Partial<React.ComponentProps<typeof OverdueTabClient>> = {}) => render(<OverdueTabClient sections={[section([row()])]} {...base} {...over} />)
const lastQuery = (fn: typeof push) => new URLSearchParams(String(fn.mock.calls.at(-1)?.[0]).split('?')[1])

beforeEach(() => { vi.clearAllMocks() })

// Failure caught (#2592): the chip's X / Clear all were hrefs built at render from the stale query, so clicking them while a sort change was
// still navigating dropped that sort.
describe('OverdueTabClient clearing the detachment filter', () => {
  it('#2592 clearing the detachment chip after a sort change keeps the new sort', async () => {
    renderClient({ activeDetachment: 'd1', activeDetachmentName: 'Alpha' })
    await act(async () => { fireEvent.click(screen.getAllByTitle('Sort by Guard')[0]) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove Detachment: Alpha filter' })) })
    const q = lastQuery(push)
    expect(q.get('sort')).toBe('guardName:asc')
    expect(q.has('detachment')).toBe(false)
  })

  // Failure caught (R1-B4): every chip's X blanked the search box (the key was ignored), while ?q= still filtered the list.
  it('clearing the detachment chip leaves what is typed in the search box; clearing the search chip empties it', async () => {
    renderClient({ q: 'cruz', activeDetachment: 'd1', activeDetachmentName: 'Alpha' })
    const box = screen.getByRole('searchbox', { name: 'Search guard name or code…' }) as HTMLInputElement
    expect(box.value).toBe('cruz')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove Detachment: Alpha filter' })) })
    expect(box.value).toBe('cruz')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove “cruz” filter' })) })
    expect(box.value).toBe('')
  })

  it('#2592 Clear all after a sort change keeps the new sort too', async () => {
    renderClient({ activeDetachment: 'd1', activeDetachmentName: 'Alpha' })
    await act(async () => { fireEvent.click(screen.getAllByTitle('Sort by Guard')[0]) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Clear all filters' })) })
    const q = lastQuery(push)
    expect(q.get('sort')).toBe('guardName:asc')
    expect(q.has('detachment')).toBe(false)
  })

  // Failure caught: a search with no detachment showed no chip and no Clear all (the summary only existed for a detachment), and Clear all
  // cleared the detachment but left the search on.
  it('a search with no detachment still gets a summary line with its chip', () => {
    renderClient({ q: 'cruz' })
    expect(screen.getByRole('button', { name: 'Remove “cruz” filter' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Remove Detachment/ })).toBeNull()
  })

  it('a search alone shows a chip, and Clear all drops the search and the detachment in one write', async () => {
    renderClient({ q: 'cruz', activeDetachment: 'd1', activeDetachmentName: 'Alpha' })
    expect(screen.getByRole('button', { name: 'Remove “cruz” filter' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Remove Detachment: Alpha filter' })).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Clear all filters' })) })
    expect(push).toHaveBeenCalledTimes(1)
    const q = lastQuery(push)
    expect(q.has('q')).toBe(false)
    expect(q.has('detachment')).toBe(false)
  })
})

// Failure caught: the nudge actions already revalidate the page, so a refresh of our own after a successful reminder was a second full render plus
// a connection probe that could toast "can't reach the server" about a reminder that had just succeeded (h21: never pair revalidation with refresh).
describe('OverdueTabClient after a successful reminder', () => {
  it('a row Send reminder does not refresh; it only clears the connection warning', async () => {
    vi.mocked(nudgeOneOverdueUser).mockResolvedValue({ ok: true, applied: 1, skipped: [], failed: 0 })
    renderClient({ canEdit: true })
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Send reminder to Test Guard' })[0]) })
    expect(nudgeOneOverdueUser).toHaveBeenCalledWith(['a1'])
    expect(refresh).not.toHaveBeenCalled()
    expect(safeRefresh).not.toHaveBeenCalled()
    expect(noteServerReached).toHaveBeenCalledTimes(1)
  })

  // Failure caught: a reminder to every ticked guard went out with no question asked, and Cancel on the question must send nothing.
  it('Send reminder to selected asks first; confirming runs the action once without a refresh, Cancel runs nothing', async () => {
    vi.mocked(nudgeOverdueUsers).mockResolvedValue({ ok: true, applied: 1, skipped: [], failed: 0 })
    renderClient({ canEdit: true })
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Test Guard' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Send reminder to selected' }))
    await dialog()
    fireEvent.click(await dialogBtn('Cancel'))
    expect(nudgeOverdueUsers).not.toHaveBeenCalled()
    // The bar's button stays disabled until the cancelled run settles (busy clears a tick after Cancel).
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Send reminder to selected' }))
    await dialog()
    await act(async () => { fireEvent.click(await dialogBtn('Send reminder')) })
    expect(nudgeOverdueUsers).toHaveBeenCalledTimes(1)
    expect(nudgeOverdueUsers).toHaveBeenCalledWith({ userIds: ['a1'] })
    expect(refresh).not.toHaveBeenCalled()
    expect(safeRefresh).not.toHaveBeenCalled()
    expect(noteServerReached).toHaveBeenCalledTimes(1)
  })

  // Failure caught (R1-B2): a rejected reminder request never settled the bar's pending promise, so "Send reminder to selected" stayed disabled
  // with no message.
  it('a rejected Send reminder to selected request shows a failure and frees the bar', async () => {
    vi.mocked(nudgeOverdueUsers).mockRejectedValue(new Error('network'))
    renderClient({ canEdit: true })
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Test Guard' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Send reminder to selected' }))
    await dialog()
    await act(async () => { fireEvent.click(await dialogBtn('Send reminder')) })
    expect(await screen.findByText(/Sending the reminder failed/)).toBeTruthy()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Send reminder to selected' }) as HTMLButtonElement).disabled).toBe(false))
    // Failure caught (R2-B1): the send may have landed with only its response lost; without one re-read "Last reminded" stays stale and staff resend.
    expect(safeRefresh).toHaveBeenCalledTimes(1)
  })

  // Failure caught (R2-B1): a signed-out rejection must not refresh (a session-less refresh redirects to /login and loses the page).
  it('a signed-out Send reminder to selected rejection frees the bar without a refresh', async () => {
    vi.mocked(nudgeOverdueUsers).mockRejectedValue(Object.assign(new Error('Signed out.'), { digest: 'EW_SIGNED_OUT' }))
    renderClient({ canEdit: true })
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
    fireEvent.click(screen.getAllByRole('checkbox', { name: 'Select Test Guard' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Send reminder to selected' }))
    await dialog()
    await act(async () => { fireEvent.click(await dialogBtn('Send reminder')) })
    expect(await screen.findByText(/signed out/i)).toBeTruthy()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Send reminder to selected' }) as HTMLButtonElement).disabled).toBe(false))
    expect(safeRefresh).not.toHaveBeenCalled()
  })

  // Failure caught: the Remind-all confirm runs the action only from its own button, so a refresh re-added there would slip past the row and selected
  // cases above (and lint:safe-refresh). The hook is mocked to a spy: the real one probes with an unstubbed fetch that fails in jsdom.
  it('Remind all overdue guards asks first: Cancel sends nothing, confirming sends once and does not refresh', async () => {
    vi.mocked(nudgeOverdueUsers).mockResolvedValue({ ok: true, applied: 2, skipped: [], failed: 0 })
    renderClient({ canEdit: true })
    fireEvent.click(screen.getByRole('button', { name: 'Remind all overdue guards (2)' }))
    await dialog()
    fireEvent.click(await dialogBtn('Cancel'))
    expect(nudgeOverdueUsers).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Remind all overdue guards (2)' }))
    await dialog()
    await act(async () => { fireEvent.click(await dialogBtn('Remind all')) })
    expect(nudgeOverdueUsers).toHaveBeenCalledTimes(1)
    expect(nudgeOverdueUsers).toHaveBeenCalledWith({ userIds: 'all' })
    expect(refresh).not.toHaveBeenCalled()
    expect(safeRefresh).not.toHaveBeenCalled()
    expect(noteServerReached).toHaveBeenCalledTimes(1)
  })
})
