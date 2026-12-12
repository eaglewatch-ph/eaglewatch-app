// A plain Admin with no department is view-only everywhere (canViewSection /
// canEditSection loop over zero classifications). Both admin-access editors
// must warn and refuse to save that state, and both admin lists must flag the
// accounts already in it (3 on prod, 2026-09-24).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, within, waitFor, act, cleanup } from '@testing-library/react'
import { dialog, dialogBtn, deferred } from '@/__tests__/helpers/confirm-dialog'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'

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
const refresh = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }) }))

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

beforeEach(() => { setUserAdminRoles.mockReset(); setUserAdminRoles.mockResolvedValue({ ok: true }); refresh.mockReset() })
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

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

  // Catches (#3528): a department edit on a Deactivated admin silently turning its access back on. The notice shows, the confirm gates the call,
  // and only the confirmed call carries the opt-in; cancelling saves nothing.
  describe('a deactivated admin', () => {
    const gone = () => ({ ...row(['admin']), status: 'inactive' })
    const tickOps = () => fireEvent.click(screen.getByRole('checkbox', { name: 'Operations' }))

    it('shows the notice and asks to confirm before saving; confirming passes the opt-in', async () => {
      open(gone())
      expect(screen.queryByText(/turn this account.s access back on/i)).toBeNull()
      tickOps()
      expect(screen.getByText(/saving will turn this account.s access back on/i)).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: /^save$/i }))
      await dialog()
      expect(setUserAdminRoles).not.toHaveBeenCalled()
      fireEvent.click(await dialogBtn('Save and turn on'))
      await waitFor(() => expect(setUserAdminRoles).toHaveBeenCalledWith('u1', expect.objectContaining({ confirmActivation: true, classifications: ['operations'] })))
    })

    it('cancelling the confirm saves nothing', async () => {
      open(gone())
      tickOps()
      fireEvent.click(screen.getByRole('button', { name: /^save$/i }))
      fireEvent.click(await dialogBtn('Cancel'))
      expect(setUserAdminRoles).not.toHaveBeenCalled()
    })

    it('an active admin saves straight away with no notice and no opt-in', async () => {
      open(row(['admin']))
      tickOps()
      expect(screen.queryByText(/turn this account.s access back on/i)).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: /^save$/i }))
      await waitFor(() => expect(setUserAdminRoles).toHaveBeenCalledTimes(1))
      expect(setUserAdminRoles.mock.calls[0][1]).not.toHaveProperty('confirmActivation')
    })
  })

  // Catches (#3528 R1-F1/S1): the editor's copy of the status is wrong (the Add admin stub row says 'active' for a pending account; or another admin
  // deactivated it meanwhile), so no notice shows and the first save is refused by the server: the sheet must open its confirm on that answer and
  // resend with the opt-in, not toast a dead-end error.
  it('opens the confirm when the server asks for it despite an active-looking row, then resends with the opt-in', async () => {
    setUserAdminRoles.mockResolvedValueOnce({ ok: false, error: 'x', needsConfirmation: true })
    open(row([]))
    fireEvent.click(screen.getByRole('switch', { name: /department manager/i }))
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }))
    await waitFor(() => expect(setUserAdminRoles).toHaveBeenCalledTimes(1))
    expect(setUserAdminRoles.mock.calls[0][1]).not.toHaveProperty('confirmActivation')
    fireEvent.click(await dialogBtn('Save and turn on'))
    await waitFor(() => expect(setUserAdminRoles).toHaveBeenCalledTimes(2))
    expect(setUserAdminRoles.mock.calls[1][1]).toEqual(expect.objectContaining({ confirmActivation: true }))
  })

  it('a Department Manager needs no department', () => {
    open(row(['admin', 'department_manager']))
    expect(screen.queryByText(/pick at least one department/i)).toBeNull()
    expect(screen.getByRole('button', { name: /^save$/i })).not.toBeDisabled()
  })
})

describe('UsersTab (Settings > Access control)', () => {
  // Catches (#3528 R2-B1): one sheet is shared by every row; a slow save reply for account A asking for the activation confirmation must not
  // open the confirm on account B (whose Confirm would save B's roles though nobody pressed Save on B).
  it("a late confirmation request for one account never opens the confirm on another", async () => {
    const late = deferred<unknown>()
    setUserAdminRoles.mockReturnValueOnce(late.promise)
    render(<UsersTab canEdit callerIsSuperAdmin users={[row([]), { ...row([]), id: 'u2', fullName: 'Velun' }]} />)
    const edit = (name: string) => fireEvent.click(within(screen.getByText(name).closest('tr')!).getByRole('button', { name: 'Edit', hidden: true }))
    edit('Tavun Pelio')
    fireEvent.click(screen.getByRole('switch', { name: /department manager/i }))
    fireEvent.click(screen.getByRole('button', { name: /^save$/i }))
    await waitFor(() => expect(setUserAdminRoles).toHaveBeenCalledTimes(1))
    edit('Velun')
    await act(async () => { late.resolve({ ok: false, error: 'x', needsConfirmation: true }) })
    await settleProbes()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(setUserAdminRoles).toHaveBeenCalledTimes(1)
  })

  // Catches (#9): one open/closed state is shared by every row; a slow SUCCESS reply for account A closed the sheet the admin had meanwhile
  // opened for account B (B's unsaved edits vanished). The normal case, saving while still on A, must still close the sheet.
  describe('closing after a successful save', () => {
    const two = () => render(<UsersTab canEdit callerIsSuperAdmin users={[row([]), { ...row([]), id: 'u2', fullName: 'Velun' }]} />)
    const edit = (name: string) => fireEvent.click(within(screen.getByText(name).closest('tr')!).getByRole('button', { name: 'Edit', hidden: true }))
    const saveDeptMgr = () => {
      fireEvent.click(screen.getByRole('switch', { name: /department manager/i }))
      fireEvent.click(screen.getByRole('button', { name: /^save$/i }))
    }

    it("a late success for one account does not close the sheet opened for another", async () => {
      const late = deferred<unknown>()
      setUserAdminRoles.mockReturnValueOnce(late.promise)
      two()
      edit('Tavun Pelio')
      saveDeptMgr()
      await waitFor(() => expect(setUserAdminRoles).toHaveBeenCalledTimes(1))
      edit('Velun')
      expect(screen.getByText(/Velun · /)).toBeInTheDocument()
      await act(async () => { late.resolve({ ok: true }) })
      await settleProbes()
      expect(screen.getByText(/Velun · /)).toBeInTheDocument()
      expect(screen.getByRole('switch', { name: /department manager/i })).toBeInTheDocument()
    })

    it('a success while still on the same account closes the sheet', async () => {
      two()
      edit('Tavun Pelio')
      saveDeptMgr()
      await waitFor(() => expect(setUserAdminRoles).toHaveBeenCalledTimes(1))
      await waitFor(() => expect(screen.queryByRole('switch', { name: /department manager/i })).toBeNull())
    })

    // Catches (#48): the admin saves account A, dismisses the sheet and reopens A before the reply lands; A's old close matched by account id
    // and shut the reopened sheet, throwing away the edit just made in it.
    it("A's late save success does not close a reopened sheet of A", async () => {
      const late = deferred<unknown>()
      setUserAdminRoles.mockReturnValueOnce(late.promise)
      render(<UsersTab canEdit callerIsSuperAdmin users={[row([])]} />)
      const edit = () => fireEvent.click(within(screen.getByText('Tavun Pelio').closest('tr')!).getByRole('button', { name: 'Edit', hidden: true }))
      edit()
      fireEvent.click(screen.getByRole('switch', { name: /department manager/i }))
      fireEvent.click(screen.getByRole('button', { name: /^save$/i }))
      await waitFor(() => expect(setUserAdminRoles).toHaveBeenCalledTimes(1))
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
      await waitFor(() => expect(screen.queryByText(/^Tavun Pelio · /)).toBeNull())
      edit()
      fireEvent.click(screen.getByRole('switch', { name: /department manager/i }))
      await act(async () => { late.resolve({ ok: true }) })
      await settleProbes()
      expect(screen.getByText(/^Tavun Pelio · /)).toBeInTheDocument()
      expect(screen.getByRole('switch', { name: /department manager/i })).toBeChecked()
    })
  })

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

  // Catches (#3528 R1-S1): the same stale-status refusal in the Manage Users editor: it must open its confirm and resend with the opt-in.
  it('opens the confirm when the server asks for it, then resends with the opt-in', async () => {
    setUserAdminRoles.mockResolvedValueOnce({ ok: false, error: 'x', needsConfirmation: true })
    render(<AdminAccessSection profile={{ ...profile(['sa']), status: 'active' } as unknown as Profile} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /^department manager/i }))
    fireEvent.click(screen.getByRole('button', { name: /grant admin access/i }))
    await waitFor(() => expect(setUserAdminRoles).toHaveBeenCalledTimes(1))
    fireEvent.click(await dialogBtn('Save and turn on'))
    await waitFor(() => expect(setUserAdminRoles).toHaveBeenCalledTimes(2))
    expect(setUserAdminRoles.mock.calls[1][1]).toEqual(expect.objectContaining({ confirmActivation: true }))
  })

  // Catches (#3528 R2-B2): the confirmation answer proves the server was reached, which hands the owed recovery refresh (an earlier save whose
  // response was lost) to this caller; returning to open the dialog dropped it, so a cancelled dialog left the page stale.
  it('runs the owed recovery refresh when it opens the confirm', async () => {
    const ping = stubPing({ reachable: false })
    setUserAdminRoles.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    render(<AdminAccessSection profile={{ ...profile(['sa']), status: 'active' } as unknown as Profile} />)
    fireEvent.click(screen.getByRole('checkbox', { name: /^department manager/i }))
    const grant = () => screen.getByRole('button', { name: /grant admin access/i }) as HTMLButtonElement
    fireEvent.click(grant())
    await waitFor(() => expect(setUserAdminRoles).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    setUserAdminRoles.mockResolvedValueOnce({ ok: false, error: 'x', needsConfirmation: true })
    await waitFor(() => expect(grant().disabled).toBe(false))
    fireEvent.click(grant())
    await dialog()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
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
