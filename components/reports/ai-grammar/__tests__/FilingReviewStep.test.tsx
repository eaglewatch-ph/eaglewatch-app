// components/reports/ai-grammar/__tests__/FilingReviewStep.test.tsx
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, within } from '@testing-library/react'
import FilingReviewStep, { FilingCheckingNotice } from '../FilingReviewStep'
import type { ReviewItem } from '@/lib/ai-grammar/filing-normalise'

const K1 = '11111111-1111-4111-8111-111111111111'
const K2 = '22222222-2222-4222-8222-222222222222'
const K3 = '33333333-3333-4333-8333-333333333333'
const item = (checkId: string, label: string, extra: Partial<ReviewItem> = {}): ReviewItem => ({
  checkId, key: label.toLowerCase(), field: 'what_text', label, original: 'guard seen sleep', suggested: 'The guard was seen sleeping.',
  categories: ['grammar'], driftFlags: [], missingNumbers: [], missingNames: [], ...extra,
})
const flagged = (id: string, label: string) => item(id, label, { driftFlags: ['number_missing'], missingNumbers: ['14:30'] })

function setup(items: ReviewItem[]) {
  const props = { items, onFinish: vi.fn(), onSkip: vi.fn(), onBack: vi.fn() }
  const view = render(<FilingReviewStep {...props} />)
  return { ...props, view }
}
const card = (label: string) => screen.getByText(label).closest('div.rounded-lg') as HTMLElement

describe('FilingReviewStep', () => {
  it('renders one card per item with the diff, the category chip and the three actions', () => {
    setup([item(K1, 'WHAT')])
    const c = card('WHAT')
    expect(within(c).getByText('Grammar')).toBeTruthy()
    for (const name of [/use suggestion/i, /^edit$/i, /keep mine/i]) expect(within(c).getByRole('button', { name })).toBeTruthy()
  })
  // MUTATION: make Continue's disabled `false` (or `decided < items.length - 1`) -> this goes red.
  it('Continue stays disabled until EVERY item is decided, then hands the choices over', () => {
    const { onFinish } = setup([item(K1, 'WHAT'), item(K2, 'HOW')])
    const cont = screen.getByRole('button', { name: /^continue$/i }) as HTMLButtonElement
    expect(cont.disabled).toBe(true)
    fireEvent.click(within(card('WHAT')).getByRole('button', { name: /use suggestion/i }))
    expect(cont.disabled).toBe(true)
    fireEvent.click(within(card('HOW')).getByRole('button', { name: /keep mine/i }))
    expect(cont.disabled).toBe(false)
    expect(screen.getByText('2 of 2 decided')).toBeTruthy()
    fireEvent.click(cont)
    expect(onFinish).toHaveBeenCalledWith({ [K1]: { choice: 'use' }, [K2]: { choice: 'keep' } })
  })
  // MUTATION: let "Use all remaining" include flagged items -> this goes red.
  it('Use all remaining decides only items with no drift flag and says how many need a look', () => {
    setup([item(K1, 'WHAT'), flagged(K2, 'WHEN')])
    fireEvent.click(screen.getByRole('button', { name: /use all remaining \(1 need a look\)/i }))
    expect(screen.getByText('1 of 2 decided')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /use all remaining/i })).toBeNull()   // nothing safe left to apply
    expect((screen.getByRole('button', { name: /^continue$/i }) as HTMLButtonElement).disabled).toBe(true)
  })
  // MUTATION: make "Use all remaining" overwrite earlier choices (drop the `!choices[...]` filter) -> red.
  it('Use all remaining keeps an explicit earlier choice', () => {
    const { onFinish } = setup([item(K1, 'WHAT'), item(K2, 'HOW')])
    fireEvent.click(within(card('WHAT')).getByRole('button', { name: /keep mine/i }))
    fireEvent.click(screen.getByRole('button', { name: /use all remaining/i }))
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    expect(onFinish).toHaveBeenCalledWith({ [K1]: { choice: 'keep' }, [K2]: { choice: 'use' } })
  })
  // MUTATION: drop the `disabled={a.draft.trim() === ''}` guard on "Use my edit" -> red.
  it('Edit: the draft starts as the suggestion; a blank draft cannot be used; "Use my edit" records the text', () => {
    const { onFinish } = setup([item(K1, 'WHAT')])
    fireEvent.click(within(card('WHAT')).getByRole('button', { name: /^edit$/i }))
    const box = screen.getByLabelText('Edit WHAT') as HTMLTextAreaElement
    expect(box.value).toBe('The guard was seen sleeping.')
    fireEvent.change(box, { target: { value: '   ' } })
    expect((screen.getByRole('button', { name: /use my edit/i }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(box, { target: { value: 'My own words.' } })
    fireEvent.click(screen.getByRole('button', { name: /use my edit/i }))
    expect(screen.getByText(/your edit: my own words\./i)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    expect(onFinish).toHaveBeenCalledWith({ [K1]: { choice: 'edit', text: 'My own words.' } })
  })
  // MUTATION: drop `|| editing.size > 0` from Continue's disabled → Continue is enabled with the edit box open and drops the draft.
  it('Continue is disabled while ANY card has its edit box open — an open draft is never silently dropped', () => {
    const { onFinish } = setup([item(K1, 'WHAT'), item(K2, 'HOW')])
    const cont = screen.getByRole('button', { name: /^continue$/i }) as HTMLButtonElement
    fireEvent.click(within(card('WHAT')).getByRole('button', { name: /use suggestion/i }))
    fireEvent.click(within(card('HOW')).getByRole('button', { name: /keep mine/i }))
    expect(cont.disabled).toBe(false)
    fireEvent.click(within(card('WHAT')).getByRole('button', { name: /^edit$/i }))     // re-open an already decided item
    fireEvent.change(screen.getByLabelText('Edit WHAT'), { target: { value: 'A draft I am still typing.' } })
    expect(cont.disabled).toBe(true)
    expect(screen.getByText(/use or cancel your open edit to continue/i)).toBeTruthy()
    fireEvent.click(cont)
    expect(onFinish).not.toHaveBeenCalled()
    fireEvent.click(within(card('WHAT')).getByRole('button', { name: /^cancel$/i }))   // Cancel closes it: Continue is back
    expect(cont.disabled).toBe(false)
    fireEvent.click(within(card('WHAT')).getByRole('button', { name: /^edit$/i }))
    fireEvent.change(screen.getByLabelText('Edit WHAT'), { target: { value: 'My final words.' } })
    expect(cont.disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /use my edit/i }))             // …and so does Use my edit
    expect(cont.disabled).toBe(false)
    fireEvent.click(cont)
    expect(onFinish).toHaveBeenCalledWith({ [K1]: { choice: 'edit', text: 'My final words.' }, [K2]: { choice: 'keep' } })
  })
  it('Cancel leaves edit mode without deciding the item', () => {
    setup([item(K1, 'WHAT')])
    fireEvent.click(within(card('WHAT')).getByRole('button', { name: /^edit$/i }))
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }))
    expect(screen.queryByLabelText('Edit WHAT')).toBeNull()
    expect(screen.getByText('0 of 1 decided')).toBeTruthy()
  })
  it('a later choice replaces an earlier one and shows its status line', () => {
    const { onFinish } = setup([item(K1, 'WHAT')])
    fireEvent.click(within(card('WHAT')).getByRole('button', { name: /use suggestion/i }))
    expect(screen.getByText('Using the suggestion')).toBeTruthy()
    fireEvent.click(within(card('WHAT')).getByRole('button', { name: /keep mine/i }))
    expect(screen.getByText('Keeping your wording')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    expect(onFinish).toHaveBeenCalledWith({ [K1]: { choice: 'keep' } })
  })
  it('Skip and Back call their callbacks without touching the choices', () => {
    const { onSkip, onBack, onFinish } = setup([item(K1, 'WHAT')])
    fireEvent.click(screen.getByRole('button', { name: /skip — keep my wording/i }))
    fireEvent.click(screen.getByRole('button', { name: /back to my report/i }))
    expect(onSkip).toHaveBeenCalledTimes(1)
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(onFinish).not.toHaveBeenCalled()
  })
  // MUTATION: change `key={i.checkId}` to `key={idx}` (map index) -> the new item inherits the old card's edit mode, red.
  it('cards are keyed by checkId: a different item in the same position gets a fresh card', () => {
    const { view, onFinish, onSkip, onBack } = setup([item(K1, 'WHAT'), item(K2, 'HOW')])
    fireEvent.click(within(card('WHAT')).getByRole('button', { name: /^edit$/i }))
    expect(screen.getByLabelText('Edit WHAT')).toBeTruthy()
    view.rerender(<FilingReviewStep items={[item(K3, 'WHY', { suggested: 'Fresh suggestion.' }), item(K2, 'HOW')]} onFinish={onFinish} onSkip={onSkip} onBack={onBack} />)
    expect(screen.queryByLabelText(/^Edit /)).toBeNull()
    expect(within(card('WHY')).getByRole('button', { name: /^edit$/i })).toBeTruthy()
    fireEvent.click(within(card('WHY')).getByRole('button', { name: /^edit$/i }))
    expect((screen.getByLabelText('Edit WHY') as HTMLTextAreaElement).value).toBe('Fresh suggestion.')
  })
  it('is a labelled region and moves focus to its heading', () => {
    setup([item(K1, 'WHAT')])
    const region = screen.getByRole('region', { name: /review your wording/i })
    expect(document.activeElement).toBe(within(region).getByRole('heading'))
  })
})

describe('FilingCheckingNotice', () => {
  it('is a status with a Skip button', () => {
    const onSkip = vi.fn()
    render(<FilingCheckingNotice onSkip={onSkip} />)
    expect(screen.getByRole('status').textContent).toMatch(/checking your wording/i)
    fireEvent.click(screen.getByRole('button', { name: /skip the check/i }))
    expect(onSkip).toHaveBeenCalledTimes(1)
  })
  it('shows the indeterminate progress bar inside the status region and Skip still works', () => {
    const onSkip = vi.fn()
    render(<FilingCheckingNotice onSkip={onSkip} />)
    const bar = screen.getByRole('progressbar')
    expect(bar.hasAttribute('aria-valuenow')).toBe(false)
    expect(screen.getByRole('status').contains(bar)).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /skip the check/i }))
    expect(onSkip).toHaveBeenCalledTimes(1)
  })
})
