import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import SearchableSelect from '@/components/SearchableSelect'

afterEach(cleanup)

const opts = [
  { value: 'a', label: 'Apple' },
  { value: 'b', label: 'Banana' },
  { value: 'c', label: 'Cherry' },
]

function open(name = 'Fruit') {
  fireEvent.click(screen.getByRole('button', { name }))
  return screen.getByRole('combobox')
}

describe('SearchableSelect keyboard navigation', () => {
  it('ArrowDown then Enter selects the highlighted option', () => {
    const onChange = vi.fn()
    render(<SearchableSelect value="" onChange={onChange} options={opts} ariaLabel="Fruit" />)
    const input = open()
    fireEvent.keyDown(input, { key: 'ArrowDown' }) // 0 → 1 (Banana)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith('b')
  })

  it('Enter with no movement selects the first option', () => {
    const onChange = vi.fn()
    render(<SearchableSelect value="" onChange={onChange} options={opts} ariaLabel="Fruit" />)
    fireEvent.keyDown(open(), { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith('a')
  })

  it('ArrowUp clamps at the top (does not wrap past index 0)', () => {
    const onChange = vi.fn()
    render(<SearchableSelect value="" onChange={onChange} options={opts} ariaLabel="Fruit" />)
    const input = open()
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith('a')
  })

  it('Escape closes the listbox', () => {
    render(<SearchableSelect value="" onChange={() => {}} options={opts} ariaLabel="Fruit" />)
    const input = open()
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
  })

  it('highlight follows the filtered list (Enter picks the visible match)', () => {
    const onChange = vi.fn()
    render(<SearchableSelect value="" onChange={onChange} options={opts} ariaLabel="Fruit" />)
    const input = open()
    fireEvent.change(input, { target: { value: 'cher' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onChange).toHaveBeenCalledWith('c')
  })
})

describe('SearchableSelect form wiring + opt-in Add row', () => {
  it('`name` emits a hidden input carrying the value; `id` lands on the trigger', () => {
    const { container } = render(
      <SearchableSelect value="b" onChange={() => {}} options={opts} ariaLabel="Fruit" name="fruit_id" id="fruit" />,
    )
    expect((container.querySelector('input[type="hidden"][name="fruit_id"]') as HTMLInputElement).value).toBe('b')
    expect(screen.getByRole('button', { name: 'Fruit' }).id).toBe('fruit')
  })

  it('no Add row without onCreate, even when nothing matches', () => {
    render(<SearchableSelect value="" onChange={() => {}} options={opts} ariaLabel="Fruit" />)
    fireEvent.change(open(), { target: { value: 'durian' } })
    expect(screen.queryByRole('option', { name: /Add/ })).toBeNull()
    expect(screen.getByText('No matches.')).toBeInTheDocument()
  })

  it('offers "Add “typed” as a new <noun>" when no label matches exactly; hides it on an exact (case-insensitive) match', () => {
    render(<SearchableSelect value="" onChange={() => {}} options={opts} ariaLabel="Fruit" onCreate={vi.fn()} createNoun="fruit" />)
    const input = open()
    fireEvent.change(input, { target: { value: 'ban' } })
    expect(screen.getByRole('option', { name: 'Add “ban” as a new fruit' })).toBeInTheDocument()
    fireEvent.change(input, { target: { value: ' banana ' } })
    expect(screen.queryByRole('option', { name: /^Add/ })).toBeNull()
  })

  it('Enter with no matches runs onCreate with the trimmed text and closes on success', async () => {
    const onCreate = vi.fn(async () => true)
    render(<SearchableSelect value="" onChange={() => {}} options={opts} ariaLabel="Fruit" onCreate={onCreate} />)
    const input = open()
    fireEvent.change(input, { target: { value: '  Durian ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onCreate).toHaveBeenCalledWith('Durian')
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
  })

  it('ArrowDown walks past the matches onto the Add row', () => {
    const onCreate = vi.fn()
    const onChange = vi.fn()
    render(<SearchableSelect value="" onChange={onChange} options={opts} ariaLabel="Fruit" onCreate={onCreate} />)
    const input = open()
    fireEvent.change(input, { target: { value: 'an' } }) // Banana only
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowDown' }) // clamps on the Add row
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onCreate).toHaveBeenCalledWith('an')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('an onCreate that resolves false keeps the menu open (the add failed)', async () => {
    const onCreate = vi.fn(async () => false)
    render(<SearchableSelect value="" onChange={() => {}} options={opts} ariaLabel="Fruit" onCreate={onCreate} />)
    fireEvent.change(open(), { target: { value: 'Durian' } })
    fireEvent.click(screen.getByRole('option', { name: 'Add “Durian”' }))
    await waitFor(() => expect(onCreate).toHaveBeenCalled())
    await waitFor(() => expect(screen.getByRole('option', { name: 'Add “Durian”' })).not.toBeDisabled())
    expect(screen.getByRole('listbox')).toBeInTheDocument()
  })

  it('focus returns to the trigger after a pick and after Escape (not to <body>)', () => {
    render(<SearchableSelect value="" onChange={() => {}} options={opts} ariaLabel="Fruit" />)
    const trigger = screen.getByRole('button', { name: 'Fruit' })
    fireEvent.keyDown(open(), { key: 'Enter' })
    expect(document.activeElement).toBe(trigger)
    fireEvent.keyDown(open(), { key: 'Escape' })
    expect(document.activeElement).toBe(trigger)
  })
})
