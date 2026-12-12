import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react'

vi.mock('../../../actions', () => ({ updateAccessibilityReport: vi.fn() }))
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

import EditAccessibilityForm from '../EditAccessibilityForm'

afterEach(cleanup)
beforeEach(() => vi.clearAllMocks())

const report = {
  id: 'rep-1', submitted_at: '2026-10-01T00:00:00Z', contact_number: null, civil_status: null,
  address_line_1: null, address_line_2: null, city: 'Parañaque', mode_of_transportation: null,
  travel_time_to_detachment: null, travel_time_home: null,
  children_visit_frequency: null, spouse_visit_frequency: null,
}
const proxyOf = (c: HTMLElement) => c.querySelector('input[name="city"]') as HTMLInputElement

describe('EditAccessibilityForm City picker', () => {
  it('a non-admin submitter (no add perm) gets free text: Use “X”, no Add, no Rename', () => {
    render(<EditAccessibilityForm report={report} cityOptions={[{ id: '3', label: 'Parañaque', count: 2 }]}
      cityPerms={{ canAdd: false, canManage: false }} cityDegraded={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'City' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Search City' }), { target: { value: 'Binangonan' } })
    expect(screen.getByRole('option', { name: 'Use “Binangonan”' })).toBeTruthy()
    expect(screen.queryByRole('option', { name: /^Add “/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Rename / })).toBeNull()
  })

  it('an admin submitter (add + manage perms) gets Add and Rename, and no free-text Use', () => {
    render(<EditAccessibilityForm report={report} cityOptions={[{ id: '3', label: 'Parañaque', count: 2 }]}
      cityPerms={{ canAdd: true, canManage: true }} cityDegraded={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'City' }))
    expect(screen.getByRole('button', { name: 'Rename Parañaque' })).toBeTruthy()
    fireEvent.change(screen.getByRole('combobox', { name: 'Search City' }), { target: { value: 'Binangonan' } })
    expect(screen.getByRole('option', { name: 'Add “Binangonan” as a new city' })).toBeTruthy()
    expect(screen.queryByRole('option', { name: 'Use “Binangonan”' })).toBeNull()
  })

  it('an undo that restored this report moves City back to the old spelling', async () => {
    const options = [{ id: '3', label: 'Parañaque', count: 4 }]
    undo.mockResolvedValue({
      ok: true, action: 'merge', fromLabel: 'Paranaque', toLabel: 'Parañaque', optionId: '3', sourceId: '2',
      restored: 1, skipped: 0, restoredIds: { accessibility_reports: ['rep-1'] },
    })
    fetchList.mockResolvedValue({ ok: true, options, perms: { canAdd: true, canManage: true } })
    fetchChanges.mockResolvedValue({ ok: true, changes: [{
      id: 77, action: 'merge', fromLabel: 'Paranaque', toLabel: 'Parañaque', actorName: 'A', totalAffected: 1,
      createdAt: '2026-10-05T01:00:00Z', undoneAt: null, undoneByName: null, undoOf: null, blockedBy: null,
    }] })
    const { container } = render(<EditAccessibilityForm report={report} cityOptions={options}
      cityPerms={{ canAdd: true, canManage: true }} cityDegraded={false} />)
    expect(proxyOf(container).value).toBe('Parañaque')

    fireEvent.click(screen.getByRole('button', { name: 'City' }))
    fireEvent.click(screen.getByRole('button', { name: 'Recent changes' }))
    expect(await screen.findByRole('dialog', { name: 'Recent changes to cities' })).toBeTruthy()
    fireEvent.click(await screen.findByRole('button', { name: 'Undo: Merged “Paranaque” into “Parañaque”' }))
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(proxyOf(container).value).toBe('Paranaque'))
  })

  it('T-27: a degraded city list shows the notice (a viewer without add rights can still type)', async () => {
    render(<EditAccessibilityForm report={report} cityOptions={[]} cityPerms={{ canAdd: false, canManage: false }} cityDegraded />)
    fireEvent.click(screen.getByRole('button', { name: 'City' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Couldn’t load the list — you can still type a value.'))
  })
})

describe('EditAccessibilityForm City label (R-LABEL)', () => {
  // The picker carries aria-label="City", so getByLabelText('City') would pass even with no <label> link.
  // Assert the visible <label> itself is wired to the trigger.
  it('the visible City label is associated with the picker trigger (htmlFor === trigger id)', () => {
    render(<EditAccessibilityForm report={report} cityOptions={[{ id: '3', label: 'Parañaque', count: 2 }]}
      cityPerms={{ canAdd: false, canManage: false }} cityDegraded={false} />)
    const label = screen.getByText('City', { selector: 'label' }) as HTMLLabelElement
    const trigger = screen.getByRole('button', { name: 'City' })
    expect(label.htmlFor).not.toBe('')
    expect(label.htmlFor).toBe(trigger.id)
    expect(label.control).toBe(trigger)
    expect(label.contains(trigger)).toBe(false)
  })
})

describe('EditAccessibilityForm address labels', () => {
  it('Line 1, Line 2 and City labels are associated with their inputs', () => {
    render(<EditAccessibilityForm report={report} cityOptions={[{ id: '3', label: 'Parañaque', count: 2 }]}
      cityPerms={{ canAdd: true, canManage: true }} cityDegraded={false} />)
    expect((screen.getByLabelText(/^Line 1/) as HTMLInputElement).name).toBe('address_line_1')
    expect((screen.getByLabelText('Line 2') as HTMLInputElement).name).toBe('address_line_2')
    // City carries an aria-label too, so getByLabelText would pass with no <label> link: assert the label's own control.
    expect((screen.getByText('City', { selector: 'label' }) as HTMLLabelElement).control).toBe(screen.getByRole('button', { name: 'City' }))
  })
})
