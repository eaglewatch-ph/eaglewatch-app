// __tests__/components/admin/queue-page/StatusInlineSelect.test.tsx
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import StatusInlineSelect from '@/components/admin/queue-page/StatusInlineSelect'

describe('StatusInlineSelect', () => {
  function setup(overrides: Partial<React.ComponentProps<typeof StatusInlineSelect>> = {}) {
    const onTransition = overrides.onTransition ?? vi.fn().mockResolvedValue({ ok: true })
    const onOpenReasonDialog = overrides.onOpenReasonDialog ?? vi.fn()
    const onError = overrides.onError ?? vi.fn()
    render(
      <StatusInlineSelect
        rowId="r1"
        current="pending"
        allowedTargets={['approved', 'flagged', 'cancelled']}
        requiresReason={new Set(['flagged'])}
        optionalReason={new Set(['cancelled'])}
        onTransition={onTransition}
        onOpenReasonDialog={onOpenReasonDialog}
        onError={onError}
        {...overrides}
      />,
    )
    return { onTransition, onOpenReasonDialog, onError }
  }

  it('renders the current status pill', () => {
    setup()
    expect(screen.getByText('Pending')).toBeInTheDocument()
  })

  it('opens the menu on click and shows legal targets', () => {
    setup()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText('Approved')).toBeInTheDocument()
    expect(screen.getByText('Flagged')).toBeInTheDocument()
    expect(screen.getByText('Cancelled')).toBeInTheDocument()
  })

  it('fires onTransition immediately for targets without reason', async () => {
    const { onTransition } = setup()
    fireEvent.click(screen.getByRole('button'))
    fireEvent.click(screen.getByText('Approved'))
    await waitFor(() => {
      expect(onTransition).toHaveBeenCalledWith('r1', 'pending', 'approved', undefined)
    })
  })

  it('routes through the reason dialog for required-reason targets', () => {
    const { onTransition, onOpenReasonDialog } = setup()
    fireEvent.click(screen.getByRole('button'))
    fireEvent.click(screen.getByText('Flagged'))
    expect(onOpenReasonDialog).toHaveBeenCalledWith('flagged', false, expect.any(Function))
    expect(onTransition).not.toHaveBeenCalled()
  })

  it('routes through the reason dialog as optional for optional-reason targets', () => {
    const { onOpenReasonDialog } = setup()
    fireEvent.click(screen.getByRole('button'))
    fireEvent.click(screen.getByText('Cancelled'))
    expect(onOpenReasonDialog).toHaveBeenCalledWith('cancelled', true, expect.any(Function))
  })

  it('surfaces errors via onError when the server action fails', async () => {
    const onTransition = vi.fn().mockResolvedValue({ ok: false, error: 'boom' })
    const { onError } = setup({ onTransition })
    fireEvent.click(screen.getByRole('button'))
    fireEvent.click(screen.getByText('Approved'))
    await waitFor(() => expect(onError).toHaveBeenCalledWith('boom'))
  })

  it('disables the trigger when no transitions are allowed', () => {
    setup({ allowedTargets: [] })
    expect((screen.getByRole('button') as HTMLButtonElement).disabled).toBe(true)
  })

  it('closes the menu after picking a target', async () => {
    setup()
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByRole('menu')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Approved'))
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
  })

  it('reverts the optimistic pill back to current when the server action fails', async () => {
    const onTransition = vi.fn().mockResolvedValue({ ok: false, error: 'boom' })
    setup({ onTransition })
    fireEvent.click(screen.getByRole('button'))
    fireEvent.click(screen.getByText('Approved'))
    await waitFor(() => expect(onTransition).toHaveBeenCalled())
    // Once the server returns ok=false and React reconciles, the pill renders
    // the original `current` tone again — the Pending label is back.
    await waitFor(() => expect(screen.getByText('Pending')).toBeInTheDocument())
  })

  it('reason-dialog commit callback forwards the supplied reason to onTransition', async () => {
    const onOpenReasonDialog = vi.fn()
    const { onTransition } = setup({ onOpenReasonDialog })
    fireEvent.click(screen.getByRole('button'))
    fireEvent.click(screen.getByText('Flagged'))
    // Extract the commit callback the component handed to the dialog.
    const commit = onOpenReasonDialog.mock.calls[0][2] as (reason?: string) => Promise<void>
    await commit('Policy violation')
    await waitFor(() => {
      expect(onTransition).toHaveBeenCalledWith('r1', 'pending', 'flagged', 'Policy violation')
    })
  })
})
