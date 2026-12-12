import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { UNSAVED_EDITS_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { deferred, dialog, dialogBtn, nextRedirect, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const generateDetachmentDdo = vi.fn()
vi.mock('../actions', () => ({ generateDetachmentDdo: (...a: unknown[]) => generateDetachmentDdo(...a) }))
const push = vi.fn()
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, refresh }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))
const GENERATE_REJECTED = 'Generate failed — check your connection and try again. It may already be generated.'

import GenerateDdoForm from '../GenerateDdoForm'

const renderForm = (guardCount: number) =>
  render(<GenerateDdoForm detachmentId="det-1" defaultIssueDate="2026-10-06" defaultMonth="2026-10" guardCount={guardCount} />)
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Generate DDO' }))
const PRINT = '/dashboard/admin/clients/detachments/det-1/ddo/print?id=ddo-9'

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing() // the recovery refresh probes /api/public/ping first: the server answers unless a test flips it
  generateDetachmentDdo.mockResolvedValue({ ok: true, id: 'ddo-9' })
  window.confirm = vi.fn(() => true)
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('GenerateDdoForm — guards present (no prompt)', () => {
  it('runs the generation directly: no dialog, no window.confirm, then pushes to the print page', async () => {
    renderForm(3)
    submit()
    await waitFor(() => expect(push).toHaveBeenCalledWith(PRINT))
    expect(generateDetachmentDdo).toHaveBeenCalledTimes(1)
    expect(generateDetachmentDdo).toHaveBeenCalledWith('det-1', '2026-10-06', '2026-10')
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith('DDO generated')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(window.confirm).not.toHaveBeenCalled()
  })

  it('a returned error shows inline AND toasts, with no navigation', async () => {
    generateDetachmentDdo.mockResolvedValueOnce({ error: 'Period already generated' })
    renderForm(3)
    submit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Period already generated'))
    expect(screen.getByText('Period already generated', { selector: 'p' })).toBeInTheDocument()
    expect(push).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('a REJECTED call with the server unreachable: no refresh, the connection toast is shown, the fixed sentence stays; a returned error after it still refreshes once', async () => {
    ping.setReachable(false)
    generateDetachmentDdo.mockRejectedValueOnce(new Error('network'))
    renderForm(3)
    submit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(GENERATE_REJECTED))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(UNSAVED_EDITS_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(GENERATE_REJECTED, { selector: 'p' })).toBeInTheDocument()
    // the server is back; the retry comes back with a returned error (nothing revalidated): the owed refresh still runs
    ping.setReachable(true)
    generateDetachmentDdo.mockResolvedValueOnce({ error: 'Period already generated' })
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Generate DDO' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Period already generated'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a REJECTED call toasts the fixed sentence (never the caught text), shows it inline, records it, re-reads once, does not navigate, and the form can be re-submitted', async () => {
    generateDetachmentDdo.mockRejectedValueOnce(new Error('Not signed in'))
    renderForm(3)
    submit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(GENERATE_REJECTED))
    expect(screen.getByText(GENERATE_REJECTED, { selector: 'p' })).toBeInTheDocument()
    expect(screen.queryByText(/Not signed in/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'detachments:generate-ddo')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(push).not.toHaveBeenCalled()
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Generate DDO' }))
    await waitFor(() => expect(push).toHaveBeenCalledWith(PRINT))
    expect(generateDetachmentDdo).toHaveBeenCalledTimes(2)
  })

  it('a NEXT_REDIRECT rejection toasts nothing and does not navigate', async () => {
    generateDetachmentDdo.mockRejectedValueOnce(nextRedirect())
    renderForm(3)
    submit()
    await waitFor(() => expect(generateDetachmentDdo).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Generate DDO' })).toBeEnabled())
    expect(toast.error).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })
})

describe('GenerateDdoForm — 0 posted guards (prompt)', () => {
  it('opens an in-app alertdialog (never window.confirm) and generates nothing yet', async () => {
    renderForm(0)
    submit()
    const dlg = await dialog()
    expect(within(dlg).getByRole('heading')).toHaveTextContent(/^Generate an empty DDO shell\?$/)
    expect(dlg).toHaveTextContent('This detachment has 0 posted guards.')
    expect(window.confirm).not.toHaveBeenCalled()
    expect(generateDetachmentDdo).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })

  it('Cancel generates nothing and keeps the typed dates', async () => {
    renderForm(0)
    fireEvent.change(screen.getByLabelText('Issue date'), { target: { value: '2026-11-01' } })
    submit()
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(generateDetachmentDdo).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Issue date')).toHaveValue('2026-11-01')
  })

  it('Confirm resumes the generation with the current inputs (a transition, not a native re-submit) and pushes to print', async () => {
    renderForm(0)
    fireEvent.change(screen.getByLabelText('Issue date'), { target: { value: '2026-11-01' } })
    submit()
    fireEvent.click(await dialogBtn('Generate'))
    await waitFor(() => expect(push).toHaveBeenCalledWith(PRINT))
    expect(generateDetachmentDdo).toHaveBeenCalledTimes(1)
    expect(generateDetachmentDdo).toHaveBeenCalledWith('det-1', '2026-11-01', '2026-10')
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith('DDO generated')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('stays pending on a slow server: buttons disabled, no second call; navigates once released', async () => {
    const slow = deferred<{ ok: true; id: string }>()
    generateDetachmentDdo.mockReturnValue(slow.promise)
    renderForm(0)
    submit()
    fireEvent.click(await dialogBtn('Generate'))
    const pending = await dialogBtn('Generating…')
    expect(pending).toBeDisabled()
    expect(await dialogBtn('Cancel')).toBeDisabled()
    fireEvent.click(pending)
    expect(generateDetachmentDdo).toHaveBeenCalledTimes(1)
    expect(push).not.toHaveBeenCalled()
    slow.resolve({ ok: true, id: 'ddo-9' })
    await waitFor(() => expect(push).toHaveBeenCalledWith(PRINT))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('a returned error toasts, shows inline, closes the dialog, and a retry opens a fresh dialog that succeeds', async () => {
    generateDetachmentDdo.mockResolvedValueOnce({ error: 'Period already generated' })
    renderForm(0)
    submit()
    fireEvent.click(await dialogBtn('Generate'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Period already generated'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(screen.getByText('Period already generated', { selector: 'p' })).toBeInTheDocument()
    expect(push).not.toHaveBeenCalled()
    await clickWhenEnabled(() => screen.getByRole('button', { name: 'Generate DDO', hidden: true }))
    await clickWhenEnabled(confirmBtn('Generate'))
    await waitFor(() => expect(push).toHaveBeenCalledWith(PRINT))
    expect(generateDetachmentDdo).toHaveBeenCalledTimes(2)
  })

  it('a REJECTED call toasts, closes the dialog, and does not navigate', async () => {
    generateDetachmentDdo.mockRejectedValueOnce(new Error('Not signed in'))
    renderForm(0)
    submit()
    fireEvent.click(await dialogBtn('Generate'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(GENERATE_REJECTED))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(push).not.toHaveBeenCalled()
  })

  it('a NEXT_REDIRECT rejection toasts nothing and closes the dialog', async () => {
    generateDetachmentDdo.mockRejectedValueOnce(nextRedirect())
    renderForm(0)
    submit()
    fireEvent.click(await dialogBtn('Generate'))
    await waitFor(() => expect(generateDetachmentDdo).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(toast.error).not.toHaveBeenCalled()
  })
})
