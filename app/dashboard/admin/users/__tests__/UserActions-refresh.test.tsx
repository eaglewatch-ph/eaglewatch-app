// UserActions drives the Manage Users actions, which no longer revalidatePath
// (one render per click) — so the component itself must router.refresh() once
// on success, and never on a refused action.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, settleProbes, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'

const refresh = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }) }))

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), dismiss: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

const actions = vi.hoisted(() => ({
  updateUserRoles: vi.fn(), linkEmployeeByGuardCode: vi.fn(), unlinkEmployee: vi.fn(),
  resetProfileSetup: vi.fn(), deleteUserAccount: vi.fn(), previewLinkByGuardCode: vi.fn(),
}))
vi.mock('../actions', () => actions)
vi.mock('@/app/dashboard/admin/settings/admin-classifications/actions', () => ({
  setUserAdminRoles: vi.fn(), searchPromotableUsers: vi.fn(async () => []),
}))
vi.mock('../UserAuditPeek', () => ({ default: () => null }))

import UserActions from '../UserActions'
import type { Profile } from '@/types/auth'

const profile = (extra: Partial<Profile> = {}) => ({
  id: 'u1', email: 'a@example.com', roles: ['guard'], guard_code_input: '',
  profile_form_submitted_at: '2026-01-01T00:00:00Z', ...extra,
}) as unknown as Profile

// What previewLinkByGuardCode answers for a plain guard link: the Manage sheet's Link opens the shared confirmation first.
const linkPreview = {
  ok: true as const,
  data: {
    employee: { id: 'e1', full_name: 'A B' }, selfReportedName: 'A B', submittedAt: '2026-01-01T00:00:00Z',
    outcome: { kind: 'link', slot: 'primary', linkDefaults: {}, effectiveType: 'guard', newRoles: ['guard'], removedRoles: [], keptRoles: [], addedRoles: [], movedFrom: [] },
  },
}
const confirmLink = async () => fireEvent.click(await screen.findByRole('button', { name: 'Link account' }))

const employee = { id: 'e1', guard_code: 'G1', full_name: 'A B', employee_type: 'guard' }

// The first (refused) click runs inside a transition; its button stays disabled
// until the transition settles, which can trail the error text under load. A
// second click before then is ignored, so wait for the button first.
async function enabled(name: RegExp | string) {
  const btn = screen.getByRole('button', { name }) as HTMLButtonElement
  await waitFor(() => expect(btn.disabled).toBe(false))
  return btn
}

function open(p: Profile, linked: typeof employee | null = null) {
  render(<UserActions profile={p} linkedEmployee={linked} isSuperAdmin canOpenEmployees />)
  fireEvent.click(screen.getByRole('button', { name: 'Manage' }))
}

afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
beforeEach(() => {
  refresh.mockReset()
  toast.error.mockReset()
  toast.success.mockReset()
  stubPing() // every success repaints through useSafeRefresh (probe first); a test that needs the server down re-stubs
  for (const f of Object.values(actions)) f.mockReset()
  actions.previewLinkByGuardCode.mockResolvedValue(linkPreview)
})

describe('UserActions — router.refresh() on success only', () => {
  it('role toggle refreshes after updateUserRoles resolves', async () => {
    actions.updateUserRoles.mockResolvedValue({})
    open(profile(), employee)
    fireEvent.click(screen.getAllByRole('checkbox')[0])
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(actions.updateUserRoles).toHaveBeenCalledTimes(1)
  })

  // Failure caught: the save is not pinned to what the screen showed, so a stale screen silently re-grants / drops roles.
  it('role toggle sends the role list the screen showed as the third argument', async () => {
    actions.updateUserRoles.mockResolvedValue({})
    open(profile({ roles: ['guard', 'sa'] as never }), employee)
    fireEvent.click(screen.getAllByRole('checkbox')[0])
    await waitFor(() => expect(actions.updateUserRoles).toHaveBeenCalledTimes(1))
    expect(actions.updateUserRoles.mock.calls[0][2]).toEqual(['guard', 'sa'])
  })

  // Failure caught: a refused (stale) save looks like a success (no message, the stale list kept as an override, no reload), so the next
  // toggle starts from the wrong list again.
  it('a refused (stale) role save shows the reason, reloads, and the next toggle starts from the props', async () => {
    actions.updateUserRoles.mockResolvedValueOnce({ error: 'roles changed elsewhere' })
    open(profile(), employee)
    fireEvent.click(screen.getAllByRole('checkbox')[0])
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('roles changed elsewhere'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    actions.updateUserRoles.mockResolvedValueOnce({})
    const box = screen.getAllByRole('checkbox')[0] as HTMLInputElement
    await waitFor(() => expect(box.disabled).toBe(false))
    fireEvent.click(box)
    await waitFor(() => expect(actions.updateUserRoles).toHaveBeenCalledTimes(2))
    expect(actions.updateUserRoles.mock.calls[1][1]).toEqual(actions.updateUserRoles.mock.calls[0][1]) // same toggle from the same props, no kept override
    expect(actions.updateUserRoles.mock.calls[1][2]).toEqual(['guard'])
  })

  // updateUserRoles writes the WHOLE role list it is sent, and an unreachable probe leaves the old props on screen: the next toggle must start
  // from the list the server just confirmed, or it re-sends (re-grants) what the first toggle revoked.
  it('a second role toggle after a saved one with the server unreachable starts from the saved list', async () => {
    stubPing({ reachable: false })
    actions.updateUserRoles.mockResolvedValue({})
    open(profile(), employee)
    fireEvent.click(screen.getAllByRole('checkbox')[0])
    await waitFor(() => expect(actions.updateUserRoles).toHaveBeenCalledTimes(1))
    await settleProbes()
    const box = screen.getAllByRole('checkbox')[0] as HTMLInputElement
    await waitFor(() => expect(box.disabled).toBe(false))
    fireEvent.click(box)
    await waitFor(() => expect(actions.updateUserRoles).toHaveBeenCalledTimes(2))
    expect(actions.updateUserRoles.mock.calls[1][1]).toEqual(['guard']) // toggled back from the saved list, not re-sent as the first list
  })

  // The saved-roles override must be dropped when fresh props arrive: if the props later come back to the ORIGINAL list (another admin revoked the
  // role this admin had added), the override must not revive and show / re-send the revoked role.
  it('saved-roles override does not revive when fresh props later return to the original list', async () => {
    stubPing({ reachable: false })
    actions.updateUserRoles.mockResolvedValue({})
    const original = profile()
    const { rerender } = render(<UserActions profile={original} linkedEmployee={employee} isSuperAdmin />)
    fireEvent.click(screen.getByRole('button', { name: 'Manage' }))
    fireEvent.click(screen.getAllByRole('checkbox')[0])
    await waitFor(() => expect(actions.updateUserRoles).toHaveBeenCalledTimes(1))
    await settleProbes()
    const added = (actions.updateUserRoles.mock.calls[0][1] as string[]).filter((r) => !original.roles.includes(r as never))
    // fresh data arrives (the save landed, then someone else changed the roles), then the props return to the original list
    rerender(<UserActions profile={profile({ roles: ['guard', 'driver'] as never })} linkedEmployee={employee} isSuperAdmin />)
    rerender(<UserActions profile={profile()} linkedEmployee={employee} isSuperAdmin />)
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[]
    await waitFor(() => expect(boxes[0].disabled).toBe(false))
    expect(boxes.filter((b) => b.checked).length).toBe(original.roles.length) // shows the original list, not the saved one
    fireEvent.click(boxes[0])
    await waitFor(() => expect(actions.updateUserRoles).toHaveBeenCalledTimes(2))
    const second = actions.updateUserRoles.mock.calls[1][1] as string[]
    expect(second.sort()).toEqual([...original.roles, ...added].sort()) // built from the original list (toggle of the same role repeats the first change)
  })

  // Failure caught: an ok save whose refresh did not land leaves a saved-roles override; a later refused toggle must drop it, or when the props come
  // back to the original list the override revives and every further toggle is sent with the wrong expected list and refused.
  it('a refused save drops the saved-roles override so the next toggle starts from the fresh props', async () => {
    stubPing({ reachable: false })
    actions.updateUserRoles.mockResolvedValueOnce({}) // saved, but the repaint cannot land: override {base: guard, roles: guard + added}
    const original = profile()
    const { rerender } = render(<UserActions profile={original} linkedEmployee={employee} isSuperAdmin />)
    fireEvent.click(screen.getByRole('button', { name: 'Manage' }))
    fireEvent.click(screen.getAllByRole('checkbox')[0])
    await waitFor(() => expect(actions.updateUserRoles).toHaveBeenCalledTimes(1))
    await settleProbes()
    let boxes = screen.getAllByRole('checkbox') as HTMLInputElement[]
    await waitFor(() => expect(boxes[0].disabled).toBe(false))
    actions.updateUserRoles.mockResolvedValueOnce({ error: 'roles changed elsewhere' }) // another admin removed the added role meanwhile
    fireEvent.click(boxes[0])
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('roles changed elsewhere'))
    await settleProbes()
    // the fresh list arrives and is the same as the override's base
    rerender(<UserActions profile={profile()} linkedEmployee={employee} isSuperAdmin />)
    boxes = screen.getAllByRole('checkbox') as HTMLInputElement[]
    await waitFor(() => expect(boxes[0].disabled).toBe(false))
    expect(boxes.filter((b) => b.checked).length).toBe(original.roles.length)
    actions.updateUserRoles.mockResolvedValueOnce({})
    fireEvent.click(boxes[0])
    await waitFor(() => expect(actions.updateUserRoles).toHaveBeenCalledTimes(3))
    expect(actions.updateUserRoles.mock.calls[2][2]).toEqual(original.roles) // expected = the props, not the revived override
  })

  it('link refreshes on success, not on error', async () => {
    stubPing() // the confirmation repaints through useSafeRefresh (probe first)
    actions.linkEmployeeByGuardCode.mockResolvedValueOnce({ error: 'nope' })
    open(profile())
    fireEvent.change(screen.getByPlaceholderText('Guard code'), { target: { value: 'G1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    await confirmLink()
    await screen.findByText('nope')
    expect(refresh).not.toHaveBeenCalled()

    actions.linkEmployeeByGuardCode.mockResolvedValueOnce({ ok: true, data: { outcome: 'linked', roles: ['guard'] } })
    fireEvent.click(await enabled('Link'))
    await confirmLink()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  // The Manage sheet used to link straight away with no identity check: nothing is written until the preview is confirmed, and the preview is for the TYPED code.
  it('Link opens the confirmation for the typed code and writes nothing until it is confirmed', async () => {
    open(profile())
    fireEvent.change(screen.getByPlaceholderText('Guard code'), { target: { value: ' G1 ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    await confirmLink()
    await waitFor(() => expect(actions.linkEmployeeByGuardCode).toHaveBeenCalledWith('u1', 'G1', 'e1', { slot: 'primary', newRoles: ['guard'], removedRoles: [], movedFromIds: [], sets: {} }, '2026-01-01T00:00:00Z'))
    expect(actions.previewLinkByGuardCode).toHaveBeenCalledWith('u1', 'G1', undefined)
  })

  // Failure caught: linking an account that already has admin access offered "Grant admin access" in place of "Open employee".
  it('linking an account that is already admin-tier does not offer "Grant admin access"', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue({ ...linkPreview, data: { ...linkPreview.data, outcome: { ...linkPreview.data.outcome, effectiveType: 'office', newRoles: [] } } })
    actions.linkEmployeeByGuardCode.mockResolvedValue({ ok: true, data: { outcome: 'linked', roles: ['department_manager'] } }) // the result carries the preserved RBAC roles
    open(profile({ roles: ['guard', 'department_manager'] } as Partial<Profile>))
    fireEvent.change(screen.getByPlaceholderText('Guard code'), { target: { value: 'G1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    await confirmLink()
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect((toast.success.mock.calls[0][1] as { action?: { label: string } }).action?.label).toBe('Open employee')
  })

  it('Cancel in the confirmation links nothing', async () => {
    open(profile())
    fireEvent.change(screen.getByPlaceholderText('Guard code'), { target: { value: 'G1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    await screen.findByRole('button', { name: 'Link account' })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Link account' })).toBeNull())
    expect(actions.linkEmployeeByGuardCode).not.toHaveBeenCalled()
  })

  // Lesson 6 / h34: a REJECTED call may have landed — fixed sentence on the existing error line, no refresh while the server is unreachable.
  it('a rejected link with the server unreachable: fixed sentence (no raw text), no refresh, then a returned refusal runs the owed refresh', async () => {
    const ping = stubPing({ reachable: false })
    actions.linkEmployeeByGuardCode.mockRejectedValueOnce(new Error('Failed to fetch'))
    open(profile())
    fireEvent.change(screen.getByPlaceholderText('Guard code'), { target: { value: 'G1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    await confirmLink()
    await screen.findByText('Link failed — check your connection and try again. It may already be linked.')
    expect(screen.queryByText(/Failed to fetch/)).toBeNull()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()

    ping.setReachable(true)
    actions.linkEmployeeByGuardCode.mockResolvedValueOnce({ error: 'nope' })
    fireEvent.click(await enabled('Link'))
    await confirmLink()
    await screen.findByText('nope')
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('unlink refreshes on success, not on error', async () => {
    actions.unlinkEmployee.mockResolvedValueOnce({ error: 'nope' })
    open(profile(), employee)
    fireEvent.click(screen.getByRole('button', { name: /unlink employee record/i }))
    await screen.findByText('nope')
    expect(refresh).not.toHaveBeenCalled()

    actions.unlinkEmployee.mockResolvedValueOnce({})
    fireEvent.click(await enabled(/unlink employee record/i))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  // A hand-linked login has no submitted setup form either: it must not be offered the permanent account delete.
  it('a linked account without a submitted form gets the reset path, not Delete account', () => {
    open(profile({ profile_form_submitted_at: null, status: 'active' } as Partial<Profile>), employee)
    expect(screen.queryByRole('button', { name: /× Delete account/ })).toBeNull()
    expect(screen.getByRole('button', { name: /force re-submit/i })).toBeTruthy()
  })

  // Catches (R1-B1): an inactive (deactivated) unlinked account with no form was offered the permanent delete.
  it('an inactive, unlinked account with no submitted form gets the reset path, not Delete account', () => {
    open(profile({ profile_form_submitted_at: null, status: 'inactive' } as Partial<Profile>))
    expect(screen.queryByRole('button', { name: /× Delete account/ })).toBeNull()
    expect(screen.getByRole('button', { name: /force re-submit/i })).toBeTruthy()
  })

  // Failure caught: an active office admin with no employee link and no setup form read "Awaiting profile setup", which only a pending sign-up is doing.
  it('"Awaiting profile setup" shows for a pending sign-up only', () => {
    open(profile({ profile_form_submitted_at: null, status: 'active' } as Partial<Profile>))
    expect(screen.queryByText(/Awaiting profile setup/)).toBeNull()
    cleanup()
    open(profile({ profile_form_submitted_at: null, status: 'pending' } as Partial<Profile>))
    expect(screen.getByText(/Awaiting profile setup/)).toBeTruthy()
  })

  it('a genuine pending signup (unlinked, pending, no form) is still offered Delete account', () => {
    open(profile({ profile_form_submitted_at: null, status: 'pending' } as Partial<Profile>))
    expect(screen.getByRole('button', { name: /× Delete account/ })).toBeTruthy()
  })

  // An active login with nothing linked (an admin account, a re-activated guard) is just as much a working login.
  it('an active, unlinked account with no submitted form calls resetProfileSetup, never deleteUserAccount', async () => {
    actions.resetProfileSetup.mockResolvedValueOnce({})
    open(profile({ profile_form_submitted_at: null, status: 'active' } as Partial<Profile>))
    fireEvent.click(screen.getByRole('button', { name: /force re-submit/i }))
    fireEvent.click(screen.getByRole('button', { name: /^(delete|reset|confirm)/i }))
    await waitFor(() => expect(actions.resetProfileSetup).toHaveBeenCalledTimes(1))
    expect(actions.deleteUserAccount).not.toHaveBeenCalled()
  })

  it('reset profile refreshes on success, not on error', async () => {
    actions.resetProfileSetup.mockResolvedValueOnce({ error: 'nope' })
    open(profile())
    fireEvent.click(screen.getByRole('button', { name: /force re-submit/i }))
    fireEvent.click(screen.getByRole('button', { name: /^(delete|reset|confirm)/i }))
    await screen.findByText('nope')
    expect(refresh).not.toHaveBeenCalled()

    actions.resetProfileSetup.mockResolvedValueOnce({})
    fireEvent.click(await enabled(/force re-submit/i))
    fireEvent.click(screen.getByRole('button', { name: /^(delete|reset|confirm)/i }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })
})

describe('UserActions — role boxes on an account with no linked employee', () => {
  const box = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement

  // Failure caught: an admin ticks Supervisor on a pending account and linking silently recomputes the roles from the employee, wiping it.
  it('unlinked: an unticked role cannot be ticked, a ticked one can still be cleared', () => {
    open(profile({ roles: ['guard', 'sa'] } as Partial<Profile>))
    expect(box('Supervisor').disabled).toBe(true)
    expect(box('Guard').disabled).toBe(false)
    expect(box('Security Assistant').disabled).toBe(false)
    expect(screen.getByText(/Roles come from the employee record/)).toBeTruthy()
  })

  // Failure caught: the only enabled box of a one-role unlinked account could never save (updateUserRoles throws on an empty operational list), so the stale role looked clearable and every click ended in the "may have saved" retry text.
  it('unlinked with a single role: that role cannot be cleared, and the sheet says why', () => {
    open(profile())
    expect(box('Guard').disabled).toBe(true)
    fireEvent.click(box('Guard'))
    expect(actions.updateUserRoles).not.toHaveBeenCalled()
    expect(screen.getByText(/The only role cannot be cleared here/)).toBeTruthy()
  })

  // Failure caught: an unlinked admin holding only an RBAC role (no operational role) read "The only role cannot be cleared here" next to three empty boxes.
  it('unlinked with no operational role: no "only role" note', () => {
    open(profile({ roles: ['department_manager'] } as Partial<Profile>))
    expect(screen.queryByText(/The only role cannot be cleared here/)).toBeNull()
  })

  // Failure caught: an admin unticks the only role of a linked account; updateUserRoles refuses, so the box looked clearable but every click ended in a failure message.
  it('linked with a single role: that role cannot be cleared, and the sheet says why (no "linking replaces it")', () => {
    open(profile(), employee)
    expect(box('Guard').disabled).toBe(true)
    expect(box('Supervisor').disabled).toBe(false)
    fireEvent.click(box('Guard'))
    expect(actions.updateUserRoles).not.toHaveBeenCalled()
    expect(screen.getByText(/The only role cannot be cleared here: an account needs at least one\.$/)).toBeTruthy()
    expect(screen.queryByText(/linking replaces it/)).toBeNull()
  })

  it('linked: every role box is editable and no note shows', () => {
    open(profile({ roles: ['guard', 'sa'] } as Partial<Profile>), employee)
    expect(box('Supervisor').disabled).toBe(false)
    expect(box('Guard').disabled).toBe(false)
    expect(screen.queryByText(/Roles come from the employee record/)).toBeNull()
  })
})
