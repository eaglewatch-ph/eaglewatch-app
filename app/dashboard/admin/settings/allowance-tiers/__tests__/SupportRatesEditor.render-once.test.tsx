import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

// saveSupportRates no longer revalidatePath; SupportRatesEditor.handleSave is the one repaint.
// The action upserts BEFORE deleting cleared keys, so a returned { error } can follow a
// committed write (W): repaint x1 and show the server error. A rejection repaints x1 too, probed (useSafeRefresh: nothing is refreshed while the server is unreachable).
const { save, refresh, breadcrumb } = vi.hoisted(() => ({
  save: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('../actions', () => ({ saveSupportRates: save }))

import SupportRatesEditor from '../SupportRatesEditor'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'

const MSG = 'Save failed — check your connection and try again. The rates may already be saved.'
const saveBtn = () => screen.getByRole('button', { name: /Save rates|Saving/ })

function renderEditor() {
  render(<SupportRatesEditor rates={{ 'Safety Marshal': '500' } as never} />)
}
async function clickSave() {
  fireEvent.click(saveBtn())
  await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
  expect(save.mock.calls[0][0]).toMatchObject({ 'Safety Marshal': '500' })
}
// Wait for the transition to settle (control re-enabled) before asserting a count.
const settled = () => waitFor(() => expect(screen.getByRole('button', { name: 'Save rates' })).toBeEnabled())

let ping: ReturnType<typeof stubPing>
beforeEach(() => { vi.clearAllMocks(); ping = stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('SupportRatesEditor — one render per click', () => {
  it('success: saved status + refresh x1', async () => {
    save.mockResolvedValue({ ok: true })
    renderEditor()
    await clickSave()
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Saved.'))
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned { error } after the upsert landed (W): server error shown + refresh x1', async () => {
    save.mockResolvedValue({ error: 'Failed to clear: boom' })
    renderEditor()
    await clickSave()
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Failed to clear: boom'))
    await settled()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  // The failure caught: a re-read that did not come back took the editor away, with the typed amount and the message of the refused save.
  it('a rates read that does not come back keeps the typed amount and the message, with Save held', async () => {
    save.mockResolvedValue({ error: 'Could not save the support rates. Please try again.' })
    const { rerender } = render(<SupportRatesEditor rates={{ 'Safety Marshal': '500' }} />)
    const box = () => screen.getByRole('textbox', { name: /Safety Marshal/ })
    fireEvent.change(box(), { target: { value: '750' } })
    fireEvent.click(saveBtn())
    await waitFor(() => expect(screen.getByText('Could not save the support rates. Please try again.')).toBeInTheDocument())
    await settled()
    rerender(<SupportRatesEditor rates={null} />)
    expect(box()).toHaveValue('750')
    expect(screen.getByText('Could not save the support rates. Please try again.')).toBeInTheDocument()
    expect(screen.getByText(/load the support role rates/)).toBeInTheDocument()
    expect(saveBtn()).toBeDisabled()
  })

  // The failure caught: the untouched box stayed blank after a later read brought a stored rate, and Save then deleted it.
  it('a later read fills an untouched box and keeps the edited one', async () => {
    save.mockResolvedValue({ ok: true })
    const { rerender } = render(<SupportRatesEditor rates={{ 'Safety Marshal': '500' }} />)
    const box = (name: RegExp) => screen.getByRole('textbox', { name })
    fireEvent.change(box(/Safety Marshal/), { target: { value: '750' } })
    rerender(<SupportRatesEditor rates={null} />)
    rerender(<SupportRatesEditor rates={{ 'Safety Marshal': '500', CCTV: '1500' }} />)
    expect(box(/Safety Marshal/)).toHaveValue('750')
    expect(box(/CCTV/)).toHaveValue('1500')
    fireEvent.click(saveBtn())
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    expect(save.mock.calls[0][0]).toEqual({ 'Safety Marshal': '750', CCTV: '1500' })
    await settled()
  })

  // The failure caught: a saved blank still counted as an edit, so a rate stored by someone else afterwards was deleted by the next save.
  it('after a save that landed, a later read fills the saved box', async () => {
    save.mockResolvedValue({ ok: true })
    const { rerender } = render(<SupportRatesEditor rates={{ 'Safety Marshal': '500', CCTV: '500' }} />)
    const box = (name: RegExp) => screen.getByRole('textbox', { name })
    fireEvent.change(box(/CCTV/), { target: { value: '' } })
    fireEvent.click(saveBtn())
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Saved.'))
    await settled()
    rerender(<SupportRatesEditor rates={null} />)
    rerender(<SupportRatesEditor rates={{ 'Safety Marshal': '500', CCTV: '1500' }} />)
    expect(box(/CCTV/)).toHaveValue('1500')
    fireEvent.change(box(/Safety Marshal/), { target: { value: '750' } })
    fireEvent.click(saveBtn())
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2))
    expect(save.mock.calls[1][0]).toEqual({ 'Safety Marshal': '750', CCTV: '1500' })
    await settled()
  })

  it('rejects: PR B message (no raw text), breadcrumb, refresh x1, control re-enabled', async () => {
    save.mockRejectedValue(new Error('socket hang up'))
    renderEditor()
    await clickSave()
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(MSG))
    expect(document.body.textContent).not.toContain('socket hang up')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'allowance-tiers:save-support-rates')
    await settled()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejects with the server unreachable: no refresh (no hard reload), unsaved-edits toast, failure text stays, control re-enabled', async () => {
    ping.setReachable(false)
    save.mockRejectedValue(new Error('socket hang up'))
    renderEditor()
    await clickSave()
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(MSG))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.anything()))
    await settled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toHaveTextContent(MSG)
  })
})
