// @vitest-environment jsdom
// The McDo fields of the approve step (plan Task 10, spec 6.1) and the "Sent to McDo" card's numbers (Task 12). Synthetic data only.
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

import McdoApproveFields, { applyMcdoChoice, initialMcdoChoice } from '../McdoApproveFields'
import { COLOUR_HINTS } from '@/lib/mcdo-form/colour-hints'
import { mcdoCardTally, mcdoCardSummary } from '@/lib/mcdo-form/card'
import type { ApprovePreview } from '@/lib/mcdo-form/approve-preview'

const TYPE_CHOICES: ApprovePreview['typeChoices'] = [
  { colour: 'red', choices: ['Defective CCTV System', 'Fake Bill Detector Broken'] },
  { colour: 'orange', choices: ['Burnt Light Bulb'] },
]

function preview(over: Partial<ApprovePreview> = {}): ApprovePreview {
  return {
    franchise: false,
    roving: false,
    store: { code: '123', name: 'Synthetic Store' },
    colour: 'red',
    heldType: false,
    aiSuggestedType: null,
    defaultStatus: 'FOR FOLLOW-UP',
    typeChoices: TYPE_CHOICES,
    ...over,
  }
}

describe('McdoApproveFields', () => {
  it('pre-fills the status with the rule default and shows the store and the colour hint', () => {
    render(<McdoApproveFields preview={preview()} />)
    expect((screen.getByLabelText('McDo status of incident') as HTMLSelectElement).value).toBe('FOR FOLLOW-UP')
    expect(screen.getByText(/Synthetic Store/)).toBeTruthy()
    expect(screen.getByText(COLOUR_HINTS.red)).toBeTruthy()
    expect(screen.queryByLabelText('McDo incident type')).toBeNull()
  })

  it('shows "Not linked to a McDo store — will be held" without a store', () => {
    render(<McdoApproveFields preview={preview({ store: null })} />)
    expect(screen.getByText('Not linked to a McDo store — will be held')).toBeTruthy()
  })

  it('a roving post with no picked store says so, not "Not linked"', () => {
    // failure caught: the SA told "Not linked to a McDo store" for a roving post whose problem is the missing pick
    render(<McdoApproveFields preview={preview({ roving: true, store: null })} />)
    expect(screen.getByText('Roving post: store not picked — will be held. Pick the store above.')).toBeTruthy()
    expect(screen.queryByText(/Not linked to a McDo store/)).toBeNull()
  })

  it('a roving post with a picked store shows where it goes', () => {
    render(<McdoApproveFields preview={preview({ roving: true })} />)
    expect(screen.getByText(/Goes to 123 · Synthetic Store/)).toBeTruthy()
  })

  it('franchise preview shows no "will be held" and no type choice', () => {
    render(<McdoApproveFields preview={preview({ franchise: true, store: null, heldType: true })} />)
    expect(screen.getByText('Franchise store: this report will not be sent to McDo')).toBeTruthy()
    expect(screen.queryByText(/will be held/)).toBeNull()
    expect(screen.queryByLabelText('McDo incident type')).toBeNull()
    expect(screen.queryByLabelText('McDo status of incident')).toBeNull()
    expect(initialMcdoChoice(preview({ franchise: true, heldType: true, aiSuggestedType: 'Burnt Light Bulb' }))).toEqual({ status: null, mcdoType: null })
  })

  it('a held type shows the McDo type picker with the AI suggestion pre-selected', () => {
    render(<McdoApproveFields preview={preview({ heldType: true, aiSuggestedType: 'Burnt Light Bulb' })} />)
    const sel = screen.getByLabelText('McDo incident type') as HTMLSelectElement
    expect(sel.value).toBe('Burnt Light Bulb')
    expect(Array.from(sel.options).map((o) => o.value)).toEqual(['', 'Defective CCTV System', 'Fake Bill Detector Broken', 'Burnt Light Bulb'])
  })

  it('a held type with no suggestion starts empty (it will be held until someone picks)', () => {
    render(<McdoApproveFields preview={preview({ heldType: true })} />)
    expect((screen.getByLabelText('McDo incident type') as HTMLSelectElement).value).toBe('')
  })

  it('reports the choice: the default status stays null (rule decides), a changed one is the SA pick', () => {
    const onChange = vi.fn()
    render(<McdoApproveFields preview={preview({ heldType: true })} onChange={onChange} />)
    fireEvent.change(screen.getByLabelText('McDo status of incident'), { target: { value: 'CASE CLOSED' } })
    expect(onChange).toHaveBeenLastCalledWith({ status: 'CASE CLOSED', mcdoType: null })
    fireEvent.change(screen.getByLabelText('McDo incident type'), { target: { value: 'Defective CCTV System' } })
    expect(onChange).toHaveBeenLastCalledWith({ status: 'CASE CLOSED', mcdoType: 'Defective CCTV System' })
    fireEvent.change(screen.getByLabelText('McDo status of incident'), { target: { value: 'FOR FOLLOW-UP' } })
    expect(onChange).toHaveBeenLastCalledWith({ status: null, mcdoType: 'Defective CCTV System' })
  })

  it('bulk: one status select for all, "per the rules" by default, no store or type', () => {
    const onChange = vi.fn()
    render(<McdoApproveFields preview={null} bulk onChange={onChange} />)
    const sel = screen.getByLabelText('McDo status for all selected') as HTMLSelectElement
    expect(sel.value).toBe('')
    expect(screen.queryByLabelText('McDo incident type')).toBeNull()
    fireEvent.change(sel, { target: { value: 'CASE CLOSED' } })
    expect(onChange).toHaveBeenLastCalledWith({ status: 'CASE CLOSED', mcdoType: null })
  })

  it('a non-McDo UIR (no preview, not bulk) renders nothing', () => {
    const { container } = render(<McdoApproveFields preview={null} />)
    expect(container.textContent).toBe('')
  })

  it('initialMcdoChoice carries the AI suggestion for a held type only; applyMcdoChoice writes only set fields', () => {
    expect(initialMcdoChoice(preview({ heldType: true, aiSuggestedType: 'Burnt Light Bulb' }))).toEqual({ status: null, mcdoType: 'Burnt Light Bulb' })
    expect(initialMcdoChoice(preview({ aiSuggestedType: 'Burnt Light Bulb' }))).toEqual({ status: null, mcdoType: null })
    expect(initialMcdoChoice(null)).toEqual({ status: null, mcdoType: null })
    const fd = new FormData()
    applyMcdoChoice(fd, { status: null, mcdoType: null })
    expect([...fd.keys()]).toEqual([])
    applyMcdoChoice(fd, { status: 'CASE CLOSED', mcdoType: 'Burnt Light Bulb' })
    expect(fd.get('mcdo_status')).toBe('CASE CLOSED')
    expect(fd.get('mcdo_type')).toBe('Burnt Light Bulb')
  })
})

describe('COLOUR_HINTS (D6)', () => {
  it('Red names CCTV / alarm / fake-bill detector / major equipment; Orange names minor equipment / lighting', () => {
    expect(COLOUR_HINTS.red).toMatch(/CCTV/)
    expect(COLOUR_HINTS.red).toMatch(/alarm/i)
    expect(COLOUR_HINTS.red).toMatch(/fake-bill detector/i)
    expect(COLOUR_HINTS.red).toMatch(/major equipment/i)
    expect(COLOUR_HINTS.orange).toMatch(/minor equipment/i)
    expect(COLOUR_HINTS.orange).toMatch(/lighting/i)
  })
})

describe('"Sent to McDo" card numbers', () => {
  it('not yet sent = eligible backlog minus done; the sub-line is the held count', () => {
    const s = mcdoCardSummary({ total: 120, done: 45, held: 7 })
    expect(s).toEqual({ notYetSent: 75, held: 7 })
    const t = mcdoCardTally(s)
    expect(t.label).toBe('Sent to McDo')
    expect(t.value).toBe(75)
    expect(t.sub).toBe('7 held')
    expect(t.href).toBe('/dashboard/reports/securityassistant/uir/mcdo')
  })

  it('never negative, and a singular/zero held reads naturally', () => {
    expect(mcdoCardSummary({ total: 3, done: 9, held: 0 }).notYetSent).toBe(0)
    expect(mcdoCardSummary({ total: 120, done: 45, held: 7 }, { total: 10, done: 4, held: 2 })).toEqual({ notYetSent: 81, held: 9 })
    expect(mcdoCardSummary({ total: 3, done: 9, held: 0 }, { total: 5, done: 1, held: 0 }).notYetSent).toBe(4)
    expect(mcdoCardTally({ notYetSent: 1, held: 0 }).sub).toBe('0 held')
  })
})
