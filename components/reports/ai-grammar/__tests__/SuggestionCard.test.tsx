import { describe, it, expect } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import SuggestionCard, { type SuggestionCardActions } from '../SuggestionCard'

const base = {
  label: 'WHAT', original: 'guard seen sleep', suggested: 'The guard was seen sleeping.',
  categories: ['grammar', 'taglish_translation'] as const, driftFlags: [] as const,
  missingNumbers: [] as string[], missingNames: [] as string[],
}
function actions(a: SuggestionCardActions) {
  return a.mode === 'edit'
    ? <><span data-testid="draft">{a.draft}</span><button type="button" onClick={a.cancelEdit}>Cancel</button></>
    : <button type="button" onClick={a.startEdit}>Edit</button>
}

describe('SuggestionCard', () => {
  it('shows the word diff with removed and added text', () => {
    const { container } = render(<SuggestionCard {...base} categories={[...base.categories]} driftFlags={[]} renderActions={actions} />)
    expect(container.querySelector('del')?.textContent).toBeTruthy()
    expect(container.querySelector('ins')?.textContent).toBeTruthy()
  })
  it('toggles to plain before / after', () => {
    render(<SuggestionCard {...base} categories={[...base.categories]} driftFlags={[]} renderActions={actions} />)
    fireEvent.click(screen.getByRole('button', { name: /plain before \/ after/i }))
    expect(screen.getByText('Before')).toBeTruthy()
    expect(screen.getByText('guard seen sleep')).toBeTruthy()
    expect(screen.getByText('The guard was seen sleeping.')).toBeTruthy()
  })
  it('category chips use the human labels', () => {
    render(<SuggestionCard {...base} categories={[...base.categories]} driftFlags={[]} renderActions={actions} />)
    expect(screen.getByText('Grammar')).toBeTruthy()
    expect(screen.getByText('Taglish → English')).toBeTruthy()
  })
  it('writerKept shows the kept-wording tag', () => {
    render(<SuggestionCard {...base} categories={[]} driftFlags={[]} writerKept renderActions={actions} />)
    expect(screen.getByText('The writer kept their wording')).toBeTruthy()
  })
  it('drift flags explain what to check', () => {
    render(<SuggestionCard {...base} categories={[]} driftFlags={['number_missing', 'length_shift']} missingNumbers={['14:30']} renderActions={actions} />)
    expect(screen.getByText(/14:30/)).toBeTruthy()
    expect(screen.getByText(/length changed a lot/)).toBeTruthy()
  })
  it('edit mode seeds the draft with the suggestion and the textarea edits it; cancel restores', () => {
    render(<SuggestionCard {...base} categories={[]} driftFlags={[]} renderActions={actions} />)
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
    const ta = screen.getByLabelText('Edit WHAT') as HTMLTextAreaElement
    expect(ta.value).toBe('The guard was seen sleeping.')
    fireEvent.change(ta, { target: { value: 'The guard was asleep.' } })
    expect(screen.getByTestId('draft').textContent).toBe('The guard was asleep.')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText('Edit WHAT')).toBeNull()
  })
})

describe('SuggestionCard whitespace-only diff segments', () => {
  const show = (original: string, suggested: string) =>
    render(<SuggestionCard {...base} categories={[]} driftFlags={[]} original={original} suggested={suggested} renderActions={actions} />)

  it('a space-only addition shows a visible marker with screen-reader text', () => {
    const { container } = show('guard seen', 'guard  seen')
    const ins = container.querySelector('ins')!
    expect(ins.querySelector('[aria-hidden="true"]')?.textContent).toContain('·')
    expect(ins.querySelector('.sr-only')?.textContent).toMatch(/space/)
  })
  it('a space replaced by a line break shows both markers', () => {
    const { container } = show('guard seen', 'guard\nseen')
    const del = container.querySelector('del')!
    const ins = container.querySelector('ins')!
    expect(del.querySelector('[aria-hidden="true"]')?.textContent).toContain('·')
    expect(ins.querySelector('[aria-hidden="true"]')?.textContent).toContain('↵')
    expect(ins.querySelector('.sr-only')?.textContent).toMatch(/line break/)
  })
  it('word segments get no markers and keep their exact text', () => {
    const { container } = show('guard seen sleep', 'guard seen sleeping')
    expect(container.querySelector('ins [aria-hidden]')).toBeNull()
    expect(container.querySelector('ins .sr-only')).toBeNull()
  })
  it('the visible text outside markers still rebuilds the suggestion', () => {
    const { container } = show('guard seen', 'guard\nseen')
    const p = container.querySelector('p.whitespace-pre-wrap')!
    const clone = p.cloneNode(true) as HTMLElement
    clone.querySelectorAll('del, [aria-hidden], .sr-only').forEach((n) => n.remove())
    expect(clone.textContent).toBe('guard\nseen')
  })
  it('CRLF text: the diff shows no carriage-return artefacts and no phantom "space" mark', () => {
    const { container } = render(
      <SuggestionCard {...base} original={'Line one\r\nline two'} suggested={'Line one.\r\nLine two'} categories={['grammar']} driftFlags={[]} renderActions={actions} />,
    )
    expect(container.textContent).not.toContain('\r')
    expect(container.textContent).toContain('Line one')
    // a removed/added line break is announced as a line break only
    expect(container.textContent ?? '').not.toMatch(/line break and space/)
  })
  it('CRLF text in plain before / after has no carriage returns either', () => {
    render(<SuggestionCard {...base} original={'a\r\nb'} suggested={'a.\r\nb'} categories={['grammar']} driftFlags={[]} renderActions={actions} />)
    fireEvent.click(screen.getByRole('button', { name: /plain before \/ after/i }))
    expect(document.body.textContent).not.toContain('\r')
  })
  it('compact renders plain before / after in ONE column', () => {
    const { container } = render(<SuggestionCard {...base} categories={['grammar']} driftFlags={[]} compact renderActions={actions} />)
    fireEvent.click(screen.getByRole('button', { name: /plain before \/ after/i }))
    expect(container.querySelector('.md\\:grid-cols-2')).toBeNull()
    render(<SuggestionCard {...base} categories={['grammar']} driftFlags={[]} renderActions={actions} />)
    fireEvent.click(screen.getAllByRole('button', { name: /plain before \/ after/i })[0])
    expect(document.querySelector('.md\\:grid-cols-2')).not.toBeNull()
  })
})
