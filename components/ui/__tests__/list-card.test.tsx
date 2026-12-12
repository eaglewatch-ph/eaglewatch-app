import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { ListCard, type ListCardDetail } from '../list-card'

afterEach(cleanup)

const five: ListCardDetail[] = [
  { label: 'Detachment', value: 'Ayala North' },
  { label: 'Shift', value: 'Night' },
  { label: 'Supervisor', value: 'Test Supervisor' },
  { label: 'Phone', value: '09000000001' },
  { label: 'Remarks', value: 'Covers a long leave' },
]

describe('ListCard', () => {
  // A column hidden behind a tap with no cue is the failure Details exists to remove.
  it('Details toggles and shows every entry', () => {
    render(<ListCard name="Guard A" details={five} />)
    const btn = screen.getByRole('button', { name: 'Details' })
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    expect(document.getElementById(btn.getAttribute('aria-controls')!)!.hidden).toBe(true)
    fireEvent.click(btn)
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    const dl = document.getElementById(btn.getAttribute('aria-controls')!)!
    expect(dl.hidden).toBe(false)
    for (const d of five) {
      expect(screen.getByText(d.label as string)).toBeTruthy()
      expect(screen.getByText(d.value as string)).toBeTruthy()
    }
  })

  // A blank value with its label dropped looks like a lost column.
  it('an empty value shows an em dash', () => {
    render(<ListCard name="Guard A" details={[{ label: 'Remarks', value: null }]} detailsDefaultOpen />)
    expect(screen.getByText('Remarks').nextElementSibling?.textContent).toBe('—')
  })

  // Twenty cards on one page: a shared id would make every Details open the first card's panel.
  it('two cards control their own panels', () => {
    render(
      <>
        <ListCard name="Card one" details={[{ label: 'A', value: '1' }]} />
        <ListCard name="Card two" details={[{ label: 'B', value: '2' }]} />
      </>,
    )
    const [b1, b2] = screen.getAllByRole('button', { name: 'Details' })
    fireEvent.click(b1)
    expect(b1.getAttribute('aria-expanded')).toBe('true')
    expect(b2.getAttribute('aria-expanded')).toBe('false')
    const id1 = b1.getAttribute('aria-controls')!
    const id2 = b2.getAttribute('aria-controls')!
    expect(id1).not.toBe(id2)
    expect(document.getElementById(id1)!.tagName).toBe('DL')
    expect(document.getElementById(id1)!.textContent).toContain('1')
    expect(document.getElementById(id2)!.textContent).toContain('2')
  })

  // A viewer who may not act must not see a dead "Action" control.
  it('a viewer with no actions sees only Details', () => {
    const { container } = render(<ListCard name="Guard A" details={five} />)
    expect(container.querySelectorAll('button')).toHaveLength(1)
    expect(screen.getByRole('button').textContent).toBe('Details')
  })

  // A Details button that opens an empty strip is a dead control; a numeric 0 fact is a value and must keep its styled line.
  it('no Details button without entries; a 0 fact renders inside its line', () => {
    render(<ListCard name="Guard A" fact={0} details={[]} />)
    expect(screen.queryByRole('button', { name: 'Details' })).toBeNull()
    expect(screen.getByText('0').className).toContain('text-muted-foreground')
  })

  // Two columns named alike must both show, with no duplicate-key warning that can drop a row on re-render.
  it('two Details entries with the same label both render without a key warning', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<ListCard name="Guard A" detailsDefaultOpen details={[{ label: 'Date', value: 'Mon' }, { label: 'Date', value: 'Tue' }]} />)
    expect(screen.getByText('Mon')).toBeTruthy()
    expect(screen.getByText('Tue')).toBeTruthy()
    expect(err).not.toHaveBeenCalled()
    err.mockRestore()
  })

  // An id equal to another entry's position ("1" next to the id-less entry at index 1) must not collide as a React key.
  it('a column id equal to another entry\'s index does not collide', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<ListCard name="Guard A" detailsDefaultOpen details={[{ id: '1', label: 'A', value: 'one' }, { label: 'B', value: 'two' }]} />)
    expect(screen.getByText('one')).toBeTruthy()
    expect(screen.getByText('two')).toBeTruthy()
    expect(err).not.toHaveBeenCalled()
    err.mockRestore()
  })

  // Keyed by position, removing the first column hands its subtree to the next one: an edited input then shows under the wrong label.
  it('removing a Details column keeps the surviving column\'s own state', () => {
    const input = (id: string) => <input data-testid={id} />
    const a = { id: 'a', label: 'A', value: input('a') }
    const b = { id: 'b', label: 'B', value: input('b') }
    const { rerender } = render(<ListCard name="Guard A" detailsDefaultOpen details={[a, b]} />)
    fireEvent.change(screen.getByTestId('a'), { target: { value: 'typed in A' } })
    rerender(<ListCard name="Guard A" detailsDefaultOpen details={[b]} />)
    expect((screen.getByTestId('b') as HTMLInputElement).value).toBe('')
  })

  // An unbroken 60-character code must wrap inside the card, not widen the page.
  it('long values wrap', () => {
    const code = 'X'.repeat(60)
    render(<ListCard name="A very long multi-word detachment name" code={code} details={[]} />)
    for (const text of ['A very long multi-word detachment name', code]) {
      const el = screen.getByText(text)
      expect(el.classList.contains('min-w-0')).toBe(true)
      expect(el.classList.contains('break-words')).toBe(true)
    }
  })
})
