import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within, act } from '@testing-library/react'
import { deferred, nextRedirect } from '@/__tests__/helpers/confirm-dialog'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const addTempOut = vi.fn()
const updateTempOut = vi.fn()
vi.mock('../temp-out-actions', () => ({
  addTempOut: (...a: unknown[]) => addTempOut(...a),
  updateTempOut: (...a: unknown[]) => updateTempOut(...a),
  deleteTempOut: vi.fn(),
}))
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

import TempOutSection from '../TempOutSection'

const SAVE_REJECTED = 'Save failed — check your connection and try again. It may already be saved.'
const ADD_REJECTED = 'Add failed — check your connection and try again. It may already be added.'
const END_BEFORE_START = 'The end date is before the start date.'

const rows = [
  { id: 'to-1', detachment_id: 'd1', guard_name: 'Alice Cruz', guard_phone: '0917', reason: 'VL', branch_name: 'Branch One' },
]
const stores = [{ id: 'd1', name: 'Branch One', sa_name_raw: 'SA One' }]

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  updateTempOut.mockResolvedValue(undefined)
  addTempOut.mockResolvedValue(undefined)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals(); vi.clearAllMocks() })

const openEdit = () => {
  render(<TempOutSection rows={rows} stores={stores} />)
  fireEvent.click(within(screen.getByText('Branch One').closest('tr')!).getByRole('button', { name: 'Edit' }))
}
const clickSave = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }))

describe('TempOutSection edit save failure', () => {
  it('a rejected update shows the fixed sentence (never the caught text), records it, re-reads once and keeps what was typed', async () => {
    updateTempOut.mockRejectedValueOnce(new Error('Failed to fetch'))
    openEdit()
    fireEvent.change(screen.getByDisplayValue('Alice Cruz'), { target: { value: 'Alice Cruz-Lim' } })
    clickSave()
    expect(await screen.findByText(SAVE_REJECTED)).toBeInTheDocument()
    expect(screen.queryByText(/Failed to fetch/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'temp-out:update')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByDisplayValue('Alice Cruz-Lim')).toBeInTheDocument()
  })

  it('a rejected update with the server unreachable: no refresh, the connection toast shows, the sentence and the typed edit stay', async () => {
    ping.setReachable(false)
    updateTempOut.mockRejectedValueOnce(new Error('Failed to fetch'))
    openEdit()
    fireEvent.change(screen.getByDisplayValue('Alice Cruz'), { target: { value: 'Alice Cruz-Lim' } })
    clickSave()
    expect(await screen.findByText(SAVE_REJECTED)).toBeInTheDocument()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(SAVE_REJECTED)).toBeInTheDocument()
    expect(screen.getByDisplayValue('Alice Cruz-Lim')).toBeInTheDocument()
  })

  it('a rejection with no message shows the same fixed sentence', async () => {
    updateTempOut.mockRejectedValueOnce('boom')
    openEdit()
    clickSave()
    expect(await screen.findByText(SAVE_REJECTED)).toBeInTheDocument()
  })

  // Failure caught: the last attempt's sentence stays up during the next Save, so a save still running reads as failed.
  it('the next Save clears the old sentence while it runs', async () => {
    updateTempOut.mockRejectedValueOnce(new Error('Failed to fetch'))
    openEdit()
    clickSave()
    expect(await screen.findByText(SAVE_REJECTED)).toBeInTheDocument()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    const second = deferred<void>()
    updateTempOut.mockReturnValueOnce(second.promise)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
    clickSave()
    await waitFor(() => expect(updateTempOut).toHaveBeenCalledTimes(2))
    expect(screen.queryByText(SAVE_REJECTED)).toBeNull()
    await act(async () => { second.resolve() }) // a transition left open would hold every later test's buttons
  })

  // Failure caught: a temp-out that ends before it starts is stored.
  it('an end date before the start date is named and not sent', () => {
    openEdit()
    const [start, end] = Array.from(document.querySelectorAll('input[type="date"]')) as HTMLInputElement[]
    fireEvent.change(start, { target: { value: '2026-10-05' } })
    fireEvent.change(end, { target: { value: '2026-10-01' } })
    clickSave()
    expect(screen.getByText(END_BEFORE_START)).toBeInTheDocument()
    expect(updateTempOut).not.toHaveBeenCalled()
  })

  it('a NEXT_REDIRECT rejection shows nothing and re-reads nothing', async () => {
    updateTempOut.mockRejectedValueOnce(nextRedirect())
    openEdit()
    clickSave()
    await waitFor(() => expect(updateTempOut).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
    expect(screen.queryByText(SAVE_REJECTED)).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
    expect(breadcrumb).not.toHaveBeenCalled()
  })
})

describe('TempOutSection add failure', () => {
  const openAdd = () => {
    render(<TempOutSection rows={rows} stores={stores} />)
    fireEvent.click(screen.getByRole('button', { name: /Add Temporary Out Guard/ }))
    fireEvent.change(screen.getByPlaceholderText('Guard name'), { target: { value: 'New Guard' } })
  }

  it('a rejected add shows the fixed sentence (never the caught text), records it and re-reads once', async () => {
    addTempOut.mockRejectedValueOnce(new Error('Failed to fetch'))
    openAdd()
    clickSave()
    // AddForm remounts as the parent re-renders, so wait on a fresh query rather than a resolved element
    await waitFor(() => expect(screen.getByText(ADD_REJECTED)).toBeInTheDocument())
    expect(screen.queryByText(/Failed to fetch/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'temp-out:add')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a rejected add with the server unreachable: no refresh, the connection toast shows, the sentence stays', async () => {
    ping.setReachable(false)
    addTempOut.mockRejectedValueOnce(new Error('Failed to fetch'))
    openAdd()
    clickSave()
    await waitFor(() => expect(screen.getByText(ADD_REJECTED)).toBeInTheDocument())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.anything()))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(ADD_REJECTED)).toBeInTheDocument()
  })

  // Failure caught: the add form (its own fields, its own Save) stores a temp-out that ends before it starts.
  it('an end date before the start date is named and not sent', () => {
    openAdd()
    const [start, end] = Array.from(document.querySelectorAll('input[type="date"]')) as HTMLInputElement[]
    fireEvent.change(start, { target: { value: '2026-10-05' } })
    fireEvent.change(end, { target: { value: '2026-10-01' } })
    clickSave()
    expect(screen.getByText(END_BEFORE_START)).toBeInTheDocument()
    expect(addTempOut).not.toHaveBeenCalled()
  })

  it('a NEXT_REDIRECT rejection shows nothing and re-reads nothing', async () => {
    addTempOut.mockRejectedValueOnce(nextRedirect())
    openAdd()
    clickSave()
    await waitFor(() => expect(addTempOut).toHaveBeenCalledTimes(1))
    expect(screen.queryByText(ADD_REJECTED)).toBeNull()
    expect(refresh).not.toHaveBeenCalled()
  })

  // Failure caught: AddForm is declared inside the section, so the failed save's parent re-render remounts it and the admin
  // loses everything typed (store, name, phone, reason, dates) right when the sentence says "try again".
  it('a rejected add keeps every typed value in the form next to the sentence', async () => {
    addTempOut.mockRejectedValueOnce(new Error('Failed to fetch'))
    render(<TempOutSection rows={rows} stores={stores} />)
    fireEvent.click(screen.getByRole('button', { name: /Add Temporary Out Guard/ }))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'd1' } })
    fireEvent.change(screen.getByPlaceholderText('Guard name'), { target: { value: 'New Guard' } })
    fireEvent.change(screen.getByPlaceholderText('Phone'), { target: { value: '0900 000 0001' } })
    fireEvent.change(screen.getByPlaceholderText('e.g. VL, Borrowed by...'), { target: { value: 'Borrowed' } })
    const [start, end] = Array.from(document.querySelectorAll('input[type="date"]')) as HTMLInputElement[]
    fireEvent.change(start, { target: { value: '2026-10-01' } })
    fireEvent.change(end, { target: { value: '2026-10-05' } })
    clickSave()
    expect(await screen.findByText(ADD_REJECTED)).toBeInTheDocument()
    expect(addTempOut).toHaveBeenCalledWith('d1', 'New Guard', '0900 000 0001', 'Borrowed', '2026-10-01', '2026-10-05', null)
    expect(screen.getByRole('combobox')).toHaveValue('d1')
    expect(screen.getByPlaceholderText('Guard name')).toHaveValue('New Guard')
    expect(screen.getByPlaceholderText('Phone')).toHaveValue('0900 000 0001')
    expect(screen.getByPlaceholderText('e.g. VL, Borrowed by...')).toHaveValue('Borrowed')
    const [start2, end2] = Array.from(document.querySelectorAll('input[type="date"]')) as HTMLInputElement[]
    expect(start2).toHaveValue('2026-10-01')
    expect(end2).toHaveValue('2026-10-05')
  })

  it('reopening the form after a failure starts clean: no stale sentence, no stale values', async () => {
    addTempOut.mockRejectedValueOnce(new Error('Failed to fetch'))
    openAdd()
    clickSave()
    expect(await screen.findByText(ADD_REJECTED)).toBeInTheDocument()
    // the sentence can show while the save is still pending, and Cancel is locked until it settles
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: /Add Temporary Out Guard/ }))
    expect(screen.queryByText(ADD_REJECTED)).toBeNull()
    expect(screen.getByPlaceholderText('Guard name')).toHaveValue('')
  })
})

// #2066: a signed-out rejection (the middleware's 401) shows the signed-out note, keeps the typed edit and does NOT re-read
// (the page GET would redirect to /login and throw the edit away).
import { SIGNED_OUT_BODY, SIGNED_OUT_NOTE } from '@/lib/auth/signed-out'

describe('TempOutSection edit save rejected as signed out', () => {
  it('shows the signed-out note, keeps what was typed and does not refresh', async () => {
    updateTempOut.mockRejectedValueOnce(new Error(SIGNED_OUT_BODY))
    openEdit()
    fireEvent.change(screen.getByDisplayValue('Alice Cruz'), { target: { value: 'Alice Cruz-Lim' } })
    clickSave()
    expect(await screen.findByText(SIGNED_OUT_NOTE)).toBeInTheDocument()
    expect(screen.queryByText(SAVE_REJECTED)).toBeNull()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByDisplayValue('Alice Cruz-Lim')).toBeInTheDocument()
  })
})
