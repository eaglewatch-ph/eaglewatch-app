import { describe, it, expect, vi, afterEach } from 'vitest'
import { act, render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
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

// The panel is not portalled: what runs past the screen, or past a scrolling ancestor's box, can't be reached (#633).
describe('SearchableSelect panel placement', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

  const box = (top: number, bottom: number) => ({ top, bottom }) as DOMRect

  /** A screen `screenHeight` tall, the trigger at `triggerTop` (40px high) and, optionally, a box around it. */
  function openAt(
    screenHeight: number,
    triggerTop: number,
    around?: { style: React.CSSProperties; rect?: [number, number] },
  ) {
    vi.stubGlobal('innerHeight', screenHeight)
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.getAttribute('aria-haspopup') === 'listbox') return box(triggerTop, triggerTop + 40)
      if (around?.rect && this.getAttribute('data-testid') === 'around') return box(...around.rect)
      return box(0, 0)
    })
    const select = <SearchableSelect value="" onChange={() => {}} options={opts} ariaLabel="Fruit" />
    render(around ? <div data-testid="around" style={around.style}>{select}</div> : select)
    open()
  }
  const scrollBox = (top: number, bottom: number) => ({ style: { overflowY: 'auto' as const }, rect: [top, bottom] as [number, number] })
  const fixedBox = { style: { position: 'fixed' as const } }
  const panel = () => screen.getByRole('listbox').parentElement as HTMLElement
  const opensUp = () => panel().classList.contains('bottom-full')

  it('opens upward when there is little room below and more above, and re-measures on resize', () => {
    openAt(667, 500)
    expect(opensUp()).toBe(true)
    expect(panel().style.maxHeight).toBe('492px')
    vi.stubGlobal('innerHeight', 1200)
    fireEvent(window, new Event('resize'))
    expect(opensUp()).toBe(false)
    expect(panel().style.maxHeight).toBe('652px')
  })

  it('stays below and limits the height when room is short on both sides', () => {
    openAt(420, 180)
    expect(opensUp()).toBe(false)
    expect(panel().style.maxHeight).toBe('192px')
  })

  it('with plenty of room it opens below and the limit never bites', () => {
    openAt(900, 100)
    expect(opensUp()).toBe(false)
    expect(parseInt(panel().style.maxHeight)).toBeGreaterThan(360) // search box + max-h-72 list
    expect(screen.getByRole('listbox')).toHaveClass('max-h-72')
  })

  it('opens upward no further than the top of a scrolling ancestor', () => {
    openAt(1000, 500, scrollBox(200, 560))
    expect(opensUp()).toBe(true)
    expect(panel().style.maxHeight).toBe('292px')
  })

  it('does not open upward into a scrolling ancestor with no room up there', () => {
    openAt(560, 500, scrollBox(440, 560))
    expect(opensUp()).toBe(false)
  })

  it('keeps a usable minimum height where the page can scroll to the rest', () => {
    openAt(320, 130) // 142px below, 122px above
    expect(panel().style.maxHeight).toBe('160px')
  })

  /** jsdom has no visual viewport: the part of the screen the on-screen keyboard leaves. */
  function stubVisualViewport(height: number) {
    const view = Object.assign(new EventTarget(), { height, offsetTop: 0, scale: 1 })
    vi.stubGlobal('visualViewport', view)
    return view
  }

  // The failures caught: the list runs on behind the keyboard (only the visual viewport shrinks), or jumps above the
  // search box being typed in.
  it('caps the list to what the keyboard leaves and keeps the side it opened on', async () => {
    const view = stubVisualViewport(667)
    openAt(667, 250)
    expect(opensUp()).toBe(false)
    expect(panel().style.maxHeight).toBe('369px')
    view.height = 480 // 182px below, 242px above: a fresh opening would go up
    await act(async () => { view.dispatchEvent(new Event('resize')) })
    expect(opensUp()).toBe(false)
    expect(panel().style.maxHeight).toBe('182px')
  })

  // The failure caught: every opening leaves its listeners behind on the viewport.
  it('stops listening to the visual viewport when it closes', () => {
    const view = stubVisualViewport(667)
    const added = vi.spyOn(view, 'addEventListener')
    const removed = vi.spyOn(view, 'removeEventListener')
    openAt(667, 250)
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
    expect(added.mock.calls.map(([type]) => type)).toEqual(['resize', 'scroll'])
    expect(removed.mock.calls).toEqual(added.mock.calls)
  })

  // The failure caught: in a box nothing scrolls, the list holds a side with no room left and vanishes.
  it('inside a fixed box, leaves a side with no room left for the larger one, even a short one', async () => {
    const view = stubVisualViewport(667)
    openAt(667, 148, fixedBox)
    expect(opensUp()).toBe(false)
    view.height = 196 // nothing below, 140px above
    await act(async () => { view.dispatchEvent(new Event('resize')) })
    expect(opensUp()).toBe(true)
    expect(panel().style.maxHeight).toBe('140px')
  })

  it('inside a fixed box, which nothing scrolls, never runs past the room on the side it opens', () => {
    openAt(320, 130, fixedBox)
    expect(opensUp()).toBe(false)
    expect(panel().style.maxHeight).toBe('142px')
    cleanup()
    openAt(320, 150, fixedBox) // more room above than below, both under the minimum
    expect(opensUp()).toBe(true)
    expect(panel().style.maxHeight).toBe('142px')
  })
})
