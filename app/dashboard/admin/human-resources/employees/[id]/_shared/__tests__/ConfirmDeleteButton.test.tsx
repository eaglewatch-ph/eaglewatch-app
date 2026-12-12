import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
import { toast } from '@/__tests__/helpers/sonner-mock'

const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

import ConfirmDeleteButton from '../ConfirmDeleteButton'

beforeEach(() => { stubPing() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.clearAllMocks(); vi.unstubAllGlobals() })

describe('ConfirmDeleteButton', () => {
  // Failure caught: the old inline "Sure?" could be skipped; a stray first click must never delete a record.
  it('does not run the delete until the dialog confirm is pressed', async () => {
    const action = vi.fn().mockResolvedValue({ ok: true })
    render(<ConfirmDeleteButton what="this offense record" action={action} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    await dialog()
    expect(action).not.toHaveBeenCalled()
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1))
  })

  // Failure caught: a refused delete (permission, DB error) closing the dialog silently, so the user thinks the record is gone.
  it('shows a returned error as a toast, runs the action once and keeps the dialog open', async () => {
    const action = vi.fn().mockResolvedValue({ ok: false, error: 'Not allowed to delete this record.' })
    render(<ConfirmDeleteButton what="this offense record" action={action} />)
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    fireEvent.click(await dialogBtn('Delete'))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Not allowed to delete this record.'))
    expect(action).toHaveBeenCalledTimes(1)
    await dialog()
  })
})
