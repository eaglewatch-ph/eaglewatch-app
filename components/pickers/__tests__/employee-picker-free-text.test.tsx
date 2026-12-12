/** @vitest-environment jsdom */
// "Reported by" style pickers (freeTextName set): a typed name that is not on the
// roster used to be dropped (the dropdown said "No matching employees." and the
// free-text hidden input stayed ''), and Enter with no results fell through and
// submitted the parent form. These tests pin the fix: the typed text is kept
// (as-typed row / blur / hidden-input fallback), Enter never submits, and
// suggestion chips fill the field in one tap.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import EmployeePicker from '../EmployeePicker'
import { searchEmployees } from '@/lib/employee-search'

vi.mock('@/lib/employee-search', () => ({
  searchEmployees: vi.fn(async () => []),
  getEmployeeById: vi.fn(async () => null),
}))
vi.mock('@/lib/ui/stream-settled', () => ({ whenStreamSettled: () => Promise.resolve() }))

const ROSTER_HIT = {
  id: 'e-9', full_name: 'Maria Santos', position: 'Guard', guard_code: 'G-9', status: 'on_duty',
  photo_url: null, detachment_id: null, detachment_name: null,
}

function hidden(container: HTMLElement, name: string) {
  return container.querySelector(`input[type="hidden"][name="${name}"]`) as HTMLInputElement
}
function searchBox() {
  return screen.getByPlaceholderText('Search employee or type a name') as HTMLInputElement
}
// Type and let the 250ms debounced search settle.
async function typeQuery(text: string) {
  vi.useFakeTimers()
  try {
    fireEvent.change(searchBox(), { target: { value: text } })
    await act(async () => { await vi.advanceTimersByTimeAsync(300) })
  } finally {
    vi.useRealTimers()
  }
}

beforeEach(() => {
  vi.mocked(searchEmployees).mockReset()
  vi.mocked(searchEmployees).mockResolvedValue([])
})

const props = { name: 'reported_by', freeTextName: 'reported_by_name', placeholder: 'Search employee or type a name' }

describe('EmployeePicker free text: typed names are kept', () => {
  it('(a) a typed non-roster name survives leaving the field', async () => {
    const onChange = vi.fn()
    const { container } = render(<form><EmployeePicker {...props} onChange={onChange} /><button>after</button></form>)
    await typeQuery('Jane Outsider')
    fireEvent.blur(searchBox())
    expect(hidden(container, 'reported_by_name').value).toBe('Jane Outsider')
    expect(hidden(container, 'reported_by').value).toBe('')
    // switched to the typed-name field, showing what will be saved
    expect((screen.getByPlaceholderText('Type a name…') as HTMLInputElement).value).toBe('Jane Outsider')
    expect(onChange).toHaveBeenCalledWith(null)
  })

  it('(a2) a mousedown outside the picker commits the typed name too', async () => {
    const { container } = render(<div><form><EmployeePicker {...props} /></form><p>elsewhere</p></div>)
    await typeQuery('Jane Outsider')
    fireEvent.mouseDown(screen.getByText('elsewhere'))
    expect(hidden(container, 'reported_by_name').value).toBe('Jane Outsider')
  })

  it('(a3) moving focus to something INSIDE the picker does not commit', async () => {
    const { container } = render(<form><EmployeePicker {...props} /></form>)
    await typeQuery('Jane Outsider')
    fireEvent.blur(searchBox(), { relatedTarget: screen.getByRole('button', { name: 'Type a name' }) })
    expect(screen.queryByPlaceholderText('Type a name…')).toBeNull()
    expect(searchBox().value).toBe('Jane Outsider')
    // belt and braces: even without a commit the submit carries the typed text
    expect(hidden(container, 'reported_by_name').value).toBe('Jane Outsider')
  })

  it('(b) clicking the "Use as typed" row commits the typed name', async () => {
    const { container } = render(<form><EmployeePicker {...props} /></form>)
    await typeQuery('Jane Outsider')
    fireEvent.click(screen.getByRole('button', { name: /Use "Jane Outsider" as typed/ }))
    expect(hidden(container, 'reported_by_name').value).toBe('Jane Outsider')
    expect((screen.getByPlaceholderText('Type a name…') as HTMLInputElement).value).toBe('Jane Outsider')
  })

  it('(b) the row shows below the minimum query length and alongside roster results', async () => {
    render(<form><EmployeePicker {...props} /></form>)
    await typeQuery('J')
    expect(screen.getByRole('button', { name: /Use "J" as typed/ })).toBeTruthy()

    vi.mocked(searchEmployees).mockResolvedValue([ROSTER_HIT])
    await typeQuery('Maria')
    expect(screen.getByText('Maria Santos')).toBeTruthy()
    expect(screen.getByRole('button', { name: /Use "Maria" as typed/ })).toBeTruthy()
  })

  it('(b) Enter with no results commits the typed name', async () => {
    const { container } = render(<form><EmployeePicker {...props} /></form>)
    await typeQuery('Jane Outsider')
    fireEvent.keyDown(searchBox(), { key: 'Enter' })
    expect(hidden(container, 'reported_by_name').value).toBe('Jane Outsider')
  })

  it('(b) the row is keyboard reachable: ArrowDown past the last result, then Enter', async () => {
    vi.mocked(searchEmployees).mockResolvedValue([ROSTER_HIT])
    const { container } = render(<form><EmployeePicker {...props} /></form>)
    await typeQuery('Maria')
    fireEvent.keyDown(searchBox(), { key: 'ArrowDown' })
    fireEvent.keyDown(searchBox(), { key: 'Enter' })
    expect(hidden(container, 'reported_by_name').value).toBe('Maria')
    expect(hidden(container, 'reported_by').value).toBe('')
  })

  it('Enter on an active roster result still picks that employee', async () => {
    vi.mocked(searchEmployees).mockResolvedValue([ROSTER_HIT])
    const { container } = render(<form><EmployeePicker {...props} /></form>)
    await typeQuery('Maria')
    fireEvent.keyDown(searchBox(), { key: 'Enter' })
    expect(hidden(container, 'reported_by').value).toBe('e-9')
    expect(hidden(container, 'reported_by_name').value).toBe('Maria Santos')
  })

  it('(e) a picker without freeTextName offers no "as typed" row and keeps its hidden value', async () => {
    const { container } = render(<form><EmployeePicker name="guard" placeholder="Search employee or type a name" /></form>)
    await typeQuery('Jane Outsider')
    expect(screen.queryByRole('button', { name: /as typed/ })).toBeNull()
    expect(screen.getByText('No matching employees.')).toBeTruthy()
    fireEvent.blur(searchBox())
    expect(hidden(container, 'guard').value).toBe('')
  })
})

describe('EmployeePicker: Enter never submits the parent form', () => {
  it.each([
    ['with freeTextName', { name: 'reported_by', freeTextName: 'reported_by_name' }],
    ['without freeTextName', { name: 'guard' }],
  ])('(c) %s', async (_label, p) => {
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault())
    render(<form onSubmit={onSubmit}><EmployeePicker {...p} placeholder="Search employee or type a name" /></form>)
    // an empty query, then a query that finds nothing
    for (const text of ['', 'zz nobody']) {
      if (text) await typeQuery(text)
      const notPrevented = fireEvent.keyDown(searchBox(), { key: 'Enter' })
      expect(notPrevented).toBe(false)
    }
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

describe('EmployeePicker suggestion chips', () => {
  const suggestions = [
    { employeeId: 'e-1', name: 'Juan Dela Cruz' },
    { employeeId: null, name: 'Client Rep' },
  ]

  it('(d) a chip with an employee id selects that employee', () => {
    const onChange = vi.fn()
    const { container } = render(
      <form><EmployeePicker {...props} suggestions={suggestions} suggestionsLabel="Past reporters" onChange={onChange} /></form>,
    )
    expect(screen.getByText('Past reporters')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Use Juan Dela Cruz' }))
    expect(hidden(container, 'reported_by').value).toBe('e-1')
    expect(hidden(container, 'reported_by_name').value).toBe('Juan Dela Cruz')
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ id: 'e-1', full_name: 'Juan Dela Cruz' }))
    // chips go away once something is selected
    expect(screen.queryByRole('button', { name: 'Use Client Rep' })).toBeNull()
  })

  it('(d) a chip without an id fills the free-text input', () => {
    const { container } = render(<form><EmployeePicker {...props} suggestions={suggestions} /></form>)
    expect(screen.getByText('Suggestions')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Use Client Rep' }))
    expect(hidden(container, 'reported_by').value).toBe('')
    expect(hidden(container, 'reported_by_name').value).toBe('Client Rep')
    expect((screen.getByPlaceholderText('Type a name…') as HTMLInputElement).value).toBe('Client Rep')
    // free text no longer empty: chips hidden
    expect(screen.queryByRole('button', { name: 'Use Juan Dela Cruz' })).toBeNull()
  })

  it('chips are hidden while a query is typed, shown in free mode while empty, capped at 6', async () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ employeeId: `e-${i}`, name: `Person ${i}` }))
    render(<form><EmployeePicker {...props} suggestions={many} /></form>)
    expect(screen.getAllByRole('button', { name: /^Use Person/ })).toHaveLength(6)
    await typeQuery('Pe')
    expect(screen.queryByRole('button', { name: /^Use Person/ })).toBeNull()
    fireEvent.change(searchBox(), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Type a name' }))
    expect(screen.getAllByRole('button', { name: /^Use Person/ })).toHaveLength(6)
  })

  it('no suggestions prop: no chips', () => {
    render(<form><EmployeePicker {...props} /></form>)
    expect(screen.queryByText('Suggestions')).toBeNull()
  })
})

describe('EmployeePicker: Enter never picks a stale row', () => {
  it('typing on after results arrived and pressing Enter at once commits the typed name', async () => {
    vi.mocked(searchEmployees).mockResolvedValue([ROSTER_HIT])
    const { container } = render(<form><EmployeePicker {...props} /></form>)
    await typeQuery('Mar')
    expect(screen.getByText('Maria Santos')).toBeTruthy()
    // keep typing; the debounce has not fired, so the old list is still on screen state-wise
    fireEvent.change(searchBox(), { target: { value: 'Maria Lopez' } })
    fireEvent.keyDown(searchBox(), { key: 'Enter' })
    expect(hidden(container, 'reported_by').value).toBe('')
    expect(hidden(container, 'reported_by_name').value).toBe('Maria Lopez')
  })

  it('Enter while the new search is still in flight commits the typed name', async () => {
    vi.mocked(searchEmployees).mockResolvedValueOnce([ROSTER_HIT])
    const { container } = render(<form><EmployeePicker {...props} /></form>)
    await typeQuery('Mar')
    vi.mocked(searchEmployees).mockReturnValueOnce(new Promise(() => {})) // never settles
    await typeQuery('Maria Lopez')
    fireEvent.keyDown(searchBox(), { key: 'Enter' })
    expect(hidden(container, 'reported_by').value).toBe('')
    expect(hidden(container, 'reported_by_name').value).toBe('Maria Lopez')
  })

  it('without freeTextName, Enter on a stale list picks nothing', async () => {
    vi.mocked(searchEmployees).mockResolvedValue([ROSTER_HIT])
    const { container } = render(<form><EmployeePicker name="guard" placeholder="Search employee or type a name" /></form>)
    await typeQuery('Mar')
    fireEvent.change(searchBox(), { target: { value: 'Maria Lopez' } })
    fireEvent.keyDown(searchBox(), { key: 'Enter' })
    expect(hidden(container, 'guard').value).toBe('')
  })
})

describe('EmployeePicker: "Type a name" carries the search text over', () => {
  it('copies the typed search text into the empty free-text input', async () => {
    const { container } = render(<form><EmployeePicker {...props} /></form>)
    fireEvent.change(searchBox(), { target: { value: 'Jane Outsider' } })
    fireEvent.click(screen.getByRole('button', { name: 'Type a name' }))
    expect((screen.getByPlaceholderText('Type a name…') as HTMLInputElement).value).toBe('Jane Outsider')
    expect(hidden(container, 'reported_by_name').value).toBe('Jane Outsider')
  })

  it('does not overwrite free text that is already there', () => {
    render(<form><EmployeePicker {...props} defaultFreeText="Old Name" /></form>)
    fireEvent.click(screen.getByRole('button', { name: 'Pick from roster' }))
    fireEvent.change(searchBox(), { target: { value: 'New Text' } })
    fireEvent.click(screen.getByRole('button', { name: 'Type a name' }))
    expect((screen.getByPlaceholderText('Type a name…') as HTMLInputElement).value).toBe('Old Name')
  })
})
