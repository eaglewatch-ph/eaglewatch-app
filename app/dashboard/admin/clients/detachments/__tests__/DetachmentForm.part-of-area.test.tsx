import { describe, expect, it, vi, afterEach } from 'vitest'
import { useState } from 'react'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'

// The "Part of" picker follows the form's Area (it offers only mains in the same area) and locks while the Area differs from
// the stored one, exactly like a Company change. Mocks mirror DetachmentForm.company.test.tsx.

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/clients/detachments/det-1',
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}))
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-14' }))
vi.mock('../similar-name-actions', () => ({ findSimilarDetachmentNames: vi.fn(async () => []) }))
vi.mock('@/lib/option-lists/actions', () => ({
  addOptionListValue: vi.fn(), renameOptionListValue: vi.fn(), deleteOptionListValue: vi.fn(),
  undoOptionListChange: vi.fn(), fetchOptionListChanges: vi.fn(), fetchOptionList: vi.fn(),
}))
vi.mock('@/app/dashboard/admin/clients/companies/actions', () => ({ quickAddClient: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
const { pickerProps } = vi.hoisted(() => ({ pickerProps: [] as Record<string, unknown>[] }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: function MockPicker(p: Record<string, unknown>) {
    pickerProps.push(p)
    // Stateful like the real uncontrolled picker: the value survives re-renders but resets when the key changes (remount).
    const [value, setValue] = useState((p.defaultValue as string) ?? '')
    return (
      <div>
        <input type="hidden" name={p.name as string} value={value} readOnly data-disabled={String(!!p.disabled)} />
        <button type="button" onClick={() => { setValue('main-picked'); (p.onChange as (d: { id: string }) => void)({ id: 'main-picked' }) }}>pick-main</button>
      </div>
    )
  },
}))

import DetachmentForm from '../DetachmentForm'

const NO_PERMS = { canAdd: false, canManage: false }
function renderForm(defaultValues: Record<string, unknown> = {}, props: Record<string, unknown> = {}) {
  const utils = render(
    <DetachmentForm action={vi.fn(async () => ({}))} clients={[{ id: 'globe', name: 'Globe Telecom' }]} batches={[]} cityOptions={[]}
      cityPerms={NO_PERMS} cityDegraded={false} uniformTypeOptions={[]} uniformTypePerms={NO_PERMS} uniformTypeDegraded={false}
      userId="user-1" singlePostDominantClientIds={[]}
      defaultValues={{ client_id: 'globe', area: 'NCR', ...defaultValues }} {...props} />,
  )
  return { ...utils, form: utils.container.querySelector('form') as HTMLFormElement }
}
const areaSelect = (c: HTMLElement) => c.querySelector('select[name="area"]') as HTMLSelectElement
const lastProps = () => pickerProps[pickerProps.length - 1]
const lastOpts = () => lastProps().searchOpts as Record<string, unknown>

afterEach(() => { cleanup(); pickerProps.length = 0 })

describe('DetachmentForm — Part of picker follows the Area', () => {
  it('searches only mains in the form’s area and re-searches when the Area changes (create)', () => {
    const { container } = renderForm()
    expect(lastOpts()).toMatchObject({ clientId: 'globe', area: 'NCR', onlyTopLevel: true, notMainOffice: true })
    fireEvent.change(areaSelect(container), { target: { value: 'Luzon' } })
    expect(lastOpts()).toMatchObject({ area: 'Luzon' })
    expect(lastProps().disabled).toBeFalsy() // creating: nothing is stored yet, so no lock
  })
  it('creating: changing the Area after picking a main clears the picked parent (no stale other-area main)', () => {
    const { container, form } = renderForm()
    fireEvent.click(screen.getByText('pick-main'))
    expect(new FormData(form).get('parent_detachment_id')).toBe('main-picked')
    fireEvent.change(areaSelect(container), { target: { value: 'Luzon' } })
    expect(new FormData(form).get('parent_detachment_id')).toBe('')
  })
  it('the controlled Area still posts under name="area"', () => {
    const { container, form } = renderForm()
    fireEvent.change(areaSelect(container), { target: { value: 'Visayas' } })
    expect(new FormData(form).get('area')).toBe('Visayas')
  })
  it('editing a SUB: changing the Area locks the picker and still submits the stored parent, with the unlink hint', () => {
    const { container, form } = renderForm(
      { id: 'sub-1', parent_detachment_id: 'main-9' },
      { parentName: 'Main Nine' },
    )
    expect(new FormData(form).get('parent_detachment_id')).toBe('main-9')
    fireEvent.change(areaSelect(container), { target: { value: 'Luzon' } })
    expect(lastProps().disabled).toBe(true)
    expect(new FormData(form).get('parent_detachment_id')).toBe('main-9') // stored parent kept, never cleared
    expect(screen.getByTestId('part-of-company-hint').textContent).toBe(
      'This is a sub-detachment of Main Nine. Unlink it from its main detachment first (on the main detachment\'s page), then change its area.',
    )
    fireEvent.change(areaSelect(container), { target: { value: 'NCR' } }) // back to the stored area: unlocked again
    expect(lastProps().disabled).toBeFalsy()
  })
  it('editing a detachment with no parent: changing the Area locks the picker and says to save first', () => {
    const { container } = renderForm({ id: 'det-1' })
    fireEvent.change(areaSelect(container), { target: { value: 'Mindanao' } })
    expect(lastProps().disabled).toBe(true)
    expect(screen.getByTestId('part-of-company-hint').textContent).toBe('Save the area change first, then pick the main detachment.')
  })
})
