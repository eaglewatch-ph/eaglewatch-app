import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { nextRedirect } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
const importBiometricExport = vi.fn()
vi.mock('../actions', () => ({ importBiometricExport: (...a: unknown[]) => importBiometricExport(...a) }))
const push = vi.fn()
const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, refresh, replace: vi.fn() }) }))
const addBreadcrumbLazy = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => addBreadcrumbLazy(...a) }))

import UploadForm from '../UploadForm'

const DET = {
  id: 'd1', name: 'Site A', duty_ds_start: '06:00', duty_ds_end: '18:00',
  duty_ns_start: '18:00', duty_ns_end: '06:00', md_bdo_pattern: 'x',
}
const FIXED = 'Upload failed — check your connection and try again. It may already be imported (check the batch list).'

function submit() {
  const { container } = render(<UploadForm detachments={[DET]} />)
  fireEvent.submit(container.querySelector('form')!)
}
const button = () => screen.getByRole('button', { name: /Upload and ingest|Processing/ })

beforeEach(() => { importBiometricExport.mockResolvedValue({ ok: true, batchId: 'b1' }) })
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('UploadForm', () => {
  it('success navigates to the batch page without a refresh', async () => {
    submit()
    await waitFor(() => expect(push).toHaveBeenCalledWith('/dashboard/admin/manhour/biometrics/b1'))
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
    // Stays busy while the batch page loads: no double submit.
    expect(button()).toBeDisabled()
  })

  it('a returned { ok: false } shows the action error inline and re-enables the button', async () => {
    importBiometricExport.mockResolvedValueOnce({ ok: false, error: 'No valid rows parsed.' })
    submit()
    expect(await screen.findByText('No valid rows parsed.')).toBeInTheDocument()
    expect(button()).toBeEnabled()
    expect(push).not.toHaveBeenCalled()
  })

  it('a rejected call shows the fixed sentence (never the caught text), records the breadcrumb, and clears the busy state', async () => {
    importBiometricExport.mockRejectedValueOnce(new Error('Failed to find Server Action'))
    submit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(FIXED))
    expect(toast.error).not.toHaveBeenCalledWith('Failed to find Server Action')
    expect(screen.queryByText(/Failed to find Server Action/)).toBeNull()
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'biometrics:upload')
    await waitFor(() => expect(button()).toBeEnabled())
    expect(button()).toHaveTextContent('Upload and ingest')
    expect(push).not.toHaveBeenCalled()
    // The page is just the form + detachment list (no uploaded data), so nothing to repaint.
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a rejection with no message gets the same fixed sentence', async () => {
    importBiometricExport.mockRejectedValueOnce('boom')
    submit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(FIXED))
  })

  it('a NEXT_REDIRECT-digest rejection is quiet: no toast, no navigation by us, busy cleared', async () => {
    importBiometricExport.mockRejectedValueOnce(nextRedirect())
    submit()
    await waitFor(() => expect(importBiometricExport).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(button()).toBeEnabled())
    expect(toast.error).not.toHaveBeenCalled()
    expect(push).not.toHaveBeenCalled()
  })
})
