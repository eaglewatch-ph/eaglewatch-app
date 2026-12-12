/** @vitest-environment jsdom */
// A picker's `selected` chip is seeded from `defaultValue` and was then never
// looked at again, so a parent CLEARING the value left the chip standing: on
// UIR / CI Statistics, "Reset all" (and removing the store or guard chip) wiped
// the filter but the picker still displayed the detachment or guard the page
// was no longer filtered by — the filter bar disagreeing with the page it
// filters.
//
// The fix is keyed on `defaultValue`, so the far more common caller — a form
// that passes a constant '' and lets the user pick — is untouched. Both halves
// are asserted here, because "clear it whenever the parent re-renders" would
// break every one of those forms.
import { describe, it, expect, vi } from 'vitest'
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react'
import DetachmentPicker from '../DetachmentPicker'
import EmployeePicker from '../EmployeePicker'
import { getDetachmentById } from '@/lib/detachment-search'
import { getEmployeeById } from '@/lib/employee-search'

// A lookup the test resolves by hand, to land it AFTER a user action.
function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

vi.mock('@/lib/detachment-search', () => ({
  searchDetachments: vi.fn(async () => []),
  getDetachmentById: vi.fn(async (id: string) => ({ id, name: 'Alpha Site', city: 'QC', area: 'NCR', client_name: 'McDonalds', status: 'operational' })),
}))
vi.mock('@/lib/employee-search', () => ({
  searchEmployees: vi.fn(async () => []),
  getEmployeeById: vi.fn(async (id: string) => ({ id, full_name: 'Juan Dela Cruz', guard_code: 'G-1', status: 'on_duty' })),
}))

// The label lookup for a preset id waits for the page to finish streaming in;
// a test can hold that moment back by setting `settle.wait`.
const settle = vi.hoisted(() => ({ wait: null as Promise<void> | null }))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => settle.wait ?? Promise.resolve() }))

describe('DetachmentPicker', () => {
  it('drops the chip when the parent clears the value', async () => {
    const { rerender } = render(<DetachmentPicker name="stats_det" defaultValue="d-1" onChange={() => {}} />)
    await waitFor(() => expect(screen.getByText('Alpha Site')).toBeTruthy())
    rerender(<DetachmentPicker name="stats_det" defaultValue="" onChange={() => {}} />)
    await waitFor(() => expect(screen.queryByText('Alpha Site')).toBeNull())
  })

  it('a lookup that lands after the user cleared the chip does not bring it back', async () => {
    const d = deferred<Awaited<ReturnType<typeof getDetachmentById>>>()
    vi.mocked(getDetachmentById).mockImplementationOnce(() => d.promise)
    const { container } = render(<form><DetachmentPicker name="detachment_id" defaultValue="d-1" /></form>)
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    await act(async () => { d.resolve({ id: 'd-1', name: 'Alpha Site', city: 'QC', area: 'NCR', client_name: 'McDonalds', status: 'operational' } as never) })
    expect(screen.queryByText('Alpha Site')).toBeNull()
    expect((container.querySelector('input[name="detachment_id"]') as HTMLInputElement).value).toBe('')
  })

  it('a parent-supplied id still lands: empty → A, then A → B (e.g. "Filter page to this")', async () => {
    vi.mocked(getDetachmentById).mockImplementation(async (id: string) =>
      ({ id, name: id === 'd-2' ? 'Bravo Site' : 'Alpha Site', city: 'QC', area: 'NCR', client_name: 'McDonalds', status: 'operational' }) as never)
    const { rerender, container } = render(<DetachmentPicker name="det" defaultValue="" />)
    rerender(<DetachmentPicker name="det" defaultValue="d-1" />)
    await waitFor(() => expect(screen.getByText('Alpha Site')).toBeTruthy())
    rerender(<DetachmentPicker name="det" defaultValue="d-2" />)
    await waitFor(() => expect(screen.getByText('Bravo Site')).toBeTruthy())
    expect((container.querySelector('input[name="det"]') as HTMLInputElement).value).toBe('d-2')
  })

  it('a user clear does not block a LATER parent-supplied id (each lookup checks only edits made during it)', async () => {
    vi.mocked(getDetachmentById).mockImplementation(async (id: string) =>
      ({ id, name: id === 'd-2' ? 'Bravo Site' : 'Alpha Site', city: 'QC', area: 'NCR', client_name: 'McDonalds', status: 'operational' }) as never)
    const { rerender, container } = render(<DetachmentPicker name="det" defaultValue="d-1" />)
    await waitFor(() => expect(screen.getByText('Alpha Site')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    rerender(<DetachmentPicker name="det" defaultValue="d-2" />)
    await waitFor(() => expect(screen.getByText('Bravo Site')).toBeTruthy())
    expect((container.querySelector('input[name="det"]') as HTMLInputElement).value).toBe('d-2')
  })

  it('leaves an uncontrolled caller alone — a re-render with the same empty default clears nothing', () => {
    const { rerender, container } = render(<DetachmentPicker name="det" defaultValue="" onChange={() => {}} />)
    const before = container.innerHTML
    rerender(<DetachmentPicker name="det" defaultValue="" onChange={() => {}} />)
    expect(container.innerHTML).toBe(before)
  })
})

describe('EmployeePicker', () => {
  it('a lookup that lands after the user cleared the chip does not bring it back', async () => {
    const d = deferred<Awaited<ReturnType<typeof getEmployeeById>>>()
    vi.mocked(getEmployeeById).mockImplementationOnce(() => d.promise)
    const { container } = render(<form><EmployeePicker name="employee_id" defaultValue="e-1" /></form>)
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    await act(async () => { d.resolve({ id: 'e-1', full_name: 'Juan Dela Cruz', guard_code: 'G-1', status: 'on_duty' } as never) })
    expect(screen.queryByText(/Juan Dela Cruz/)).toBeNull()
    expect((container.querySelector('input[name="employee_id"]') as HTMLInputElement).value).toBe('')
  })

  it('a parent-supplied id change still lands: A → B', async () => {
    vi.mocked(getEmployeeById).mockImplementation(async (id: string) =>
      ({ id, full_name: id === 'e-2' ? 'Maria Santos' : 'Juan Dela Cruz', guard_code: 'G-1', status: 'on_duty' }) as never)
    const { rerender } = render(<EmployeePicker name="guard" defaultValue="e-1" />)
    await waitFor(() => expect(screen.getByText(/Juan Dela Cruz/)).toBeTruthy())
    rerender(<EmployeePicker name="guard" defaultValue="e-2" />)
    await waitFor(() => expect(screen.getByText(/Maria Santos/)).toBeTruthy())
  })

  it('switching to free text while the lookup is in flight does not bring the chip back', async () => {
    const d = deferred<Awaited<ReturnType<typeof getEmployeeById>>>()
    vi.mocked(getEmployeeById).mockImplementationOnce(() => d.promise)
    const { container } = render(<form><EmployeePicker name="employee_id" freeTextName="employee_name" defaultValue="e-1" /></form>)
    fireEvent.click(screen.getByRole('button', { name: 'Type a name' }))
    await act(async () => { d.resolve({ id: 'e-1', full_name: 'Juan Dela Cruz', guard_code: 'G-1', status: 'on_duty' } as never) })
    fireEvent.click(screen.getByRole('button', { name: 'Pick from roster' }))
    expect(screen.queryByText(/Juan Dela Cruz/)).toBeNull()
    expect((container.querySelector('input[name="employee_id"]') as HTMLInputElement).value).toBe('')
  })

  it('drops the chip when the parent clears the value', async () => {
    const { rerender } = render(<EmployeePicker name="stats_guard" defaultValue="e-1" onChange={() => {}} />)
    await waitFor(() => expect(screen.getByText(/Juan Dela Cruz/)).toBeTruthy())
    rerender(<EmployeePicker name="stats_guard" defaultValue="" onChange={() => {}} />)
    await waitFor(() => expect(screen.queryByText(/Juan Dela Cruz/)).toBeNull())
  })
})

describe('a preset label that arrives late', () => {
  it('never puts the preset back over a clear the user made while it waited', async () => {
    let release!: () => void
    settle.wait = new Promise<void>((r) => { release = r })
    try {
      const { container } = render(<EmployeePicker name="guard" defaultValue="e-1" onChange={() => {}} />)
      fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
      await act(async () => { release() })
      expect(screen.queryByText(/Juan Dela Cruz/)).toBeNull()
      expect((container.querySelector('input[type="hidden"][name="guard"]') as HTMLInputElement).value).toBe('')
    } finally {
      settle.wait = null
    }
  })
})
