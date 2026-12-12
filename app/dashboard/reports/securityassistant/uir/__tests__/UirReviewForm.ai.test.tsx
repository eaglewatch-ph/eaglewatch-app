import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useLayoutEffect } from 'react'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'

const updateUir = vi.hoisted(() => vi.fn())
vi.mock('../actions', () => ({ updateUir }))
vi.mock('@/components/reports/IncidentClassificationSelect', () => ({ default: () => null }))
vi.mock('@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions', () => ({ getGrammarHistory: vi.fn(async () => ({ ok: true, data: [] })) }))

import UirReviewForm, { type UirDetail } from '../UirReviewForm'
import { ReportTextProvider, useReportText } from '@/components/reports/ai-grammar/ReportTextProvider'

const uir: UirDetail = {
  id: 'u1', review_status: 'pending', incident_date: '2026-01-15T02:00:00Z', incident_type: null, risk_category: null,
  who_text: null, what_text: 'old what', when_text: null, where_text: null, why_text: null, how_text: null,
  actions_taken: null, agency_notified: false, guard_controllable: null, email_recipients: null, reviewer_notes: null, narrative_rev: 1,
}
const what = () => document.querySelector<HTMLTextAreaElement>('textarea[name="what_text"]')!
const baseRev = () => document.querySelector<HTMLInputElement>('input[name="__narrative_rev"]')!.value
const baseWhat = () => document.querySelector<HTMLInputElement>('input[name="__base_what_text"]')!.value
const lf = (s: string) => s.replace(/\r\n/g, '\n')

function Probe() {
  const t = useReportText()
  return (
    <>
      <span data-testid="ctx-rev">{t?.rev}</span>
      <span data-testid="ctx-what">{t?.values.what_text}</span>
      <button type="button" onClick={() => t?.applyServerUpdate({ what_text: 'The guard was seen sleeping.' }, 2)}>ai apply</button>
      <button type="button" onClick={() => t?.applyServerUpdate({ what_text: 'AI text' }, 3)}>ai apply rev 3</button>
      <button type="button" onClick={() => t?.applyServerUpdate({ what_text: 'Line one.\r\nLine two.' }, 3)}>ai apply crlf</button>
      <button type="button" onClick={() => t?.applyServerUpdate({ what_text: 'Newer server text.' }, 4)}>ai apply rev 4</button>
      <button type="button" onClick={() => t?.applyServerUpdate({ what_text: 'Fifth text.' }, 5)}>ai apply rev 5</button>
    </>
  )
}
const mount = (u = uir) => render(
  <ReportTextProvider initialRev={u.narrative_rev} initialValues={{ what_text: u.what_text }}>
    <UirReviewForm uir={u} canApprove canEdit />
    <Probe />
  </ReportTextProvider>,
)
const deferredSave = () => { let release!: (v: unknown) => void; updateUir.mockImplementation(() => new Promise((r) => { release = r })); return (v: unknown) => release(v) }
// braces: vitest treats a function RETURNED from beforeEach as a teardown and awaits it — mockReset() returns the mock itself,
// which would call the deferred updateUir and hang the hook
beforeEach(() => { updateUir.mockReset() })

describe('UirReviewForm ↔ shared text (AI panel)', () => {
  it('an untouched field adopts the applied text and the next Save carries the NEW base rev', async () => {
    mount()
    fireEvent.click(screen.getByText('ai apply'))
    await waitFor(() => expect(what().value).toBe('The guard was seen sleeping.'))
    expect(baseRev()).toBe('2')
  })
  it('a field the reviewer has typed in is NOT overwritten: the notice appears and the text stays; Reload takes the new text and base', async () => {
    mount()
    fireEvent.input(what(), { target: { value: 'my careful edit' } })
    fireEvent.click(screen.getByText('ai apply'))
    await waitFor(() => expect(screen.getByText(/was updated while you were editing/)).toBeTruthy())
    expect(what().value).toBe('my careful edit')
    expect(baseRev()).toBe('1')
    fireEvent.click(screen.getByRole('button', { name: /Reload WHAT/ }))
    await waitFor(() => expect(what().value).toBe('The guard was seen sleeping.'))
    expect(baseRev()).toBe('2')
  })
  it('CRLF text from the server shows in the textarea (compared as LF) and is not left marked dirty', async () => {
    mount()
    fireEvent.click(screen.getByText('ai apply crlf'))
    await waitFor(() => expect(lf(what().value)).toBe('Line one.\nLine two.'))
    expect(screen.queryByText(/was updated while you were editing/)).toBeNull()
    // The dirty signal the form exposes is the conflict notice: a field left marked dirty would HOLD BACK the next server
    // update behind it. Not dirty ⇒ the next update is adopted straight away, with no notice.
    fireEvent.click(screen.getByText('ai apply rev 4'))
    await waitFor(() => expect(what().value).toBe('Newer server text.'))
    expect(baseRev()).toBe('4')
    expect(screen.queryByText(/was updated while you were editing/)).toBeNull()
  })
  it('a successful Save pushes its text and rev into the shared context (the panel re-keys on it)', async () => {
    updateUir.mockResolvedValue({ success: true, narrativeRev: 2, narrative: { what_text: 'my careful edit' } })
    mount()
    fireEvent.input(what(), { target: { value: 'my careful edit' } })
    fireEvent.submit(what().form!)
    await waitFor(() => expect(screen.getByTestId('ctx-rev').textContent).toBe('2'))
    expect(screen.getByTestId('ctx-what').textContent).toBe('my careful edit')
    expect(what().value).toBe('my careful edit')
  })
  it('a refused Save (conflict) pushes nothing', async () => {
    updateUir.mockResolvedValue({ error: 'The incident text was changed since you opened this…' })
    mount()
    fireEvent.input(what(), { target: { value: 'x' } })
    fireEvent.submit(what().form!)
    await waitFor(() => expect(screen.getByText(/changed since you opened/)).toBeTruthy())
    expect(screen.getByTestId('ctx-rev').textContent).toBe('1')
  })
  it('works with NO provider (the existing standalone behaviour)', () => {
    render(<UirReviewForm uir={uir} canApprove canEdit />)
    expect(what().value).toBe('old what')
  })

  // ---- finding 1: the OLDER save reply arrives AFTER a newer AI result ----
  it('CLEAN form, deferred save: the rev-3 AI result arrives first; the rev-2 save reply must not bring old text back under rev-3 bases', async () => {
    const release = deferredSave()
    mount()
    fireEvent.submit(what().form!)                       // save in flight (body = the loaded text)
    fireEvent.click(screen.getByText('ai apply rev 3'))   // newer result lands first
    await waitFor(() => expect(what().value).toBe('AI text'))
    await act(async () => { release({ success: true, narrativeRev: 2, narrative: { what_text: 'old what' } }) })
    expect(what().value).toBe('AI text')
    expect(baseRev()).toBe('3')
    expect(baseWhat()).toBe('AI text')
    expect(screen.getByTestId('ctx-rev').textContent).toBe('3')
    expect(screen.getByTestId('ctx-what').textContent).toBe('AI text')
  })
  it('DIRTY form, deferred save: held-back conflict, then the older save reply — the screen reconciles to rev 3 with no stale text and no notice left', async () => {
    const release = deferredSave()
    mount()
    fireEvent.input(what(), { target: { value: 'my edit' } })
    fireEvent.submit(what().form!)
    fireEvent.click(screen.getByText('ai apply rev 3'))
    await waitFor(() => expect(screen.getByText(/was updated while you were editing/)).toBeTruthy())
    expect(what().value).toBe('my edit')
    await act(async () => { release({ success: true, narrativeRev: 2, narrative: { what_text: 'my edit' } }) })
    expect(what().value).toBe('AI text')
    expect(baseRev()).toBe('3')
    expect(baseWhat()).toBe('AI text')
    expect(screen.queryByText(/was updated while you were editing/)).toBeNull()
    expect(screen.getByTestId('ctx-what').textContent).toBe('AI text')
  })
  // Codex final R1 F1 / ruling R13. Keep mine drops the held-back rev 3; the rev-2 reply then lands and the provider (already at 3)
  // ignores it, so initial.rev never moves again: only the bridge's reconcile effect can bring the form to rev 3.
  // MUTATION: remove the reconcile effect from useNarrativeBridge -> red (form stays on rev 2 / "my edit")
  it('DIRTY form, deferred save, Keep mine, THEN the rev-2 reply: the form still ends on the provider rev 3 (never silently on rev 2)', async () => {
    const release = deferredSave()
    mount()
    fireEvent.input(what(), { target: { value: 'my edit' } })
    fireEvent.submit(what().form!)
    fireEvent.click(screen.getByText('ai apply rev 3'))
    await waitFor(() => expect(screen.getByText(/was updated while you were editing/)).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: /Keep mine/ }))
    expect(screen.queryByText(/was updated while you were editing/)).toBeNull()
    await act(async () => { release({ success: true, narrativeRev: 2, narrative: { what_text: 'my edit' } }) })
    expect(screen.getByTestId('ctx-rev').textContent).toBe('3')
    expect(baseRev()).toBe('3')
    expect(baseWhat()).toBe('AI text')
    expect(what().value).toBe('AI text')
  })
})

describe('UirReviewForm — initial text comes from the provider (3d-1, D)', () => {
  /** Records the textarea + base rev in a LAYOUT effect: it runs in the same commit as the first paint, before any passive effect
   *  (so before the adopt effect could repair a stale initial state). */
  const first: { what: string | null; rev: string | null } = { what: null, rev: null }
  function FirstPaint() {
    useLayoutEffect(() => {
      if (first.what !== null) return
      first.what = what()?.value ?? null
      first.rev = document.querySelector<HTMLInputElement>('input[name="__narrative_rev"]')?.value ?? null
    }, [])
    return null
  }
  beforeEach(() => { first.what = null; first.rev = null })

  // MUTATION: initial from props (uir.narrative_rev / the uir text) instead of the provider -> red.
  it('(i) a provider NEWER than the props (rev 4 vs 3) shows the PROVIDER text on first paint, with its rev as the base', () => {
    const u = { ...uir, what_text: 'props what', narrative_rev: 3 }
    render(
      <ReportTextProvider initialRev={4} initialValues={{ what_text: 'provider what' }}>
        <UirReviewForm uir={u} canApprove canEdit />
        <FirstPaint />
      </ReportTextProvider>,
    )
    expect(first.what).toBe('provider what')
    expect(first.rev).toBe('4')
    expect(what().value).toBe('provider what')
  })
  it('(ii) no provider ⇒ the props text and rev', () => {
    const u = { ...uir, what_text: 'props what', narrative_rev: 3 }
    render(<><UirReviewForm uir={u} canApprove canEdit /><FirstPaint /></>)
    expect(first.what).toBe('props what')
    expect(first.rev).toBe('3')
  })
  // Not mutation-guarded on its own: useNarrativeForm re-adopts when `initial.rev` changes and `initial` now follows the provider,
  // so deleting effect (a) stays green (reported to the controller). It guards the behaviour, whichever path delivers it.
  it('a rev move AFTER mount is still adopted into the form', async () => {
    render(
      <ReportTextProvider initialRev={4} initialValues={{ what_text: 'provider what' }}>
        <UirReviewForm uir={{ ...uir, narrative_rev: 3 }} canApprove canEdit />
        <Probe />
      </ReportTextProvider>,
    )
    expect(what().value).toBe('provider what')
    fireEvent.click(screen.getByText('ai apply rev 5'))
    await waitFor(() => expect(what().value).toBe('Fifth text.'))
    expect(baseRev()).toBe('5')
  })
})

describe('UirReviewForm — a newer rev arriving through the props (R1-F1)', () => {
  const view = (u: UirDetail) => (
    <ReportTextProvider initialRev={u.narrative_rev} initialValues={{ what_text: u.what_text }}>
      <UirReviewForm uir={u} canApprove canEdit />
      <Probe />
    </ReportTextProvider>
  )
  // The provider is fed from the page props exactly as [id]/page.tsx does (initialRev = narrative_rev).
  // MUTATION: drop the initialRev effect in ReportTextProvider -> red (the provider stays on rev 1)
  it('a clean field adopts the revalidated props text, the base moves to the new rev and the provider follows', () => {
    const { rerender } = render(view(uir))
    rerender(view({ ...uir, narrative_rev: 2, what_text: 'Server what' }))
    expect(what().value).toBe('Server what')
    expect(baseRev()).toBe('2')
    expect(screen.getByTestId('ctx-rev').textContent).toBe('2')
  })
  it('a typed field is kept and the update notice shows right away', () => {
    const { rerender } = render(view(uir))
    fireEvent.input(what(), { target: { value: 'my careful edit' } })
    rerender(view({ ...uir, narrative_rev: 2, what_text: 'Server what' }))
    expect(what().value).toBe('my careful edit')
    expect(baseRev()).toBe('1')
    expect(screen.getByText(/was updated while you were editing/)).toBeTruthy()
  })
  it('an older props rev does not roll back a provider that is already newer', async () => {
    const { rerender } = render(view(uir))
    fireEvent.click(screen.getByText('ai apply rev 3'))
    await waitFor(() => expect(what().value).toBe('AI text'))
    rerender(view({ ...uir, narrative_rev: 2, what_text: 'Stale server text' }))
    expect(what().value).toBe('AI text')
    expect(baseRev()).toBe('3')
  })
})
