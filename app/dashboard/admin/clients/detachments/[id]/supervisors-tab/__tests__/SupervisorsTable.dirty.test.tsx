import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, act, waitFor } from '@testing-library/react'

vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), readParams: vi.fn(), hrefWith: vi.fn() }) }))
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/clients/detachments/det-1',
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-14' }))
vi.mock('../../../similar-name-actions', () => ({ findSimilarDetachmentNames: vi.fn(async () => []) }))
vi.mock('@/lib/option-lists/actions', () => ({
  addOptionListValue: vi.fn(), renameOptionListValue: vi.fn(), deleteOptionListValue: vi.fn(),
  undoOptionListChange: vi.fn(), fetchOptionListChanges: vi.fn(), fetchOptionList: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/clients/companies/actions', () => ({ quickAddClient: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.mock('../actions', () => ({
  upsertAllowance: vi.fn(), copyFromDetachment: vi.fn(), bulkPasteAllowance: vi.fn(), promoteGuard: vi.fn(),
}))
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))
// The real combo reports a pick through onChange and writes hidden inputs programmatically — no bubbling change.
vi.mock('@/app/dashboard/admin/clients/detachments/EmployeeCombo', () => ({
  EmployeeCombo: (p: { onChange: (id: string) => void }) => (
    <button type="button" data-testid="pick-e2" onClick={() => p.onChange('e2')}>pick</button>
  ),
}))

import DetachmentForm from '../../../DetachmentForm'
import SupervisorsTable from '../SupervisorsTable'

const NO_PERMS = { canAdd: false, canManage: false }
const OPTIONS = [
  { id: 'e1', full_name: 'Ana Cruz', employee_type: 'supervisor' as const, guard_code: null, position: 'Supervisor', start_date: '2026-01-01', status: 'on_duty', awol_notice_sequence: null },
  { id: 'e2', full_name: 'Dan Nilda', employee_type: 'supervisor' as const, guard_code: null, position: 'Supervisor', start_date: null, status: 'on_duty', awol_notice_sequence: null },
]

// The table reaches the form only as a server-rendered slot, so the two are mounted together exactly like that.
function renderBoth(over: { postedUnassigned?: typeof OPTIONS } = {}) {
  const action = vi.fn(async () => ({ ok: true as const }))
  const utils = render(
    <DetachmentForm action={action} clients={[{ id: 'globe', name: 'Globe Telecom' }]} batches={[]}
      cityOptions={[]} cityPerms={NO_PERMS} cityDegraded={false}
      uniformTypeOptions={[]} uniformTypePerms={NO_PERMS} uniformTypeDegraded={false} userId="user-1"
      defaultValues={{ id: 'det-1', name: 'Site', client_id: 'globe' } as never}
      supervisorsTabSlot={
        <SupervisorsTable detachmentId="det-1" options={OPTIONS}
          defaultAssigned={[{ employee_id: 'e1', position: 'Supervisor', shift: 'DS', promotion_order_label: '', start_date: '2026-01-01' }] as never}
          postedUnassigned={over.postedUnassigned ?? []} today="2026-10-14" />
      } />,
  )
  fireEvent.click(screen.getByRole('tab', { name: /Supervisors/ }))
  return { ...utils, action, form: utils.container.querySelector('form') as HTMLFormElement }
}

async function save(form: HTMLFormElement) {
  await act(async () => { fireEvent.submit(form) })
  await waitFor(() => expect(screen.getByText(/Saved ✓/)).toBeInTheDocument())
  expect(screen.queryByText('Unsaved changes')).toBeNull()
}

afterEach(cleanup)

describe('SupervisorsTable — marks the detachment form unsaved', () => {
  it('removing a supervisor after a save', async () => {
    const { form } = renderBoth()
    await save(form)
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
    expect(screen.queryByText(/Saved ✓/)).toBeNull()
  })

  it('one-click Assign of a posted person after a save', async () => {
    const { form } = renderBoth({ postedUnassigned: [OPTIONS[1]] })
    await save(form)
    fireEvent.click(screen.getByRole('button', { name: /Dan Nilda/ }))
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
  })

  it('picking a person in a row after a save (hidden inputs written programmatically)', async () => {
    const { form } = renderBoth()
    await save(form)
    fireEvent.click(screen.getByTestId('pick-e2'))
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
  })

  it('adding a row after a save', async () => {
    const { form } = renderBoth()
    await save(form)
    fireEvent.click(screen.getByRole('button', { name: '+ Add Supervisor' }))
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
  })
})

describe('SupervisorsTable — Start Date of a replaced person', () => {
  it("replacing a saved row's person does not hand their Start Date to the next one", () => {
    // Failure caught: on the edit page too, the first person's date saved on the second person's profile.
    const { form } = renderBoth()
    fireEvent.click(screen.getByTestId('pick-e2'))
    expect(new FormData(form).get('supervisor_start_dates')).toBe('2026-10-14')
  })

  // The tab reloads its data after a save, so the table gets a new defaultAssigned without remounting.
  function typeThenReloadThenReplace(savedDate: string) {
    const table = (start_date: string) => (
      <form>
        <SupervisorsTable detachmentId="det-1" options={OPTIONS}
          defaultAssigned={[{ employee_id: 'e1', position: 'Supervisor', shift: 'DS', promotion_order_label: '', start_date }] as never}
          today="2026-10-14" />
      </form>
    )
    const { container, rerender } = render(table('2026-01-01'))
    fireEvent.change(container.querySelector('input[type="date"]')!, { target: { value: '2026-05-05' } })
    rerender(table(savedDate))
    fireEvent.click(screen.getByTestId('pick-e2'))
    return new FormData(container.querySelector('form')!).get('supervisor_start_dates')
  }

  it('a typed date that was saved is that person\'s own: it does not follow to their replacement', () => {
    // Failure caught: type, save, replace wrote the first person's new date on the second person's profile.
    expect(typeThenReloadThenReplace('2026-05-05')).toBe('2026-10-14')
  })

  it('a typed date still unsaved when the data reloads stays typed', () => {
    // Failure caught: a reload (allowance change, failed save) silently replacing what the user typed.
    expect(typeThenReloadThenReplace('2026-01-01')).toBe('2026-05-05')
  })
})

describe('DetachmentForm — tells its slots a save succeeded', () => {
  it('a successful save dispatches the saved event (the Supervisors tab reloads its SA group hint on it)', async () => {
    const saved = vi.fn()
    window.addEventListener('detachment:form-saved', saved)
    const { form } = renderBoth()
    await save(form)
    window.removeEventListener('detachment:form-saved', saved)
    expect(saved).toHaveBeenCalledTimes(1)
  })
})

describe('SupervisorsTable — roster marker (#3487)', () => {
  it('posts supervisors_loaded even with zero rows, so an emptied roster can be saved but an unopened tab cannot wipe it', () => {
    const { container } = render(
      <form>
        <SupervisorsTable detachmentId="det-1" options={OPTIONS} defaultAssigned={[]} postedUnassigned={[]} today="2026-10-14" />
      </form>,
    )
    expect(container.querySelector('input[name="supervisor_ids"]')).toBeNull()
    expect(new FormData(container.querySelector('form')!).get('supervisors_loaded')).toBe('1')
  })
})
