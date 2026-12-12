import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const open = vi.fn()
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open }) }))

import EmployeeRowActions from '../EmployeeRowActions'
import type { EmployeeRow } from '../employee-config'

const row = {
  id: 'e1', full_name: 'Guard One', guard_code: 'G-1', position: 'SG', employee_type: 'guard', status: 'active',
  detachment_id: 'd1', detachment_name: 'Alpha', start_date: null, end_date: null,
} as unknown as EmployeeRow

beforeAll(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.hasPointerCapture) (Element.prototype as any).hasPointerCapture = () => false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!Element.prototype.scrollIntoView) (Element.prototype as any).scrollIntoView = () => {}
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

async function openMenu(flags: { canEdit: boolean; canFileMovement: boolean }) {
  const user = userEvent.setup()
  render(<EmployeeRowActions row={row} {...flags} />)
  await user.click(screen.getByRole('button', { name: 'Employee actions' }))
  return user
}

describe('employees list row menu — movement access (Deployment edit, not HR edit)', () => {
  it('HR editor without Deployment edit: Edit Employee stays, File Movement and Change Status are gone', async () => {
    await openMenu({ canEdit: true, canFileMovement: false })
    expect(screen.getByRole('menuitem', { name: /Edit Employee/ })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: /File Movement/ })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: /Change Status/ })).toBeNull()
  })

  it('Deployment editor without HR edit: File Movement and Change Status open the movement form, Edit Employee is gone', async () => {
    const user = await openMenu({ canEdit: false, canFileMovement: true })
    expect(screen.queryByRole('menuitem', { name: /Edit Employee/ })).toBeNull()
    await user.click(screen.getByRole('menuitem', { name: /File Movement/ }))
    expect(open).toHaveBeenCalledTimes(1)
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'movement', audience: 'admin', guard: { id: 'e1' } })
  })

  it('both flags: all three items; neither flag: only the read items', async () => {
    await openMenu({ canEdit: true, canFileMovement: true })
    expect(screen.getByRole('menuitem', { name: /Change Status/ })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: /Edit Employee/ })).toBeTruthy()
    cleanup()
    await openMenu({ canEdit: false, canFileMovement: false })
    expect(screen.getByRole('menuitem', { name: /View Profile/ })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: /File Movement|Change Status|Edit Employee/ })).toBeNull()
  })
})
