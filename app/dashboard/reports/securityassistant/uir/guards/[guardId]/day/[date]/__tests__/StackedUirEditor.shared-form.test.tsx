import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const updateUir = vi.hoisted(() => vi.fn())
vi.mock('@/app/dashboard/reports/securityassistant/uir/actions', () => ({ updateUir }))
vi.mock('@/components/reports/RiskCategorySelect', () => ({ default: () => null }))

import StackedUirEditor from '../StackedUirEditor'

// Task 10a regression: the shared narrative form's behaviour on THIS consumer (the CURRENT day editor, which has no AI panel yet).
// No provider: the card follows the `uirs` prop (rev + text).
const base = {
  id: 'u1', uir_ref: 'UIR-1', incident_date: '2026-01-15T02:00:00Z', review_status: 'pending', risk_category: null,
  who_text: 'A who', what_text: 'A what', when_text: null, where_text: null, why_text: 'B why',
  actions_taken: null, agency_notified: false, guard_controllable: null, reviewer_notes: null, narrative_rev: 1,
}
type Uir = typeof base
const view = (u: Uir) => <StackedUirEditor uirs={[u]} canEdit />
const expand = () => fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
const el = (n: string) => document.querySelector<HTMLTextAreaElement>(`textarea[name="${n}"]`)!
const hidden = (n: string) => document.querySelector<HTMLInputElement>(`input[name="${n}"]`)!
const type = (n: string, value: string) => fireEvent.input(el(n), { target: { value } })
const draftKeys = () => Object.keys(localStorage).filter((k) => k.startsWith('ew:draft:'))

beforeEach(() => { updateUir.mockReset(); localStorage.clear() })

describe('StackedUirEditor on the shared narrative form (10a)', () => {
  // MUTATION: make adopt() refuse a clean advance (drop `setSnapshot(next)` in narrative-form.tsx) -> red
  it('(i) clean adopt: a newer rev with no typing lands in the field and the bases', () => {
    const { rerender } = render(view(base))
    expand()
    rerender(view({ ...base, narrative_rev: 2, what_text: 'AI what' }))
    expect(el('what_text').value).toBe('AI what')
    expect(hidden('__base_what_text').value).toBe('AI what')
    expect(hidden('__narrative_rev').value).toBe('2')
  })
  // MUTATION: adopt clean fields (WHY) while a conflict holds the update -> red
  it('(ii) a dirty changed field holds the WHOLE update: the other changed field and the rev stay put, notice shown', () => {
    const { rerender } = render(view(base))
    expand()
    type('what_text', 'my edit')
    rerender(view({ ...base, narrative_rev: 2, what_text: 'AI what', why_text: 'AI why' }))
    expect(el('what_text').value).toBe('my edit')
    expect(el('why_text').value).toBe('B why')
    expect(hidden('__narrative_rev').value).toBe('1')
    expect(hidden('__base_why_text').value).toBe('B why')
    expect(screen.getByRole('button', { name: /Reload WHAT/ })).toBeTruthy()
  })
  // MUTATION: make reloadConflicts skip adopt(next) -> red
  it('(iii) Reload advances every field and the rev together', () => {
    const { rerender } = render(view(base))
    expand()
    type('what_text', 'my edit')
    rerender(view({ ...base, narrative_rev: 2, what_text: 'AI what', why_text: 'AI why' }))
    fireEvent.click(screen.getByRole('button', { name: /Reload WHAT/ }))
    expect(el('what_text').value).toBe('AI what')
    expect(el('why_text').value).toBe('AI why')
    expect(hidden('__narrative_rev').value).toBe('2')
  })
  // MUTATION: make field().onInput add to dirty unconditionally -> red
  it('(iv) newline-equivalent input (server CRLF, textarea LF) raises no conflict', () => {
    const crlf = { ...base, what_text: 'a\r\nb' }
    const { rerender } = render(view(crlf))
    expand()
    type('what_text', 'a\nb')
    rerender(view({ ...crlf, narrative_rev: 2, what_text: 'AI what' }))
    expect(screen.queryByRole('button', { name: /Reload/ })).toBeNull()
    expect(el('what_text').value).toBe('AI what')
    expect(hidden('__narrative_rev').value).toBe('2')
  })
  // MUTATION: drop the dirty.delete on the clean branch of onInput -> red
  it('(v) typing back to the original makes the field clean (this form keeps no stored draft)', () => {
    const { rerender } = render(view(base))
    expand()
    type('what_text', 'my edit')
    type('what_text', 'A what')
    expect(draftKeys()).toEqual([])
    rerender(view({ ...base, narrative_rev: 2, what_text: 'AI what' }))
    expect(screen.queryByRole('button', { name: /Reload/ })).toBeNull()
    expect(el('what_text').value).toBe('AI what')
  })
  // MUTATION: drop the auto-adopt after a revert (adoptHeld call in narrative-form onInput) -> red
  it('(vi) conflict then revert: the held update is adopted, the notice is gone, Save posts the NEW rev', async () => {
    updateUir.mockResolvedValue({ success: true, narrativeRev: 3, narrative: { what_text: 'AI what' } })
    const { rerender } = render(view(base))
    expand()
    type('what_text', 'my edit')
    rerender(view({ ...base, narrative_rev: 2, what_text: 'AI what' }))
    expect(screen.getByRole('button', { name: /Reload WHAT/ })).toBeTruthy()
    type('what_text', 'A what')
    expect(screen.queryByRole('button', { name: /Reload/ })).toBeNull()
    expect(screen.getByText('Updated to the latest version.')).toBeTruthy()
    expect(el('what_text').value).toBe('AI what')
    expect(hidden('__narrative_rev').value).toBe('2')
    fireEvent.submit(el('what_text').form!)
    await waitFor(() => expect(updateUir).toHaveBeenCalled())
    const fd = updateUir.mock.calls[0][2] as FormData
    expect(fd.get('__narrative_rev')).toBe('2')
    expect(fd.get('what_text')).toBe('AI what')
  })
})
