import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import AssignOwnerDialog from '../AssignOwnerDialog'

type OnAssign = React.ComponentProps<typeof AssignOwnerDialog>['onAssign']

function renderTake(onAssign: OnAssign, over: Partial<React.ComponentProps<typeof AssignOwnerDialog>> = {}) {
  return render(
    <AssignOwnerDialog ids={['ci1']} assignedTo={null} viewerId="u1" isAdmin={false} isSa submittedBy="u1" users={[]} onAssign={onAssign} {...over} />,
  )
}

describe('AssignOwnerDialog — SA "Take this case"', () => {
  it('a refused take shows the server message inline (role=alert) and re-enables the button', async () => {
    const onAssign = vi.fn<OnAssign>(async () => ({ error: 'Nothing was assigned — the case may not be visible to you. Refresh and try again.' }))
    renderTake(onAssign)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Take this case' })) })
    expect(onAssign).toHaveBeenCalledWith(['ci1'], 'u1')
    expect(screen.getByRole('alert')).toHaveTextContent('Nothing was assigned — the case may not be visible to you. Refresh and try again.')
    expect(screen.getByRole('button', { name: 'Take this case' })).not.toBeDisabled()
  })

  it('a rejected action (deploy / auth throw) shows the reload message inline', async () => {
    renderTake(vi.fn<OnAssign>(async () => { throw new Error('Failed to find Server Action') }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Take this case' })) })
    expect(screen.getByRole('alert')).toHaveTextContent('Could not reassign — reload the page and try again.')
  })

  it('retrying clears the previous error', async () => {
    const onAssign = vi.fn<OnAssign>()
      .mockResolvedValueOnce({ error: 'Nothing was assigned — the case may not be visible to you. Refresh and try again.' })
      .mockResolvedValueOnce({ ok: true, updated: 1 })
    renderTake(onAssign)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Take this case' })) })
    expect(screen.getByRole('alert')).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Take this case' })) })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('an SA who did not file the case sees no control at all', () => {
    const { container } = renderTake(vi.fn<OnAssign>(), { submittedBy: 'u2' })
    expect(container).toBeEmptyDOMElement()
  })
})
