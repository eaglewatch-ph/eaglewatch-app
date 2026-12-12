import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react'

const getGrammarHistory = vi.hoisted(() => vi.fn())
vi.mock('@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions', () => ({ getGrammarHistory }))

import { NarrativeHistoryProvider, NarrativeHistoryLink, useNarrativeHistory } from '../NarrativeHistory'
import { ReportTextProvider, useReportText } from '../ReportTextProvider'

const e = (source: string, aiStage: string | null, at: string, newText: string) => ({ source, aiStage, actorName: 'Ana', at, newText })

function renderLinks(enabled = true) {
  return render(
    <NarrativeHistoryProvider kind="ci" reportId="c1" enabled={enabled}>
      <div data-testid="what"><NarrativeHistoryLink field="what_text" /></div>
      <div data-testid="how"><NarrativeHistoryLink field="how_text" /></div>
      <div data-testid="why"><NarrativeHistoryLink field="why_text" /></div>
    </NarrativeHistoryProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  getGrammarHistory.mockResolvedValue({ ok: true, data: [
    // NEWEST FIRST: AI change is the latest
    { field: 'what_text', originalText: 'guard seen sleep', entries: [
      e('ai_approved', 'review', '2026-09-25T03:00:00Z', 'The guard was seen sleeping.'),
      e('manual', null, '2026-09-25T02:00:00Z', 'guard seen sleep'),
    ] },
    // NEWEST FIRST: a manual edit came AFTER the AI change → no link
    { field: 'how_text', originalText: 'a', entries: [
      e('manual', null, '2026-09-25T04:00:00Z', 'c'),
      e('ai_edited', 'review', '2026-09-25T02:00:00Z', 'b'),
    ] },
    // AI at filing
    { field: 'why_text', originalText: 'x', entries: [e('ai_approved', 'filing', '2026-09-25T01:00:00Z', 'y')] },
  ] })
})

describe('NarrativeHistoryLink', () => {
  it('shows only when the LATEST change (entries[0]) came from AI', async () => {
    renderLinks()
    await waitFor(() => expect(screen.getByTestId('what').textContent).toMatch(/AI-corrected · view original/))
    expect(screen.getByTestId('how').textContent).toBe('')
  })
  it('labels a filing-time AI change "AI at filing"', async () => {
    renderLinks()
    await waitFor(() => expect(screen.getByTestId('why').textContent).toMatch(/AI at filing · view original/))
  })
  it('the popover shows the original text and the entries with Manila times', async () => {
    renderLinks()
    fireEvent.click(await screen.findByRole('button', { name: /AI-corrected · view original/ }))
    expect(await screen.findByText('guard seen sleep')).toBeTruthy()
    expect(screen.getByText(/AI suggestion approved · Ana/)).toBeTruthy()
    expect(screen.getByText(/Sept? 25, 2026, 11:00/)).toBeTruthy() // 03:00Z = 11:00 PHT
  })
  it('never fetches when disabled (the page knows this viewer cannot review)', () => {
    renderLinks(false)
    expect(getGrammarHistory).not.toHaveBeenCalled()
  })
  it('a failed fetch renders nothing and does not throw', async () => {
    getGrammarHistory.mockRejectedValueOnce(new Error('network'))
    renderLinks()
    await waitFor(() => expect(getGrammarHistory).toHaveBeenCalled())
    expect(screen.getByTestId('what').textContent).toBe('')
  })
  it('re-reads on every new narrative rev (a manual save hides the AI link) and ignores an out-of-order reply', async () => {
    const ai = e('ai_approved', 'review', '2026-09-25T03:00:00Z', 'The guard was seen sleeping.')
    const aiLatest = { ok: true, data: [{ field: 'what_text', originalText: 'guard seen sleep', entries: [ai] }] }
    const manualLatest = { ok: true, data: [{ field: 'what_text', originalText: 'guard seen sleep', entries: [e('manual', null, '2026-09-25T05:00:00Z', 'The guard slept.'), ai] }] }
    let resolveSlow: (v: unknown) => void = () => {}
    getGrammarHistory.mockReset()
    getGrammarHistory
      .mockResolvedValueOnce(aiLatest)                                        // rev 3 (mount)
      .mockImplementationOnce(() => new Promise((r) => { resolveSlow = r }))  // rev 4: slow, superseded
      .mockResolvedValueOnce(manualLatest)                                    // rev 5: the manual save
    function Save() {
      const t = useReportText()
      return <button type="button" onClick={() => t?.applyServerUpdate({ what_text: 'x' }, (t?.rev ?? 0) + 1)}>save</button>
    }
    render(
      <ReportTextProvider initialRev={3} initialValues={{ what_text: 'guard seen sleep' }}>
        <NarrativeHistoryProvider kind="ci" reportId="c1" enabled>
          <div data-testid="what"><NarrativeHistoryLink field="what_text" /></div>
          <Save />
        </NarrativeHistoryProvider>
      </ReportTextProvider>,
    )
    await waitFor(() => expect(screen.getByTestId('what').textContent).toMatch(/AI-corrected/))
    fireEvent.click(screen.getByRole('button', { name: 'save' }))   // rev 4
    fireEvent.click(screen.getByRole('button', { name: 'save' }))   // rev 5
    await waitFor(() => expect(getGrammarHistory).toHaveBeenCalledTimes(3))
    await waitFor(() => expect(screen.getByTestId('what').textContent).toBe(''))
    await act(async () => { resolveSlow(aiLatest) })                  // the stale rev-4 reply lands LAST
    expect(screen.getByTestId('what').textContent).toBe('')
  })
  function renderWithSave(enabled = true) {
    function Save() {
      const t = useReportText()
      return <button type="button" onClick={() => t?.applyServerUpdate({ what_text: 'x' }, (t?.rev ?? 0) + 1)}>save</button>
    }
    const tree = (on: boolean) => (
      <ReportTextProvider initialRev={3} initialValues={{ what_text: 'guard seen sleep' }}>
        <NarrativeHistoryProvider kind="ci" reportId="c1" enabled={on}>
          <div data-testid="what"><NarrativeHistoryLink field="what_text" /></div>
          <Save />
        </NarrativeHistoryProvider>
      </ReportTextProvider>
    )
    const r = render(tree(enabled))
    return { ...r, setEnabled: (on: boolean) => r.rerender(tree(on)) }
  }
  const aiOnly = { ok: true, data: [{ field: 'what_text', originalText: 'guard seen sleep', entries: [e('ai_approved', 'review', '2026-09-25T03:00:00Z', 'The guard was seen sleeping.')] }] }
  it("a REJECTED re-read after a manual save shows no AI-corrected link (never the previous rev's)", async () => {
    getGrammarHistory.mockReset()
    getGrammarHistory.mockResolvedValueOnce(aiOnly).mockRejectedValueOnce(new Error('network'))
    renderWithSave()
    await waitFor(() => expect(screen.getByTestId('what').textContent).toMatch(/AI-corrected/))
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    await waitFor(() => expect(getGrammarHistory).toHaveBeenCalledTimes(2))
    await act(async () => { await Promise.resolve() })
    expect(screen.getByTestId('what').textContent).toBe('')
  })
  it('an {error} re-read after a manual save shows no AI-corrected link either', async () => {
    getGrammarHistory.mockReset()
    getGrammarHistory.mockResolvedValueOnce(aiOnly).mockResolvedValueOnce({ error: "Couldn't load the text history." })
    renderWithSave()
    await waitFor(() => expect(screen.getByTestId('what').textContent).toMatch(/AI-corrected/))
    fireEvent.click(screen.getByRole('button', { name: 'save' }))
    await waitFor(() => expect(getGrammarHistory).toHaveBeenCalledTimes(2))
    await act(async () => { await Promise.resolve() })
    expect(screen.getByTestId('what').textContent).toBe('')
  })
  it('enabled → disabled clears a shown link at once', async () => {
    getGrammarHistory.mockReset()
    getGrammarHistory.mockResolvedValueOnce(aiOnly)
    const { setEnabled } = renderWithSave()
    await waitFor(() => expect(screen.getByTestId('what').textContent).toMatch(/AI-corrected/))
    setEnabled(false)
    expect(screen.getByTestId('what').textContent).toBe('')
  })
  it('two re-reads for the SAME rev: the older reply landing last never overwrites the newer one', async () => {
    getGrammarHistory.mockReset()
    let slow: (v: unknown) => void = () => {}
    getGrammarHistory
      .mockResolvedValueOnce(aiOnly)                                          // mount
      .mockImplementationOnce(() => new Promise((r) => { slow = r }))         // re-read #1: slow
      .mockResolvedValueOnce(aiOnly)                                          // re-read #2: fast, shows the link
    function Refresh() {
      const h = useNarrativeHistory()
      return <button type="button" onClick={() => h?.refresh()}>refresh</button>
    }
    render(
      <ReportTextProvider initialRev={3} initialValues={{ what_text: 'guard seen sleep' }}>
        <NarrativeHistoryProvider kind="ci" reportId="c1" enabled>
          <div data-testid="what"><NarrativeHistoryLink field="what_text" /></div>
          <Refresh />
        </NarrativeHistoryProvider>
      </ReportTextProvider>,
    )
    await waitFor(() => expect(screen.getByTestId('what').textContent).toMatch(/AI-corrected/))
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }))
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }))
    await waitFor(() => expect(getGrammarHistory).toHaveBeenCalledTimes(3))
    await act(async () => { slow({ ok: true, data: [] }) })                  // the OLDER reply (same rev) lands last
    expect(screen.getByTestId('what').textContent).toMatch(/AI-corrected/)
  })
  it('enabled → disabled while a read is pending: the reply that lands afterwards renders nothing', async () => {
    getGrammarHistory.mockReset()
    let late: (v: unknown) => void = () => {}
    getGrammarHistory.mockImplementationOnce(() => new Promise((r) => { late = r }))
    const { setEnabled } = renderWithSave()
    await waitFor(() => expect(getGrammarHistory).toHaveBeenCalledTimes(1))
    setEnabled(false)                              // the page decides this viewer cannot review …
    await act(async () => { late(aiOnly) })        // … then the old read answers
    expect(screen.getByTestId('what').textContent).toBe('')
  })
})
