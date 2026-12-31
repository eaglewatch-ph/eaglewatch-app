// The status dialog: what Escape closes while the site list is open.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import StageDialog from '../StageDialog'

const picker = vi.hoisted(() => ({ listOpen: true }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: () => (
    <div>
      <input aria-label="Site" />
      {picker.listOpen && (
        <ul>
          <li>Demo site</li>
        </ul>
      )}
    </div>
  ),
}))

afterEach(cleanup)

describe('StageDialog, Escape on the site search', () => {
  // Catches: Escape meant for the site list throwing away the whole status dialog.
  it.each([
    [true, 0],
    [false, 1],
  ])('with the list open=%s closes the dialog %i time(s)', (listOpen, closes) => {
    picker.listOpen = listOpen
    const onClose = vi.fn()
    render(<StageDialog from="passed" to="endorsed" currentLacking={[]} busy={false} error={null} onClose={onClose} onSave={vi.fn()} />)
    fireEvent.keyDown(screen.getByLabelText('Site'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(closes)
  })
})
