import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react'

const updateUir = vi.hoisted(() => vi.fn())
vi.mock('@/app/dashboard/reports/securityassistant/uir/actions', () => ({ updateUir }))
vi.mock('@/components/reports/RiskCategorySelect', () => ({ default: () => null }))
// The panel is replaced by a stand-in that drives the SAME channel the real one uses (useReportText().applyServerUpdate),
// so these tests are about how the editor's cards follow the shared text. The real panel's request behaviour is in
// StackedUirEditor.ai.test.tsx.
vi.mock('@/components/reports/ai-grammar/AiGrammarPanel', async () => {
  const { useReportText } = await import('@/components/reports/ai-grammar/ReportTextProvider')
  return {
    default: function PanelStandIn({ reportId }: { reportId: string }) {
      const t = useReportText()
      return (
        <div data-ai-grammar-panel data-testid={`panel-${reportId}`}>
          <span data-testid="ctx-rev">{t?.rev}</span>
          <span data-testid="ctx-what">{t?.values.what_text}</span>
          <span data-testid="ctx-how">{t?.values.how_text}</span>
          <button type="button" onClick={() => t?.applyServerUpdate({ what_text: 'AI what', why_text: 'AI why' }, 4)}>apply what+why rev 4</button>
          <button type="button" onClick={() => t?.applyServerUpdate({ what_text: 'AI what 3' }, 3)}>apply rev 3</button>
          <button type="button" onClick={() => t?.applyServerUpdate({ what_text: 'AI what 5' }, 5)}>apply what rev 5</button>
          <button type="button" onClick={() => t?.applyServerUpdate({ what_text: 'a\r\nb' }, 4)}>apply crlf rev 4</button>
          <button type="button" onClick={() => t?.applyServerUpdate({ how_text: 'AI how' }, 4)}>apply how rev 4</button>
        </div>
      )
    },
  }
})

import StackedUirEditor from '../StackedUirEditor'

const base = {
  id: 'u1', uir_ref: 'UIR-1', incident_date: '2026-01-15T02:00:00Z', review_status: 'pending', risk_category: null,
  who_text: 'A who', what_text: 'A what', when_text: null, where_text: null, why_text: 'B why', how_text: 'A how',
  actions_taken: null, agency_notified: false, guard_controllable: null, reviewer_notes: null, narrative_rev: 3,
}
const mount = (u = base) => render(<StackedUirEditor uirs={[u]} canEdit aiReviewHint />)
const expand = () => fireEvent.click(screen.getByRole('button', { name: 'Edit' }))
const el = (n: string) => document.querySelector<HTMLTextAreaElement>(`textarea[name="${n}"]`)!
const hidden = (n: string) => document.querySelector<HTMLInputElement>(`input[name="${n}"]`)!
const type = (n: string, value: string) => fireEvent.input(el(n), { target: { value } })
const lf = (s: string) => s.replace(/\r\n/g, '\n')
const deferredSave = () => { let release!: (v: unknown) => void; updateUir.mockImplementation(() => new Promise((r) => { release = r })); return (v: unknown) => release(v) }

beforeEach(() => { updateUir.mockReset(); localStorage.clear() })

describe('StackedUirEditor card follows the shared text (3)', () => {
  // MUTATION: wrap the card's content OUTSIDE the provider (no ReportTextProvider around the inner card) -> red
  it('(3a) WHAT untouched: an AI apply of WHAT+WHY (rev 3 -> 4) updates both textareas and the next Save posts rev 4', async () => {
    updateUir.mockResolvedValue({ success: true, narrativeRev: 5, narrative: {} })
    mount(); expand()
    fireEvent.click(screen.getByText('apply what+why rev 4'))
    await waitFor(() => expect(el('what_text').value).toBe('AI what'))
    expect(el('why_text').value).toBe('AI why')
    expect(hidden('__narrative_rev').value).toBe('4')
    fireEvent.submit(el('what_text').form!)
    await waitFor(() => expect(updateUir).toHaveBeenCalled())
    const fd = updateUir.mock.calls[0][2] as FormData
    expect(fd.get('__narrative_rev')).toBe('4')
    expect(fd.get('what_text')).toBe('AI what')
  })
  // MUTATION: as 3a (outside the provider), or adopt clean fields during a conflict -> red
  it('(3b) WHAT typed: the WHOLE update is held (WHAT keeps the typed text, WHY unchanged, notice shown); Reload takes both at rev 4', async () => {
    mount(); expand()
    type('what_text', 'my edit')
    fireEvent.click(screen.getByText('apply what+why rev 4'))
    await waitFor(() => expect(screen.getByText(/was updated while you were editing/)).toBeTruthy())
    expect(el('what_text').value).toBe('my edit')
    expect(el('why_text').value).toBe('B why')
    expect(hidden('__narrative_rev').value).toBe('3')
    fireEvent.click(screen.getByRole('button', { name: /Reload WHAT/ }))
    await waitFor(() => expect(el('what_text').value).toBe('AI what'))
    expect(el('why_text').value).toBe('AI why')
    expect(hidden('__narrative_rev').value).toBe('4')
  })
})

describe('StackedUirEditor: an old save reply never wins (4)', () => {
  // MUTATION: remove effect (b) -- the push-own-save-result bridge (delete the useNarrativeBridge call) -> red
  it('(4) rev-2 style reply held, AI apply lands rev 4, reply resolves: textareas, hidden rev and the shared rev stay on the newer rev', async () => {
    const release = deferredSave()
    mount(); expand()
    fireEvent.submit(el('what_text').form!)               // save in flight (body = loaded text, base rev 3)
    fireEvent.click(screen.getByText('apply what+why rev 4'))
    await waitFor(() => expect(el('what_text').value).toBe('AI what'))
    await act(async () => { release({ success: true, narrativeRev: 3, narrative: { what_text: 'A what', why_text: 'B why' } }) })
    expect(el('what_text').value).toBe('AI what')
    expect(el('why_text').value).toBe('AI why')
    expect(hidden('__narrative_rev').value).toBe('4')
    expect(screen.getByTestId('ctx-rev').textContent).toBe('4')
    expect(screen.getByTestId('ctx-what').textContent).toBe('AI what')
    // ...and the bridge still carries a NEWER save out: the next Save (rev 4 -> 5) moves the shared rev.
    updateUir.mockResolvedValue({ success: true, narrativeRev: 5, narrative: { what_text: 'AI what', why_text: 'AI why' } })
    fireEvent.submit(el('what_text').form!)
    await waitFor(() => expect(screen.getByTestId('ctx-rev').textContent).toBe('5'))
    expect(hidden('__narrative_rev').value).toBe('5')
  })
  it('a successful Save pushes ITS text + rev into the shared context (the panel re-keys on it)', async () => {
    updateUir.mockResolvedValue({ success: true, narrativeRev: 4, narrative: { what_text: 'my edit' } })
    mount(); expand()
    type('what_text', 'my edit')
    fireEvent.submit(el('what_text').form!)
    await waitFor(() => expect(screen.getByTestId('ctx-rev').textContent).toBe('4'))
    expect(screen.getByTestId('ctx-what').textContent).toBe('my edit')
  })
})

describe('StackedUirEditor: Keep mine then a delayed save reply (final F1, R13)', () => {
  // The provider reaches rev 5 while the rev-4 save reply is held; Keep mine drops the held-back snapshot; the reply lands and the
  // provider ignores it (already newer), so only the bridge's reconcile effect can bring the card's form to rev 5.
  // MUTATION: remove the reconcile effect from useNarrativeBridge -> red (the card stays on rev 4 / "my edit")
  it('(F1) dirty card, deferred save, Keep mine, THEN the older reply: the card ends on the provider rev 5 text and bases', async () => {
    const release = deferredSave()
    mount(); expand()
    type('what_text', 'my edit')
    fireEvent.submit(el('what_text').form!)
    fireEvent.click(screen.getByText('apply what rev 5'))
    await waitFor(() => expect(screen.getByText(/was updated while you were editing/)).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: /Keep mine/ }))
    await act(async () => { release({ success: true, narrativeRev: 4, narrative: { what_text: 'my edit' } }) })
    expect(screen.getByTestId('ctx-rev').textContent).toBe('5')
    expect(hidden('__narrative_rev').value).toBe('5')
    expect(hidden('__base_what_text').value).toBe('AI what 5')
    expect(el('what_text').value).toBe('AI what 5')
  })
})

describe('StackedUirEditor: the collapsed summary follows the committed text (final F2)', () => {
  // MUTATION: read the summary from props (uir.what_text ?? uir.who_text) instead of the provider's values -> red
  it('(F2) expand -> AI correction of WHAT (rev 3 -> 4) -> collapse: the summary shows the corrected text', async () => {
    mount(); expand()
    fireEvent.click(screen.getByText('apply what+why rev 4'))
    await waitFor(() => expect(el('what_text').value).toBe('AI what'))
    fireEvent.click(screen.getByRole('button', { name: 'Collapse' }))
    expect(screen.getByText('AI what')).toBeTruthy()
    expect(screen.queryByText('A what')).toBeNull()
  })
  // MUTATION: hard-code the summary to the em dash (or read it from a missing provider) -> red
  it('(F2) no provider (hint off): the summary is the props text', () => {
    render(<StackedUirEditor uirs={[base]} canEdit />)
    expect(screen.getByText('A what')).toBeTruthy()
  })
})

describe('StackedUirEditor: two cards are isolated (M6)', () => {
  const two = [base, { ...base, id: 'u2', uir_ref: 'UIR-2', what_text: 'Other what' }]
  const panelOf = (id: string) => within(screen.getByTestId(`panel-${id}`))
  // MUTATION: share ONE provider across the cards (hoist ReportTextProvider above the map in StackedUirEditor) -> red
  it('an apply on card A leaves card B\'s text and rev unchanged', async () => {
    render(<StackedUirEditor uirs={two} canEdit aiReviewHint />)
    for (const b of screen.getAllByRole('button', { name: 'Edit' })) fireEvent.click(b)
    const [whatA, whatB] = Array.from(document.querySelectorAll<HTMLTextAreaElement>('textarea[name="what_text"]'))
    const [revA, revB] = Array.from(document.querySelectorAll<HTMLInputElement>('input[name="__narrative_rev"]'))
    fireEvent.click(panelOf('u1').getByText('apply what+why rev 4'))
    await waitFor(() => expect(whatA.value).toBe('AI what'))
    expect(revA.value).toBe('4')
    expect(whatB.value).toBe('Other what')
    expect(revB.value).toBe('3')
    expect(panelOf('u2').getByTestId('ctx-rev').textContent).toBe('3')
    expect(panelOf('u2').getByTestId('ctx-what').textContent).toBe('Other what')
  })
})

describe('StackedUirEditor: newline style (5)', () => {
  // MUTATION: compare raw strings in field().onInput (drop sameIgnoringNewlineStyle) -> red
  it('(5) server "a\\r\\nb", textarea "a\\nb": not dirty, so the next AI update is adopted with no notice', async () => {
    mount({ ...base, what_text: 'a\r\nb' }); expand()
    type('what_text', 'a\nb')
    fireEvent.click(screen.getByText('apply what+why rev 4'))
    await waitFor(() => expect(el('what_text').value).toBe('AI what'))
    expect(screen.queryByText(/was updated while you were editing/)).toBeNull()
    expect(hidden('__narrative_rev').value).toBe('4')
  })
  it('CRLF text applied from the panel shows (as LF) and leaves the field clean', async () => {
    mount(); expand()
    fireEvent.click(screen.getByText('apply crlf rev 4'))
    await waitFor(() => expect(lf(el('what_text').value)).toBe('a\nb'))
    expect(screen.queryByText(/was updated while you were editing/)).toBeNull()
  })
})

describe('StackedUirEditor: HOW (6)', () => {
  // MUTATION: let adopt() / STACKED_FIELDS include how_text (render or submit HOW) -> red
  it('(6) a HOW apply reaches the provider but never the form: no HOW textarea, no how_text / __base_how_text in the submitted FormData', async () => {
    updateUir.mockResolvedValue({ success: true, narrativeRev: 5, narrative: {} })
    mount(); expand()
    fireEvent.click(screen.getByText('apply how rev 4'))
    await waitFor(() => expect(screen.getByTestId('ctx-how').textContent).toBe('AI how'))
    expect(el('how_text')).toBeNull()
    expect(hidden('__base_how_text')).toBeNull()
    expect(hidden('__narrative_rev').value).toBe('4')
    fireEvent.submit(el('what_text').form!)
    await waitFor(() => expect(updateUir).toHaveBeenCalled())
    const fd = updateUir.mock.calls[0][2] as FormData
    expect([...fd.keys()].filter((k) => k.includes('how'))).toEqual([])
    expect(fd.get('__narrative_rev')).toBe('4')
  })
})

describe('StackedUirEditor: a flipping AI hint keeps the card mounted (R1-B1)', () => {
  const view = (hint: boolean, u = base) => <StackedUirEditor uirs={[u]} canEdit aiReviewHint={hint} />
  // MUTATION: render <UirCardBody> bare when the hint is off (provider only when it is on) -> red (remount drops the typed text and collapses the card)
  it.each([[false, true], [true, false]])('hint %s -> %s while canEdit stays true: expanded state and typed text survive', (from, to) => {
    const { rerender } = render(view(from))
    expand()
    type('what_text', 'my unsaved edit')
    const before = el('what_text')
    rerender(view(to))
    expect(el('what_text')).toBe(before)
    expect(el('what_text').value).toBe('my unsaved edit')
    // the AI panel (not the card) is what follows the hint
    expect(screen.queryByTestId('panel-u1') !== null).toBe(to)
  })
})

describe('StackedUirEditor: a newer rev arriving through the props is adopted (R1-F1)', () => {
  const view = (u: typeof base, hint = true) => <StackedUirEditor uirs={[u]} canEdit aiReviewHint={hint} />
  // MUTATION: drop the initialRev effect in ReportTextProvider -> red (the provider stays on rev 3, so the field never moves)
  it.each([true, false])('hint %s: a clean field adopts the props text and the next Save carries the new rev', (hint) => {
    const { rerender } = render(view(base, hint)); expand()
    rerender(view({ ...base, narrative_rev: 4, what_text: 'Server what' }, hint))
    expect(el('what_text').value).toBe('Server what')
    expect(hidden('__narrative_rev').value).toBe('4')
  })
  it('a typed field is kept and the conflict notice is raised', () => {
    const { rerender } = render(view(base)); expand()
    type('what_text', 'my edit')
    rerender(view({ ...base, narrative_rev: 4, what_text: 'Server what' }))
    expect(el('what_text').value).toBe('my edit')
    expect(hidden('__narrative_rev').value).toBe('3')
    expect(screen.getByRole('button', { name: /Reload WHAT/ })).toBeTruthy()
  })
  it('an equal or older rev is ignored (an AI apply to rev 4 is not rolled back by stale page props)', async () => {
    const { rerender } = render(view(base)); expand()
    fireEvent.click(screen.getByText('apply what+why rev 4'))
    await waitFor(() => expect(el('what_text').value).toBe('AI what'))
    rerender(view({ ...base, narrative_rev: 3, what_text: 'stale props' }))
    rerender(view({ ...base, narrative_rev: 4, what_text: 'stale props' }))
    expect(el('what_text').value).toBe('AI what')
    expect(hidden('__narrative_rev').value).toBe('4')
  })
})
