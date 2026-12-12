import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'
import { toast } from '@/__tests__/helpers/sonner-mock'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const carryOver = vi.fn()
vi.mock('../carry-over-action', () => ({
  carryOverFromYesterday: (...a: unknown[]) => carryOver(...a),
}))

const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const COPY_REJECTED = 'Copy failed — check your connection and try again. It may already be copied.'

import { CarryOverButton } from '../CarryOverButton'

const trigger = () => screen.getByRole('button', { name: /Copy from yesterday|Copying…/ })
const open = () => {
  render(<CarryOverButton detachmentId="det-1" workDate="2026-10-06" />)
  fireEvent.click(trigger())
}

beforeEach(() => {
  carryOver.mockResolvedValue({ ok: true, count: 7 })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('CarryOverButton confirmation', () => {
  it('opens an in-app alertdialog, never window.confirm, and does nothing yet', async () => {
    open()
    expect(await dialog()).toHaveTextContent("Copy yesterday's submitted DAR into today's drafts?")
    expect(await dialog()).toHaveTextContent('Active movements + approved requests will override per-row.')
    expect(await dialogBtn('Copy')).toBeInTheDocument()
    expect(window.confirm).not.toHaveBeenCalled()
    expect(carryOver).not.toHaveBeenCalled()
  })

  it('Cancel runs nothing and schedules no reload', async () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    open()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(carryOver).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
    expect(screen.queryByText(/Copied/)).toBeNull()
  })

  it('Confirm calls the action once, shows the inline message (no toast) and reloads after 1.2 s', async () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    open()
    fireEvent.click(await dialogBtn('Copy'))
    expect(await screen.findByText('✓ Copied 7 rows')).toBeInTheDocument()
    expect(carryOver).toHaveBeenCalledTimes(1)
    expect(carryOver).toHaveBeenCalledWith('det-1', '2026-10-06')
    expect(toast.success).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    // reload is scheduled, not immediate
    expect(reload).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
    expect(reload).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('after a success the trigger stays disabled until the reload fires (no second copy in the 1.2 s window)', async () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    open()
    fireEvent.click(await dialogBtn('Copy'))
    expect(await screen.findByText('✓ Copied 7 rows')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    // the transition has ended and the dialog is gone, but the page is about to reload
    expect(trigger()).toBeDisabled()
    await act(async () => { await vi.advanceTimersByTimeAsync(1100) })
    expect(trigger()).toBeDisabled()
    expect(reload).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(200) })
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('stays pending on a slow server: buttons disabled, trigger locked, no second call', async () => {
    const slow = deferred<unknown>()
    carryOver.mockReturnValue(slow.promise)
    open()
    fireEvent.click(await dialogBtn('Copy'))
    const pending = await dialogBtn('Copying…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(carryOver).toHaveBeenCalledTimes(1)
    expect(trigger()).toBeDisabled()
    await act(async () => { slow.resolve({ error: 'x' }) })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned { error } shows it inline, closes, schedules no reload, and a retry works', async () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    carryOver.mockResolvedValueOnce({ error: 'Today already has DAR entries.' })
    open()
    fireEvent.click(await dialogBtn('Copy'))
    expect(await screen.findByText('Error: Today already has DAR entries.')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(reload).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Copy'))
    expect(await screen.findByText('✓ Copied 7 rows')).toBeInTheDocument()
    expect(carryOver).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(1300) })
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('a rejected call shows the fixed sentence inline (never the caught text), records it, offers a manual reload, closes, and a retry works', async () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    carryOver.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    open()
    fireEvent.click(await dialogBtn('Copy'))
    expect(await screen.findByText(COPY_REJECTED)).toBeInTheDocument()
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'dar:carry-over')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    // DARForm's rows are local, so the truth is only visible after a reload: offered, never automatic
    expect(screen.getByRole('button', { name: /^Reload to check.*unsaved changes are lost/ })).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(reload).not.toHaveBeenCalled()
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Copy'))
    expect(await screen.findByText('✓ Copied 7 rows')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Reload to check.*unsaved changes are lost/ })).toBeNull()
    expect(carryOver).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(1300) })
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('a retry after a rejected call drops the stale "Reload to check" offer as soon as it starts, not when it ends', async () => {
    vi.stubGlobal('location', { ...window.location, reload: vi.fn() })
    const slow = deferred<unknown>()
    carryOver.mockRejectedValueOnce(new Error('network'))
    open()
    fireEvent.click(await dialogBtn('Copy'))
    expect(await screen.findByRole('button', { name: /^Reload to check.*unsaved changes are lost/ })).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    carryOver.mockReturnValueOnce(slow.promise)
    await clickWhenEnabled(trigger)
    await clickWhenEnabled(confirmBtn('Copy'))
    // the retry is in flight (its promise is unresolved): the offer must already be gone. The open dialog
    // aria-hides the page behind it, hence hidden: true — otherwise the query is blind to the stale button.
    await waitFor(() => expect(carryOver).toHaveBeenCalledTimes(2))
    expect(await dialogBtn('Copying…')).toBeDisabled()
    expect(screen.queryByRole('button', { name: /^Reload to check.*unsaved changes are lost/, hidden: true })).toBeNull()
    await act(async () => { slow.resolve({ ok: true, count: 7 }) })
    expect(await screen.findByText('✓ Copied 7 rows')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Reload to check.*unsaved changes are lost/ })).toBeNull()
  })

  it('a NEXT_REDIRECT rejection shows no error message and closes the dialog', async () => {
    carryOver.mockRejectedValueOnce(nextRedirect())
    open()
    fireEvent.click(await dialogBtn('Copy'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(carryOver).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/^Error/)).toBeNull()
    expect(screen.queryByText(/Copied/)).toBeNull()
    expect(screen.queryByText(COPY_REJECTED)).toBeNull()
    expect(breadcrumb).not.toHaveBeenCalled()
  })

  it('Reload to check reloads the page when clicked', async () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    carryOver.mockRejectedValueOnce(new Error('network'))
    open()
    fireEvent.click(await dialogBtn('Copy'))
    fireEvent.click(await screen.findByRole('button', { name: /^Reload to check.*unsaved changes are lost/ }))
    expect(reload).toHaveBeenCalledTimes(1)
  })
})

describe('CarryOverButton reload timer', () => {
  const copyAndWaitForMessage = async () => {
    const view = render(<CarryOverButton detachmentId="det-1" workDate="2026-10-06" />)
    fireEvent.click(trigger())
    fireEvent.click(await dialogBtn('Copy'))
    expect(await screen.findByText('✓ Copied 7 rows')).toBeInTheDocument()
    return view
  }

  it('unmounting before the 1.2 s elapse cancels the reload (it would reload whatever page the user moved to)', async () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const view = await copyAndWaitForMessage()
    await act(async () => { await vi.advanceTimersByTimeAsync(600) })
    expect(reload).not.toHaveBeenCalled()
    view.unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(reload).not.toHaveBeenCalled()
  })

  it('positive control: without an unmount the reload fires exactly once after 1.2 s', async () => {
    const reload = vi.fn()
    vi.stubGlobal('location', { ...window.location, reload })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await copyAndWaitForMessage()
    await act(async () => { await vi.advanceTimersByTimeAsync(1300) })
    expect(reload).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
