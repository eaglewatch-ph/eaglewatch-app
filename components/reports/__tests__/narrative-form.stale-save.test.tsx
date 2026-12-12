import { describe, it, expect } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { useNarrativeForm, NarrativeConflictNotice } from '../narrative-form'

type Save = { success?: boolean; narrativeRev?: number; narrative?: Record<string, string | null> } | undefined
const FIELDS = ['what_text', 'how_text'] as const

function Harness({ saveState }: { saveState: Save }) {
  const form = useNarrativeForm({ fields: FIELDS, initial: { rev: 1, values: { what_text: 'old', how_text: 'B' } }, saveState })
  return (
    <>
      <form>
        {form.baseInputs}
        <textarea data-testid="what" {...form.field('what_text')} />
        <textarea data-testid="how" {...form.field('how_text')} />
      </form>
      <button type="button" onClick={() => form.adopt({ rev: 3, values: { what_text: 'AI text', how_text: 'B' } })}>newer result arrives</button>
      <button type="button" onClick={() => form.adopt({ rev: 3, values: { what_text: 'old', how_text: 'B3' } })}>rev 3: what back to original, how changed</button>
      <NarrativeConflictNotice form={form} />
    </>
  )
}
const what = () => screen.getByTestId('what') as HTMLTextAreaElement
const how = () => screen.getByTestId('how') as HTMLTextAreaElement
const baseRev = () => document.querySelector<HTMLInputElement>('input[name="__narrative_rev"]')!.value
const baseWhat = () => document.querySelector<HTMLInputElement>('input[name="__base_what_text"]')!.value
const baseHow = () => document.querySelector<HTMLInputElement>('input[name="__base_how_text"]')!.value

describe('useNarrativeForm — a save reply older than the newest snapshot never wins', () => {
  it('CLEAN form: the newer (rev 3) result lands first, then the older (rev 2) save reply — text and bases stay rev 3', () => {
    const { rerender } = render(<Harness saveState={undefined} />)
    fireEvent.click(screen.getByText('newer result arrives'))
    expect(what().value).toBe('AI text')
    rerender(<Harness saveState={{ success: true, narrativeRev: 2, narrative: { what_text: 'my edit' } }} />)
    expect(what().value).toBe('AI text')
    expect(baseRev()).toBe('3')
    expect(baseWhat()).toBe('AI text')
  })
  it('DIRTY form: the newer result is held back as a conflict; the older save reply then reconciles the screen to rev 3 (no stale text under rev-3 bases)', () => {
    const { rerender } = render(<Harness saveState={undefined} />)
    fireEvent.input(what(), { target: { value: 'my edit' } })
    fireEvent.click(screen.getByText('newer result arrives'))
    expect(screen.getByText(/was updated while you were editing/)).toBeTruthy()
    expect(what().value).toBe('my edit')
    expect(baseRev()).toBe('1')
    rerender(<Harness saveState={{ success: true, narrativeRev: 2, narrative: { what_text: 'my edit' } }} />)
    expect(what().value).toBe('AI text')
    expect(baseRev()).toBe('3')
    expect(baseWhat()).toBe('AI text')
    expect(screen.queryByText(/was updated while you were editing/)).toBeNull()
  })
  it('TWO fields (Codex recheck 2, finding 1): a field that RETURNED to its original value in the newer snapshot must not keep the typed text under the newer base', () => {
    // rev 1 = {what:'old', how:'B'}; the reviewer submits {what:'old2', how:'B2'} (rev 2); before the reply, rev 3 = {what:'old', how:'B3'}
    // arrives. planAdopt compares rev 3 with the OLD snapshot: WHAT looks "unchanged" (it equals its rev-1 value), only HOW differs.
    const { rerender } = render(<Harness saveState={undefined} />)
    fireEvent.input(what(), { target: { value: 'old2' } })
    fireEvent.input(how(), { target: { value: 'B2' } })
    fireEvent.click(screen.getByText('rev 3: what back to original, how changed'))
    expect(screen.getByText(/was updated while you were editing/)).toBeTruthy()          // held back: HOW differs AND is dirty
    rerender(<Harness saveState={{ success: true, narrativeRev: 2, narrative: { what_text: 'old2', how_text: 'B2' } }} />)
    expect(what().value).toBe('old')                // NOT 'old2' — every textarea goes to the newest snapshot
    expect(how().value).toBe('B3')
    expect(baseWhat()).toBe('old')
    expect(baseHow()).toBe('B3')
    expect(baseRev()).toBe('3')
    expect(screen.queryByText(/was updated while you were editing/)).toBeNull()
  })
  it('a save that is the NEWEST thing the form has seen still writes its saved text (3b behaviour unchanged)', () => {
    const { rerender } = render(<Harness saveState={undefined} />)
    fireEvent.input(what(), { target: { value: 'typed' } })
    rerender(<Harness saveState={{ success: true, narrativeRev: 2, narrative: { what_text: 'typed, saved' } }} />)
    expect(what().value).toBe('typed, saved')
    expect(baseRev()).toBe('2')
  })
})
