// create/update revalidate the employee page themselves (see actions-revalidate.test.ts), so
// OffenseForm's router.push('?tab=offenses') is the ONLY router call after a save: exactly one
// push on success, no refresh, none on a returned error.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'

const push = vi.fn()
const refresh = vi.fn()
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, refresh, replace: vi.fn() }) }))

const actions = vi.hoisted(() => ({ createEmployeeOffense: vi.fn(), updateEmployeeOffense: vi.fn() }))
vi.mock('../actions', () => actions)

// The offense list loads lazily through fetchOptionList; Add is a real successful CreateOutcome,
// so clicking it actually selects the typed value.
vi.mock('@/lib/option-lists/actions', () => ({
  fetchOptionList: async () => ({ ok: true, options: [], perms: { canAdd: true, canManage: true } }),
  addOptionListValue: vi.fn(async (_listKey: string, label: string) => ({
    ok: true, option: { id: `new-${label}`, label, count: 0 }, created: true, viaAlias: false,
  })),
  renameOptionListValue: vi.fn(), deleteOptionListValue: vi.fn(),
}))

// The real picker talks to Supabase; the form only needs its hidden input.
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ name }: { name: string }) => <input type="hidden" name={name} />,
}))

import OffenseForm from '../OffenseForm'

let ping: ReturnType<typeof stubPing>
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
beforeEach(() => {
  ping = stubPing()
  vi.clearAllMocks()
  push.mockReset()
  refresh.mockReset()
  actions.createEmployeeOffense.mockReset()
  actions.updateEmployeeOffense.mockReset()
})

async function fillAndSubmit(typeFields = false) {
  const { container } = render(<OffenseForm employeeId="emp-1" />)
  fireEvent.click(screen.getByRole('button', { name: 'Offense / violation' }))
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'AWOL' } })
  fireEvent.click(await screen.findByRole('option', { name: 'Add “AWOL” as a new offense' }))
  const form = container.querySelector('form') as HTMLFormElement
  await waitFor(() => expect(form.querySelector('input[name="deviation"]')).toHaveValue('AWOL'))
  // Save is held until the picker's Add has settled (onBusyChange), as a person would see it.
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
  if (typeFields) typeIntoFields(form)
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  return form
}

function typeIntoFields(form: HTMLFormElement) {
  fireEvent.change(form.querySelector('input[name="date_reported"]')!, { target: { value: '2026-12-01' } })
  fireEvent.change(form.querySelector('input[name="detachment_name"]')!, { target: { value: 'Old Site' } })
  fireEvent.change(form.querySelector('textarea[name="remarks"]')!, { target: { value: 'typed remark' } })
  fireEvent.click(form.querySelector('input[name="is_past_employment"]')!)
}

function expectTypedValuesKept(form: HTMLFormElement) {
  expect(form.querySelector('input[name="date_reported"]')).toHaveValue('2026-12-01')
  expect(form.querySelector('input[name="detachment_name"]')).toHaveValue('Old Site')
  expect(form.querySelector('textarea[name="remarks"]')).toHaveValue('typed remark')
  expect(form.querySelector('input[name="is_past_employment"]')).toBeChecked()
}

describe('OffenseForm — navigates once after a save', () => {
  it('pushes ?tab=offenses exactly once when the action succeeds', async () => {
    actions.createEmployeeOffense.mockResolvedValue({ ok: true, id: 'off-1' })
    await fillAndSubmit()

    await waitFor(() => expect(push).toHaveBeenCalledTimes(1))
    expect(push).toHaveBeenCalledWith('?tab=offenses')
    const fd = actions.createEmployeeOffense.mock.calls[0][0] as FormData
    expect(fd.get('employee_id')).toBe('emp-1')
    expect(fd.get('deviation')).toBe('AWOL')
  })

  it('shows the error and does not push when the action returns { ok: false }', async () => {
    actions.createEmployeeOffense.mockResolvedValue({ ok: false, error: 'Only admins can record employee offenses' })
    await fillAndSubmit()

    await screen.findByText('Only admins can record employee offenses')
    expect(actions.createEmployeeOffense).toHaveBeenCalledTimes(1)
    expect(push).not.toHaveBeenCalled()
  })

  it('edit mode calls updateEmployeeOffense and pushes once', async () => {
    actions.updateEmployeeOffense.mockResolvedValue({ ok: true, id: 'off-9' })
    render(
      <OffenseForm
        employeeId="emp-1"
        existing={{ id: 'off-9', kind: 'offense', deviation: 'Tardiness', date_reported: null, detachment_id: null, detachment_name: null, date_served: null, is_past_employment: false, remarks: null } as never}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Update' }))

    await waitFor(() => expect(push).toHaveBeenCalledTimes(1))
    expect(push).toHaveBeenCalledWith('?tab=offenses')
    expect(actions.createEmployeeOffense).not.toHaveBeenCalled()
    expect((actions.updateEmployeeOffense.mock.calls[0][0] as FormData).get('id')).toBe('off-9')
  })

  it('success path: the push is the only router call (no refresh)', async () => {
    actions.createEmployeeOffense.mockResolvedValue({ ok: true, id: 'off-1' })
    await fillAndSubmit()
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1))
    expect(push).toHaveBeenCalledWith('?tab=offenses')
    expect(refresh).not.toHaveBeenCalled()
  })

  it('a returned { ok: false } does not refresh (nothing was written)', async () => {
    actions.createEmployeeOffense.mockResolvedValue({ ok: false, error: 'nope' })
    await fillAndSubmit()
    await screen.findByText('nope')
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('OffenseForm — the save call itself rejects', () => {
  it('shows a message, re-enables the button, refreshes once and does not push', async () => {
    actions.createEmployeeOffense.mockRejectedValue(new Error('network'))
    await fillAndSubmit()

    expect(await screen.findByText(/Save failed — check your connection and try again/)).toBeTruthy()
    // The write may have landed with only the response lost, so repaint (once) but stay put.
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(push).not.toHaveBeenCalled()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false))
  })

  it('edit mode: a rejected update shows a message, refreshes once, does not push', async () => {
    actions.updateEmployeeOffense.mockRejectedValue(new Error('network'))
    render(
      <OffenseForm
        employeeId="emp-1"
        existing={{ id: 'off-9', kind: 'offense', deviation: 'Tardiness', date_reported: null, detachment_id: null, detachment_name: null, date_served: null, is_past_employment: false, remarks: null } as never}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Update' }))

    expect(await screen.findByText(/Save failed — check your connection and try again/)).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(push).not.toHaveBeenCalled()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Update' }) as HTMLButtonElement).disabled).toBe(false))
  })
})

// Catches: an action-form resets its fields on submit, so a save that errors blanked (Add) or reverted (Edit)
// what the person typed while the message said "your changes are still here".
describe('OffenseForm — typed values survive a save that errors', () => {
  it('Add: a returned { ok: false } leaves the typed values in the fields', async () => {
    actions.createEmployeeOffense.mockResolvedValue({ ok: false, error: 'Only admins can record employee offenses' })
    const form = await fillAndSubmit(true)
    await screen.findByText('Only admins can record employee offenses')
    expectTypedValuesKept(form)
  })

  it('Add: a rejected save leaves the typed values in the fields', async () => {
    actions.createEmployeeOffense.mockRejectedValue(new Error('network'))
    const form = await fillAndSubmit(true)
    await screen.findByText(/Save failed — check your connection and try again/)
    expectTypedValuesKept(form)
  })

  it('Edit: a returned { ok: false } keeps the edited values instead of reverting to the saved ones', async () => {
    actions.updateEmployeeOffense.mockResolvedValue({ ok: false, error: 'nope' })
    const { container } = render(
      <OffenseForm
        employeeId="emp-1"
        existing={{ id: 'off-9', kind: 'offense', deviation: 'Tardiness', date_reported: '2026-01-01', detachment_id: null, detachment_name: 'Saved Site', date_served: null, is_past_employment: false, remarks: 'saved remark' } as never}
      />,
    )
    const form = container.querySelector('form') as HTMLFormElement
    typeIntoFields(form)
    fireEvent.click(screen.getByRole('button', { name: 'Update' }))
    await screen.findByText('nope')
    expectTypedValuesKept(form)
  })
})

// Catches: the form has no action, so a submit before hydration would be a native GET that puts the remarks
// and other fields in the URL (browser history, request logs).
describe('OffenseForm — no native GET fallback', () => {
  it('the form is a POST form', () => {
    const { container } = render(<OffenseForm employeeId="emp-1" />)
    expect((container.querySelector('form') as HTMLFormElement).method).toBe('post')
  })
})

describe('OffenseForm — safe refresh when the server is unreachable', () => {
  it('a rejected save with the server down: no refresh, the connection toast shows, the failure text stays and Save is usable', async () => {
    ping.setReachable(false)
    actions.createEmployeeOffense.mockRejectedValue(new Error('network'))
    await fillAndSubmit()

    expect(await screen.findByText(/Save failed — check your connection and try again/)).toBeTruthy()
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(/Save failed — check your connection and try again/)).toBeTruthy()
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false))
  })

  it('Save again after an unreachable rejection comes back as a returned error: the owed refresh runs once', async () => {
    ping.setReachable(false)
    actions.createEmployeeOffense.mockRejectedValueOnce(new Error('network'))
    await fillAndSubmit()
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1))
    // The toast can show while the rejected save is still settling (button still "Saving…", disabled):
    // let the probes finish and wait for Save to be usable again before clicking it.
    await settleProbes()
    const saveAgain = await waitFor(() => {
      const btn = screen.getByRole('button', { name: 'Save' })
      expect(btn).toBeEnabled()
      return btn
    })
    expect(refresh).not.toHaveBeenCalled()

    ping.setReachable(true)
    actions.createEmployeeOffense.mockResolvedValueOnce({ ok: false, error: 'Only admins can record employee offenses' })
    fireEvent.click(saveAgain)
    await screen.findByText('Only admins can record employee offenses')
    // a returned error revalidated nothing, so the refresh the rejected save owed runs now
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    expect(push).not.toHaveBeenCalled()
  })
})
