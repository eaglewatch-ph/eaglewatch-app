// FU-2: a refused Edit (for example an admin editing inside a submitted payroll period) shows the server's fixed text
// INLINE as a role=alert next to the Save button, never a raw error. The hidden `version` rides with the form (sound-off guards), and a
// REJECTED save follows Rule S: fixed retry copy, an action.rejected breadcrumb, one router.refresh().
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'

const updateSASoundoff = vi.fn()
const refresh = vi.fn()
const breadcrumb = vi.hoisted(() => vi.fn())
vi.mock('../../actions', () => ({ updateSASoundoff: (...a: unknown[]) => updateSASoundoff(...a) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

import EditSASoundoffForm from './EditSASoundoffForm'
import { toast } from '@/__tests__/helpers/sonner-mock'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

beforeEach(() => { stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks() })

const renderIt = () => render(
  <EditSASoundoffForm id="r1" initialEntryType="start" initialShift="DS" initialCities={[]} submittedAt="2026-05-10T03:00:00Z" version="v-abc" cities={[]} />,
)

describe('EditSASoundoffForm — refusal', () => {
  it('shows no alert before a save', () => {
    renderIt()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a refused save shows the fixed copy in a role=alert and keeps the form', async () => {
    updateSASoundoff.mockResolvedValue({ error: 'Period 0926 is already submitted — send it back first.' })
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Period 0926 is already submitted — send it back first.')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled())
    expect(refresh).not.toHaveBeenCalled()
  })

  it('posts the version it was loaded with as a hidden field, next to the id', async () => {
    updateSASoundoff.mockResolvedValue({})
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(updateSASoundoff).toHaveBeenCalledTimes(1))
    const fd = updateSASoundoff.mock.calls[0][1] as FormData
    expect(fd.get('version')).toBe('v-abc')
    expect(fd.get('id')).toBe('r1')
  })

  it('Rule S: a REJECTED save shows fixed retry copy (never the caught text), adds the breadcrumb and refreshes once', async () => {
    updateSASoundoff.mockRejectedValue(new Error('Failed to find Server Action "abc"'))
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Save failed — check your connection and try again. It may already be saved.')
    expect(alert).not.toHaveTextContent('Failed to find Server Action')
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'sa-soundoff:edit')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('a REJECTED save with the server unreachable does not refresh: the unsaved-edits toast shows and the fixed copy stays', async () => {
    stubPing({ reachable: false })
    updateSASoundoff.mockRejectedValue(new Error('Failed to find Server Action "abc"'))
    renderIt()
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Save failed — check your connection and try again. It may already be saved.')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('your changes are still here'), expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})
