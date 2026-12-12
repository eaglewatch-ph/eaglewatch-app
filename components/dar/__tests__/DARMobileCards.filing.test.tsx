// components/dar/__tests__/DARMobileCards.filing.test.tsx
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import type { RosterRow } from '@/lib/dar/build-roster'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)

const saveDarEntry = vi.hoisted(() => vi.fn())
const submitDarForDate = vi.hoisted(() => vi.fn())
const saveHandoverNote = vi.hoisted(() => vi.fn())
const fetchFilingCheck = vi.hoisted(() => vi.fn())
const fetchFilingKinds = vi.hoisted(() => vi.fn())
const isOnline = vi.hoisted(() => vi.fn(() => true))
const actionLog = vi.hoisted(() => [] as string[])        // every Server Action dispatch, in order (+ 'check-reply' markers)
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }))   // stable: DARMobileCards keeps it in a callback's deps
vi.mock('next/navigation', () => ({ useRouter: () => router }))
const addBreadcrumbLazy = vi.hoisted(() => vi.fn())
vi.mock('@/lib/monitoring/sentry-lazy', async (orig) => ({ ...(await orig<typeof import('@/lib/monitoring/sentry-lazy')>()), addBreadcrumbLazy }))
vi.mock('@/lib/dar/save-entry', () => ({ saveDarEntry }))
vi.mock('@/lib/dar/submit-actions', () => ({ submitDarForDate }))
vi.mock('@/lib/dar/save-handover', () => ({ saveHandoverNote }))
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({ fetchFilingCheck, fetchFilingKinds, cachedFilingKindOff: () => false }))   // no cached Off: every attempt reads the (mocked) kinds
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))

import { DARMobileCards } from '@/components/dar/DARMobileCards'
import { SupervisorHandoverPanel } from '@/components/dar/SupervisorHandoverPanel'
import { SupervisorDarScope } from '@/components/dar/supervisor-dar-scope'

const P1 = '11111111-1111-4111-8111-111111111111'
const K1 = '55555555-5555-4555-8555-555555555555'
const K2 = '66666666-6666-4666-8666-666666666666'
const GUARDS = [{ id: 'g-1', full_name: 'Cesar Jaime', guard_code: 'EW-001' }]
const row = (over: Partial<RosterRow> = {}): RosterRow => ({
  post_id: P1, post_code: 'P1', post_name: 'Main Lobby', shift: 'DS', command_role: null, guard_id: null, status_code: 'absent',
  time_in: null, time_out: null, draft_or_submitted: 'draft', unmanned_reason: 'walang pumasok na guard', photo_urls: [],
  post_type: 'permanent', is_historical: false, mismatchKind: null, area_id: null, area_name: null, area_sort: null, area_color: null,
  is_area_lead: false, lead_kind: null, area_lead_post_id: null, sched_time_in: null, sched_time_out: null, time_prefilled: false, ...over,
})
function renderAll(over: { roster?: RosterRow[]; initialSubmittedAt?: string | null; handover?: { shift: 'DS' | 'NS'; notes: string }[]; held?: { guardId: string; guardName: string; closedSiteName: string; state: 'held' | 'no_time_record' }[] } = {}) {
  return render(
    <SupervisorDarScope>
      <DARMobileCards detachmentId="det-1" workDate="2026-10-01" roster={over.roster ?? [row()]} guards={GUARDS} detachmentGuards={GUARDS}
        leadEmployeeId={null} deadlineMinutes={null} dutyWindows={null} initialSubmittedAt={over.initialSubmittedAt ?? null}
        periodClosed={false} initialNotes={{}} nowMs={Date.parse('2026-10-01T04:00:00Z')} heldGuards={over.held} />
      <SupervisorHandoverPanel detachmentId="det-1" workDate="2026-10-01" initial={over.handover ?? []} />
    </SupervisorDarScope>,
  )
}
const flush = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve() })
// P3: the button reads "Submit DAR" first, "Submitted ✓ … — submit again" once the DAR is filed.
const submitButton = () => screen.getByRole('button', { name: /submit dar|submit again/i })
const submit = () => fireEvent.click(submitButton())
const dayNote = () => screen.getByLabelText(/day shift handover notes/i) as HTMLTextAreaElement
const openCard = () => fireEvent.click(screen.getByRole('button', { name: /main lobby/i }))
const reasonBox = () => screen.getByText('Unmanned reason').parentElement!.querySelector('textarea') as HTMLTextAreaElement   // the value changes as the test types, so find it by its label
const never = (_i: unknown, s: AbortSignal) => new Promise((_r, rej) => s.addEventListener('abort', () => rej(new Error('aborted'))))
const READY = { status: 'ready', items: [
  { checkId: K1, field: 'unmanned_reason', rowKey: `${P1}:DS`, original: 'walang pumasok na guard', suggested: 'No guard reported for duty.', categories: ['taglish_translation'], drift: [] },
  { checkId: K2, field: 'handover_notes', rowKey: 'DS', original: 'maayos ang shift', suggested: 'The shift went well.', categories: ['taglish_translation'], drift: [] },
] }
const useAll = async () => {
  fireEvent.click(screen.getByRole('button', { name: /use all remaining/i }))
  fireEvent.click(screen.getByRole('button', { name: /^continue$/i })); await flush()
}
const SUBMIT_OK = async (input: { handoverWrites?: { shift: string }[] }) => {
  actionLog.push('submitDarForDate')
  const handoverResults = input.handoverWrites?.length ? Object.fromEntries(input.handoverWrites.map((w) => [w.shift, 'applied'])) : undefined
  return { ok: true, rows: [{ id: 'r1', post_id: P1, shift: 'DS', updated_at: 't1' }], submittedAt: '2026-10-01T03:00:00Z', isLate: false, ...(handoverResults ? { handoverResults } : {}) }
}

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  ping = stubPing()
  vi.useFakeTimers()
  vi.clearAllMocks(); actionLog.length = 0
  isOnline.mockReturnValue(true)
  fetchFilingKinds.mockResolvedValue(new Set(['dar']))
  fetchFilingCheck.mockImplementation(async () => { actionLog.push('check-reply'); return { status: 'ready', items: [] } })
  saveDarEntry.mockImplementation(async () => { actionLog.push('saveDarEntry'); return { ok: true, updatedAt: '2026-10-01T02:00:00+00:00', isLate: false } })
  saveHandoverNote.mockImplementation(async () => { actionLog.push('saveHandoverNote'); return { ok: true } })
  submitDarForDate.mockImplementation(SUBMIT_OK)
})
afterEach(() => { vi.useRealTimers(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('R1: nothing optional is a Server Action between begin and the submit', () => {
  // MUTATION: dispatch any Server Action (e.g. saveDarEntry) between begin and the submit -> red; also red if the handover note is sent as its own action instead of inside the submit.
  it('the submit is the FIRST Server Action after the check reply; the accepted handover note rides INSIDE it and no handover action is ever dispatched', async () => {
    fetchFilingCheck.mockImplementation(async () => { actionLog.push('check-reply'); return READY })
    renderAll({ handover: [{ shift: 'DS', notes: 'maayos ang shift' }] })
    submit(); await flush(); await useAll()
    expect(actionLog.slice(actionLog.indexOf('check-reply'))).toEqual(['check-reply', 'submitDarForDate'])
    expect(saveHandoverNote).not.toHaveBeenCalled()
    const [input, grammar] = submitDarForDate.mock.calls[0]
    expect(input.handoverWrites).toEqual([{ shift: 'DS', notes: 'The shift went well.', expectedNotes: 'maayos ang shift' }])
    expect(input.rows[0].unmanned_reason).toBe('No guard reported for duty.')
    expect(grammar.decisions).toEqual(expect.arrayContaining([
      { checkId: K1, finalText: 'No guard reported for duty.' }, { checkId: K2, finalText: 'The shift went well.' },
    ]))
  })
  // MUTATION: drop the suspend() call at the freeze -> a saveHandoverNote appears during the wait, red; resume() re-arming a 4 s debounce instead of saving now -> red.
  it('R1+: a handover debounce ARMED when the writer submits is suspended — it cannot get ahead of the submit — and the unsaved text is saved RIGHT AFTER the submit (not after a fresh 4 s wait)', async () => {
    let release!: (v: unknown) => void
    fetchFilingCheck.mockImplementation(() => new Promise((r) => { release = r }))       // a slow check
    renderAll()
    fireEvent.change(dayNote(), { target: { value: 'typed note, debounce armed' } })      // armed, not yet dispatched
    submit(); await flush()
    await act(async () => { vi.advanceTimersByTime(10_000) })                              // far past the 4 s debounce, mid-wait
    expect(saveHandoverNote).not.toHaveBeenCalled()
    expect(actionLog).toEqual([])
    release({ status: 'ready', items: [] }); await flush()
    expect(actionLog[0]).toBe('submitDarForDate')                                          // the submit is the first action after begin
    await flush()                                                                          // release() → resume(): saved at once, no new 4 s debounce
    expect(saveHandoverNote).toHaveBeenCalledWith(expect.objectContaining({ shift: 'DS', notes: 'typed note, debounce armed' }))
    expect(actionLog).toEqual(['submitDarForDate', 'saveHandoverNote'])                    // …after the submit, never before it
  })
  // MUTATION: drop resume() from release() (or the cancelled path) -> the typed note is never saved, red.
  it('R1+: Back also resumes the suspended debounce — the typed note is not dropped', async () => {
    fetchFilingCheck.mockImplementation(async () => READY)
    renderAll({ handover: [{ shift: 'DS', notes: 'maayos ang shift' }] })
    fireEvent.change(dayNote(), { target: { value: 'typed note, debounce armed' } })
    submit(); await flush()
    fireEvent.click(screen.getByRole('button', { name: /back to my report/i })); await flush()
    expect(saveHandoverNote).toHaveBeenCalledWith(expect.objectContaining({ notes: 'typed note, debounce armed' }))   // at once, not after 4 s
  })
  // MUTATION: skip applyNotes for an applied result (or only handle handoverResults on success) -> the panel keeps the old wording and the blur saves it, red.
  it('a failed submit that already APPLIED the handover write still re-seeds the panel: a later blur cannot overwrite the stored wording with the old text', async () => {
    fetchFilingCheck.mockImplementation(async () => READY)
    submitDarForDate.mockImplementationOnce(async () => { actionLog.push('submitDarForDate'); return { error: 'transport', handoverResults: { DS: 'applied' } } })
    renderAll({ handover: [{ shift: 'DS', notes: 'maayos ang shift' }] })
    submit(); await flush(); await useAll()
    expect(dayNote().value).toBe('The shift went well.')
    fireEvent.blur(dayNote()); await flush()
    expect(saveHandoverNote).toHaveBeenCalledWith(expect.objectContaining({ notes: 'The shift went well.' }))
    expect(saveHandoverNote).not.toHaveBeenCalledWith(expect.objectContaining({ notes: 'maayos ang shift' }))
  })
  // MUTATION: drop the `result === undefined && !res.ok` skip in DARMobileCards -> the refused submit adds a second "could not be updated" message and un-persists the note, red.
  it('a REFUSED submit with no handoverResults means the handover write was never attempted: the writer keeps their wording and gets no second error', async () => {
    fetchFilingCheck.mockImplementation(async () => READY)
    submitDarForDate.mockImplementationOnce(async () => { actionLog.push('submitDarForDate'); return { error: 'Sefose is already on the signed DAR for Ayala North Exchange. The office has been told.' } })
    renderAll({ handover: [{ shift: 'DS', notes: 'maayos ang shift' }] })
    submit(); await flush(); await useAll()
    expect(screen.getByText(/The office has been told/)).toBeTruthy()
    expect(screen.queryByText(/could not be updated/i)).toBeNull()
    expect(dayNote().value).toBe('maayos ang shift')
  })
  // MUTATION: dispatch an action before begin (or drop the 15 s abort) -> the first action is not the submit, red; pass a grammar argument on the plain path -> the one-argument assertion is red.
  it('a STALLED grammar route ends at the one 15 s deadline and the submit dispatches as the first (and only) Server Action', async () => {
    fetchFilingCheck.mockImplementation(never)
    renderAll({ handover: [{ shift: 'DS', notes: 'maayos ang shift' }] })
    submit(); await flush()
    expect(actionLog).toEqual([])                                       // nothing dispatched while preparing over fetch
    await act(async () => { vi.advanceTimersByTime(15_000) }); await flush()
    expect(actionLog).toEqual(['submitDarForDate'])
    expect(submitDarForDate.mock.calls[0]).toHaveLength(1)              // the original single argument
  })
  // MUTATION: dispatch any action before begin -> red; the kinds read outside the shared deadline -> never settles, red.
  it('a STALLED kinds read ends at the same single deadline', async () => {
    fetchFilingKinds.mockReturnValue(new Promise(() => {}))
    renderAll()
    submit(); await flush()
    await act(async () => { vi.advanceTimersByTime(15_000) }); await flush()
    expect(actionLog).toEqual(['submitDarForDate'])
  })
  // MUTATION: call resume(); flush() on the panel before begin -> a handover action precedes the submit, red; pass a grammar argument on the plain path -> red.
  it('Off: the submit dispatches immediately, nothing optional runs ahead of it (the typed note is saved only AFTER it)', async () => {
    fetchFilingKinds.mockResolvedValue(new Set())
    saveHandoverNote.mockImplementation(() => { actionLog.push('saveHandoverNote'); return new Promise(() => {}) })   // would hang forever if anything touched the panel before the submit
    renderAll()
    fireEvent.change(dayNote(), { target: { value: 'typed note, autosave still pending' } })
    submit(); await flush()
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    expect(actionLog).toEqual(['submitDarForDate', 'saveHandoverNote'])   // submit first; the panel's own save only after release()
    expect(submitDarForDate.mock.calls[0]).toHaveLength(1)
  })
  // MUTATION: call resume(); flush() on the panel before begin -> a handover action precedes the submit, red.
  it('offline: same', async () => {
    isOnline.mockReturnValue(false)
    renderAll()
    fireEvent.change(dayNote(), { target: { value: 'typed note, autosave still pending' } })
    submit(); await flush()
    expect(actionLog).toEqual(['submitDarForDate', 'saveHandoverNote'])
  })
  // MUTATION: treat an unsettled shift as settled (read the screen text) -> the segment is sent, red; flush the panel before begin -> red.
  it('an UNSETTLED handover note is not checked (and never flushed): the writer is told, the submit proceeds', async () => {
    renderAll()
    fireEvent.change(dayNote(), { target: { value: 'typed note not saved yet' } })   // debounce armed ⇒ unsettled
    submit(); await flush()
    const fields = fetchFilingCheck.mock.calls[0]?.[0].segments.map((s: { field: string }) => s.field) ?? []
    expect(fields).not.toContain('handover_notes')
    expect(screen.getByText(/handover note.*not checked/i)).toBeTruthy()
    expect(actionLog.filter((a) => a !== 'check-reply')[0]).toBe('submitDarForDate')   // nothing flushed ahead of the submit (the panel saves its own text after it)
    expect(submitDarForDate).toHaveBeenCalledTimes(1)
  })
  // MUTATION: treat every shift as unsettled -> no handover segment is sent, red.
  it('a SETTLED note (autosave finished) IS checked from the persisted text', async () => {
    fetchFilingCheck.mockImplementation(async () => { actionLog.push('check-reply'); return READY })
    renderAll({ handover: [{ shift: 'DS', notes: 'old note' }] })
    fireEvent.change(dayNote(), { target: { value: 'maayos ang shift' } })
    await act(async () => { vi.advanceTimersByTime(4_100) }); await flush()      // the panel's own autosave lands
    submit(); await flush()
    expect(fetchFilingCheck.mock.calls[0][0].segments).toEqual(expect.arrayContaining([{ field: 'handover_notes', rowKey: 'DS', text: 'maayos ang shift' }]))
  })
})

describe('freeze: nothing can change under the snapshot (F1, R3)', () => {
  // MUTATION: <fieldset disabled={false}> (toBeDisabled honours the ancestor fieldset) -> red; drop the frozenRef guard in patch() -> the value moves, red.
  it('an edit attempted while the check is still pending is ignored, never marked saved, and arms no autosave', async () => {
    let release!: (v: unknown) => void
    fetchFilingCheck.mockImplementation(() => new Promise((r) => { release = r }))
    renderAll()
    openCard()
    submit(); await flush()                                            // now waiting on the (deferred) check route
    expect(reasonBox()).toBeDisabled()                                 // the card list is a disabled fieldset
    fireEvent.change(reasonBox(), { target: { value: 'edited while waiting' } })
    expect(reasonBox().value).toBe('walang pumasok na guard')          // the controlled value did not move
    release({ status: 'ready', items: [] }); await flush()
    expect(submitDarForDate).toHaveBeenCalledTimes(1)
    expect(submitDarForDate.mock.calls[0][0].rows[0].unmanned_reason).toBe('walang pumasok na guard')   // the snapshot
    await act(async () => { vi.advanceTimersByTime(10_000) })
    expect(saveDarEntry).not.toHaveBeenCalled()                        // no autosave was ever armed for the ignored edit
    expect(reasonBox()).not.toBeDisabled()                             // unfrozen afterwards
  })
  // MUTATION: drop ALL of: the re-arm's freeze/generation condition, scheduleSave's frozen guard and fireSave's frozen guard -> a second saveDarEntry, red (each alone is covered by defence in depth; the next describe pins the generation check on its own).
  it('R3: an autosave still in flight when the writer submits can neither re-arm a timer nor report a false conflict afterwards', async () => {
    let finishAutosave!: (v: unknown) => void
    saveDarEntry.mockImplementationOnce(() => { actionLog.push('saveDarEntry'); return new Promise((r) => { finishAutosave = r }) })   // autosave #1, deferred
    let finishSubmit!: (v: unknown) => void
    submitDarForDate.mockImplementationOnce(() => { actionLog.push('submitDarForDate'); return new Promise((r) => { finishSubmit = r }) })   // a SLOW submit
    fetchFilingCheck.mockImplementation(async () => { actionLog.push('check-reply'); return READY })
    renderAll({ handover: [{ shift: 'DS', notes: 'maayos ang shift' }] })
    openCard()
    fireEvent.change(reasonBox(), { target: { value: 'edit one' } })
    await act(async () => { vi.advanceTimersByTime(3_100) })           // autosave #1 starts (deferred)
    fireEvent.change(reasonBox(), { target: { value: 'edit two' } })   // a newer edit: dirty, debounce armed
    submit(); await flush()                                            // freeze → check → review step
    await act(async () => { finishAutosave({ ok: true, updatedAt: 't0', isLate: false }) }); await flush()   // completes DURING the review
    await useAll()                                                     // review done → the slow submit is now pending
    await act(async () => { vi.advanceTimersByTime(10_000) })          // any stray re-armed timer would fire here
    expect(actionLog.filter((a) => a === 'saveDarEntry')).toHaveLength(1)   // no follow-up save queued behind the submit
    await act(async () => { finishSubmit({ ok: true, rows: [{ id: 'r1', post_id: P1, shift: 'DS', updated_at: 't1' }], submittedAt: '2026-10-01T03:00:00Z', isLate: false }) }); await flush()
    expect(screen.queryByText(/your edit was not saved/i)).toBeNull()  // no false conflict
    await act(async () => { vi.advanceTimersByTime(10_000) })
    expect(actionLog.filter((a) => a === 'saveDarEntry')).toHaveLength(1)
  })
  // MUTATION: set dirty: true in the success handler -> the amend banner / Unsaved label shows, red.
  it('after a submit the card is clean (no "Unsaved" / amend banner) and a later edit is saved once with its own text', async () => {
    renderAll()
    submit(); await flush()
    expect(submitDarForDate).toHaveBeenCalledTimes(1)
    openCard()
    expect(screen.queryByText(/amending a submitted entry/i)).toBeNull()
    expect(screen.queryByText(/unsaved/i)).toBeNull()
    fireEvent.change(reasonBox(), { target: { value: 'a later edit after the submit' } })
    await act(async () => { vi.advanceTimersByTime(3_100) }); await flush()
    expect(saveDarEntry).toHaveBeenCalledTimes(1)
    expect(saveDarEntry.mock.calls[0][0].unmannedReason).toBe('a later edit after the submit')
  })
})

describe('the step', () => {
  // MUTATION: drop scope.setLocked(true) at the freeze -> the panel stays enabled, red; send the on-screen instead of the persisted text or drop handoverSegments -> segments differ, red.
  it('checks the unmanned reason and the persisted handover note; the panel is read-only and the cards hidden during the step', async () => {
    fetchFilingCheck.mockImplementation(async () => { actionLog.push('check-reply'); return READY })
    const { container } = renderAll({ handover: [{ shift: 'DS', notes: 'maayos ang shift' }] })
    submit(); await flush()
    const sent = fetchFilingCheck.mock.calls[0][0]
    expect(sent).toMatchObject({ kind: 'dar', surface: 'dar-supervisor', context: { detachmentId: 'det-1', date: '2026-10-01' } })
    expect(sent.segments).toEqual([
      { field: 'unmanned_reason', rowKey: `${P1}:DS`, text: 'walang pumasok na guard' },
      { field: 'handover_notes', rowKey: 'DS', text: 'maayos ang shift' },
    ])
    expect(dayNote()).toBeDisabled()
    expect(container.querySelector('[data-filing-step]')).not.toBeNull()
  })
  // MUTATION: skip applyNotes -> the panel keeps the old wording, red; make the panel's applyNotes forget to update its saved text -> resume() sees "unsaved" text and sends a redundant save, red.
  it('an APPLIED handover result re-seeds the panel with the accepted wording, unlocks it, and no later autosave can bring the old wording back', async () => {
    fetchFilingCheck.mockImplementation(async () => READY)
    renderAll({ handover: [{ shift: 'DS', notes: 'maayos ang shift' }] })
    submit(); await flush(); await useAll()
    expect(dayNote().value).toBe('The shift went well.')
    expect(dayNote()).not.toBeDisabled()
    await act(async () => { vi.advanceTimersByTime(10_000) }); await flush()
    expect(saveHandoverNote).not.toHaveBeenCalled()   // the accepted wording was written INSIDE the submit: no save of any wording follows
  })
  // MUTATION: treat every result as applied (applyNotes regardless) -> the panel text is replaced and the note is not shown, red.
  it('superseded: the decision is still sent, the panel keeps its text, and the writer is told', async () => {
    fetchFilingCheck.mockImplementation(async () => READY)
    submitDarForDate.mockImplementationOnce(async () => {
      actionLog.push('submitDarForDate')
      return { ok: true, rows: [{ id: 'r1', post_id: P1, shift: 'DS', updated_at: 't1' }], submittedAt: '2026-10-01T03:00:00Z', isLate: false, handoverResults: { DS: 'superseded' } }
    })
    renderAll({ handover: [{ shift: 'DS', notes: 'maayos ang shift' }] })
    submit(); await flush(); await useAll()
    expect(submitDarForDate.mock.calls[0][1].decisions).toHaveLength(2)
    expect(dayNote().value).toBe('maayos ang shift')
    expect(screen.getByText(/handover note.*changed since the check/i)).toBeTruthy()
  })
  // MUTATION: release(false) on cancelled (no rearmDirtyCards) -> the edit is never autosaved, red; keep the fieldset disabled -> red.
  it('Back: nothing is submitted, the panel unlocks, the cards unfreeze, and a dirty card\'s autosave is re-armed', async () => {
    fetchFilingCheck.mockImplementation(async () => READY)
    renderAll({ handover: [{ shift: 'DS', notes: 'maayos ang shift' }] })
    openCard()
    fireEvent.change(reasonBox(), { target: { value: 'walang pumasok na guard sa umaga' } })   // dirty ⇒ autosave armed
    submit(); await flush()
    expect(saveDarEntry).not.toHaveBeenCalled()      // submit cancelled the debounce
    fireEvent.click(screen.getByRole('button', { name: /back to my report/i })); await flush()
    expect(submitDarForDate).not.toHaveBeenCalled()
    expect(dayNote()).not.toBeDisabled()
    expect(reasonBox()).not.toBeDisabled()
    await act(async () => { vi.advanceTimersByTime(3_100) })
    expect(saveDarEntry).toHaveBeenCalledTimes(1)    // re-armed: the edit is not left unsaved
  })
  // MUTATION: pass a grammar argument (even undefined) on the plain path -> the one-argument assertion is red.
  it('Back → offline (R4): the next submit goes straight through with no step and no grammar parameter', async () => {
    fetchFilingCheck.mockImplementation(async () => READY)
    renderAll({ handover: [{ shift: 'DS', notes: 'maayos ang shift' }] })
    submit(); await flush()
    fireEvent.click(screen.getByRole('button', { name: /back to my report/i })); await flush()
    isOnline.mockReturnValue(false)
    submit(); await flush()
    expect(screen.queryByRole('region', { name: /review your wording/i })).toBeNull()
    expect(submitDarForDate).toHaveBeenCalledTimes(1)
    expect(submitDarForDate.mock.calls[0]).toHaveLength(1)
  })
})

describe('filing baseline (F4) and prechecks (F6)', () => {
  // MUTATION: do not advance filingBaselineRef after success (or skip markSubmitted) -> the applied text is re-checked, red.
  it('after a successful submit an unchanged second submit checks nothing (applied text is the new baseline)', async () => {
    fetchFilingCheck.mockImplementation(async () => READY)
    renderAll({ handover: [{ shift: 'DS', notes: 'maayos ang shift' }] })
    submit(); await flush(); await useAll()
    fetchFilingCheck.mockClear()
    submit(); await flush()                                            // the button now reads "… — submit again" (P3)
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    expect(submitDarForDate.mock.calls[1][0].rows[0].unmanned_reason).toBe('No guard reported for duty.')
  })
  // MUTATION: seed filingBaselineRef empty (ignore already-submitted rows) -> the unchanged reason is re-checked, red.
  it('a row that was already submitted and is unchanged is not re-checked (owner decision 4)', async () => {
    renderAll({ roster: [row({ draft_or_submitted: 'submitted' })], initialSubmittedAt: '2026-10-01T01:00:00Z', handover: [{ shift: 'DS', notes: 'maayos ang shift' }] })
    submit(); await flush()
    expect(fetchFilingCheck).not.toHaveBeenCalled()
  })
  // MUTATION: seed the filing baseline from the card's serverBaseline (which autosave moves) -> the edit is skipped, red.
  it('an already-submitted DAR: an edit that AUTOSAVE has already persisted is still checked on the next submit (autosave never moves the filing baseline)', async () => {
    renderAll({ roster: [row({ draft_or_submitted: 'submitted' })], initialSubmittedAt: '2026-10-01T01:00:00Z' })
    openCard()
    fireEvent.change(reasonBox(), { target: { value: 'walang pumasok na guard dahil may sakit' } })
    await act(async () => { vi.advanceTimersByTime(3_100) }); await flush()
    expect(saveDarEntry).toHaveBeenCalledTimes(1)       // autosave finished: the card's own baseline now holds the edit
    submit(); await flush()                             // "Submitted ✓ … — submit again"
    expect(fetchFilingCheck.mock.calls[0][0].segments).toEqual([{ field: 'unmanned_reason', rowKey: `${P1}:DS`, text: 'walang pumasok na guard dahil may sakit' }])
  })
  // MUTATION: call markSubmitted({ DS: true, NS: true }) unconditionally -> the unsaved note becomes the baseline and is never checked, red.
  it('a handover note that failed to save is NOT promoted to the baseline: once it saves, the next submit checks it', async () => {
    renderAll({ roster: [row({ draft_or_submitted: 'submitted' })], initialSubmittedAt: '2026-10-01T01:00:00Z', handover: [{ shift: 'DS', notes: 'old note' }] })
    saveHandoverNote.mockResolvedValue({ error: 'boom' })
    fireEvent.change(dayNote(), { target: { value: 'a brand new handover note' } })
    await act(async () => { vi.advanceTimersByTime(4_100) }); await flush()      // autosave FAILS ⇒ retained ⇒ unsettled
    submit(); await flush()
    expect(fetchFilingCheck).not.toHaveBeenCalled()                              // nothing checkable: unsettled note, unchanged row
    saveHandoverNote.mockResolvedValue({ ok: true })                             // recovered
    fireEvent.blur(dayNote()); await flush()                                     // the panel saves it
    submit(); await flush()
    expect(fetchFilingCheck.mock.calls[0][0].segments.map((s: { field: string }) => s.field)).toContain('handover_notes')
  })
  // MUTATION: remove the backwards-times pre-check -> the freeze, check and submit happen, red.
  it('backwards times: the client pre-check blocks the submit BEFORE any freeze, check or action (no paid call for a doomed save)', async () => {
    renderAll({ roster: [row({ guard_id: 'g-1', status_code: 'present', unmanned_reason: null, time_in: '2026-10-01T10:00:00+08:00', time_out: '2026-10-01T09:00:00+08:00' })] })
    submit(); await flush()
    expect(screen.getByText(/time out at or before the time in/i)).toBeTruthy()
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    expect(actionLog).toEqual([])
  })
})

// Added by Task 11 (the brief's mutation list could not turn these red on its own: scheduleSave/patch also refuse while frozen, and
// the brief's success-baseline test never makes the card state differ from the submitted rows).
const READY_UNMANNED = { status: 'ready', items: [READY.items[0]] }
const REMOTE = (over: Record<string, unknown> = {}) => ({ updatedAt: 't9', guardId: null, statusCode: 'absent', timeIn: null, timeOut: null, unmannedReason: 'walang pumasok na guard', ...over })
describe('freeze: older saves finishing across the submission boundary (R3)', () => {
  // MUTATION: drop `gen === subGenRef.current` from the completion re-arm in fireSave -> a second saveDarEntry fires after the submit.
  it('an older autosave that completes AFTER the submit finished cannot re-arm a follow-up save', async () => {
    let finishAutosave!: (v: unknown) => void
    saveDarEntry.mockImplementationOnce(() => { actionLog.push('saveDarEntry'); return new Promise((r) => { finishAutosave = r }) })
    renderAll()
    openCard()
    fireEvent.change(reasonBox(), { target: { value: 'edit one' } })
    await act(async () => { vi.advanceTimersByTime(3_100) })           // autosave #1 starts (deferred)
    fireEvent.change(reasonBox(), { target: { value: 'edit two' } })   // a newer edit while it is in flight
    submit(); await flush()                                            // plain submit completes and unfreezes
    expect(submitDarForDate).toHaveBeenCalledTimes(1)
    expect(reasonBox()).not.toBeDisabled()
    await act(async () => { finishAutosave({ ok: true, updatedAt: 't0', isLate: false }) }); await flush()
    await act(async () => { vi.advanceTimersByTime(10_000) })
    expect(actionLog.filter((a) => a === 'saveDarEntry')).toHaveLength(1)
  })
  // MUTATION: drop the `frozenRef.current || gen !== subGenRef.current` break in the conflict-retry loop -> a replay (second saveDarEntry).
  it('a conflict that surfaces while frozen is not replayed', async () => {
    let finishAutosave!: (v: unknown) => void
    saveDarEntry.mockImplementationOnce(() => { actionLog.push('saveDarEntry'); return new Promise((r) => { finishAutosave = r }) })
    let release!: (v: unknown) => void
    fetchFilingCheck.mockImplementation(() => new Promise((r) => { release = r }))
    renderAll()
    openCard()
    fireEvent.change(reasonBox(), { target: { value: 'edit one' } })
    await act(async () => { vi.advanceTimersByTime(3_100) })
    submit(); await flush()                                            // frozen, waiting on the check
    // a timestamp-only move: the content still equals the baseline, so an unfrozen card would replay it
    await act(async () => { finishAutosave({ error: 'conflict', conflict: true, current: REMOTE() }) }); await flush()
    expect(saveDarEntry).toHaveBeenCalledTimes(1)
    release({ status: 'ready', items: [] }); await flush()
    expect(submitDarForDate).toHaveBeenCalledTimes(1)
  })
  // MUTATION: replace the `!res.ok && (frozenRef.current || gen !== subGenRef.current)` block with `if (false)` -> the banner appears.
  it('a REAL conflict that surfaces while frozen shows no banner (the submit reports for the card)', async () => {
    let finishAutosave!: (v: unknown) => void
    saveDarEntry.mockImplementationOnce(() => { actionLog.push('saveDarEntry'); return new Promise((r) => { finishAutosave = r }) })
    let release!: (v: unknown) => void
    fetchFilingCheck.mockImplementation(() => new Promise((r) => { release = r }))
    renderAll()
    openCard()
    fireEvent.change(reasonBox(), { target: { value: 'edit one' } })
    await act(async () => { vi.advanceTimersByTime(3_100) })
    submit(); await flush()
    await act(async () => { finishAutosave({ error: 'conflict', conflict: true, current: REMOTE({ unmannedReason: 'somebody else wrote this' }) }) }); await flush()
    expect(screen.queryByText(/your edit was not saved/i)).toBeNull()
    expect(screen.queryByText(/another supervisor/i)).toBeNull()
    release({ status: 'ready', items: [] }); await flush()
  })
  // MUTATION: build the success baseline from card state (`serverBaseline: snapshotOf(c)`) -> the later conflict is read as a real one.
  it('the success baseline is the SUBMITTED wording: a later timestamp-only conflict is replayed, not shown as another supervisor', async () => {
    fetchFilingCheck.mockImplementation(async () => READY_UNMANNED)
    renderAll()
    submit(); await flush(); await useAll()
    expect(submitDarForDate.mock.calls[0][0].rows[0].unmanned_reason).toBe('No guard reported for duty.')
    openCard()
    expect(reasonBox().value).toBe('No guard reported for duty.')
    saveDarEntry.mockImplementationOnce(async () => { actionLog.push('saveDarEntry'); return { error: 'conflict', conflict: true, current: REMOTE({ updatedAt: 't2', unmannedReason: 'No guard reported for duty.' }) } })
    fireEvent.change(reasonBox(), { target: { value: 'a later edit' } })
    await act(async () => { vi.advanceTimersByTime(3_100) }); await flush()
    expect(saveDarEntry).toHaveBeenCalledTimes(2)                      // replayed against the fresh lock
    expect(screen.queryByText(/another supervisor/i)).toBeNull()
  })
})

describe('fix round 1: honest notes, nothing shown for an Off kind, saves that survive Back, no second payment', () => {
  const NOT_CHECKED = /handover note.*not checked/i
  const typedUnsaved = () => fireEvent.change(dayNote(), { target: { value: 'typed note not saved yet' } })
  // MUTATION: ignore `out.ran` when wording the unsettled note -> the line shows although nothing is checked, red (same for the next two tests).
  it('Off (empty kinds answer): no "handover note was not checked" line — nothing was ever going to be checked', async () => {
    fetchFilingKinds.mockResolvedValue(new Set())
    renderAll(); typedUnsaved()
    submit(); await flush()
    expect(submitDarForDate).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(NOT_CHECKED)).toBeNull()
  })
  // MUTATION: as the Off test (ignore `out.ran`) -> red.
  it('offline: same', async () => {
    isOnline.mockReturnValue(false)
    renderAll(); typedUnsaved()
    submit(); await flush()
    expect(submitDarForDate).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(NOT_CHECKED)).toBeNull()
  })
  // MUTATION: treat a rejected kinds read as a check that ran (ran: true) -> the line shows, red.
  it('a kinds read that FAILED (rejected): same', async () => {
    fetchFilingKinds.mockRejectedValue(new Error('network'))
    renderAll(); typedUnsaved()
    submit(); await flush()
    expect(submitDarForDate).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(NOT_CHECKED)).toBeNull()
  })
  // MUTATION: set the hook's 'checking' phase before the kinds read -> the notice shows and the cards are hidden, red.
  it('while the kinds read is still pending the writer sees nothing: no "checking" notice and the cards are not hidden; the submit is then the only action, with one argument', async () => {
    let resolveKinds!: (v: Set<string>) => void
    fetchFilingKinds.mockReturnValue(new Promise<Set<string>>((r) => { resolveKinds = r }))
    renderAll()
    openCard()
    submit(); await flush()
    expect(screen.queryByText(/checking your wording/i)).toBeNull()
    expect(reasonBox().closest('.hidden')).toBeNull()                       // the card list is not hidden
    expect(actionLog).toEqual([])
    await act(async () => { resolveKinds(new Set()) }); await flush()      // Off
    expect(actionLog).toEqual(['submitDarForDate'])
    expect(submitDarForDate.mock.calls[0]).toHaveLength(1)
    expect(fetchFilingCheck).not.toHaveBeenCalled()
  })
  // Back while a pre-freeze autosave is still in flight: nothing was committed, so its failure is shown and nothing is resent behind it.
  // MUTATION: gate the drop rules on `gen !== subGenRef.current` instead of the committed generation -> the failure is swallowed, red; drop `!c.saving` from rearmDirtyCards -> a duplicate resend, red.
  it('Back while an autosave is in flight: the save later FAILS -> the failure is shown on the card, and no duplicate save was sent in the meantime', async () => {
    let failAutosave!: (v: unknown) => void
    saveDarEntry.mockImplementationOnce(() => { actionLog.push('saveDarEntry'); return new Promise((r) => { failAutosave = r }) })
    fetchFilingCheck.mockImplementation(async () => READY)
    renderAll({ handover: [{ shift: 'DS', notes: 'maayos ang shift' }] })
    openCard()
    fireEvent.change(reasonBox(), { target: { value: 'edit one' } })
    await act(async () => { vi.advanceTimersByTime(3_100) })                // autosave #1 in flight (deferred)
    submit(); await flush()                                                // freeze → review step
    fireEvent.click(screen.getByRole('button', { name: /back to my report/i })); await flush()
    await act(async () => { vi.advanceTimersByTime(10_000) })              // a (wrong) re-arm of the still-saving card would fire here
    expect(actionLog.filter((a) => a === 'saveDarEntry')).toHaveLength(1)
    await act(async () => { failAutosave({ error: 'Could not save right now.' }) }); await flush()
    expect(screen.getByText('Could not save right now.')).toBeTruthy()     // shown, not swallowed as a "stale" save
    expect(submitDarForDate).not.toHaveBeenCalled()
  })
  // MUTATION: drop the filing.markApplied call -> the applied wording is sent for a second paid check, red.
  it('a failed submit that APPLIED a handover write: the retry makes no new check, does not write again, and re-sends the writer decision (provenance) under the same token', async () => {
    fetchFilingCheck.mockImplementation(async () => READY)
    submitDarForDate.mockImplementationOnce(async () => { actionLog.push('submitDarForDate'); return { error: 'transport', handoverResults: { DS: 'applied' } } })
    renderAll({ handover: [{ shift: 'DS', notes: 'maayos ang shift' }] })
    submit(); await flush(); await useAll()
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)
    expect(dayNote().value).toBe('The shift went well.')                   // the panel holds the model's text
    submit(); await flush()
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)                      // no second paid check for that text
    expect(submitDarForDate).toHaveBeenCalledTimes(2)
    expect(submitDarForDate.mock.calls[1][0].handoverWrites).toBeUndefined()      // already stored: not written a second time
    const [first, second] = [submitDarForDate.mock.calls[0][1], submitDarForDate.mock.calls[1][1]]
    expect(second.token).toBe(first.token)
    expect(second.decisions).toEqual(expect.arrayContaining([{ checkId: K2, finalText: 'The shift went well.' }]))   // the recorder never ran for the failed submit
    expect(screen.queryByText(/changed since the check/i)).toBeNull()
  })
})

describe('fix round 2: the not-checked line with nothing else to check, decided after the submit', () => {
  const MANNED = () => [row({ guard_id: 'g-1', status_code: 'present', unmanned_reason: null, time_in: '2026-10-01T08:00:00+08:00', time_out: '2026-10-01T16:00:00+08:00' })]
  const typedUnsaved = () => fireEvent.change(dayNote(), { target: { value: 'typed note not saved yet' } })
  // MUTATION: drop noteUnsettledLate (or require out.ran only) -> the line never shows when grammar is on but nothing else was checked, red.
  it('grammar ON, a fully manned DAR (zero segments) and an unsettled note: the line IS shown after the submit, and the submit was the first action', async () => {
    renderAll({ roster: MANNED() }); typedUnsaved()
    submit(); await flush()
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    expect(actionLog[0]).toBe('submitDarForDate')
    expect(screen.getByText(/handover note.*not checked/i)).toBeTruthy()
  })
  // MUTATION: show the line without asking whether grammar is available -> red.
  it('grammar OFF, same DAR: no line', async () => {
    fetchFilingKinds.mockResolvedValue(new Set())
    renderAll({ roster: MANNED() }); typedUnsaved()
    submit(); await flush()
    expect(submitDarForDate).toHaveBeenCalledTimes(1)
    expect(screen.queryByText(/not checked/i)).toBeNull()
  })
  it('offline, same DAR: no line', async () => {
    isOnline.mockReturnValue(false)
    renderAll({ roster: MANNED() }); typedUnsaved()
    submit(); await flush()
    expect(screen.queryByText(/not checked/i)).toBeNull()
  })
})

describe('fix round 3: the recorded decision always agrees with the persisted handover text', () => {
  // MUTATION: filter the in-submit write on a remembered "already applied" text instead of the persisted text (or drop writes whose final was applied before) -> the revert case sends the decision without the write, red.
  it('applied in a failed submit, then the writer REVERTS to the original (autosaved): the retry writes the decided text again, so stored text = recorded decision', async () => {
    fetchFilingCheck.mockImplementation(async () => READY)
    submitDarForDate.mockImplementationOnce(async () => { actionLog.push('submitDarForDate'); return { error: 'transport', handoverResults: { DS: 'applied' } } })
    renderAll({ handover: [{ shift: 'DS', notes: 'maayos ang shift' }] })
    submit(); await flush(); await useAll()
    expect(dayNote().value).toBe('The shift went well.')
    fireEvent.change(dayNote(), { target: { value: 'maayos ang shift' } })           // the writer puts the original back…
    fireEvent.blur(dayNote()); await flush()                                            // …and it autosaves
    expect(saveHandoverNote).toHaveBeenLastCalledWith(expect.objectContaining({ notes: 'maayos ang shift' }))
    fetchFilingCheck.mockClear()
    submit(); await flush()
    expect(fetchFilingCheck).not.toHaveBeenCalled()                                      // no second paid check
    const [input, grammar] = submitDarForDate.mock.calls[1]
    expect(grammar.decisions).toEqual(expect.arrayContaining([{ checkId: K2, finalText: 'The shift went well.' }]))
    expect(input.handoverWrites).toEqual([{ shift: 'DS', notes: 'The shift went well.', expectedNotes: 'maayos ang shift' }])   // stored text will equal the decision
  })
})

describe('Rule S: a rejected submit never shows the exception text', () => {
  // MUTATION: put back setSubmitError(e instanceof Error ? e.message : …) in the submit catch -> "Failed to fetch" on screen, red.
  it('the call itself rejects: fixed retry text (may already be submitted), one breadcrumb, one refresh, and the page unfreezes', async () => {
    fetchFilingKinds.mockResolvedValue(new Set())
    submitDarForDate.mockRejectedValue(new Error('Failed to fetch'))
    renderAll()
    submit(); await flush()
    expect(screen.getByText('Submit failed — check your connection and try again. It may already be submitted.')).toBeTruthy()
    expect(screen.queryByText(/failed to fetch/i)).toBeNull()
    expect(addBreadcrumbLazy).toHaveBeenCalledWith('action.rejected', 'dar:submit')
    await flush()   // the refresh lands after the reachability probe
    expect(router.refresh).toHaveBeenCalledTimes(1)
    expect(dayNote().disabled).toBe(false)   // released: the panel is editable again
  })
  it('the call rejects with the server unreachable: no refresh, connection toast, fixed text stays, the page unfreezes', async () => {
    ping.setReachable(false)
    fetchFilingKinds.mockResolvedValue(new Set())
    submitDarForDate.mockRejectedValue(new Error('Failed to fetch'))
    renderAll()
    submit(); await flush(); await flush()
    expect(screen.getByText('Submit failed — check your connection and try again. It may already be submitted.')).toBeTruthy()
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('your changes are still here'), expect.anything())
    expect(router.refresh).not.toHaveBeenCalled()
    expect(dayNote().disabled).toBe(false)
  })
  it('a returned error after a rejected submit (refresh owed) refreshes once the server answers', async () => {
    ping.setReachable(false)
    fetchFilingKinds.mockResolvedValue(new Set())
    submitDarForDate.mockRejectedValueOnce(new Error('Failed to fetch'))
    renderAll()
    submit(); await flush(); await flush()
    expect(router.refresh).not.toHaveBeenCalled()
    ping.setReachable(true)
    submitDarForDate.mockResolvedValueOnce({ ok: false, error: 'Period is locked.' })
    submit(); await flush(); await flush()
    expect(screen.getByText('Period is locked.')).toBeTruthy()
    expect(router.refresh).toHaveBeenCalledTimes(1)
  })
  // MUTATION: drop the isNextRedirect early return -> an error line and a refresh appear during a redirect, red.
  it('a redirect from the action stays quiet: no error line, no refresh', async () => {
    fetchFilingKinds.mockResolvedValue(new Set())
    submitDarForDate.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/auth/login;307;' }))
    renderAll()
    submit(); await flush()
    expect(screen.queryByText(/submit failed/i)).toBeNull()
    expect(screen.queryByText(/NEXT_REDIRECT/)).toBeNull()
    expect(router.refresh).not.toHaveBeenCalled()
    expect(addBreadcrumbLazy).not.toHaveBeenCalledWith('action.rejected', 'dar:submit')
  })
})

describe('DARMobileCards: guards the office is holding', () => {
  // FAILS IF a guard held for a closed payroll at another site shows nothing on the report after a reload (the supervisor sees a normal line and expects pay), or a failed lookup (nothing passed) draws a badge.
  it('shows the held badge for each held guard, and nothing when none is passed', () => {
    const { unmount } = renderAll({ held: [{ guardId: 'g1', guardName: 'Tizuse Sefose', closedSiteName: 'Site A', state: 'held' }] })
    expect(screen.getByTestId('held-for-office').textContent).toContain('Tizuse Sefose · Held for the office: time stays at Site A until the office decides.')
    unmount()
    renderAll()
    expect(screen.queryByTestId('held-for-office')).toBeNull()
  })
})
