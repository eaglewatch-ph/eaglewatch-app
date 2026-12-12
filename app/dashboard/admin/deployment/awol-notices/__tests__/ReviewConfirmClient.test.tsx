// @vitest-environment jsdom
// ReviewConfirmClient: the page owns ONE instance of each row dialog, and each row's main button is wired to its own row, action and reason.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import { dialog, dialogBtn } from '@/__tests__/helpers/confirm-dialog'

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), confirm: vi.fn(), dismiss: vi.fn(), setDate: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
  usePathname: () => '/dashboard/admin/deployment/awol-notices',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('../actions', () => ({
  confirmAwolCase: mocks.confirm,
  dismissAwolCandidate: mocks.dismiss,
  bulkConfirmAwolCases: vi.fn(),
  bulkDismissAwolCandidates: vi.fn(),
  updateCaseLastDutyDate: mocks.setDate,
  updateGuardMailingAddress: vi.fn(),
  queueNoticeRemail: vi.fn(),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('@/components/ui/dropdown-menu', async () => (await import('@/__tests__/helpers/inline-dropdown-menu')).inlineDropdownMenu)

import ReviewConfirmClient from '../ReviewConfirmClient'

const base = {
  employeeId: 'e', detachment: 'Site A', detachmentId: 'd1', lastDuty: '2026-09-01', holdState: 'eligible' as const, periodCode: null,
  priorCount: 0, detectionReason: 'no_show', status: 'awol_unverified', contactNumber: null,
  addressStreet: '1 Main', addressBarangay: 'B', addressCity: 'C', addressPostal: '1000', pendingRbtd: null, missingPeriods: [],
  filing: { bucket: 'silent', lastPresent: '2026-08-30', daysAfterDetection: -1, daysSinceLastPresent: 40 }, openedOn: '2026-09-02',
}
const mk = (id: string, name: string, over: Record<string, unknown> = {}) => ({ ...base, id, employeeId: `e-${id}`, name, guardCode: id.toUpperCase(), ...over })
const renderList = (rows: unknown[], canEdit = true, dmcGatePolicy: 'strict' | 'warn_only' = 'strict') =>
  render(<ReviewConfirmClient rows={rows as never} dmcGatePolicy={dmcGatePolicy} today="2026-10-01" canEdit={canEdit} />)
const cardOf = (name: string) => within(screen.getByText(name).closest('.rounded-lg') as HTMLElement)

beforeEach(() => {
  stubPing()
  for (const m of Object.values(mocks)) m.mockReset()
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('ReviewConfirmClient page-owned dialogs', () => {
  it('Dismiss opened on the second row renders one dialog, for that row, and submits that row\'s case id', async () => {
    // A dialog mounted per row (or one bound to the first row) would dismiss the wrong guard's case.
    mocks.dismiss.mockResolvedValue({ ok: true, data: { awolUnverified: false } })
    renderList([mk('c1', 'Guard One'), mk('c2', 'Guard Two')])
    fireEvent.click(cardOf('Guard Two').getByRole('button', { name: 'Dismiss — not AWOL…' }))
    const dialogs = await screen.findAllByRole('dialog')
    expect(dialogs).toHaveLength(1)
    expect(within(dialogs[0]).getByText('Dismiss Guard Two — not AWOL')).toBeTruthy()
    fireEvent.change(within(dialogs[0]).getByPlaceholderText(/resigned in person/i), { target: { value: 'resigned in person' } })
    fireEvent.click(within(dialogs[0]).getByRole('button', { name: 'Dismiss case' }))
    await waitFor(() => expect(mocks.dismiss).toHaveBeenCalledWith('c2', 'resigned in person'))
  })
})

describe('ReviewConfirmClient main button ladder', () => {
  const rows = () => [
    mk('c-nodate', 'Guard NoDate', { lastDuty: null, holdState: 'no_attendance' }),
    mk('c-resumed', 'Guard Resumed', { filing: { bucket: 'resumed', lastPresent: '2026-09-20', daysAfterDetection: 3, daysSinceLastPresent: 5 } }),
    mk('c-ready', 'Guard Ready'),
    mk('c-hold', 'Guard Hold', { holdState: 'dmc_hold', missingPeriods: ['2026-11A', '2026-11B'] }),
  ]

  it('each row\'s first match wins: set the date, dismiss a resumed guard, confirm a ready one, open the DMC page for a held one', () => {
    renderList(rows())
    expect(screen.getByRole('button', { name: 'Set last duty date for Guard NoDate' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Dismiss — not AWOL… for Guard Resumed' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Confirm AWOL… for Guard Ready' })).toBeTruthy()
    // Held under the strict policy: no Confirm anywhere on the card, the missing periods named.
    expect(screen.getByRole('link', { name: 'Open DMC page for Guard Hold' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Confirm AWOL… for Guard Hold/ })).toBeNull()
    expect(screen.getByText('Waiting for signed DMC: 2026-11A, 2026-11B')).toBeTruthy()
  })

  it('a resumed row that stopped filing long ago keeps Confirm as its main button; Dismiss stays in the menu only', () => {
    // Dismissing a guard who filed a few days in June and vanished again closes a live case (lib/awol/resumed-filing.ts isBulkDismissable).
    renderList([mk('c-stale', 'Guard Stale', { filing: { bucket: 'resumed', lastPresent: '2026-06-10', daysAfterDetection: 3, daysSinceLastPresent: 112 } })])
    expect(screen.getByRole('button', { name: 'Confirm AWOL… for Guard Stale' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Dismiss — not AWOL… for Guard Stale' })).toBeNull()
    expect(screen.getByText('Dismiss — not AWOL…')).toBeTruthy() // the menu entry
  })

  it('the date button opens the one date dialog for that case and saves that case', async () => {
    mocks.setDate.mockResolvedValue({ ok: true })
    renderList(rows())
    fireEvent.click(screen.getByRole('button', { name: 'Set last duty date for Guard NoDate' }))
    const dialogs = await screen.findAllByRole('dialog')
    expect(dialogs).toHaveLength(1)
    fireEvent.change(dialogs[0].querySelector('input[type="date"]') as HTMLInputElement, { target: { value: '2026-09-15' } })
    fireEvent.click(within(dialogs[0]).getByRole('button', { name: 'Save date' }))
    await waitFor(() => expect(mocks.setDate).toHaveBeenCalledWith({ caseId: 'c-nodate', lastDutyDate: '2026-09-15' }))
  })

  it('Confirm AWOL… opens the Confirm box and confirming sends THAT row\'s id with the picked reason', async () => {
    mocks.confirm.mockResolvedValue({ ok: true })
    renderList(rows())
    fireEvent.click(screen.getByRole('button', { name: 'Confirm AWOL… for Guard Ready' }))
    const box = await dialog()
    fireEvent.change(within(box).getByRole('combobox'), { target: { value: 'sick_leave' } })
    fireEvent.click(await dialogBtn('Confirm AWOL'))
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1))
    expect(mocks.confirm).toHaveBeenCalledWith({ caseId: 'c-ready', reason: 'sick_leave' })
  })

  it('Cancel in the Confirm box calls nothing', async () => {
    renderList(rows())
    fireEvent.click(screen.getByRole('button', { name: 'Confirm AWOL… for Guard Ready' }))
    fireEvent.click(await dialogBtn('Cancel'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(mocks.confirm).not.toHaveBeenCalled()
  })
})

describe('ReviewConfirmClient held rows', () => {
  it('a DMC-hold row names every unsigned period in its Details even when the policy lets Confirm through (no reason line)', () => {
    // Under warn_only the card has no reason line and the Confirm box (the only other place the codes show) is closed or unavailable to viewers.
    const row = mk('c-hold', 'Guard Hold', { holdState: 'dmc_hold', missingPeriods: ['2026-11A', '2026-11B'], periodCode: '2026-11A' })
    renderList([row], false, 'warn_only')
    expect(screen.getByText('2026-11A, 2026-11B')).toBeTruthy()
  })
})

describe('ReviewConfirmClient late saves', () => {
  it('a slow date save for one guard, answered after another guard\'s date dialog was opened, leaves that dialog open', async () => {
    // The shared dialog calls onOpenChange(false) once its awaited save returns; an unscoped close would discard the second guard's picked date.
    let finishA: (v: { ok: true }) => void = () => {}
    mocks.setDate.mockImplementationOnce(() => new Promise((r) => { finishA = r }))
    renderList([
      mk('c-a', 'Guard A', { lastDuty: null, holdState: 'no_attendance' }),
      mk('c-b', 'Guard B', { lastDuty: null, holdState: 'no_attendance' }),
    ])
    fireEvent.click(screen.getByRole('button', { name: 'Set last duty date for Guard A' }))
    const first = (await screen.findAllByRole('dialog'))[0]
    fireEvent.change(first.querySelector('input[type="date"]') as HTMLInputElement, { target: { value: '2026-09-15' } })
    fireEvent.click(within(first).getByRole('button', { name: 'Save date' }))
    await waitFor(() => expect(mocks.setDate).toHaveBeenCalledTimes(1))
    fireEvent.click(within(first).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Set last duty date for Guard B' }))
    expect(within((await screen.findAllByRole('dialog'))[0]).getByText(/Guard B\./)).toBeTruthy()
    finishA({ ok: true })
    await new Promise((r) => setTimeout(r, 50))
    expect(within(screen.getByRole('dialog')).getByText(/Guard B\./)).toBeTruthy()
  })
})

describe('ReviewConfirmClient late saves, same guard', () => {
  it('a slow date save answered after the SAME guard\'s dialog was cancelled and reopened leaves the reopened dialog and its typed date alone', async () => {
    // Kind + row id match the old opening too; only the identity of that opening tells the late answer apart from the new dialog.
    let finish: (v: { ok: true }) => void = () => {}
    mocks.setDate.mockImplementationOnce(() => new Promise((r) => { finish = r }))
    renderList([mk('c-a', 'Guard A', { lastDuty: null, holdState: 'no_attendance' })])
    const open = () => fireEvent.click(screen.getByRole('button', { name: 'Set last duty date for Guard A' }))
    open()
    const first = (await screen.findAllByRole('dialog'))[0]
    fireEvent.change(first.querySelector('input[type="date"]') as HTMLInputElement, { target: { value: '2026-09-15' } })
    fireEvent.click(within(first).getByRole('button', { name: 'Save date' }))
    await waitFor(() => expect(mocks.setDate).toHaveBeenCalledTimes(1))
    fireEvent.click(within(first).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    open()
    const second = (await screen.findAllByRole('dialog'))[0]
    fireEvent.change(second.querySelector('input[type="date"]') as HTMLInputElement, { target: { value: '2026-09-20' } })
    finish({ ok: true })
    await new Promise((r) => setTimeout(r, 50))
    expect((within(screen.getByRole('dialog')).getByDisplayValue('2026-09-20') as HTMLInputElement).value).toBe('2026-09-20')
  })
})

describe('ReviewConfirmClient for a view-only admin', () => {
  it('shows no main button, no checkboxes and only Copy case link in the menu', () => {
    // Every action behind these controls refuses a viewer; offering them is a dead end.
    renderList([mk('c1', 'Guard One'), mk('c2', 'Guard Two', { lastDuty: null, holdState: 'no_attendance' })], false)
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    expect(screen.queryByRole('button', { name: /^(Confirm AWOL|Dismiss|Set last duty date)/ })).toBeNull()
    expect(screen.queryByText('Edit mailing address')).toBeNull()
    expect(screen.queryByText('Open DMC page')).toBeNull()
    expect(screen.getAllByText('Copy case link')).toHaveLength(2)
  })
})
