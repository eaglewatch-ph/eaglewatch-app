import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { backfill, undoBackfill, clearWin, terminate, undoClear, undoTerminate, notifySa, refresh, toastSuccess, toastWarning, toastError } = vi.hoisted(() => ({
  backfill: vi.fn(), undoBackfill: vi.fn(), clearWin: vi.fn(), terminate: vi.fn(), undoClear: vi.fn(), undoTerminate: vi.fn(), notifySa: vi.fn(), refresh: vi.fn(),
  toastSuccess: vi.fn(), toastWarning: vi.fn(), toastError: vi.fn(),
}))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: toastSuccess, warning: toastWarning, error: toastError, dismiss: vi.fn() } }))
vi.mock('@/app/dashboard/admin/master-lists/stores/backfill-window-actions', () => ({ backfillDutyWindows: backfill, undoBackfillDutyWindows: undoBackfill }))
vi.mock('@/app/dashboard/admin/master-lists/stores/dq-fix-actions', () => ({
  clearDutyWindow: clearWin, undoClearDutyWindow: undoClear,
  terminateDetachmentFromDq: terminate, undoTerminateDetachmentFromDq: undoTerminate, notifySaAboutDq: notifySa,
}))

import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import FixDqDialog from '../FixDqDialog'
import type { DqFix } from '@/lib/store-shifts/dq-fix-suggest'

const blas: DqFix = {
  key: 'b:day:idof_no_window', detId: 'b', store: 'McDo Blas Oples', shift: 'day',
  primary: { action: 'fill_window', label: 'Add day shift times 06:00–18:00', shift: 'day', section: 'master-lists', window: { start: '06:00', end: '18:00' } },
  alternatives: [{ action: 'file_idof_decrease', label: 'The day post was cut — file a reduction', shift: 'day', section: 'clients', href: '/dashboard/admin/clients/detachments/b/idofs/new?fromDq=1' }],
  evidence: ['0 day sound-offs in 45 days', 'authorized 12h'],
  warnings: ['No day sound-offs in the last 45 days — confirm with the SA before scheduling this shift.'],
  saNote: 'Hi — McDo Blas Oples is authorized for a day shift guard…',
}

// The refresh is the safe one (useSafeRefresh): it probes the server first, so it lands a few microtasks after the click and only when the stubbed ping answers.
beforeEach(() => { vi.clearAllMocks(); stubPing() })

// Radix FocusScope schedules a setTimeout(0) when a dialog unmounts (it
// restores focus to the trigger). RTL's own cleanup runs last and leaves that
// timer pending as the file ends, so under load it can fire after the jsdom
// environment is torn down (#1489). Unmount ourselves, then let the timer run.
afterEach(async () => {
  cleanup()
  vi.unstubAllGlobals()
  resetSafeRefresh()
  await new Promise((resolve) => setTimeout(resolve, 0))
})

describe('FixDqDialog', () => {
  it('shows evidence, the warning, the SA note and the editable suggested window; Confirm sends a DS-only backfill item', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 1, skipped: 0, failed: [], undo: { token: 't', label: 'Undo' } })
    render(<FixDqDialog fix={blas} options={[blas.primary, ...blas.alternatives]} dayOnly={false} open onOpenChange={() => {}} />)
    expect(screen.getByText('0 day sound-offs in 45 days')).toBeTruthy()
    expect(screen.getByText(/confirm with the SA/)).toBeTruthy()
    expect(screen.getByText(/is authorized for a day shift guard/)).toBeTruthy()
    const start = screen.getByLabelText('Shift start') as HTMLInputElement
    expect(start.value).toBe('06:00')
    await userEvent.clear(start); await userEvent.type(start, '07:00')
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(backfill).toHaveBeenCalledWith({ items: [{ detId: 'b', dsStart: '07:00', dsEnd: '18:00' }], dayOnly: false })
    expect(toastSuccess).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ duration: 10000, action: expect.objectContaining({ label: 'Undo' }) }))
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('with no suggested times it opens blank, Confirm waits for both, and Notify SA stays available', async () => {
    const blank: DqFix = { ...blas, primary: { action: 'fill_window', label: 'Add day shift times', shift: 'day', section: 'master-lists' } }
    render(<FixDqDialog fix={blank} options={[blank.primary]} dayOnly={false} canNotifySa open onOpenChange={() => {}} />)
    expect(screen.getByRole('dialog').getAttribute('aria-describedby')).toBeTruthy()
    expect(screen.getByText('Add day shift times')).toBeTruthy()
    const confirm = screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement
    expect((screen.getByLabelText('Shift start') as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText('Shift end') as HTMLInputElement).value).toBe('')
    expect(confirm.disabled).toBe(true)
    await userEvent.type(screen.getByLabelText('Shift start'), '07:00')
    expect(confirm.disabled).toBe(true)
    await userEvent.type(screen.getByLabelText('Shift end'), '19:00')
    expect(confirm.disabled).toBe(false)
    expect(screen.getByRole('button', { name: 'Notify SA' })).toBeTruthy()
  })

  it('a night fill sends an NS-only item', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 1, skipped: 0, failed: [] })
    const night: DqFix = { ...blas, shift: 'night', warnings: [], saNote: null,
      primary: { ...blas.primary, shift: 'night', window: { start: '18:00', end: '06:00' } } }
    render(<FixDqDialog fix={night} options={[night.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(backfill).toHaveBeenCalledWith({ items: [{ detId: 'b', nsStart: '18:00', nsEnd: '06:00' }], dayOnly: false })
  })

  it('a zero-applied backfill is an inline error: no success toast, no refresh, dialog stays open', async () => {
    const onOpenChange = vi.fn()
    backfill.mockResolvedValue({ ok: true, applied: 0, skipped: 1, failed: [] })
    render(<FixDqDialog fix={blas} options={[blas.primary]} dayOnly={false} open onOpenChange={onOpenChange} />)
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText('Nothing was filled — those shift times were set or changed since. Reload to see them.')).toBeTruthy()
    expect(toastSuccess).not.toHaveBeenCalled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
  })

  it('a zero-applied backfill with a failure shows the failure message', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 0, skipped: 0, failed: [{ id: 'b', error: 'Row is locked' }] })
    render(<FixDqDialog fix={blas} options={[blas.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText('Row is locked')).toBeTruthy()
    expect(toastSuccess).not.toHaveBeenCalled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('undo that skipped the site warns instead of claiming success, and still refreshes', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 1, skipped: 0, failed: [], undo: { token: 'tok', label: 'Undo' } })
    undoBackfill.mockResolvedValue({ ok: true, applied: 0, skipped: 1, failed: [] })
    render(<FixDqDialog fix={blas} options={[blas.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    const opts = toastSuccess.mock.calls[0][1] as { action: { onClick: () => void } }
    refresh.mockClear()
    opts.action.onClick()
    await vi.waitFor(() => expect(toastWarning).toHaveBeenCalledWith('Undo skipped — the shift times were changed since.'))
    expect(undoBackfill).toHaveBeenCalledWith({ token: 'tok' })
    expect(toastSuccess).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('undo that applied toasts Undone', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 1, skipped: 0, failed: [], undo: { token: 'tok', label: 'Undo' } })
    undoBackfill.mockResolvedValue({ ok: true, applied: 1, skipped: 0, failed: [] })
    render(<FixDqDialog fix={blas} options={[blas.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    const opts = toastSuccess.mock.calls[0][1] as { action: { onClick: () => void } }
    opts.action.onClick()
    await vi.waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Undone'))
    expect(toastWarning).not.toHaveBeenCalled()
  })

  it('switching to a link alternative renders a link instead of Confirm', async () => {
    render(<FixDqDialog fix={blas} options={[blas.primary, ...blas.alternatives]} dayOnly={false} open onOpenChange={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: /file a reduction/ }))
    expect(screen.getByRole('link', { name: /Open IDOF form/ }).getAttribute('href')).toContain('fromDq=1')
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull()
  })

  it('terminate sends endDate, the slot checkbox value and the expected status', async () => {
    terminate.mockResolvedValue({ ok: true, message: 'Store terminated', undo: { token: 't', label: 'Undo' } })
    const nova: DqFix = { ...blas, warnings: [], saNote: null,
      primary: { action: 'terminate', label: 'Terminate store (termination date 2026-09-14)', shift: 'day', section: 'clients', endDate: '2026-09-14', slotCount: 2, expectedStatus: 'single_post' }, alternatives: [] }
    render(<FixDqDialog fix={nova} options={[nova.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    expect((screen.getByLabelText(/Also clear 2 guard slots/) as HTMLInputElement).checked).toBe(true)
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(terminate).toHaveBeenCalledWith({ detId: 'b', endDate: '2026-09-14', clearSlots: true, expectedStatus: 'single_post' })
  })

  it('shows the server error and does not refresh on failure; clear sends the expected window', async () => {
    clearWin.mockResolvedValue({ ok: false, error: 'That window is already blank.' })
    const clr: DqFix = { ...blas, warnings: [], saNote: null, primary: { action: 'clear_window', label: 'Remove the day window', shift: 'day', section: 'master-lists', expected: { start: '06:00', end: '18:00' } }, alternatives: [] }
    render(<FixDqDialog fix={clr} options={[clr.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText('That window is already blank.')).toBeTruthy()
    expect(clearWin).toHaveBeenCalledWith({ detId: 'b', shift: 'day', expected: { start: '06:00', end: '18:00' } })
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('reads a rate-limited { error, message } result', async () => {
    clearWin.mockResolvedValue({ error: 'rate_limited', message: 'Too many requests, wait 30s.', retryAfter: 30 })
    const clr: DqFix = { ...blas, warnings: [], saNote: null, primary: { action: 'clear_window', label: 'Remove', shift: 'day', section: 'master-lists' }, alternatives: [] }
    render(<FixDqDialog fix={clr} options={[clr.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(await screen.findByText('Too many requests, wait 30s.')).toBeTruthy()
    expect(clearWin).toHaveBeenCalledWith({ detId: 'b', shift: 'day' })
  })

  const nova: DqFix = { ...blas, warnings: [], saNote: null,
    primary: { action: 'terminate', label: 'Terminate store (termination date 2026-09-14)', shift: 'day', section: 'clients', endDate: '2026-09-14', slotCount: 2, expectedStatus: 'single_post' }, alternatives: [] }

  it('a partially-failed backfill (applied > 0, skipped > 0) toasts a warning that keeps the 10 s Undo', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 1, skipped: 1, failed: [{ id: 'x', error: 'boom' }], undo: { token: 't', label: 'Undo' } })
    render(<FixDqDialog fix={blas} options={[blas.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(toastWarning).toHaveBeenCalledWith(
      'McDo Blas Oples: shift times added, but 1 skipped and 1 failed.',
      expect.objectContaining({ duration: 10000, action: expect.objectContaining({ label: 'Undo' }) }),
    )
    expect(toastSuccess).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a terminate the server flags partial toasts a warning (not success) and keeps Undo', async () => {
    terminate.mockResolvedValue({ ok: true, partial: true, message: 'Store terminated · slots could not be cleared', undo: { token: 't', label: 'Undo' } })
    render(<FixDqDialog fix={nova} options={[nova.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(toastWarning).toHaveBeenCalledWith(
      'Store terminated · slots could not be cleared',
      expect.objectContaining({ duration: 10000, action: expect.objectContaining({ label: 'Undo' }) }),
    )
    expect(toastSuccess).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a clean terminate still toasts success', async () => {
    terminate.mockResolvedValue({ ok: true, message: 'Store terminated · 2 slots cleared', undo: { token: 't', label: 'Undo' } })
    render(<FixDqDialog fix={nova} options={[nova.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(toastSuccess).toHaveBeenCalledWith('Store terminated · 2 slots cleared', expect.any(Object))
    expect(toastWarning).not.toHaveBeenCalled()
  })

  it('a terminate undo the server flags partial warns with its message and still refreshes', async () => {
    terminate.mockResolvedValue({ ok: true, message: 'Store terminated', undo: { token: 'tok', label: 'Undo' } })
    undoTerminate.mockResolvedValue({ ok: true, partial: true, message: 'Store restored · 1 slot skipped (taken or failed)' })
    render(<FixDqDialog fix={nova} options={[nova.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    const opts = toastSuccess.mock.calls[0][1] as { action: { onClick: () => void } }
    refresh.mockClear()
    opts.action.onClick()
    await vi.waitFor(() => expect(toastWarning).toHaveBeenCalledWith('Store restored · 1 slot skipped (taken or failed)'))
    expect(undoTerminate).toHaveBeenCalledWith({ token: 'tok' })
    expect(toastSuccess).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a clean clear undo toasts its message as success', async () => {
    clearWin.mockResolvedValue({ ok: true, message: 'Window removed', undo: { token: 'ct', label: 'Undo' } })
    undoClear.mockResolvedValue({ ok: true, message: 'Window restored' })
    const clr: DqFix = { ...blas, warnings: [], saNote: null, primary: { action: 'clear_window', label: 'Remove the day window', shift: 'day', section: 'master-lists' }, alternatives: [] }
    render(<FixDqDialog fix={clr} options={[clr.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    const opts = toastSuccess.mock.calls[0][1] as { action: { onClick: () => void } }
    opts.action.onClick()
    await vi.waitFor(() => expect(toastSuccess).toHaveBeenCalledWith('Shift times restored'))
    expect(toastWarning).not.toHaveBeenCalled()
  })

  it('an undo that returns ok:false toasts the error and does not refresh', async () => {
    backfill.mockResolvedValue({ ok: true, applied: 1, skipped: 0, failed: [], undo: { token: 'tok', label: 'Undo' } })
    undoBackfill.mockResolvedValue({ ok: false, error: 'Invalid undo token.' })
    render(<FixDqDialog fix={blas} options={[blas.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    const opts = toastSuccess.mock.calls[0][1] as { action: { onClick: () => void } }
    refresh.mockClear()
    opts.action.onClick()
    await vi.waitFor(() => expect(toastError).toHaveBeenCalledWith('Invalid undo token.'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toastWarning).not.toHaveBeenCalled()
  })

  it('"Other options" does not re-list the selected option when the parent re-renders with fresh-but-equal option objects', async () => {
    const clone = (os: DqFix['alternatives']) => os.map((o) => ({ ...o }))
    const first = [blas.primary, ...blas.alternatives]
    const { rerender } = render(<FixDqDialog fix={blas} options={clone(first)} dayOnly={false} open onOpenChange={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: /file a reduction/ }))
    expect(screen.queryByRole('button', { name: /file a reduction/ })).toBeNull()
    rerender(<FixDqDialog fix={blas} options={clone(first)} dayOnly={false} open onOpenChange={() => {}} />)
    expect(screen.queryByRole('button', { name: /file a reduction/ })).toBeNull()
    expect(screen.getByRole('button', { name: /Add day shift times/ })).toBeTruthy()
  })

  it('the description follows the edited window, not the suggested one baked into the label', async () => {
    render(<FixDqDialog fix={blas} options={[blas.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    expect(screen.getByText('Add day shift times 06:00–18:00')).toBeTruthy()
    const start = screen.getByLabelText('Shift start')
    await userEvent.clear(start); await userEvent.type(start, '07:30')
    expect(screen.getByText('Add day shift times 07:30–18:00')).toBeTruthy()
    expect(screen.queryByText('Add day shift times 06:00–18:00')).toBeNull()
  })

  it('the terminate description follows the edited termination date', async () => {
    render(<FixDqDialog fix={nova} options={[nova.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    expect(screen.getByText('Terminate store (termination date 2026-09-14)')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Termination date'), { target: { value: '2026-09-10' } })
    expect(screen.getByText('Terminate store (termination date 2026-09-10)')).toBeTruthy()
  })

  it('caps the Termination date input at today (server-supplied) and blocks Confirm with a hint for a later date', async () => {
    render(<FixDqDialog fix={nova} options={[nova.primary]} dayOnly={false} today="2026-09-20" open onOpenChange={() => {}} />)
    const input = screen.getByLabelText('Termination date') as HTMLInputElement
    expect(input.max).toBe('2026-09-20')
    expect((screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement).disabled).toBe(false)
    expect(screen.queryByText(/can't be after today/i)).toBeNull()
    fireEvent.change(input, { target: { value: '2026-09-25' } })
    expect((screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText("The termination date can't be after today.")).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(terminate).not.toHaveBeenCalled()
    // today itself is allowed again
    fireEvent.change(input, { target: { value: '2026-09-20' } })
    expect((screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement).disabled).toBe(false)
    expect(screen.queryByText(/can't be after today/i)).toBeNull()
  })

  it('the slot checkbox label is a 44px tap target', () => {
    render(<FixDqDialog fix={nova} options={[nova.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    const label = screen.getByLabelText(/Also clear 2 guard slots/).closest('label')!
    expect(label.className).toContain('min-h-[44px]')
  })
})

describe('FixDqDialog — Notify SA', () => {
  const renderBlas = (props: Partial<{ canNotifySa: boolean; alreadyAsked: boolean }> & { fix?: DqFix } = {}) =>
    render(<FixDqDialog fix={props.fix ?? blas} options={[blas.primary]} dayOnly={false} open onOpenChange={() => {}} canNotifySa={props.canNotifySa ?? true} alreadyAsked={props.alreadyAsked} />)

  it('already asked this week: shows the muted hint next to Notify SA and keeps the button enabled', () => {
    renderBlas({ alreadyAsked: true })
    expect(screen.getByText('Already asked this week')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Notify SA' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('no hint when the SA was not asked this week, and none without the Notify SA button', () => {
    renderBlas()
    expect(screen.queryByText('Already asked this week')).toBeNull()
    cleanup()
    renderBlas({ alreadyAsked: true, canNotifySa: false })
    expect(screen.queryByText('Already asked this week')).toBeNull()
  })

  it('shows Notify SA next to Copy note for SA when there is a note and the viewer can edit master lists', () => {
    renderBlas()
    expect(screen.getByRole('button', { name: 'Copy note for SA' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Notify SA' })).toBeTruthy()
  })

  it('hides Notify SA without master-lists edit (Copy note stays), and by default', () => {
    const { unmount } = renderBlas({ canNotifySa: false })
    expect(screen.queryByRole('button', { name: 'Notify SA' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Copy note for SA' })).toBeTruthy()
    unmount()
    render(<FixDqDialog fix={blas} options={[blas.primary]} dayOnly={false} open onOpenChange={() => {}} />)
    expect(screen.queryByRole('button', { name: 'Notify SA' })).toBeNull()
  })

  it('hides Notify SA when there is no SA note', () => {
    renderBlas({ fix: { ...blas, saNote: null } })
    expect(screen.queryByRole('button', { name: 'Notify SA' })).toBeNull()
  })

  it('sends ONLY the store and shift (never the text), toasts the server message, then shows a disabled Sent', async () => {
    notifySa.mockResolvedValue({ ok: true, message: 'Sent to Cruz, Juan' })
    renderBlas()
    await userEvent.click(screen.getByRole('button', { name: 'Notify SA' }))
    expect(notifySa).toHaveBeenCalledTimes(1)
    expect(notifySa).toHaveBeenCalledWith({ detId: 'b', shift: 'day' })
    expect(toastSuccess).toHaveBeenCalledWith('Sent to Cruz, Juan')
    const sent = await screen.findByRole('button', { name: 'Sent' })
    expect((sent as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryByRole('button', { name: 'Notify SA' })).toBeNull()
    await userEvent.click(sent)
    expect(notifySa).toHaveBeenCalledTimes(1)
  })

  it('shows Sending… and blocks a second click while the request is in flight', async () => {
    let resolve!: (v: unknown) => void
    notifySa.mockReturnValue(new Promise((r) => { resolve = r }))
    renderBlas()
    await userEvent.click(screen.getByRole('button', { name: 'Notify SA' }))
    const busy = screen.getByRole('button', { name: 'Sending…' }) as HTMLButtonElement
    expect(busy.disabled).toBe(true)
    await userEvent.click(busy)
    expect(notifySa).toHaveBeenCalledTimes(1)
    resolve({ ok: true, message: 'Sent to X' })
    expect(await screen.findByRole('button', { name: 'Sent' })).toBeTruthy()
  })

  it('a refusal toasts the server error and leaves the button usable (nothing was sent)', async () => {
    notifySa.mockResolvedValue({ ok: false, error: 'Cruz, Juan has no app login — use "Copy note for SA" and send it to them by text.' })
    renderBlas()
    await userEvent.click(screen.getByRole('button', { name: 'Notify SA' }))
    expect(toastError).toHaveBeenCalledWith('Cruz, Juan has no app login — use "Copy note for SA" and send it to them by text.')
    expect(toastSuccess).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: 'Notify SA' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('reads a rate-limited { error, message } result', async () => {
    notifySa.mockResolvedValue({ error: 'rate_limit_exceeded', message: 'Please wait before sending more.', retryAfter: 60 })
    renderBlas()
    await userEvent.click(screen.getByRole('button', { name: 'Notify SA' }))
    expect(toastError).toHaveBeenCalledWith('Please wait before sending more.')
  })

  it('a partial send warns (not green) but still locks the button — it did go to someone', async () => {
    notifySa.mockResolvedValue({ ok: true, partial: true, message: 'Sent to Reyes, Ana · Cruz, Juan has no app login' })
    renderBlas()
    await userEvent.click(screen.getByRole('button', { name: 'Notify SA' }))
    expect(toastWarning).toHaveBeenCalledWith('Sent to Reyes, Ana · Cruz, Juan has no app login')
    expect(toastSuccess).not.toHaveBeenCalled()
    expect(await screen.findByRole('button', { name: 'Sent' })).toBeTruthy()
  })

  it('a thrown request (stale deploy / offline) toasts an error and stays usable', async () => {
    notifySa.mockRejectedValue(new Error('network'))
    renderBlas()
    await userEvent.click(screen.getByRole('button', { name: 'Notify SA' }))
    expect(toastError).toHaveBeenCalledWith('Could not reach the server. Reload the page and try again.')
    expect((screen.getByRole('button', { name: 'Notify SA' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('does not touch Confirm: no refresh, no close, Confirm still runs the primary fix', async () => {
    notifySa.mockResolvedValue({ ok: true, message: 'Sent to X' })
    backfill.mockResolvedValue({ ok: true, applied: 1, skipped: 0, failed: [] })
    const onOpenChange = vi.fn()
    render(<FixDqDialog fix={blas} options={[blas.primary]} dayOnly={false} open onOpenChange={onOpenChange} canNotifySa />)
    await userEvent.click(screen.getByRole('button', { name: 'Notify SA' }))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(backfill).toHaveBeenCalledTimes(1)
  })
})
