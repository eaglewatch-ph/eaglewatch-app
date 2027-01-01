// The shared "link this account" confirmation. Linking replaces the account's operational roles and the admin never picks
// them, so each test names what an admin would otherwise confirm blind or what a stale/failed answer would do.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'

const refresh = vi.hoisted(() => vi.fn())
const push = vi.hoisted(() => vi.fn())
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push, replace: vi.fn() }) }))
const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn(), warning: vi.fn(), dismiss: vi.fn() }))
vi.mock('sonner', () => ({ toast }))
const actions = vi.hoisted(() => ({ previewLinkByGuardCode: vi.fn(), linkEmployeeByGuardCode: vi.fn() }))
vi.mock('../actions', () => actions)

import LinkAccountConfirmDialog from '../LinkAccountConfirmDialog'
import { LinkedRowsProvider, useLinkedRows } from '../LinkedRows'
import InlineLinkMatch from '../InlineLinkMatch'
import LinkQueue from '../LinkQueue'
import ClaimedAccountLink from '@/app/dashboard/admin/human-resources/employees/[id]/ClaimedAccountLink'
import { SafeRefreshSettler } from '@/components/offline/SafeRefreshSettler'

type Outcome = Record<string, unknown>
const details = (extra: Record<string, unknown> = {}) => ({
  guardCode: 'GC-001', status: 'on_duty', detachmentName: 'Alpha Detachment', startDate: '2024-09-14',
  name: 'same', contact: 'same', logins: { rows: [], missing: 0 }, ...extra,
})
const preview = (outcome: Outcome, extra: Record<string, unknown> = {}) => ({
  ok: true as const,
  data: {
    employee: { id: 'e1', full_name: 'Test Guard' }, selfReportedName: 'Tess Guardian', outcome, linksVersion: 3, today: '2026-12-30',
    details: details(), ...extra,
  },
})
const linkOutcome = (extra: Outcome = {}): Outcome => ({
  kind: 'link', slot: 'primary', linkDefaults: {}, effectiveType: 'guard',
  newRoles: ['guard'], removedRoles: [], keptRoles: [], addedRoles: ['guard'], movedFrom: [], ...extra,
})

function mount(props: Partial<React.ComponentProps<typeof LinkAccountConfirmDialog>> = {}) {
  const onOpenChange = vi.fn()
  render(
    <LinkAccountConfirmDialog
      open onOpenChange={onOpenChange} userId="u1" email="tess+synthetic@example.com" code="GC-001" submittedAt={null} {...props}
    />,
  )
  return { onOpenChange }
}

afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
beforeEach(() => {
  refresh.mockReset(); push.mockReset()
  toast.error.mockReset(); toast.success.mockReset(); toast.warning.mockReset()
  actions.previewLinkByGuardCode.mockReset(); actions.linkEmployeeByGuardCode.mockReset()
  stubPing()
})

describe('LinkAccountConfirmDialog', () => {
  it('shows what the account will get, lose and keep before the admin confirms (a hand-set SA role is silently replaced otherwise)', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome({
      newRoles: ['guard', 'super_admin'], removedRoles: ['supervisor', 'sa'], keptRoles: ['super_admin'],
      linkDefaults: { position: 'Security Guard', employment_type: 'field_employee' },
    })))
    mount()
    expect(screen.getByRole('status').textContent).toMatch(/Checking/)
    await screen.findByText('Will get')
    expect(screen.getByText('Guard').closest('dd')?.textContent).toBe('Guard')
    expect(screen.getByText('Removes').nextElementSibling?.textContent).toBe('Supervisor, Security Assistant')
    expect(screen.getByText('Keeps').nextElementSibling?.textContent).toBe('Super Admin')
    expect(screen.getByText(/Also sets position: Security Guard, employment type: field employee/)).toBeTruthy()
    expect(screen.getByText(/Tess Guardian/)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Test Guard' }).getAttribute('href')).toBe('/dashboard/admin/human-resources/employees/e1')
  })

  // Manage opens the dialog with whatever the admin typed: presenting that as the account holder's own claim corroborates an identity nobody claimed.
  it('labels a code the admin typed as "Guard code" and shows the account\'s own signup claim separately', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome()))
    mount({ claimedCode: 'OTHER-9' })
    await screen.findByText('Guard code')
    expect(screen.queryByText('Claimed code')).toBeNull()
    expect(screen.getByText('Signed up with code').nextElementSibling?.textContent).toBe('OTHER-9')
  })

  it('labels the code "Claimed code" when it is the account\'s own signup claim (any case)', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome()))
    mount({ claimedCode: 'gc-001' })
    await screen.findByText('Claimed code')
    expect(screen.queryByText('Signed up with code')).toBeNull()
  })

  // Failure caught: a match by name alone presented as something the person typed, and "not on record" printed under the employee's real code.
  it('labels the name on the account as such, and says no code was typed', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome(), { selfReportedName: null, accountName: 'Test Guard' }))
    mount({ claimedCode: null, matchedByName: true })
    const name = await screen.findByText('Name on the account')
    expect(name.nextElementSibling?.textContent).toBe('Test Guardmatches')
    expect(screen.getByText('Guard code').nextElementSibling?.textContent).toBe('GC-001no code typed at sign-up')
    expect(screen.queryByText(/self-reported/i)).toBeNull()
  })

  it('says plainly that an office link grants no guard role', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome({ effectiveType: 'office', newRoles: [], addedRoles: [] })))
    mount()
    await screen.findByText(/No guard role — head-office access is granted in Admin Classifications/)
  })

  it('names a second login as such', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome({ slot: 'additional' })))
    mount()
    await screen.findByText('Becomes a second login for this employee.')
  })

  // #2495: linking silently took the login off the employee it was on; the admin must see who loses it, and the
  // confirmation must carry that employee so a different move is refused.
  it('says which employee the login is taken off, and confirms with that employee', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome({ movedFrom: [{ id: 'e0', fullName: 'Old Holder' }] })))
    actions.linkEmployeeByGuardCode.mockResolvedValue({ ok: true, data: { outcome: 'linked', roles: ['guard'] } })
    mount()
    await screen.findByText('Also removes it from Old Holder — a login belongs to one employee.')
    fireEvent.click(screen.getByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(actions.linkEmployeeByGuardCode).toHaveBeenCalledWith(
      'u1', 'GC-001', 'e1', { slot: 'primary', newRoles: ['guard'], removedRoles: [], movedFromIds: ['e0'], sets: {}, linksVersion: 3 }, null,
    ))
  })

  // The typed number replaces the one on file only when the admin leaves the box ticked: a pre-ticked box that ignores the untick, or a
  // box shown for the same / unknown number, would overwrite a good number silently.
  it('offers "Update contact number" pre-ticked when the numbers differ, and confirms with the number the admin saw', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome(), { contactUpdate: { typed: '09000020002', onFile: '09000010001' } }))
    actions.linkEmployeeByGuardCode.mockResolvedValue({ ok: true, data: { outcome: 'linked', roles: ['guard'] } })
    mount()
    const box = await screen.findByRole('checkbox', { name: /Update contact number 09000010001 → 09000020002/ })
    expect((box as HTMLInputElement).checked).toBe(true)
    expect(screen.getByText(/old number stays in the employee's edit history/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(actions.linkEmployeeByGuardCode).toHaveBeenCalledWith(
      'u1', 'GC-001', 'e1', expect.objectContaining({ contactOffer: { onFile: '09000010001', typed: '09000020002', replace: true } }), null,
    ))
  })

  // R1-B2: the unticked box is a decision the server must be able to see, or a number that goes blank meanwhile gets filled with the declined one.
  it('unticking the box still sends the offer the admin saw, marked as a keep (replace false)', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome(), { contactUpdate: { typed: '09000020002', onFile: '09000010001' } }))
    actions.linkEmployeeByGuardCode.mockResolvedValue({ ok: true, data: { outcome: 'linked', roles: ['guard'] } })
    mount()
    fireEvent.click(await screen.findByRole('checkbox', { name: /Update contact number/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(actions.linkEmployeeByGuardCode).toHaveBeenCalled())
    expect(actions.linkEmployeeByGuardCode.mock.calls[0][3]).toMatchObject({ contactOffer: { onFile: '09000010001', typed: '09000020002', replace: false } })
  })

  it('shows no checkbox (and sends no replace) when the numbers are the same or one is unknown', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome(), { contactUpdate: null }))
    actions.linkEmployeeByGuardCode.mockResolvedValue({ ok: true, data: { outcome: 'linked', roles: ['guard'] } })
    mount()
    await screen.findByText('Will get')
    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(actions.linkEmployeeByGuardCode).toHaveBeenCalled())
    expect(actions.linkEmployeeByGuardCode.mock.calls[0][3]).not.toHaveProperty('contactOffer')
  })

  it('confirming links the PREVIEWED employee and the toast names the roles the server granted', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome()))
    actions.linkEmployeeByGuardCode.mockResolvedValue({ ok: true, data: { outcome: 'linked', roles: ['guard', 'supervisor'] } })
    const { onOpenChange } = mount()
    fireEvent.click(await screen.findByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Linked — now Guard + Supervisor', expect.anything()))
    expect(actions.linkEmployeeByGuardCode).toHaveBeenCalledWith('u1', 'GC-001', 'e1', { slot: 'primary', newRoles: ['guard'], removedRoles: [], movedFromIds: [], sets: {}, linksVersion: 3 }, null)
    expect(onOpenChange).toHaveBeenCalledWith(false)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  // Failure caught: after a link the admin is left on a list with no way forward (finding the employee again by hand; head-office staff never reach admin access).
  describe('next-step action on the success toast', () => {
    const actionOf = () => (toast.success.mock.calls.at(-1)?.[1] as { action: { label: string; onClick: () => void } }).action

    it('"Open employee" goes to the linked employee through the router', async () => {
      actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome()))
      actions.linkEmployeeByGuardCode.mockResolvedValue({ ok: true, data: { outcome: 'linked', roles: ['guard'] } })
      mount({ isSuperAdmin: true })
      fireEvent.click(await screen.findByRole('button', { name: 'Link account' }))
      await waitFor(() => expect(toast.success).toHaveBeenCalled())
      expect(actionOf().label).toBe('Open employee')
      actionOf().onClick()
      expect(push).toHaveBeenCalledWith('/dashboard/admin/human-resources/employees/e1')
    })

    it('a head-office link (no guard role) offers a super admin "Grant admin access"; another viewer keeps "Open employee"', async () => {
      actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome({ effectiveType: 'office', newRoles: [], addedRoles: [] })))
      actions.linkEmployeeByGuardCode.mockResolvedValue({ ok: true, data: { outcome: 'linked', roles: [] } })
      mount({ isSuperAdmin: true })
      fireEvent.click(await screen.findByRole('button', { name: 'Link account' }))
      await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
      expect(actionOf().label).toBe('Grant admin access')
      actionOf().onClick()
      expect(push).toHaveBeenCalledWith('/dashboard/admin/settings/admin-classifications')
      cleanup()
      mount({ isSuperAdmin: false })
      fireEvent.click(await screen.findByRole('button', { name: 'Link account' }))
      await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2))
      expect(actionOf().label).toBe('Open employee')
    })

    // Failure caught: linking an account that already holds an admin-tier role (from any entry point) offered "Grant admin access" in place of "Open employee".
    it('a head-office link of an account already holding an admin-tier role offers "Open employee", not "Grant admin access"', async () => {
      actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome({ effectiveType: 'office', newRoles: [], addedRoles: [] })))
      actions.linkEmployeeByGuardCode.mockResolvedValue({ ok: true, data: { outcome: 'linked', roles: ['department_manager'] } })
      mount({ isSuperAdmin: true })
      fireEvent.click(await screen.findByRole('button', { name: 'Link account' }))
      await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
      expect(actionOf().label).toBe('Open employee')
    })

    it('a refused link shows no success toast', async () => {
      actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome()))
      actions.linkEmployeeByGuardCode.mockResolvedValue({ error: 'nope' })
      mount()
      fireEvent.click(await screen.findByRole('button', { name: 'Link account' }))
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('nope'))
      expect(toast.success).not.toHaveBeenCalled()
    })
  })

  it('an already-linked account gets no Link button, so nothing is re-written', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview({ kind: 'already_linked' }))
    mount()
    await screen.findByText(/already linked to/)
    expect(screen.queryByRole('button', { name: 'Link account' })).toBeNull()
  })

  it('an offboarded employee gets no Link button and the reinstate instruction', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview({ kind: 'blocked_inactive', status: 'awol_permanent' }))
    mount()
    await screen.findByText(/is awol permanent — reinstate the employee before linking/)
    expect(screen.queryByRole('button', { name: 'Link account' })).toBeNull()
  })

  it('refuses when the code now resolves to a different employee than the one the page showed', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome()))
    mount({ expectedEmployeeId: 'someone-else' })
    await screen.findByText('The employee for this code changed — close and confirm again.')
    expect(screen.queryByRole('button', { name: 'Link account' })).toBeNull()
  })

  it('a preview that rejects shows a fixed sentence, never the raw error, and offers only Close', async () => {
    actions.previewLinkByGuardCode.mockRejectedValue(new Error('boom: secret detail'))
    mount()
    await screen.findByText(/Couldn't load the link preview/)
    expect(screen.queryByText(/secret detail/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Link account' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
  })

  it('with onError a refused link is reported to the caller and the dialog closes', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome()))
    actions.linkEmployeeByGuardCode.mockResolvedValue({ error: 'nope' })
    const onError = vi.fn()
    const { onOpenChange } = mount({ onError })
    fireEvent.click(await screen.findByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(onError).toHaveBeenCalledWith('nope'))
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(toast.error).not.toHaveBeenCalled()
  })
})

// Catches (R1-B4): the dialog showing the name it previewed while Confirm sends a newer page stamp the admin never reviewed.
describe('LinkAccountConfirmDialog — reviewed details', () => {
  it('refuses with the reload text and never links when the page stamp moved after the preview', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome(), { submittedAt: '2026-11-01T00:00:00Z' }))
    mount({ submittedAt: '2026-11-02T00:00:00Z' })
    fireEvent.click(await screen.findByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('This person just updated their details — reload the page and check them before linking.'))
    expect(actions.linkEmployeeByGuardCode).not.toHaveBeenCalled()
  })
})

describe('LinkAccountConfirmDialog — who the employee is', () => {
  // Failure caught: an admin links without seeing the employee already has a working login, or a failed read reads as "no logins".
  it('shows tenure and existing logins, and says when the logins could not be loaded', async () => {
    const logins = { rows: [{ id: 'u9', email: 'old+synthetic@example.com', accountStatus: 'active', lastSeenAt: null }], missing: 1 }
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome(), { details: details({ logins }) }))
    mount()
    await screen.findByText('2y 3m, started Sep 14, 2024')
    expect(screen.getByText('old+synthetic@example.com').closest('li')?.textContent).toContain('active · last seen not recorded')
    expect(screen.getByText('1 login no longer exists')).toBeTruthy()
    cleanup()
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome(), { details: details({ logins: null, startDate: '2027-01-05' }) }))
    mount()
    await screen.findByText(/Existing logins could not be loaded/)
    expect(screen.queryByText('No existing logins.')).toBeNull()
    expect(screen.getByText('Starts Jan 5, 2027')).toBeTruthy()
  })

  // Failure caught: the admin types a different code than the person claimed and links without noticing.
  it('says when the code is not the one the person typed at sign-up', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome()))
    mount({ claimedCode: 'OTHER-9' })
    await screen.findByText('This is not the code this person typed at sign-up.')
  })
})

describe('LinkAccountConfirmDialog — the linked row leaves', () => {
  function Hidden() {
    return <p data-testid="hidden">{[...(useLinkedRows()?.hidden ?? [])].join(',')}</p>
  }
  const tree = (snapshot: number) => (
    <LinkedRowsProvider snapshot={snapshot}>
      <LinkAccountConfirmDialog open onOpenChange={() => {}} userId="u1" email="tess+synthetic@example.com" code="GC-001" submittedAt={null} />
      <Hidden />
    </LinkedRowsProvider>
  )
  // Failure caught: a refused link removing the row (the account silently drops off the list), or a linked row that never comes back
  // although fresh server data still holds it.
  it('hides the account only after a successful link, until fresh server rows arrive', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome()))
    actions.linkEmployeeByGuardCode.mockResolvedValueOnce({ error: 'nope' }).mockResolvedValueOnce({ ok: true, data: { outcome: 'already_linked', roles: [] } })
    const { rerender } = render(tree(1))
    fireEvent.click(await screen.findByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('nope'))
    expect(screen.getByTestId('hidden').textContent).toBe('')
    await waitFor(() => expect((screen.getByRole('button', { name: 'Link account' }) as HTMLButtonElement).disabled).toBe(false), { timeout: 5000 })
    fireEvent.click(screen.getByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(screen.getByTestId('hidden').textContent).toBe('u1'), { timeout: 5000 }) // a busy machine needs more than the default second
    rerender(tree(2))
    expect(screen.getByTestId('hidden').textContent).toBe('')
  })
})

describe('Link one by one', () => {
  afterEach(() => { vi.useRealTimers() })
  const person = (n: number, employeeId = `e${n}`) => ({ userId: `u${n}`, email: `tess+synthetic${n}@example.com`, code: `GC-00${n}`, employeeId, submittedAt: null })
  // Each test gets its own snapshot: the linked-rows memory outlives a mount.
  let snapshot = 100
  const personPreview = (employeeId: string, outcome: Outcome = linkOutcome()) => preview(outcome, { employee: { id: employeeId, full_name: `Guard ${employeeId}` } })
  const linked = { ok: true as const, data: { outcome: 'linked' as const, roles: ['guard'] } }
  const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement
  // A later person's buttons stay off for a moment after they appear, so this may take longer than the default second on a busy machine.
  const ready = (name = 'Link and next') => waitFor(() => expect(button(name).disabled).toBe(false), { timeout: 5000 })
  function start(items = [person(1), person(2), person(3)]) {
    snapshot += 1
    const view = render(<LinkedRowsProvider snapshot={snapshot}><LinkQueue items={items} /></LinkedRowsProvider>)
    fireEvent.click(button(`Link one by one (${items.length})`))
    return view
  }
  beforeEach(() => {
    actions.previewLinkByGuardCode.mockImplementation(async (_u: string, _c: string, employeeId: string) => personPreview(employeeId))
    actions.linkEmployeeByGuardCode.mockResolvedValue(linked)
  })

  // Failure caught: a tap confirming person 2 with person 1's employee, or the second tap of a double tap skipping someone nobody saw.
  it('keeps Confirm and Skip off until THIS person\'s preview answers', async () => {
    const answers: Array<(v: unknown) => void> = []
    actions.previewLinkByGuardCode.mockImplementation(() => new Promise((resolve) => { answers.push(resolve) }))
    start([person(1), person(2)])
    expect(screen.getByText('1 of 2')).toBeTruthy()
    expect(button('Skip').disabled).toBe(true)
    expect(button('Stop').disabled).toBe(false)
    await act(async () => { answers[0](personPreview('e1')) })
    fireEvent.click(button('Skip'))
    fireEvent.click(button('Skip'))
    expect(screen.getByText('2 of 2')).toBeTruthy()
    expect(button('Link and finish').disabled).toBe(true)
    expect(screen.queryByText('Guard e1')).toBeNull()
    await act(async () => { answers[1](personPreview('e2')) })
    await ready('Link and finish')
    fireEvent.click(button('Link and finish'))
    await waitFor(() => expect(actions.linkEmployeeByGuardCode).toHaveBeenCalledTimes(1))
    expect(actions.linkEmployeeByGuardCode.mock.calls[0].slice(0, 3)).toEqual(['u2', 'GC-002', 'e2'])
  })

  // Failure caught: the second account for one employee linked on what was true before the first link: silently, as a first login.
  it('reads the second account for one employee afresh and shows it as a second login', async () => {
    let holders = 0
    actions.previewLinkByGuardCode.mockImplementation(async () => personPreview('e1', linkOutcome({ slot: holders ? 'additional' : 'primary' })))
    actions.linkEmployeeByGuardCode.mockImplementation(async () => { holders += 1; return linked })
    start([person(1, 'e1'), person(2, 'e1')])
    await ready()
    fireEvent.click(button('Link and next'))
    await screen.findByText('Becomes a second login for this employee.')
    expect(actions.linkEmployeeByGuardCode).toHaveBeenCalledTimes(1)
    await ready('Link and finish')
    fireEvent.click(button('Link and finish'))
    await waitFor(() => expect(actions.linkEmployeeByGuardCode).toHaveBeenCalledTimes(2))
    expect(actions.linkEmployeeByGuardCode.mock.calls[1][3]).toMatchObject({ slot: 'additional' })
  })

  // Failure caught: a double tap writing twice, or Stop / Skip / Escape moving on while a link is being written.
  it('links once on a double tap, and nothing else works while it is being written', async () => {
    let answer: (v: unknown) => void = () => {}
    actions.linkEmployeeByGuardCode.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    start()
    await ready()
    const link = button('Link and next')
    fireEvent.click(link)
    fireEvent.click(link)
    expect(button('Stop').disabled).toBe(true)
    expect(button('Skip').disabled).toBe(true)
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' })
    expect(screen.getByText('1 of 3')).toBeTruthy()
    await act(async () => { answer(linked) })
    expect(actions.linkEmployeeByGuardCode).toHaveBeenCalledTimes(1)
    await screen.findByText('2 of 3')
  })

  // Failure caught: the link and the next preview both answer between the two taps of a double tap, and the second tap links someone unseen.
  it('does not let a double tap confirm the next person when everything answers at once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    start()
    await act(async () => {})
    expect(button('Link and next').disabled).toBe(false) // the first person is not slowed
    await act(async () => { fireEvent.click(button('Link and next')) })
    await act(async () => {})
    expect(screen.getByRole('link', { name: 'Guard e2' })).toBeTruthy()
    await act(async () => { fireEvent.click(button('Link and next')) })
    expect(actions.linkEmployeeByGuardCode).toHaveBeenCalledTimes(1)
    expect(button('Skip').disabled).toBe(true)
    expect(button('Stop').disabled).toBe(false)
    await act(async () => { vi.advanceTimersByTime(500) })
    await act(async () => { fireEvent.click(button('Link and next')) })
    expect(actions.linkEmployeeByGuardCode).toHaveBeenCalledTimes(2)
    expect(actions.linkEmployeeByGuardCode.mock.calls[1][0]).toBe('u2')
  })

  // Failure caught: Skip linking the person, or a queue of skips repainting the page and claiming links.
  it('writes nothing for a skipped person', async () => {
    start([person(1), person(2)])
    await ready()
    fireEvent.click(button('Skip'))
    await ready('Link and finish')
    fireEvent.click(button('Skip'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(actions.linkEmployeeByGuardCode).not.toHaveBeenCalled()
    expect(toast.success).toHaveBeenCalledWith('Linked 0, skipped 2.')
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  // Failure caught: a repaint after every link (rows and dialog jumping), none at the end, or a dialog that dies with its rows.
  it('repaints once, at the end, with one summary', async () => {
    start()
    await ready()
    fireEvent.click(button('Link and next'))
    await screen.findByText('2 of 3')
    await ready()
    fireEvent.click(button('Skip'))
    await ready('Link and finish')
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    fireEvent.click(button('Link and finish'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledTimes(1)
    expect(toast.success).toHaveBeenCalledWith('Linked 2, skipped 1.')
  })

  // Failure caught: the queue moving past a link that was refused, so the admin believes it was made.
  it('stays on a refused person and reads them again only on "Check again"', async () => {
    actions.linkEmployeeByGuardCode.mockResolvedValue({ error: 'This person needs an individual look.' })
    start()
    await ready()
    fireEvent.click(button('Link and next'))
    await screen.findByText('This person needs an individual look.')
    expect(screen.getByText('1 of 3')).toBeTruthy()
    // "1 of 3" does not say which account to look up in the list afterwards.
    expect(screen.getByText('tess+synthetic1@example.com').closest('p')?.textContent).toBe('tess+synthetic1@example.com · claimed code GC-001')
    expect(screen.queryByRole('button', { name: 'Link and next' })).toBeNull()
    await waitFor(() => expect(button('Skip').disabled).toBe(false))
    fireEvent.click(button('Check again'))
    await ready()
    expect(actions.previewLinkByGuardCode).toHaveBeenCalledTimes(2)
    fireEvent.click(button('Stop'))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })

  // Failure caught: after a lost response, a second tap writing again on the old preview, or the landed link never leaving the list.
  it('reads the person again after a lost response before anything can be confirmed', async () => {
    let answer: (v: unknown) => void = () => {}
    actions.linkEmployeeByGuardCode.mockRejectedValue(new TypeError('Failed to fetch'))
    actions.previewLinkByGuardCode
      .mockResolvedValueOnce(personPreview('e1'))
      .mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    start()
    await ready()
    fireEvent.click(button('Link and next'))
    await screen.findByText(/It may already be linked/)
    // The label leaves "Linking…" one render after the message, so wait for the button before checking that it is off.
    expect((await screen.findByRole('button', { name: 'Link and next' }, { timeout: 5000 }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('1 of 3')).toBeTruthy()
    await act(async () => { answer(personPreview('e1', { kind: 'already_linked' })) })
    await screen.findByText(/already linked to/)
    fireEvent.click(button('Next'))
    await screen.findByText('2 of 3')
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    fireEvent.click(button('Stop'))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(toast.success).toHaveBeenCalledWith('Linked 1, skipped 0.')
    expect(actions.linkEmployeeByGuardCode).toHaveBeenCalledTimes(1)
  })

  // Failure caught: leaving mid-queue after a lost response, then Back shows the cached rows (the account still waiting) and nothing re-reads them.
  it('re-reads the page on return when the admin left before a lost link could be checked', async () => {
    actions.linkEmployeeByGuardCode.mockRejectedValue(new TypeError('Failed to fetch'))
    actions.previewLinkByGuardCode.mockResolvedValueOnce(personPreview('e1')).mockImplementationOnce(() => new Promise(() => {}))
    const view = start()
    await ready()
    fireEvent.click(button('Link and next'))
    await screen.findByText(/It may already be linked/)
    view.unmount()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    render(<LinkedRowsProvider snapshot={snapshot}><LinkQueue items={[]} /></LinkedRowsProvider>)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  // Failure caught: the admin leaves AND comes back before the link answers; the reopened page then never hears of it, and an account that
  // was linked stays on the waiting list (#678).
  it.each([
    ['a lost response', () => Promise.reject(new TypeError('Failed to fetch')), ''],
    ['a success', () => Promise.resolve(linked), 'u1'],
  ])('re-reads a page that was reopened before the link answered with %s', async (_name, settle, hidden) => {
    let answer: (v: unknown) => void = () => {}
    actions.linkEmployeeByGuardCode.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    const view = start()
    await ready()
    fireEvent.click(button('Link and next'))
    view.unmount()
    function Hidden() {
      return <p data-testid="hidden">{[...(useLinkedRows()?.hidden ?? [])].join(',')}</p>
    }
    render(<LinkedRowsProvider snapshot={snapshot}><Hidden /></LinkedRowsProvider>)
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    await act(async () => { answer(settle()) })
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('hidden').textContent).toBe(hidden)
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  // Failure caught: the link answers while the reopened page is still loading (nothing on screen to tell), its rows were read before the link
  // committed, and the person just linked stays on the waiting list (#711).
  it.each([
    ['a lost response', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a success', () => Promise.resolve(linked)],
  ])('re-reads the next page to open, once, when no page was on screen for %s', async (_name, settle) => {
    let answer: (v: unknown) => void = () => {}
    actions.linkEmployeeByGuardCode.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    const view = start()
    await ready()
    fireEvent.click(button('Link and next'))
    view.unmount()
    await act(async () => { answer(settle()) })
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    const next = render(<LinkedRowsProvider snapshot={++snapshot}><LinkQueue items={[]} /></LinkedRowsProvider>)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    next.unmount()
    render(<LinkedRowsProvider snapshot={++snapshot}><LinkQueue items={[]} /></LinkedRowsProvider>)
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  // Failure caught: that late answer re-reads the heavy page twice in the app, where the dashboard's settler also picks up what the gone page asks for.
  it.each([
    ['a single link', async () => {
      actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome()))
      snapshot += 1
      const view = render(
        <LinkedRowsProvider snapshot={snapshot}>
          <LinkAccountConfirmDialog open onOpenChange={() => {}} userId="u1" email="tess+synthetic@example.com" code="GC-001" submittedAt={null} />
        </LinkedRowsProvider>,
      )
      await ready('Link account')
      fireEvent.click(button('Link account'))
      return view
    }],
    ['the last person of a queue', async () => {
      const view = start([person(1), person(2)])
      await ready()
      fireEvent.click(button('Skip'))
      await ready('Link and finish')
      fireEvent.click(button('Link and finish'))
      return view
    }],
  ])('re-reads a reopened page only once when %s answers late', async (_name, send) => {
    let answer: (v: unknown) => void = () => {}
    actions.linkEmployeeByGuardCode.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    render(<SafeRefreshSettler />) // mounted by the dashboard layout: it outlives the page
    const view = await send()
    view.unmount()
    render(<LinkedRowsProvider snapshot={snapshot}><LinkQueue items={[]} /></LinkedRowsProvider>)
    await act(async () => { answer(linked) })
    await waitFor(() => expect(refresh).toHaveBeenCalled())
    await settleProbes()
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})

describe('InlineLinkMatch', () => {
  it('opens the confirmation for the suggested employee and binds the link to that employee', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome(), { submittedAt: '2026-11-01T00:00:00Z' }))
    actions.linkEmployeeByGuardCode.mockResolvedValue({ ok: true, data: { outcome: 'already_linked', roles: ['guard'] } })
    render(<InlineLinkMatch userId="u1" email="tess+synthetic@example.com" guardCode=" gc-001 " typedName="" typedContact={null} submittedAt="2026-11-01T00:00:00Z" match={{ id: 'e1', full_name: 'Test Guard' }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Already linked — nothing changed.', expect.anything()))
    expect(actions.linkEmployeeByGuardCode).toHaveBeenCalledWith('u1', 'gc-001', 'e1', { slot: 'primary', newRoles: ['guard'], removedRoles: [], movedFromIds: [], sets: {}, linksVersion: 3 }, '2026-11-01T00:00:00Z')
  })

  // Failure caught: an admin without Human Resources access got an "Open employee" button that only bounced them to the dashboard.
  it('offers "Open employee" after a link only when the viewer can open employee profiles', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome()))
    actions.linkEmployeeByGuardCode.mockResolvedValue({ ok: true, data: { outcome: 'linked', roles: ['guard'] } })
    const link = { userId: 'u1', email: 'tess+synthetic@example.com', guardCode: 'GC-001', typedName: '', typedContact: null, submittedAt: null, match: { id: 'e1', full_name: 'Test Guard' } }
    render(<InlineLinkMatch {...link} />)
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect((toast.success.mock.calls[0][1] as { action?: unknown }).action).toBeUndefined()
    cleanup()
    render(<InlineLinkMatch {...link} canOpenEmployees />)
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2))
    expect((toast.success.mock.calls[1][1] as { action?: { label: string } }).action?.label).toBe('Open employee')
  })

  // The inline match is a last-write-wins pick among employees sharing the code: binding the preview to it would skip the shared-code refusal.
  it('previews by code alone, so a code shared by several employees is still refused', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue({ error: 'Several employees share this code — link from the employee profile.' })
    render(<InlineLinkMatch userId="u1" email="tess+synthetic@example.com" guardCode="GC-001" typedName="" typedContact={null} submittedAt={null} match={{ id: 'e1', full_name: 'Test Guard' }} />)
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    await screen.findByText(/Several employees share this code/)
    expect(actions.previewLinkByGuardCode).toHaveBeenCalledWith('u1', 'GC-001', undefined)
  })

  // The Unlinked table offered a Link button that could only end in the refusal for an offboarded employee.
  it('an offboarded match shows "Offboarded — reinstate first" (linking to the profile) and no Link button', () => {
    render(<InlineLinkMatch userId="u1" email={null} guardCode="GC-001" typedName="" typedContact={null} submittedAt={null} match={{ id: 'e1', full_name: 'Test Guard', status: 'resigned' }} />)
    expect(screen.queryByRole('button', { name: 'Link' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Offboarded — reinstate first' }).getAttribute('href')).toBe('/dashboard/admin/human-resources/employees/e1')
  })

  // The suggested employee's status and detachment moved out of their own Unlinked columns into this cell; losing them
  // here leaves the admin linking without seeing whether the match is on duty or where they work.
  it('shows the match status pill and detachment on a second line, with no stray separator when one is missing', () => {
    const { container, rerender } = render(<InlineLinkMatch userId="u1" email={null} guardCode="GC-001" typedName="" typedContact={null} submittedAt={null} match={{ id: 'e1', full_name: 'Test Guard', status: 'on_duty', detachment_name: 'Alpha Detachment' }} />)
    expect(container.textContent).toContain('On Duty·Alpha Detachment')
    rerender(<InlineLinkMatch userId="u1" email={null} guardCode="GC-001" typedName="" typedContact={null} submittedAt={null} match={{ id: 'e1', full_name: 'Test Guard', status: 'on_duty', detachment_name: null }} />)
    expect(container.textContent).toContain('On Duty')
    expect(container.textContent).not.toContain('·')
    rerender(<InlineLinkMatch userId="u1" email={null} guardCode="GC-001" typedName="" typedContact={null} submittedAt={null} match={{ id: 'e1', full_name: 'Test Guard', status: 'office_staff', detachment_name: 'Alpha Detachment' }} />)
    expect(container.textContent).toContain('Office staff·Alpha Detachment')
  })
})

describe('InlineLinkMatch possible-match panel', () => {
  const match = { id: 'e1', full_name: 'Dela Cruz, Juan A.', guard_code: 'GC-001', contact_number: '0917 123 4567', status: 'on_duty', detachment_name: 'Alpha Detachment', linked_login_count: 0 }
  const mountMatch = (over: Partial<React.ComponentProps<typeof InlineLinkMatch>> = {}) =>
    render(<InlineLinkMatch userId="u1" email="tess+synthetic@example.com" guardCode="gc-001" typedName="Dela Cruz, Juan A." typedContact="+639171234567" submittedAt={null} match={match} {...over} />)

  // The admin lost their place in a long list every time they checked a match; a modified click must still reach the full profile.
  it('a plain click on the name opens the panel without navigating; a Ctrl/Cmd-click is left to the browser; closing returns focus to the name', async () => {
    mountMatch()
    const name = screen.getByRole('link', { name: /Dela Cruz, Juan A\./ })
    expect(fireEvent.click(name, { ctrlKey: true })).toBe(true)
    expect(fireEvent.click(name, { metaKey: true })).toBe(true)
    expect(screen.queryByText('Possible match')).toBeNull()
    expect(fireEvent.click(name)).toBe(false) // preventDefault: no navigation
    expect(screen.getByText('Possible match')).toBeTruthy()
    expect(screen.getByRole('link', { name: /Open full profile/ }).getAttribute('target')).toBe('_blank')
    // Escape closes it and the admin lands back on the name they clicked, not at the top of the page.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(document.activeElement).toBe(name))
  })

  // A wrong-person match that looks right at a glance is the impersonation risk: differences must be named in words, not colour.
  it('marks a different name and a case-only code difference in words, and a matching phone as matching', () => {
    mountMatch({ typedName: 'Pedro Santos' })
    fireEvent.click(screen.getByRole('link', { name: /Dela Cruz, Juan A\./ }))
    const rows = screen.getAllByRole('row')
    const rowOf = (label: string) => rows.find((r) => r.textContent?.startsWith(label))!
    expect(rowOf('Name').textContent).toContain('differs')
    expect(rowOf('Guard code').textContent).toContain('same code, different case')
    expect(rowOf('Contact number').textContent).toContain('matches') // 09171234567 = +639171234567
    expect(rowOf('Contact number').textContent).not.toContain('differs')
  })

})

// Failure caught (bug): only the middle name differs, yet the panel warned "differs", so real warnings were ignored.
describe('InlineLinkMatch name verdict', () => {
  it('a different middle name is a plain note, not "differs"', () => {
    const match = { id: 'e1', full_name: 'Cruz, Juan R.', first_name: 'Juan', middle_name: 'Reyes', last_name: 'Cruz', suffix: null }
    render(<InlineLinkMatch userId="u1" email={null} guardCode="GC-001" typedName="Cruz, Juan S." typedNameParts={{ first_name: 'Juan', middle_name: 'Santos', last_name: 'Cruz' }} typedContact={null} submittedAt={null} match={match} />)
    fireEvent.click(screen.getByRole('link', { name: /Cruz, Juan R\./ }))
    const row = screen.getAllByRole('row').find((r) => r.textContent?.startsWith('Name'))!
    expect(row.textContent).toContain('first and last name match, middle name or suffix differs')
    expect(row.textContent).not.toMatch(/(^|[^x ])differs$/)
    expect(row.querySelector('.text-amber-700')).toBeNull()
  })
})

describe('ClaimedAccountLink (employee profile)', () => {
  // #2494: the profile button linked behind an inline "Confirm link" that showed no roles, so a hand-set Supervisor/SA role was replaced unseen.
  it('shows the roles to be removed before linking, then links bound to the profile employee', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome({ removedRoles: ['supervisor'] })))
    actions.linkEmployeeByGuardCode.mockResolvedValue({ ok: true, data: { outcome: 'linked', roles: ['guard'] } })
    render(<ClaimedAccountLink profileId="u1" employeeId="e1" guardCode="GC-001" submittedAt={null} email="tess+synthetic@example.com" />)
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    await screen.findByText('Removes')
    expect(actions.previewLinkByGuardCode).toHaveBeenCalledWith('u1', 'GC-001', 'e1')
    expect(actions.linkEmployeeByGuardCode).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Linked — now Guard', expect.anything()))
    // already on this employee's profile: no "Open employee" action pointing at the open page
    expect((toast.success.mock.calls.at(-1)?.[1] as { action?: unknown }).action).toBeUndefined()
    expect(actions.linkEmployeeByGuardCode).toHaveBeenCalledWith('u1', 'GC-001', 'e1', expect.objectContaining({ removedRoles: ['supervisor'] }), null)
  })

  // Failure caught: the profile page never told the button the viewer is a super admin, so a head-office link ended with no "Grant admin access" step.
  it('a head-office link by a super admin still offers "Grant admin access" (and never "Open employee")', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome({ effectiveType: 'office', newRoles: [], addedRoles: [] })))
    actions.linkEmployeeByGuardCode.mockResolvedValue({ ok: true, data: { outcome: 'linked', roles: [] } })
    render(<ClaimedAccountLink profileId="u1" employeeId="e1" guardCode="GC-001" submittedAt={null} email="tess+synthetic@example.com" isSuperAdmin />)
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1))
    expect((toast.success.mock.calls[0][1] as { action?: { label: string } }).action?.label).toBe('Grant admin access')
  })

  // The code now resolving to someone else (employee mismatch) must be refused here too, not linked.
  it('refuses when the code now resolves to a different employee than this profile', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(preview(linkOutcome()))
    render(<ClaimedAccountLink profileId="u1" employeeId="other-employee" guardCode="GC-001" submittedAt={null} email="tess+synthetic@example.com" />)
    fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    await screen.findByText(/The employee for this code changed/)
    expect(screen.queryByRole('button', { name: 'Link account' })).toBeNull()
  })
})

// Replace the old login while linking (#603). The server decides the offer; the dialog must never send or claim more than the admin ticked.
describe('LinkAccountConfirmDialog — turning the old login off', () => {
  const logins = { rows: [{ id: 'u9', email: 'old+synthetic@example.com', accountStatus: 'active', lastSeenAt: null }], missing: 0 }
  const offered = (extra: Record<string, unknown> = {}) => preview(linkOutcome({ slot: 'additional' }), {
    details: details({ logins }), replaceLogin: { accountId: 'u9', usedRecently: true }, replaceOffReason: null, ...extra,
  })
  const plain = { slot: 'additional', newRoles: ['guard'], removedRoles: [], movedFromIds: [], sets: {}, linksVersion: 3 }
  const box = () => screen.findByRole('checkbox', { name: /Turn off this old login/ }) as Promise<HTMLInputElement>
  const linked = (oldLogin?: Record<string, unknown>) => ({ ok: true, data: { outcome: 'linked', roles: ['guard'], ...(oldLogin ? { oldLogin } : {}) } })

  // Failure caught: the box ticked by itself (or still ticked on the next opening), so a login goes off that nobody chose.
  it('starts unticked on every opening, and unticked it sends and says nothing new', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(offered())
    actions.linkEmployeeByGuardCode.mockResolvedValue(linked())
    mount()
    expect((await box()).checked).toBe(false)
    expect(screen.getByText('used in the last 7 days')).toBeTruthy()
    expect(screen.getByText(/last seen: not recorded/)).toBeTruthy()
    fireEvent.click(await box())
    cleanup()
    mount()
    expect((await box()).checked).toBe(false)
    expect(screen.queryByText(/Before you turn it off/)).toBeNull()
    expect(screen.getByText('Becomes a second login for this employee.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Linked — now Guard', expect.anything()))
    expect(actions.linkEmployeeByGuardCode.mock.calls[0][3]).toStrictEqual(plain)
  })

  // Failure caught: the admin told the old login is off when it is still on (or not warned about unsent reports before choosing).
  it.each<[string, Record<string, unknown>, 'success' | 'warning', string]>([
    ['off', { state: 'off' }, 'success', 'Linked. The old login is off.'],
    ['not off', { state: 'not_off', reason: 'it is an admin account' }, 'warning', 'Linked. The old login was NOT turned off: it is an admin account. You can handle it in Multiple logins.'],
    ['unknown', { state: 'unknown' }, 'warning', 'Linked. We could not confirm whether the old login is off: check the employee profile.'],
  ])('ticked: says what will happen, sends the login shown, and reports "%s"', async (_label, oldLogin, kind, message) => {
    actions.previewLinkByGuardCode.mockResolvedValue(offered())
    actions.linkEmployeeByGuardCode.mockResolvedValue(linked(oldLogin))
    mount()
    fireEvent.click(await box())
    expect(screen.getByText(/^Before you turn it off: reports saved on their phone/)).toBeTruthy()
    expect(screen.getByText('Becomes their login, and the old one is turned off.')).toBeTruthy()
    expect(screen.queryByText('Becomes a second login for this employee.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(toast[kind]).toHaveBeenCalledWith(message, expect.objectContaining({ action: expect.objectContaining({ label: 'Open employee' }) })))
    expect(actions.linkEmployeeByGuardCode.mock.calls[0][3]).toStrictEqual({ ...plain, replaceLogin: { accountId: 'u9' } })
    expect(toast.success.mock.calls.length + toast.warning.mock.calls.length).toBe(1)
  })

  // Failure caught: a lost answer reading as "only the link may have happened" while a login may now be off.
  it('ticked and the answer is lost: points to the employee profile for the old login', async () => {
    actions.previewLinkByGuardCode.mockResolvedValue(offered())
    actions.linkEmployeeByGuardCode.mockRejectedValue(new Error('network'))
    mount()
    fireEvent.click(await box())
    fireEvent.click(screen.getByRole('button', { name: 'Link account' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      'Link failed — check your connection and try again. It may already be linked. The employee profile shows whether the old login is off.',
    ))
  })

  // Failure caught: no word on why the box is missing, or a queue (which takes only the plain case) offering it.
  it('without an offer says why, and a queue shows neither the box nor the reason', async () => {
    const reason = 'More than one of their logins is on. Use Multiple logins to sort them out.'
    actions.previewLinkByGuardCode.mockResolvedValue(offered({ replaceLogin: null, replaceOffReason: reason }))
    mount()
    await screen.findByText(reason)
    expect(screen.queryByRole('checkbox')).toBeNull()
    cleanup()
    actions.previewLinkByGuardCode.mockResolvedValue(offered({ replaceOffReason: reason }))
    mount({ queue: { position: 1, total: 2, onLinked: vi.fn(), onOwed: vi.fn(), onNext: vi.fn(), onSkip: vi.fn() } })
    await screen.findByText('Will get')
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(screen.queryByText(reason)).toBeNull()
  })
})
