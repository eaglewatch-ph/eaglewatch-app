import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'
import { useNarrativeForm, NarrativeConflictNotice, NarrativeStaleDraft, type NarrativeFormApi } from '../narrative-form'
import { writeDraft, readDraft, DEFAULT_TTL_MS } from '@/lib/forms/draft-storage'
import type { NarrativeField } from '@/lib/reports/narrative-fields'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

const FIELDS: NarrativeField[] = ['what_text', 'how_text']
let api: NarrativeFormApi | null = null
type SS = Parameters<typeof useNarrativeForm>[0]['saveState']
type Snap = Parameters<typeof useNarrativeForm>[0]['initial']

const DEFAULT_INITIAL: Snap = { rev: 1, values: { what_text: 'A what', how_text: 'A how' } }

function Form({ saveState, pending = false, draftKey, legacyDraftKey, initial = DEFAULT_INITIAL }: { saveState?: SS; pending?: boolean; draftKey?: string; legacyDraftKey?: string; initial?: Snap }) {
  const form = useNarrativeForm({ fields: FIELDS, initial, saveState, pending, draftKey, legacyDraftKey })
  api = form
  return (
    <form>
      {form.baseInputs}
      <NarrativeConflictNotice form={form} />
      <NarrativeStaleDraft form={form} />
      <textarea {...form.field('what_text')} />
      <textarea {...form.field('how_text')} />
    </form>
  )
}
const el = (n: string) => document.querySelector<HTMLTextAreaElement>(`textarea[name="${n}"]`)!
const hidden = (n: string) => document.querySelector<HTMLInputElement>(`input[name="${n}"]`)!

beforeEach(() => { api = null; localStorage.clear(); toast.success.mockClear(); toast.error.mockClear() })
afterEach(() => vi.useRealTimers())

describe('useNarrativeForm', () => {
  it('stale form: a notes-only save that returns newer text reconciles the textarea WITH the bases', () => {
    const { rerender } = render(<Form />)
    rerender(<Form saveState={{ success: true, narrativeRev: 2, narrative: { what_text: 'B what', how_text: 'A how' } }} />)
    expect(el('what_text').value).toBe('B what')
    expect(hidden('__base_what_text').value).toBe('B what')
    expect(hidden('__narrative_rev').value).toBe('2')
  })
  it('narrative textareas are read-only while a save is pending', () => {
    const { rerender } = render(<Form pending />)
    expect(el('what_text').readOnly).toBe(true)
    rerender(<Form pending={false} />)
    expect(el('what_text').readOnly).toBe(false)
  })
  it('an external update touching a field the user is editing raises a conflict and keeps the old rev', async () => {
    render(<Form />)
    fireEvent.input(el('what_text'), { target: { value: 'my edit' } })
    await act(async () => { api!.adopt({ rev: 2, values: { what_text: 'AI fixed what', how_text: 'A how' } }) })
    expect(el('what_text').value).toBe('my edit')
    expect(hidden('__narrative_rev').value).toBe('1')
    fireEvent.click(screen.getByRole('button', { name: /Reload WHAT/ }))
    expect(el('what_text').value).toBe('AI fixed what')
    expect(hidden('__narrative_rev').value).toBe('2')
  })
  it('an external update to a field the user is NOT editing reconciles it and advances', async () => {
    render(<Form />)
    fireEvent.input(el('how_text'), { target: { value: 'my how' } })
    await act(async () => { api!.adopt({ rev: 2, values: { what_text: 'AI what', how_text: 'A how' } }) })
    expect(el('what_text').value).toBe('AI what')
    expect(el('how_text').value).toBe('my how')
    expect(hidden('__narrative_rev').value).toBe('2')
  })
  it('draft written at the CURRENT rev is restored into the form', () => {
    writeDraft('k', { rev: 1, texts: { what_text: 'draft what' } }, Date.now())
    render(<Form draftKey="k" />)
    expect(el('what_text').value).toBe('draft what')
  })
  it('draft written at an OLDER rev is NOT restored — it is recoverable read-only across visits until dismissed', () => {
    writeDraft('k', { rev: 0, texts: { what_text: 'stale draft what' } }, Date.now())
    const first = render(<Form draftKey="k" />)
    expect(el('what_text').value).toBe('A what')
    expect(screen.getByText('stale draft what')).toBeTruthy()
    first.unmount()
    // Second visit (reload): still recoverable.
    render(<Form draftKey="k" />)
    expect(screen.getByText('stale draft what')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Dismiss/ }))
    expect(readDraft('k:recovery')).toBeNull()
  })
  it('old-format native draft: narrative text moves to recovery, the rest of that draft is kept', () => {
    writeDraft('native', { what_text: 'legacy narrative', reviewer_notes: 'keep me' }, Date.now())
    const legacySavedAt = readDraft('native')!.savedAt
    render(<Form draftKey="k" legacyDraftKey="native" />)
    expect(el('what_text').value).toBe('A what')                       // never restored into the form
    expect(screen.getByText('legacy narrative')).toBeTruthy()           // but recoverable
    expect(readDraft('native')?.data).toEqual({ reviewer_notes: 'keep me' })
    expect(readDraft('k:recovery')?.data).toEqual({
      v: 2,
      entries: { what_text: [{ text: 'legacy narrative', source: 'earlier_draft', savedAt: legacySavedAt }] },
    })
  })
  it('recovery write refused ⇒ sources untouched, text still recoverable next visit, storage flagged', () => {
    writeDraft('native', { what_text: 'legacy narrative', reviewer_notes: 'keep me' }, Date.now())
    writeDraft('k', { rev: 0, texts: { how_text: 'stale how' } }, Date.now())
    const orig = Storage.prototype.setItem
    const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key.endsWith(':recovery')) throw new Error('QuotaExceededError')
      return orig.call(this, key, value)
    })
    const first = render(<Form draftKey="k" legacyDraftKey="native" />)
    expect(api!.storageDegraded).toBe(true)
    expect(readDraft('native')?.data).toEqual({ what_text: 'legacy narrative', reviewer_notes: 'keep me' })
    expect(readDraft('k')?.data).toEqual({ rev: 0, texts: { how_text: 'stale how' } })
    first.unmount()
    spy.mockRestore()
    render(<Form draftKey="k" legacyDraftKey="native" />)   // storage healthy again
    expect(screen.getByText('legacy narrative')).toBeTruthy()
    expect(screen.getByText('stale how')).toBeTruthy()
  })
  it('re-opening does not extend the recovery expiry', () => {
    const t = Date.now() - 60_000
    writeDraft('k:recovery', { v: 2, entries: { what_text: [{ text: 'kept text', source: 'recovered', savedAt: t }] } }, t)
    writeDraft('k', { rev: 0, texts: { how_text: 'stale how' } }, Date.now())
    const staleSavedAt = readDraft('k')!.savedAt
    const first = render(<Form draftKey="k" />)
    // The merge with the stale own-draft rewrites the envelope - but the
    // ORIGINAL creation time must survive that rewrite, not reset to now.
    expect(readDraft('k:recovery')?.savedAt).toBe(t)
    expect(readDraft('k:recovery')?.data).toEqual({
      v: 2,
      entries: {
        what_text: [{ text: 'kept text', source: 'recovered', savedAt: t }],
        how_text: [{ text: 'stale how', source: 'later_draft', savedAt: staleSavedAt }],
      },
    })
    first.unmount()
    // A later plain re-open (nothing new to merge) must not touch it either.
    render(<Form draftKey="k" />)
    expect(readDraft('k:recovery')?.savedAt).toBe(t)
  })
  it('recovery older than the draft expiry is gone', () => {
    writeDraft('k:recovery', { texts: { what_text: 'long gone text' } }, Date.now() - DEFAULT_TTL_MS - 1_000)
    render(<Form draftKey="k" />)
    expect(screen.queryByText('long gone text')).toBeNull()
    expect(readDraft('k:recovery')).toBeNull()
  })
  it('draft capture: discard cancels the pending timer', async () => {
    vi.useFakeTimers()
    render(<Form draftKey="k" />)
    fireEvent.input(el('what_text'), { target: { value: 'typed' } })
    expect(vi.getTimerCount()).toBe(1)
    await act(async () => { api!.discardDraft() })
    expect(vi.getTimerCount()).toBe(0)
    expect(readDraft('k')).toBeNull()
  })
  it('unmount flushes the captured values (not blanks from cleared refs)', () => {
    vi.useFakeTimers()
    const { unmount } = render(<Form draftKey="k" />)
    fireEvent.input(el('what_text'), { target: { value: 'typed before leaving' } })
    unmount()
    expect(readDraft('k')?.data).toEqual({ rev: 1, texts: { what_text: 'typed before leaving' } })
  })
  it('a successful save discards the draft and cancels a pending write', async () => {
    vi.useFakeTimers()
    const { rerender } = render(<Form draftKey="k" />)
    fireEvent.input(el('what_text'), { target: { value: 'typed' } })
    rerender(<Form draftKey="k" saveState={{ success: true, narrativeRev: 2, narrative: { what_text: 'typed', how_text: 'A how' } }} />)
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(readDraft('k')).toBeNull()
  })

  describe('prop-driven adopt (initial.rev changes on a revalidated page)', () => {
    it('a higher rev with changed text is adopted into the textarea and the bases', () => {
      const { rerender } = render(<Form />)
      rerender(<Form initial={{ rev: 2, values: { what_text: 'AI what', how_text: 'A how' } }} />)
      expect(el('what_text').value).toBe('AI what')
      expect(hidden('__base_what_text').value).toBe('AI what')
      expect(hidden('__narrative_rev').value).toBe('2')
    })
    it('an equal or lower rev with different text changes nothing', () => {
      const { rerender } = render(<Form />)
      rerender(<Form initial={{ rev: 1, values: { what_text: 'someone else what', how_text: 'A how' } }} />)
      expect(el('what_text').value).toBe('A what')
      expect(hidden('__narrative_rev').value).toBe('1')
    })
    it('a dirty field the prop update also changed raises a conflict and keeps the user text', () => {
      const { rerender } = render(<Form />)
      fireEvent.input(el('what_text'), { target: { value: 'my edit' } })
      rerender(<Form initial={{ rev: 2, values: { what_text: 'AI fixed what', how_text: 'A how' } }} />)
      expect(el('what_text').value).toBe('my edit')
      expect(hidden('__narrative_rev').value).toBe('1')
      expect(screen.getByRole('button', { name: /Reload WHAT/ })).toBeTruthy()
    })
  })

  describe('discardEdits (cancelling edit mode without saving)', () => {
    it('clears dirty so a later adopt advances with no conflict', async () => {
      render(<Form draftKey="k" />)
      fireEvent.input(el('what_text'), { target: { value: 'typed but cancelled' } })
      await act(async () => { api!.discardEdits() })
      await act(async () => { api!.adopt({ rev: 2, values: { what_text: 'AI what', how_text: 'A how' } }) })
      expect(api!.conflicts).toEqual([])
      expect(hidden('__narrative_rev').value).toBe('2')
      expect(hidden('__base_what_text').value).toBe('AI what')
    })
    it('adopts a snapshot a conflict was holding back', async () => {
      render(<Form />)
      fireEvent.input(el('what_text'), { target: { value: 'typed' } })
      await act(async () => { api!.adopt({ rev: 2, values: { what_text: 'AI what', how_text: 'A how' } }) })
      expect(api!.conflicts).toEqual(['what_text'])
      await act(async () => { api!.discardEdits() })
      expect(api!.conflicts).toEqual([])
      expect(hidden('__narrative_rev').value).toBe('2')
    })
  })

  describe('copyRecoveryText (Copy button on the stale-draft panel)', () => {
    afterEach(() => { Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true }) })

    // A stale own-draft at rev 0 produces one recovery entry for what_text,
    // source 'later_draft' — same fixture as the "OLDER rev" test above.
    function renderStaleDraft() {
      writeDraft('k', { rev: 0, texts: { what_text: 'stale draft what' } }, Date.now())
      render(<Form draftKey="k" />)
      return screen.getByRole('button', { name: 'Copy Later draft for WHAT' })
    }

    it('copies the entry text and shows a success toast', async () => {
      const writeText = vi.fn().mockResolvedValue(undefined)
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
      const button = renderStaleDraft()
      fireEvent.click(button)
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Copied'))
      expect(writeText).toHaveBeenCalledWith('stale draft what')
      expect(toast.error).not.toHaveBeenCalled()
    })

    it('missing navigator.clipboard: shows an error toast and does not throw', async () => {
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
      const button = renderStaleDraft()
      expect(() => fireEvent.click(button)).not.toThrow()
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't copy"))
      expect(toast.success).not.toHaveBeenCalled()
    })

    it('a rejected writeText: shows an error toast', async () => {
      const writeText = vi.fn().mockRejectedValue(new Error('denied'))
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
      const button = renderStaleDraft()
      fireEvent.click(button)
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Couldn't copy"))
      expect(toast.success).not.toHaveBeenCalled()
    })
  })
})
