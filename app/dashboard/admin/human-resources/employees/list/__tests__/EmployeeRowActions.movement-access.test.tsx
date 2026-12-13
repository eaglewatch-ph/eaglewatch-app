import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { open, toastMock } = vi.hoisted(() => ({ open: vi.fn(), toastMock: { success: vi.fn(), error: vi.fn() } }))
vi.mock('sonner', () => ({ toast: toastMock }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open }) }))

import { EmployeeMenu } from '../EmployeeRowActions'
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
  render(<EmployeeMenu row={row} {...flags} />)
  await user.click(screen.getByRole('button', { name: 'Action ··· for Guard One' }))
  return user
}

describe('employees list row menu — movement access (Deployment edit, not HR edit)', () => {
  it('HR editor without Deployment edit: Edit Employee stays, File Movement is gone', async () => {
    await openMenu({ canEdit: true, canFileMovement: false })
    expect(screen.getByRole('menuitem', { name: /Edit Employee/ })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: /File Movement/ })).toBeNull()
  })

  it('Deployment editor without HR edit: File Movement opens the movement form, Edit Employee is gone', async () => {
    const user = await openMenu({ canEdit: false, canFileMovement: true })
    expect(screen.queryByRole('menuitem', { name: /Edit Employee/ })).toBeNull()
    await user.click(screen.getByRole('menuitem', { name: /File Movement/ }))
    expect(open).toHaveBeenCalledTimes(1)
    expect(open.mock.calls[0][0]).toMatchObject({ kind: 'movement', audience: 'admin', guard: { id: 'e1' } })
  })

  // The red "Change Status" item opened the same form as File Movement; one entry is enough.
  it('both flags: File Movement once and Edit Employee, no Change Status; neither flag: only the read items', async () => {
    await openMenu({ canEdit: true, canFileMovement: true })
    expect(screen.getAllByRole('menuitem', { name: /File Movement/ })).toHaveLength(1)
    expect(screen.queryByRole('menuitem', { name: /Change Status/ })).toBeNull()
    expect(screen.getByRole('menuitem', { name: /Edit Employee/ })).toBeTruthy()
    cleanup()
    await openMenu({ canEdit: false, canFileMovement: false })
    expect(screen.getByRole('menuitem', { name: /Movement History/ })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: /Copy All Details/ })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: /File Movement|Edit Employee/ })).toBeNull()
  })

  it('a blocked clipboard shows a toast, never a native alert', async () => {
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {})
    const user = await openMenu({ canEdit: false, canFileMovement: false })
    // after userEvent.setup(), which installs its own clipboard stub
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } })
    await user.click(screen.getByRole('menuitem', { name: /Copy All Details/ }))
    await vi.waitFor(() => expect(toastMock.error).toHaveBeenCalledWith('Copy failed. Your browser may not allow clipboard access.'))
    expect(alertSpy).not.toHaveBeenCalled()
  })
})
