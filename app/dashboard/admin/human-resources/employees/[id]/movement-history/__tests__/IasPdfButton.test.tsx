import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

// The failure caught: on a dropped connection the call rejects and the button did nothing at all.
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions-ias-pdf', () => ({
  renderIasPdf: async () => { throw new TypeError('Failed to fetch') },
}))
const toastError = vi.fn()
vi.mock('sonner', () => ({ toast: { error: (...args: unknown[]) => toastError(...args) } }))

import IasPdfButton from '../IasPdfButton'

describe('IasPdfButton', () => {
  it('a rejected call shows a toast', async () => {
    render(<IasPdfButton iasRecordId="r1" />)
    fireEvent.click(screen.getByRole('button'))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('Could not download the PDF. Check your connection and try again.'))
  })
})
