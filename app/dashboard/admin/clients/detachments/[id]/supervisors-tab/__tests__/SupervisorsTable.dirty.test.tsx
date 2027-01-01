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
vi.mock('@/components/settings/DisplayPrefsProvider', () => ({ useDisplayPrefs: () => ({ tableDensity: 'comfortable' }) }))
// The real combo reports a pick through onChange and writes hidden inputs programmatically — no bubbling change.
vi.mock('@/app/dashboard/admin/clients/detachments/EmployeeCombo', () => ({
  EmployeeCombo: (p: { onChange: (id: string) => void }) => (
    <>
      <button type="button" data-testid="pick-e1" onClick={() => p.onChange('e1')}>pick</button>
      <button type="button" data-testid="pick-e2" onClick={() => p.onChange('e2')}>pick</button>
    </>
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
function renderBoth() {
  const action = vi.fn(async () => ({ ok: true as const }))
  const utils = render(
    <DetachmentForm action={action} clients={[{ id: 'globe', name: 'Globe Telecom' }]} batches={[]}
      cityOptions={[]} cityPerms={NO_PERMS} cityDegraded={false}
      uniformTypeOptions={[]} uniformTypePerms={NO_PERMS} uniformTypeDegraded={false} userId="user-1"
      defaultValues={{ id: 'det-1', name: 'Site', client_id: 'globe' } as never}
      supervisorsTabSlot={
        <SupervisorsTable options={OPTIONS} today="2026-10-14" />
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
  it("replacing a row's person does not hand their Start Date to the next one", () => {
    // Failure caught: the first person's date saved on the second person's profile.
    const { container } = render(<form><SupervisorsTable options={OPTIONS} today="2026-10-14" /></form>)
    const form = container.querySelector('form') as HTMLFormElement
    fireEvent.click(screen.getByTestId('pick-e1'))
    expect(new FormData(form).get('supervisor_start_dates')).toBe('2026-01-01')
    expect(new FormData(form).get('supervisor_since_expected')).toBe('2026-01-01')
    fireEvent.click(screen.getByTestId('pick-e2'))
    expect(new FormData(form).get('supervisor_start_dates')).toBe('2026-10-14')
    expect(new FormData(form).get('supervisor_since_expected')).toBe('')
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
