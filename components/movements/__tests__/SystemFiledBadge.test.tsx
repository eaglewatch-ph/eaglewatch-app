// [X1] The shared "who filed this" badge: the roster import's label, the stale-leave sweep's own label, and nothing for a
// person's row or another cron's. A tap opens the explanation (the house popover), and a tap never reaches the row.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import { LEAVE_SWEEP_NOTES_PREFIX, ROSTER_IMPORT_NOTES_PREFIX } from '@/lib/movements/system-filed'
import { systemFiledBadgeCopy } from '@/lib/movements/system-filed-copy'
import SystemFiledBadge from '../SystemFiledBadge'

afterEach(cleanup)

const importReturn = { submitted_by: SYSTEM_ACTOR_ID, notes: `${ROSTER_IMPORT_NOTES_PREFIX} (returned to duty)`, movement_type: 'assignment_order' }
const importOut = { submitted_by: SYSTEM_ACTOR_ID, notes: `${ROSTER_IMPORT_NOTES_PREFIX} (on leave)`, movement_type: 'vacation_leave' }
const sweep = { submitted_by: SYSTEM_ACTOR_ID, notes: `${LEAVE_SWEEP_NOTES_PREFIX} leave`, movement_type: 'assignment_order' }

describe('SystemFiledBadge', () => {
  it('"Roster import" on a roster-import return and on a roster-import out-movement', () => {
    const { unmount } = render(<SystemFiledBadge row={importReturn} />)
    expect(screen.getByRole('button', { name: /^Roster import/ }).textContent).toBe('Roster import')
    unmount()
    render(<SystemFiledBadge row={importOut} />)
    expect(screen.getByRole('button', { name: /^Roster import/ }).textContent).toBe('Roster import')
  })

  it('"Auto-closed leave" on the stale-leave sweep\'s order, never "Roster import"', () => {
    render(<SystemFiledBadge row={sweep} />)
    expect(screen.getByRole('button', { name: /^Auto-closed leave/ }).textContent).toBe('Auto-closed leave')
    expect(screen.queryByText('Roster import')).toBeNull()
  })

  it('nothing for a person\'s row, another cron\'s row, or a row with no submitter/notes', () => {
    for (const row of [
      { submitted_by: 'user-1', notes: `${ROSTER_IMPORT_NOTES_PREFIX} typed by hand`, movement_type: 'assignment_order' },
      { submitted_by: SYSTEM_ACTOR_ID, notes: 'AWOL auto-flip', movement_type: 'awol' },
      { submitted_by: SYSTEM_ACTOR_ID, notes: null, movement_type: 'awol' },
      {},
    ]) {
      const { container, unmount } = render(<SystemFiledBadge row={row} />)
      expect(container.innerHTML).toBe('')
      expect(systemFiledBadgeCopy(row)).toBeNull()
      unmount()
    }
  })

  it('a tap opens the explanation; a return says there is no order to print', async () => {
    const user = userEvent.setup()
    render(<SystemFiledBadge row={importReturn} />)
    await user.click(screen.getByRole('button', { name: /^Roster import/ }))
    expect(await screen.findByText(/correct the roster sheet instead of editing it/)).toBeInTheDocument()
    expect(screen.getByText(/nothing to print/)).toBeInTheDocument()
  })

  it('only a roster-import RETURN says to correct the sheet instead of editing; an editable out-movement just says where it came from', async () => {
    expect(systemFiledBadgeCopy(importReturn)?.text).toBe(
      'Filed automatically by the roster import; correct the roster sheet instead of editing it.',
    )
    expect(systemFiledBadgeCopy(importOut)?.text).toBe('Filed automatically by the roster import from the roster sheet.')
    // a borrowed return is a return too; an import row of any other type (AWOL, leave, a transfer) stays editable
    expect(systemFiledBadgeCopy({ ...importReturn, movement_type: 'on_duty_borrowed' })?.text).toMatch(/instead of editing it/)
    expect(systemFiledBadgeCopy({ ...importOut, movement_type: 'awol' })?.text).not.toMatch(/instead of editing/)
    // the tap on the badge shows the matching sentence
    const user = userEvent.setup()
    render(<SystemFiledBadge row={importOut} />)
    await user.click(screen.getByRole('button', { name: /^Roster import/ }))
    expect(await screen.findByText('Filed automatically by the roster import from the roster sheet.')).toBeInTheDocument()
    expect(screen.queryByText(/instead of editing it/)).toBeNull()
  })

  it('an out-movement\'s explanation does not talk about printing', () => {
    expect(systemFiledBadgeCopy(importOut)?.note).toBeUndefined()
    expect(systemFiledBadgeCopy(importReturn)?.note).toMatch(/nothing to print/)
    expect(systemFiledBadgeCopy(sweep)?.note).toMatch(/nothing to print/)
  })

  it('its clicks and keys do not reach the row around it', async () => {
    const user = userEvent.setup()
    const rowClick = vi.fn()
    const rowKey = vi.fn()
    render(
      <div onClick={rowClick} onKeyDown={rowKey}>
        <SystemFiledBadge row={importReturn} />
      </div>,
    )
    const btn = screen.getByRole('button', { name: /^Roster import/ })
    await user.click(btn)
    btn.focus()
    await user.keyboard('{Escape}')
    expect(rowClick).not.toHaveBeenCalled()
    expect(rowKey).not.toHaveBeenCalled()
  })
})
