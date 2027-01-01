import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'

const resubmitGuardUIR = vi.hoisted(() => vi.fn())
const fetchFilingCheck = vi.hoisted(() => vi.fn())
const fetchFilingKinds = vi.hoisted(() => vi.fn())
const isOnline = vi.hoisted(() => vi.fn(() => true))
const clearDraft = vi.hoisted(() => vi.fn())   // stable identity, like the real useCallback
const flushDraft = vi.hoisted(() => vi.fn())    // records whether the controls were still enabled when it ran
vi.mock('../../actions', () => ({ resubmitGuardUIR }))
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({ fetchFilingCheck, fetchFilingKinds, cachedFilingKindOff: () => false }))   // no cached Off: every attempt reads the (mocked) kinds
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline }))
vi.mock('@/components/reports/IncidentClassificationSelect', () => ({ default: () => <select name="incident_type" aria-label="classification" defaultValue=""><option value="">-</option></select> }))
vi.mock('@/lib/forms/use-native-draft', () => ({ useNativeDraft: () => ({ restoredAt: null, discard: () => {}, clear: clearDraft, flush: flushDraft }) }))
vi.mock('@/lib/forms/draft-storage', () => ({ draftKey: (...a: string[]) => a.join(':'), readDraft: () => null, writeDraft: () => true, removeDraft: () => {} }))

import GuardUirReviseForm from '../GuardUirReviseForm'

const K1 = '11111111-1111-4111-8111-111111111111'
const UIR_ID = '22222222-2222-4222-8222-222222222222'
const UIR = {
  id: UIR_ID, narrative_rev: 3, incident_date: '2026-10-01T02:00:00Z',
  risk_category: 'green', incident_type: 'Tardiness', agency_notified: false, guard_controllable: false,
  who_text: 'ako', what_text: 'guard seen sleep', when_text: '10pm', where_text: 'lobby', why_text: null, how_text: 'nag roving', actions_taken: null,
} as never
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() })
const submit = () => fireEvent.submit(document.querySelector('form')!)
const edit = (name: string, value: string) => fireEvent.change(document.querySelector(`textarea[name="${name}"]`)!, { target: { value } })
const textarea = (name: string) => document.querySelector(`textarea[name="${name}"]`) as HTMLTextAreaElement
const READY_ONE = { status: 'ready', items: [{ checkId: K1, field: 'what_text', original: 'guard seen sleeping on post', suggested: 'The guard was seen sleeping.', categories: ['grammar'], drift: [] }] }

beforeEach(() => {
  vi.clearAllMocks()
  isOnline.mockReturnValue(true)
  flushDraft.mockReset()
  fetchFilingKinds.mockResolvedValue(new Set(['uir']))
  // a fresh object per call, like a real action result (useActionState keys on identity)
  resubmitGuardUIR.mockImplementation(async () => ({ success: true, narrativeRev: 4, narrative: { what_text: 'The guard was seen sleeping.' } }))
})

describe('GuardUirReviseForm — a rate-limited resubmit', () => {
  // MUTATION: render `state.error` only -> red (the guard would read the raw code 'rate_limit_exceeded', #2201).
  it('shows the readable rate-limit message, not the raw rate_limit_exceeded code', async () => {
    resubmitGuardUIR.mockImplementation(async () => ({ error: 'rate_limit_exceeded', message: 'You have filed too many reports. Try again in 20 minutes.', retryAfter: 1200 }))
    render(<GuardUirReviseForm uir={UIR} userId="u1" />)
    submit(); await flush()
    expect(await screen.findByText('You have filed too many reports. Try again in 20 minutes.')).toBeInTheDocument()
    expect(screen.queryByText('rate_limit_exceeded')).toBeNull()
  })
})

describe('GuardUirReviseForm — filing step', () => {
  // MUTATION: make the segments ignore the baseline (`formDataSegments(fd, UIR_FILING_FIELDS)`) -> red (every non-empty field would be checked).
  it('checks ONLY the changed text, against the report', async () => {
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
    render(<GuardUirReviseForm uir={UIR} userId="u1" />)
    edit('what_text', 'guard seen sleeping on post')
    submit(); await flush()
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(1))   // nothing to review ⇒ saved straight away
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)
    const sent = fetchFilingCheck.mock.calls[0][0]
    expect(sent).toMatchObject({ kind: 'uir', surface: 'uir-resubmit', context: { reportId: UIR_ID } })
    expect(sent.segments).toEqual([{ field: 'what_text', text: 'guard seen sleeping on post' }])
    expect((resubmitGuardUIR.mock.calls[0][2] as FormData).has('__grammar_token')).toBe(false)
  })
  // MUTATION: same baseline mutation -> red (unchanged text would be sent).
  it('nothing changed ⇒ no check at all and the normal resubmit', async () => {
    render(<GuardUirReviseForm uir={UIR} userId="u1" />)
    submit(); await flush()
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(1))
    expect(fetchFilingCheck).not.toHaveBeenCalled()
  })
  // MUTATION: skip `writeGrammarToFormData` in fileWithReview -> red.
  it('Use ⇒ the action gets the suggestion and the decisions; on success the textarea shows the saved text', async () => {
    fetchFilingCheck.mockResolvedValue(READY_ONE)
    render(<GuardUirReviseForm uir={UIR} userId="u1" />)
    edit('what_text', 'guard seen sleeping on post')
    submit()
    fireEvent.click(await screen.findByRole('button', { name: /use suggestion/i }))
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(1))
    const fd = resubmitGuardUIR.mock.calls[0][2] as FormData
    expect(fd.get('what_text')).toBe('The guard was seen sleeping.')
    expect(JSON.parse(String(fd.get('__grammar_decisions')))).toEqual([{ checkId: K1, finalText: 'The guard was seen sleeping.' }])
    await waitFor(() => expect(textarea('what_text').value).toBe('The guard was seen sleeping.'))
  })
  // MUTATION: use the loaded `uir` row instead of `narrative.snapshot.values` as the baseline -> red.
  it('stays mounted after success: a second submit sends the APPLIED text as its baseline, never the stale original (Review Focus 5)', async () => {
    fetchFilingCheck.mockResolvedValue(READY_ONE)
    render(<GuardUirReviseForm uir={UIR} userId="u1" />)
    edit('what_text', 'guard seen sleeping on post')
    submit()
    fireEvent.click(await screen.findByRole('button', { name: /use suggestion/i }))
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    await waitFor(() => expect(textarea('what_text').value).toBe('The guard was seen sleeping.'))
    // second save of the same (applied) text: it is the new baseline, so nothing is checked and nothing is overwritten
    fetchFilingCheck.mockClear()
    await waitFor(() => expect((screen.getByRole('button', { name: /resubmit for sa review/i }) as HTMLButtonElement).disabled).toBe(false))
    submit()
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(2))
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    const fd2 = resubmitGuardUIR.mock.calls[1][2] as FormData
    expect(fd2.get('what_text')).toBe('The guard was seen sleeping.')
    expect(fd2.get('__base_what_text')).toBe('The guard was seen sleeping.')
    expect(fd2.has('__grammar_token')).toBe(false)
  })
  // MUTATION: in narrative-form.tsx's success effect re-sync only the fields that moved the snapshot (drop the `setEl` loop) -> red.
  it('Focus 5: the writer edits a field, then picks a suggestion equal to the LOADED text -> the textarea shows the saved text, and the next submit does not overwrite it', async () => {
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [{ checkId: K1, field: 'what_text', original: 'guard seen sleeping on post', suggested: 'guard seen sleep', categories: ['grammar'], drift: [] }] })
    // saved text == the loaded text: nothing changed, so the rev does not move and the snapshot is untouched
    resubmitGuardUIR.mockImplementationOnce(async () => ({ success: true, narrativeRev: 3, narrative: { what_text: 'guard seen sleep' } }))
    render(<GuardUirReviseForm uir={UIR} userId="u1" />)
    edit('what_text', 'guard seen sleeping on post')
    submit()
    fireEvent.click(await screen.findByRole('button', { name: /use suggestion/i }))
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(1))
    expect((resubmitGuardUIR.mock.calls[0][2] as FormData).get('what_text')).toBe('guard seen sleep')
    await waitFor(() => expect(textarea('what_text').value).toBe('guard seen sleep'))
    fetchFilingCheck.mockClear()
    await waitFor(() => expect((screen.getByRole('button', { name: /resubmit for sa review/i }) as HTMLButtonElement).disabled).toBe(false))
    submit()
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(2))
    expect(fetchFilingCheck).not.toHaveBeenCalled()                       // nothing differs from the loaded text any more
    expect((resubmitGuardUIR.mock.calls[1][2] as FormData).get('what_text')).toBe('guard seen sleep')   // the AI-chosen wording, never the stale typed text
  })
  // MUTATION: drop `resetFiling()` from the success effect, or depend on `state.success` instead of `state` -> red.
  it('a NEW token is minted for the next filing after every success (reset)', async () => {
    const tokens: string[] = []
    fetchFilingCheck.mockImplementation(async (input: { filingToken: string; segments: { text: string }[] }) => {
      tokens.push(input.filingToken)
      const original = input.segments[0].text
      return { status: 'ready', items: [{ checkId: K1, field: 'what_text', original, suggested: original + '.', categories: ['grammar'], drift: [] }] }
    })
    render(<GuardUirReviseForm uir={UIR} userId="u1" />)
    edit('what_text', 'guard seen sleeping on post')
    submit()
    fireEvent.click(await screen.findByRole('button', { name: /^keep mine$/i }))
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(1))
    await waitFor(() => expect((screen.getByRole('button', { name: /resubmit for sa review/i }) as HTMLButtonElement).disabled).toBe(false))
    edit('what_text', 'guard seen sleeping on post again')
    submit()
    await waitFor(() => expect(tokens).toHaveLength(2))
    expect(tokens[1]).not.toBe(tokens[0])
    // and again after a SECOND success (state.success stays true — the reset must key on the result, not the flag)
    fireEvent.click(await screen.findByRole('button', { name: /^keep mine$/i }))
    fireEvent.click(screen.getByRole('button', { name: /^continue$/i }))
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(2))
    await waitFor(() => expect((screen.getByRole('button', { name: /resubmit for sa review/i }) as HTMLButtonElement).disabled).toBe(false))
    edit('what_text', 'guard seen sleeping on post, third version')
    submit()
    await waitFor(() => expect(tokens).toHaveLength(3))
    expect(tokens[2]).not.toBe(tokens[1])
  })
  // MUTATION: `disabled={pending}` instead of `disabled={busy}` -> red.
  it('the submit button is disabled and says Checking… while the check runs; a second submit starts nothing', async () => {
    let release!: (v: unknown) => void
    fetchFilingCheck.mockReturnValue(new Promise((r) => { release = r }))
    render(<GuardUirReviseForm uir={UIR} userId="u1" />)
    edit('what_text', 'guard seen sleeping on post')
    submit()
    const button = await screen.findByRole('button', { name: /checking/i, hidden: true }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    submit(); await flush()
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)
    release({ status: 'ready', items: [] })
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(1))
  })
  // MUTATION: drop the `filing.active && 'hidden'` class -> red.
  it("the form stays mounted (hidden) during the step: Back returns the writer's own text", async () => {
    fetchFilingCheck.mockResolvedValue(READY_ONE)
    render(<GuardUirReviseForm uir={UIR} userId="u1" />)
    edit('what_text', 'guard seen sleeping on post')
    submit()
    await screen.findByRole('button', { name: /back to my report/i })
    expect(document.querySelector('form')!.className).toContain('hidden')
    fireEvent.click(screen.getByRole('button', { name: /back to my report/i }))
    await waitFor(() => expect(document.querySelector('form')!.className).not.toContain('hidden'))
    expect(resubmitGuardUIR).not.toHaveBeenCalled()
    expect(textarea('what_text').value).toBe('guard seen sleeping on post')
  })
  // MUTATION: drop the `<fieldset disabled={busy}>` around the fields -> the date / classification / when / checkboxes stay editable, red; pass `pending || filing.active` (not `busy`) to the narrative form -> the textarea is editable during the kinds read, red; show 'Checking…' for filingBusy -> red.
  it('while the kinds read is pending the form is still visible but LOCKED (nothing typed can be lost), and the button label is neutral', async () => {
    let resolveKinds!: (v: Set<string>) => void
    fetchFilingKinds.mockReturnValue(new Promise<Set<string>>((r) => { resolveKinds = r }))
    render(<GuardUirReviseForm uir={UIR} userId='u1' />)
    edit('what_text', 'guard seen sleeping on post')
    submit(); await flush()
    expect(document.querySelector('form')!.className).not.toContain('hidden')      // the checking step is not up yet
    expect(textarea('what_text').readOnly).toBe(true)
    // EVERY field is locked, not only the narrative textareas (the form unmounts on success: anything typed now would be lost)
    expect(document.querySelector('#incident_date_day')).toBeDisabled()
    expect(document.querySelector('input[type="time"]')).toBeDisabled()
    expect(screen.getByLabelText('classification')).toBeDisabled()
    expect(textarea('when_text')).toBeDisabled()
    expect(document.querySelector('input[name="agency_notified"]')).toBeDisabled()
    expect(document.querySelector('input[name="guard_controllable"]')).toBeDisabled()
    const button = screen.getByRole('button', { name: /resubmitting/i }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(screen.queryByRole('button', { name: /checking/i, hidden: true })).toBeNull()   // never AI wording for an Off user
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
    await act(async () => { resolveKinds(new Set(['uir'])) })
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(textarea('what_text').readOnly).toBe(false))
  })
  // MUTATION: add `noValidate` to the form -> the empty required field reaches the check, red.
  it('native validation still runs at click time (the fieldset is only locked once busy), and after a FAILED save the fields unlock and the retry payload is complete', async () => {
    render(<GuardUirReviseForm uir={UIR} userId="u1" />)
    edit('who_text', '')
    fireEvent.click(screen.getByRole('button', { name: /resubmit for sa review/i }))
    await flush()
    expect(resubmitGuardUIR).not.toHaveBeenCalled()
    expect(fetchFilingCheck).not.toHaveBeenCalled()                           // the invalid click started no attempt
    edit('who_text', 'ako po'); edit('why_text', 'antok')
    resubmitGuardUIR.mockImplementationOnce(async () => ({ error: 'Could not save.' }))
    fireEvent.click(screen.getByRole('button', { name: /resubmit for sa review/i }))
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(document.querySelector('#incident_date_day')).not.toBeDisabled())
    expect(screen.getByText('Could not save.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /resubmit for sa review/i }))
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(2))
    const fd = resubmitGuardUIR.mock.calls[1][2] as FormData
    for (const k of ['incident_date', 'when_text', 'who_text', 'incident_type', '__narrative_rev']) expect(fd.has(k), k).toBe(true)
    expect(fd.get('who_text')).toBe('ako po')
  })
  // MUTATION: make begin() ignore `isOnline()` -> red (a check request is made).
  it('offline ⇒ resubmits without a check', async () => {
    isOnline.mockReturnValue(false)
    render(<GuardUirReviseForm uir={UIR} userId="u1" />)
    edit('what_text', 'guard seen sleeping on post')
    submit(); await flush()
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(1))
    expect(fetchFilingCheck).not.toHaveBeenCalled()
  })
  // MUTATION: drop the `flushDraft()` call from the form's onSubmit -> red (never called).
  it('flushes the pending draft edit BEFORE the submit locks the fieldset (FormData omits disabled controls)', async () => {
    const enabledWhenFlushed: boolean[] = []
    flushDraft.mockImplementation(() => { enabledWhenFlushed.push(!textarea('when_text').disabled) })
    let resolveKinds!: (v: Set<string>) => void
    fetchFilingKinds.mockReturnValue(new Promise<Set<string>>((r) => { resolveKinds = r }))
    render(<GuardUirReviseForm uir={UIR} userId="u1" />)
    edit('what_text', 'guard seen sleeping on post')                           // a changed narrative field ⇒ the kinds read runs
    edit('when_text', 'edited within the debounce window')
    submit(); await flush()
    expect(flushDraft).toHaveBeenCalledTimes(1)
    expect(flushDraft).toHaveBeenCalledWith(true)                              // #776: at Submit, another tab's draft is left alone
    expect(enabledWhenFlushed).toEqual([true])
    expect(textarea('when_text')).toBeDisabled()                               // and the lock did follow
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
    await act(async () => { resolveKinds(new Set(['uir'])) })
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(1))
  })
})

describe('GuardUirReviseForm — the wrong-day question compares with the first filing, not now (#395)', () => {
  // The report's incident is 2026-10-01 10:00 Manila. The revision happens days later.
  const view = (filedAt: string | null, createdAt = filedAt) => render(<GuardUirReviseForm uir={{ ...(UIR as object), filed_at: filedAt, created_at: createdAt } as never} userId="u1" />)
  const sent = () => (resubmitGuardUIR.mock.calls[0][2] as FormData).get('incident_date')
  const question = () => screen.queryByRole('group', { name: 'Is the date right?' })
  let now: ReturnType<typeof vi.spyOn> | undefined
  afterEach(() => { now?.mockRestore(); now = undefined })

  it('a report first filed 24 h after its typed time is questioned, and the change is what gets saved', async () => {
    // failure caught: a wrong day surviving the revision because nothing (or only "now") was compared, or because
    // the upload time was compared: this report was filed offline and reached the database days later
    now = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 5, 2))
    view('2026-10-02T02:05:00Z', '2026-10-05T01:00:00Z')
    submit(); await flush()
    expect(question()).not.toBeNull()
    expect(screen.getByText(/about 24 hours before you filed this report/)).toBeInTheDocument()
    expect(document.querySelector('form')!.className).toContain('hidden')
    expect(resubmitGuardUIR).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /^Change to Oct 2, 2026/ }))
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(1))
    expect(sent()).toBe('2026-10-02T10:00')
    expect((document.querySelector('#incident_date_day') as HTMLInputElement).value).toBe('2026-10-02')
  })

  it('a report with no filing time is compared with when its row was created', async () => {
    // failure caught: an older report (filed_at null) never being asked about its wrong day
    now = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 5, 2))
    view(null, '2026-10-02T02:05:00Z')
    submit(); await flush()
    expect(question()).not.toBeNull()
    expect(screen.getByText(/about 24 hours before you filed this report/)).toBeInTheDocument()
    expect(resubmitGuardUIR).not.toHaveBeenCalled()
  })

  it('a report filed on time is not questioned when it is revised a day later', async () => {
    // failure caught: comparing with "now", which would push a correct date forward a day on every next-day revision
    now = vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 2, 2))
    view('2026-10-01T02:30:00Z')
    submit(); await flush()
    expect(question()).toBeNull()
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(1))
    expect(sent()).toBe('2026-10-01T10:00')
  })

  it('a cleared time field is not questioned', async () => {
    // failure caught: asking about a 00:00 the guard never typed (and offering to save it on the next day)
    view('2026-10-02T00:00:00+08:00')
    fireEvent.change(document.querySelector('input[type="time"]')!, { target: { value: '' } })
    submit(); await flush()
    expect(question()).toBeNull()
    await waitFor(() => expect(resubmitGuardUIR).toHaveBeenCalledTimes(1))
  })
})
