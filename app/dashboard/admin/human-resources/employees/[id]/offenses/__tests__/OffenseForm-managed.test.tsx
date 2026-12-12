// The Offense picker is a managed list. Editing an offense binds the field to that record, so an
// undo that restored the record moves the field back with it. Drives the real undo UI; only the
// server actions are mocked.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }) }))
vi.mock('../actions', () => ({ createEmployeeOffense: vi.fn(), updateEmployeeOffense: vi.fn() }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: ({ name }: { name: string }) => <input type="hidden" name={name} />,
}))

const undo = vi.fn()
const fetchChanges = vi.fn()
const fetchList = vi.fn()
vi.mock('@/lib/option-lists/actions', () => ({
  addOptionListValue: vi.fn(),
  renameOptionListValue: vi.fn(),
  deleteOptionListValue: vi.fn(),
  undoOptionListChange: (...a: unknown[]) => undo(...a),
  fetchOptionListChanges: (...a: unknown[]) => fetchChanges(...a),
  fetchOptionList: (...a: unknown[]) => fetchList(...a),
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

import OffenseForm from '../OffenseForm'

afterEach(cleanup)
beforeEach(() => vi.clearAllMocks())

const existing = {
  id: 'off-9', kind: 'offense', deviation: 'Tardiness', date_reported: null, detachment_id: null,
  detachment_name: null, date_served: null, is_past_employment: false, remarks: null,
} as never

const dev = (c: HTMLElement) => c.querySelector('input[name="deviation"]') as HTMLInputElement

describe('OffenseForm managed Offense picker', () => {
  it('new record: the picker loads its list lazily and has no stored value', async () => {
    fetchList.mockResolvedValue({ ok: true, options: [{ id: '1', label: 'AWOL', count: 2 }], perms: { canAdd: true, canManage: false } })
    const { container } = render(<OffenseForm employeeId="emp-1" />)
    expect(dev(container).value).toBe('')
    // The lazy read waits for the page's stream to settle (lib/ui/stream-settled.ts), one tick.
    await waitFor(() => expect(fetchList).toHaveBeenCalledWith('offense'))
    fireEvent.click(screen.getByRole('button', { name: 'Offense / violation' }))
    fireEvent.click(await screen.findByRole('option', { name: /AWOL/ }))
    expect(dev(container).value).toBe('AWOL')
  })

  it('T-27: a list that fails to load shows the notice in the picker, which stays usable', async () => {
    fetchList.mockResolvedValue({ ok: false, error: 'Couldn’t load the list.' })
    const { container } = render(<OffenseForm employeeId="emp-1" />)
    await waitFor(() => expect(fetchList).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Offense / violation' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Couldn’t load the list — you can still type a value.'))
    fireEvent.change(screen.getByRole('combobox', { name: 'Search Offense / violation' }), { target: { value: 'AWOL' } })
    fireEvent.click(screen.getByRole('option', { name: 'Use “AWOL”' }))
    expect(dev(container).value).toBe('AWOL')
  })

  it('T-27: no notice while the list is merely loading or once it loaded', async () => {
    let finish!: (v: unknown) => void
    fetchList.mockReturnValue(new Promise((r) => { finish = r }))
    render(<OffenseForm employeeId="emp-1" />)
    fireEvent.click(screen.getByRole('button', { name: 'Offense / violation' }))
    expect(screen.queryByText(/Couldn’t load the list/)).toBeNull()
    finish({ ok: true, options: [{ id: '1', label: 'AWOL', count: 2 }], perms: { canAdd: true, canManage: false } })
    await screen.findByRole('option', { name: /AWOL/ })
    expect(screen.queryByText(/Couldn’t load the list/)).toBeNull()
  })

  it('edit mode: the stored offense shows no “not in list” flag while the list is still loading', async () => {
    let finish!: (v: unknown) => void
    fetchList.mockReturnValue(new Promise((r) => { finish = r }))
    render(<OffenseForm employeeId="emp-1" existing={existing} />)
    const trigger = screen.getByRole('button', { name: 'Offense / violation' })
    expect(trigger.textContent).toContain('Tardiness')
    expect(trigger.textContent).not.toMatch(/not in list/)
    finish({ ok: true, options: [{ id: '1', label: 'AWOL', count: 2 }], perms: { canAdd: true, canManage: false } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Offense / violation' }).textContent).toMatch(/not in list/))
  })

  it('edit mode: an undo that restored this offense moves the field back to the old spelling', async () => {
    undo.mockResolvedValue({
      ok: true, action: 'merge', fromLabel: 'Tardy', toLabel: 'Tardiness', optionId: '3', sourceId: '2',
      restored: 1, skipped: 0, restoredIds: { employee_offenses: ['off-9'] },
    })
    fetchList.mockResolvedValue({ ok: true, options: [{ id: '3', label: 'Tardiness', count: 4 }], perms: { canAdd: true, canManage: true } })
    fetchChanges.mockResolvedValue({ ok: true, changes: [{
      id: 77, action: 'merge', fromLabel: 'Tardy', toLabel: 'Tardiness', actorName: 'A', totalAffected: 1,
      createdAt: '2026-10-05T01:00:00Z', undoneAt: null, undoneByName: null, undoOf: null, blockedBy: null,
    }] })
    const { container } = render(<OffenseForm employeeId="emp-1" existing={existing} />)
    expect(dev(container).value).toBe('Tardiness')

    // Recent changes only shows once the lazy list has delivered the manage permission.
    fireEvent.click(screen.getByRole('button', { name: 'Offense / violation' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Recent changes' }))
    await screen.findByRole('dialog', { name: 'Recent changes to offenses' })
    fireEvent.click(await screen.findByRole('button', { name: 'Undo: Merged “Tardy” into “Tardiness”' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(dev(container).value).toBe('Tardy'))
  })

  // The popover is rendered inline, so a wrapping <label> would re-dispatch a click on any
  // non-interactive part of it to the trigger button and shut it (or lose an in-progress rename).
  it('a click on blank popover content keeps the popover open (picker is not inside a <label>)', async () => {
    fetchList.mockResolvedValue({ ok: true, options: [], perms: { canAdd: true, canManage: false } })
    const { container } = render(<OffenseForm employeeId="emp-1" />)
    const trigger = screen.getByRole('button', { name: 'Offense / violation' })
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByText('No matches.'))
    expect(screen.getByRole('combobox', { name: 'Search Offense / violation' })).toBeTruthy()
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(trigger.closest('label')).toBeNull()
    expect(container.querySelector('label[for]')?.getAttribute('for')).toBe(trigger.id)
  })

  it('a click on the rename editor\'s margins keeps the editor open with the typed text', async () => {
    fetchList.mockResolvedValue({ ok: true, options: [{ id: '1', label: 'AWOL', count: 2 }], perms: { canAdd: true, canManage: true } })
    render(<OffenseForm employeeId="emp-1" />)
    fireEvent.click(screen.getByRole('button', { name: 'Offense / violation' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Rename AWOL' }))
    const editor = screen.getByRole('textbox', { name: 'New name for AWOL' }) as HTMLInputElement
    fireEvent.change(editor, { target: { value: 'Absent without leave' } })
    fireEvent.click(editor.parentElement as HTMLElement)
    const after = screen.getByRole('textbox', { name: 'New name for AWOL' }) as HTMLInputElement
    expect(after.value).toBe('Absent without leave')
    expect(screen.getByRole('button', { name: 'Offense / violation' }).getAttribute('aria-expanded')).toBe('true')
  })
})
