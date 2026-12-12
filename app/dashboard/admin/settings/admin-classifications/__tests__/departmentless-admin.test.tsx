// A plain Admin with no department is view-only everywhere (canViewSection /
// canEditSection loop over zero classifications). Both admin-access editors
// must warn and refuse to save that state, and both admin lists must flag the
// accounts already in it (3 on prod, 2026-09-24).
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'

const setUserAdminRoles = vi.fn()
vi.mock('@/app/dashboard/admin/settings/admin-classifications/actions', () => ({
  setUserAdminRoles: (...a: unknown[]) => setUserAdminRoles(...a),
  searchPromotableUsers: vi.fn(async () => []),
}))
vi.mock('@/app/dashboard/admin/users/actions', () => ({
  updateUserRoles: vi.fn(), linkEmployeeByGuardCode: vi.fn(), unlinkEmployee: vi.fn(),
  resetProfileSetup: vi.fn(), deleteUserAccount: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/users/UserAuditPeek', () => ({ default: () => null }))
// AdminAccessSection recovers a rejected save through useSafeRefresh, which reads the router.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }) }))

import UserEditSheet from '../UserEditSheet'
import UsersTab from '../UsersTab'
import { AdminAccessSection } from '@/app/dashboard/admin/users/UserActions'
import { ClassificationChips } from '@/app/dashboard/admin/users/UsersSection'
import type { AdminUserRow } from '../queries'
import type { Profile } from '@/types/auth'

const row = (roles: string[], classifications: string[] = []): AdminUserRow => ({
  id: 'u1', fullName: 'Tavun Pelio', email: 'a@example.com',
  roles, classifications: classifications as AdminUserRow['classifications'], managerClassifications: [],
  status: 'active',
})

beforeEach(() => { setUserAdminRoles.mockReset(); setUserAdminRoles.mockResolvedValue({ ok: true }) })

describe('UserEditSheet (Settings > Access control)', () => {
  function open(u: AdminUserRow) {
    render(<UserEditSheet user={u} open onOpenChange={() => {}} canEdit callerIsSuperAdmin />)
  }

  it('warns and blocks Save for a plain Admin with no department', () => {
    open(row(['admin']))
    expect(screen.getByText(/pick at least one department/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^save$/i })).toBeDisabled()
  })

  it('ticking a department clears the warning and enables Save', () => {
    open(row(['admin']))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Operations' }))
    expect(screen.queryByText(/pick at least one department/i)).toBeNull()
    expect(screen.getByRole('button', { name: /^save$/i })).not.toBeDisabled()
  })

  it('a Department Manager needs no department', () => {
    open(row(['admin', 'department_manager']))
    expect(screen.queryByText(/pick at least one department/i)).toBeNull()
    expect(screen.getByRole('button', { name: /^save$/i })).not.toBeDisabled()
  })
})

describe('UsersTab (Settings > Access control)', () => {
  it('flags a departmentless plain Admin, not an elevated one', () => {
    render(
      <UsersTab
        canEdit callerIsSuperAdmin
        users={[row(['admin']), { ...row(['admin', 'department_manager']), id: 'u2', fullName: 'Velun' }]}
      />,
    )
    const flagged = screen.getByText('Tavun Pelio').closest('tr')!
    expect(within(flagged).getByText(/no department/i)).toBeInTheDocument()
    const fine = screen.getByText('Velun').closest('tr')!
    expect(within(fine).queryByText(/no department/i)).toBeNull()
    expect(screen.getByText(/1 admin has no department/i)).toBeInTheDocument()
  })

  // #2230: a deactivated admin stays listed (owner decision 2026-12-11) but is tagged and is not an active admin in the head count.
  it('tags a deactivated admin with its status and leaves it out of the no-department count', () => {
    render(
      <UsersTab
        canEdit callerIsSuperAdmin
        users={[row(['admin']), { ...row(['admin']), id: 'u2', fullName: 'Velun', status: 'inactive' }]}
      />,
    )
    const gone = screen.getByText('Velun').closest('tr')!
    expect(within(gone).getByText('Deactivated')).toBeInTheDocument()
    const live = screen.getByText('Tavun Pelio').closest('tr')!
    expect(within(live).queryByText('Deactivated')).toBeNull()
    expect(within(live).queryByText('Active')).toBeNull()
    expect(screen.getByText(/1 admin has no department/i)).toBeInTheDocument()
  })

  it('shows the real word for a pending admin account', () => {
    render(<UsersTab canEdit callerIsSuperAdmin users={[{ ...row(['admin', 'department_manager']), status: 'pending' }]} />)
    expect(screen.getByText('Pending')).toBeInTheDocument()
  })
})

describe('AdminAccessSection (Manage Users)', () => {
  const profile = (roles: string[], cls: string[] = []) =>
    ({ id: 'u1', roles, admin_classifications: cls } as unknown as Profile)

  it('granting plain Admin with no department warns and blocks the save', () => {
    render(<AdminAccessSection profile={profile(['sa'])} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /^admin/i }))
    expect(screen.getByText(/pick at least one department/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /grant admin access/i })).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Operations' }))
    expect(screen.queryByText(/pick at least one department/i)).toBeNull()
    expect(screen.getByRole('button', { name: /grant admin access/i })).not.toBeDisabled()
  })

  it('an existing departmentless admin shows the warning straight away', () => {
    render(<AdminAccessSection profile={profile(['sa', 'admin'])} />)
    expect(screen.getByText(/pick at least one department/i)).toBeInTheDocument()
  })
})

describe('ClassificationChips (Manage Users list)', () => {
  it('shows a "No department" chip for a departmentless plain Admin', () => {
    render(<ClassificationChips roles={['sa', 'admin']} classifications={[]} />)
    expect(screen.getByText(/no department/i)).toBeInTheDocument()
  })
  it('renders nothing for a non-admin', () => {
    const { container } = render(<ClassificationChips roles={['sa']} classifications={[]} />)
    expect(container).toBeEmptyDOMElement()
  })
})
