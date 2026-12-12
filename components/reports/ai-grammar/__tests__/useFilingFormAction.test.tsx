import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'
import { useFilingFormAction } from '../useFilingFormAction'
import type { FilingReview, FilingOutcome } from '../useFilingReview'
import { useNarrativeForm, NarrativeConflictNotice, type NarrativeFormApi } from '../../narrative-form'

function fakeFiling(outcome: () => Promise<FilingOutcome>, active = false): FilingReview {
  return { begin: vi.fn(outcome), step: null, active, reset: vi.fn(), cancel: vi.fn(), markApplied: vi.fn() }
}
function Host({ filing, formAction, pending = false, boom = false }: { filing: FilingReview; formAction: (fd: FormData) => void; pending?: boolean; boom?: boolean }) {
  const { onSubmit, busy } = useFilingFormAction({
    filing, formAction, pending,
    buildInput: (fd) => boom ? (() => { throw new Error('host bug') })() : ({ context: { inspectionId: 'i1' }, segments: [{ field: 'rm_mic_concerns', label: 'RM/MIC concerns', text: String(fd.get('rm_mic_concerns') ?? '') }] }),
  })
  return (
    <form onSubmit={onSubmit}>
      <textarea name="rm_mic_concerns" defaultValue="wala po" />
      <input type="file" name="photo" data-testid="photo" />
      <button type="submit" disabled={busy}>Save</button>
    </form>
  )
}
const form = () => screen.getByRole('button', { name: 'Save' }).closest('form')!
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve() })
const GRAMMAR = { token: 'tok', decisions: [{ checkId: 'c1', finalText: 'No concerns.' }], changes: [{ key: 'rm_mic_concerns', field: 'rm_mic_concerns', original: 'wala po', final: 'No concerns.' }] }

// A form builds its FormData from the REAL form entry list. jsdom's FormData reads each file input's internal
// FileList, NOT a `files` property override (fireEvent.change / userEvent.upload only define such a property —
// with those the submitted entry is an empty File named ''). So the File is put into the input's real selected-files
// list through jsdom's wrapper-to-impl symbol; the assertion then proves the File survives into the submitted FormData.
const implOf = (wrapper: object) => {
  const sym = Object.getOwnPropertySymbols(wrapper).find((s) => s.description === 'impl')
  if (!sym) throw new Error('jsdom impl symbol not found')
  return (wrapper as Record<symbol, unknown>)[sym] as unknown[]
}
function chooseFile(input: HTMLInputElement, file: File) {
  implOf(input.files!).push(implOf(file))
}

describe('useFilingFormAction', () => {
  // MUTATION: build the FormData after an await (late `e.currentTarget` is null) or skip `writeGrammarToFormData` -> this goes red.
  it('proceed with grammar: dispatches the form action with the decided text and the hidden fields', async () => {
    const formAction = vi.fn()
    const filing = fakeFiling(async () => ({ status: 'proceed', grammar: GRAMMAR, ran: true }))
    render(<Host filing={filing} formAction={formAction} />)
    fireEvent.submit(form())
    await waitFor(() => expect(formAction).toHaveBeenCalledTimes(1))
    const fd = formAction.mock.calls[0][0] as FormData
    expect(fd.get('rm_mic_concerns')).toBe('No concerns.')
    expect(fd.get('__grammar_token')).toBe('tok')
  })
  // MUTATION: build the FormData after an await -> red; write grammar fields even when `grammar` is null -> red.
  it('an auto-skip dispatches with NO grammar fields', async () => {
    const formAction = vi.fn()
    render(<Host filing={fakeFiling(async () => ({ status: 'proceed', grammar: null, ran: false }))} formAction={formAction} />)
    fireEvent.submit(form())
    await waitFor(() => expect(formAction).toHaveBeenCalledTimes(1))
    const fd = formAction.mock.calls[0][0] as FormData
    expect(fd.has('__grammar_token')).toBe(false)
    expect(fd.get('rm_mic_concerns')).toBe('wala po')
  })
  // MUTATION: dispatch on every non-busy status (`status !== 'busy'`) -> red; make the `busy` branch release `filingBusy` -> the disabled-button assertion goes red.
  it('cancelled and busy never dispatch; busy leaves the host busy state alone', async () => {
    const formAction = vi.fn()
    const cancelled = fakeFiling(async () => ({ status: 'cancelled' }))
    const { rerender } = render(<Host filing={cancelled} formAction={formAction} />)
    fireEvent.submit(form())
    await waitFor(() => expect(cancelled.begin).toHaveBeenCalledTimes(1))
    await flush()
    expect(formAction).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)   // cancelled released the busy state
    const busy = fakeFiling(async () => ({ status: 'busy' }))
    rerender(<Host filing={busy} formAction={formAction} />)
    fireEvent.submit(form())
    await waitFor(() => expect(busy.begin).toHaveBeenCalledTimes(1))
    await flush()
    expect(formAction).not.toHaveBeenCalled()
    // busy: the FIRST attempt still owns the host's busy state, so this one did not release it
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
  })
  // MUTATION: drop `filing.active` from `busy` -> red.
  it('ignores a submit while pending or while the step is active (no second begin)', async () => {
    const active = fakeFiling(async () => ({ status: 'proceed', grammar: null, ran: false }), true)
    const { rerender } = render(<Host filing={active} formAction={vi.fn()} />)
    fireEvent.submit(form())
    await flush()
    expect(active.begin).not.toHaveBeenCalled()
    const idle = fakeFiling(async () => ({ status: 'proceed', grammar: null, ran: false }))
    rerender(<Host filing={idle} formAction={vi.fn()} pending />)
    fireEvent.submit(form())
    await flush()
    expect(idle.begin).not.toHaveBeenCalled()
  })
  // MUTATION: build the FormData after an await -> red (an empty/missing File reaches the action).
  it('keeps a chosen photo File in the FormData (inspection edit)', async () => {
    const formAction = vi.fn()
    render(<Host filing={fakeFiling(async () => ({ status: 'proceed', grammar: GRAMMAR, ran: true }))} formAction={formAction} />)
    const file = new File(['x'], 'site.jpg', { type: 'image/jpeg' })
    chooseFile(screen.getByTestId('photo') as HTMLInputElement, file)
    fireEvent.submit(form())
    await waitFor(() => expect(formAction).toHaveBeenCalledTimes(1))
    const sent = (formAction.mock.calls[0][0] as FormData).get('photo') as File
    expect(sent).toBeInstanceOf(File)
    expect(sent.name).toBe('site.jpg')
    expect(sent.size).toBe(1)
  })
  // MUTATION: remove the try/catch around fileWithReview/buildInput (let the throw escape) -> this goes red (no dispatch, button stuck disabled).
  it('a throwing buildInput never blocks the save: it dispatches with NO grammar fields and the form is not stuck busy', async () => {
    const formAction = vi.fn()
    render(<Host filing={fakeFiling(async () => ({ status: 'proceed', grammar: GRAMMAR, ran: true }))} formAction={formAction} boom />)
    fireEvent.submit(form())
    await waitFor(() => expect(formAction).toHaveBeenCalledTimes(1))
    const fd = formAction.mock.calls[0][0] as FormData
    expect(fd.has('__grammar_token')).toBe(false)
    expect(fd.get('rm_mic_concerns')).toBe('wala po')
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false))
  })
  // MUTATION: remove the try/catch around fileWithReview -> this goes red; drop the try/finally around the dispatch -> the stuck-busy assertion goes red when formAction throws.
  it('a rejecting begin() dispatches plain; a throwing formAction still releases the busy state', async () => {
    const formAction = vi.fn()
    const rejecting = fakeFiling(async () => { throw new Error('hook bug') })
    const { rerender } = render(<Host filing={rejecting} formAction={formAction} />)
    fireEvent.submit(form())
    await waitFor(() => expect(formAction).toHaveBeenCalledTimes(1))
    expect((formAction.mock.calls[0][0] as FormData).has('__grammar_token')).toBe(false)
    const throwing = vi.fn(() => { throw new Error('dispatch failed') })
    rerender(<Host filing={fakeFiling(async () => ({ status: 'proceed', grammar: null, ran: false }))} formAction={throwing} />)
    // the dispatch throws inside React's transition; the point is only that the host is released afterwards
    const onErr = (ev: ErrorEvent) => ev.preventDefault()
    window.addEventListener('error', onErr)
    try {
      fireEvent.submit(form())
      await waitFor(() => expect(throwing).toHaveBeenCalledTimes(1))
      await waitFor(() => expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false))
    } finally { window.removeEventListener('error', onErr) }
  })
})

// Plan Task 14 (4f): the filing step shares the narrative form's busy state. A cancelled step releases busy WITHOUT dispatching, so an
// UNCHANGED earlier success (the host keeps its last result mounted) must not be mistaken for this attempt's success.
type NarrSave = Parameters<typeof useNarrativeForm>[0]['saveState']
let narrApi: NarrativeFormApi | null = null
function NarrHost({ filing, saveState }: { filing: FilingReview; saveState: NarrSave }) {
  const { onSubmit, busy } = useFilingFormAction({ filing, formAction: vi.fn(), pending: false, buildInput: () => ({ context: { inspectionId: 'i1' }, segments: [] }) })
  const narrative = useNarrativeForm({
    fields: ['what_text', 'why_text'], initial: { rev: 1, values: { what_text: 'A what', why_text: 'B why' } }, saveState, pending: busy,
  })
  narrApi = narrative
  return (
    <form onSubmit={onSubmit} aria-label="narr">
      {narrative.baseInputs}
      <NarrativeConflictNotice form={narrative} />
      <textarea {...narrative.field('what_text')} />
      <textarea {...narrative.field('why_text')} />
      <button type="submit">Save</button>
    </form>
  )
}
describe('useFilingFormAction + useNarrativeForm: a held update after a cancelled filing step', () => {
  // MUTATION: in narrative-form.tsx's settlement effect, count `saveState?.success` without the `saveState !== attemptStartResult` identity comparison -> red
  it('(4f) success -> second attempt -> revert while the step is open -> step cancelled: the held snapshot is adopted, the notice is gone', async () => {
    const previousSuccess = { success: true, narrativeRev: 2, narrative: { what_text: 'saved', why_text: 'B why' } }
    let release!: (o: FilingOutcome) => void
    const filing = fakeFiling(() => new Promise<FilingOutcome>((r) => { release = r }))
    render(<NarrHost filing={filing} saveState={previousSuccess} />)
    const what = document.querySelector<HTMLTextAreaElement>('textarea[name="what_text"]')!
    expect(what.value).toBe('saved')
    fireEvent.input(what, { target: { value: 'my edit' } })
    await act(async () => { narrApi!.adopt({ rev: 3, values: { what_text: 'R3 what', why_text: 'B why' } }) })
    expect(screen.getByText(/updated while you were editing/)).toBeTruthy()
    fireEvent.submit(screen.getByRole('form', { name: 'narr' }))
    await waitFor(() => expect(filing.begin).toHaveBeenCalledTimes(1))
    fireEvent.input(what, { target: { value: 'saved' } })                      // typed back while the step holds the form busy
    expect(screen.getByText(/updated while you were editing/)).toBeTruthy()      // deferred: never adopt mid-attempt
    await act(async () => { release({ status: 'cancelled' }) })
    expect(screen.queryByText(/updated while you were editing/)).toBeNull()
    expect(what.value).toBe('R3 what')
    expect(document.querySelector<HTMLInputElement>('input[name="__narrative_rev"]')!.value).toBe('3')
    expect(screen.getByText('Updated to the latest version.')).toBeTruthy()
  })
})
