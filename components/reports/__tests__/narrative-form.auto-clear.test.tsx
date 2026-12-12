import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { useNarrativeForm, NarrativeConflictNotice, NarrativeStaleDraft, type NarrativeFormApi } from '../narrative-form'
import { readDraft, writeDraft } from '@/lib/forms/draft-storage'
import type { NarrativeField } from '@/lib/reports/narrative-fields'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

// Plan Task 14 (3d-2 addendum): a held update is adopted on its own once nothing typed conflicts with it any more.
// Each test names the MUTATION it was proven against.
const FIELDS: NarrativeField[] = ['what_text', 'why_text']
type Snap = Parameters<typeof useNarrativeForm>[0]['initial']
type SS = Parameters<typeof useNarrativeForm>[0]['saveState']
const INITIAL: Snap = { rev: 1, values: { what_text: 'A what', why_text: 'B why' } }
const DRAFT = 'k:narrative'
const RECOVERY = `${DRAFT}:recovery`   // draft-storage keys are used as given
const NOTICE = 'Updated to the latest version.'
let api: NarrativeFormApi | null = null

function Form({ initial = INITIAL, saveState, pending = false, draftKey }: { initial?: Snap; saveState?: SS; pending?: boolean; draftKey?: string }) {
  const form = useNarrativeForm({ fields: FIELDS, initial, saveState, pending, draftKey })
  api = form
  return (
    <form>
      {form.baseInputs}
      <NarrativeConflictNotice form={form} />
      <NarrativeStaleDraft form={form} />
      <textarea {...form.field('what_text')} />
      <textarea {...form.field('why_text')} />
    </form>
  )
}
const el = (n: string) => document.querySelector<HTMLTextAreaElement>(`textarea[name="${n}"]`)!
const hidden = (n: string) => document.querySelector<HTMLInputElement>(`input[name="${n}"]`)!
const type = (n: string, value: string) => fireEvent.input(el(n), { target: { value } })
const adopt = (next: Snap) => act(async () => { api!.adopt(next) })
const announced = () => screen.queryAllByText(NOTICE).length
const heldNotice = () => screen.queryByText(/updated while you were editing/)

const R2_WHAT: Snap = { rev: 2, values: { what_text: 'R2 what', why_text: 'B why' } }

beforeEach(() => { api = null; localStorage.clear() })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('auto-clear a held update', () => {
  // MUTATION: no announcement (drop setNotice(true) in adoptHeld) -> red
  it('(1) one conflicting field typed then typed back: update adopted, notice gone, new text shown, rev advanced, announced once, cleared on next input', async () => {
    render(<Form />)
    type('what_text', 'my edit')
    await adopt(R2_WHAT)
    expect(heldNotice()).toBeTruthy()
    expect(hidden('__narrative_rev').value).toBe('1')
    type('what_text', 'A what')
    expect(heldNotice()).toBeNull()
    expect(el('what_text').value).toBe('R2 what')
    expect(hidden('__narrative_rev').value).toBe('2')
    expect(hidden('__base_what_text').value).toBe('R2 what')
    expect(announced()).toBe(1)
    type('why_text', 'typing on')
    expect(announced()).toBe(0)
  })

  // MUTATION: adopt partially (skip planAdopt: advance the snapshot unconditionally) -> red
  it('(2) two conflicting fields, one reverted: the notice lists only the other, nothing adopted, rev unchanged', async () => {
    render(<Form />)
    type('what_text', 'my what')
    type('why_text', 'my why')
    await adopt({ rev: 2, values: { what_text: 'R2 what', why_text: 'R2 why' } })
    expect(heldNotice()!.textContent).toMatch(/WHAT and WHY/)
    type('what_text', 'A what')
    expect(heldNotice()!.textContent).toMatch(/^WHY was updated/)
    expect(heldNotice()!.textContent).not.toMatch(/WHAT/)
    expect(el('what_text').value).toBe('A what')
    expect(hidden('__narrative_rev').value).toBe('1')
    expect(announced()).toBe(0)
    type('why_text', 'B why')                       // the last conflict gone -> the whole update lands
    expect(hidden('__narrative_rev').value).toBe('2')
    expect(el('what_text').value).toBe('R2 what')
    expect(el('why_text').value).toBe('R2 why')
  })

  it('(3) a non-conflicting field still dirty + the conflicting one reverted: whole update adopted, typed text kept, rev advanced', async () => {
    render(<Form />)
    type('why_text', 'my why')
    type('what_text', 'my what')
    await adopt(R2_WHAT)
    type('what_text', 'A what')
    expect(el('what_text').value).toBe('R2 what')
    expect(el('why_text').value).toBe('my why')
    expect(hidden('__narrative_rev').value).toBe('2')
    expect(hidden('__base_why_text').value).toBe('B why')
    expect(heldNotice()).toBeNull()
  })

  // MUTATION: adopt without the in-flight check (drop the pendingRef branch) -> red
  it('(4) a revert while a save is in flight adopts nothing until the save settles', async () => {
    const { rerender } = render(<Form />)
    type('what_text', 'my edit')
    await adopt(R2_WHAT)
    rerender(<Form pending />)
    type('what_text', 'A what')
    expect(heldNotice()).toBeTruthy()
    expect(hidden('__narrative_rev').value).toBe('1')
    expect(el('what_text').value).toBe('A what')
    expect(announced()).toBe(0)
  })

  // MUTATION: no retry on failure (drop the adoptHeld call in the settlement effect) -> red
  it('(4b) save FAILED: the held snapshot is adopted once; remaining edits and the recovery entry are kept', async () => {
    writeDraft(DRAFT, { rev: 0, texts: { why_text: 'ancient why' } }, Date.now())
    const { rerender } = render(<Form draftKey={DRAFT} />)
    const recoveryBefore = localStorage.getItem(RECOVERY)
    expect(recoveryBefore).toBeTruthy()
    type('why_text', 'my why')
    type('what_text', 'my edit')
    await adopt(R2_WHAT)
    rerender(<Form draftKey={DRAFT} pending />)
    type('what_text', 'A what')
    expect(hidden('__narrative_rev').value).toBe('1')
    rerender(<Form draftKey={DRAFT} pending={false} saveState={{ success: false }} />)
    expect(heldNotice()).toBeNull()
    expect(hidden('__narrative_rev').value).toBe('2')
    expect(el('what_text').value).toBe('R2 what')
    expect(el('why_text').value).toBe('my why')
    expect(announced()).toBe(1)
    expect(localStorage.getItem(RECOVERY)).toBe(recoveryBefore)
    expect(readDraft(DRAFT)!.data).toEqual({ rev: 2, texts: { why_text: 'my why' } })
  })

  it('(4c) the filing step was cancelled (busy released, no result): same as a failure', async () => {
    const { rerender } = render(<Form />)
    type('what_text', 'my edit')
    await adopt(R2_WHAT)
    rerender(<Form pending />)
    type('what_text', 'A what')
    rerender(<Form pending={false} />)
    expect(heldNotice()).toBeNull()
    expect(hidden('__narrative_rev').value).toBe('2')
    expect(el('what_text').value).toBe('R2 what')
  })

  // MUTATION: retry on success too (drop the freshSuccess check in the settlement effect) -> red
  it('(4a) save SUCCEEDED: the save-reconcile path wins (newest snapshot on screen); no extra adoption', async () => {
    const { rerender } = render(<Form />)
    type('what_text', 'my edit')
    await adopt({ rev: 3, values: { what_text: 'R3 what', why_text: 'B why' } })
    rerender(<Form pending />)
    type('what_text', 'A what')
    rerender(<Form pending={false} saveState={{ success: true, narrativeRev: 2, narrative: { what_text: 'saved as rev 2' } }} />)
    expect(el('what_text').value).toBe('R3 what')       // the older reply never reaches the DOM
    expect(hidden('__narrative_rev').value).toBe('3')
    expect(heldNotice()).toBeNull()
    expect(announced()).toBe(0)
  })
  it('(4a) a success that echoes no narrative is still a success: the held snapshot is not retried', async () => {
    const { rerender } = render(<Form />)
    type('what_text', 'my edit')
    await adopt(R2_WHAT)
    rerender(<Form pending />)
    type('what_text', 'A what')
    rerender(<Form pending={false} saveState={{ success: true }} />)
    expect(hidden('__narrative_rev').value).toBe('1')
    expect(announced()).toBe(0)
  })

  it('(4d) a NEWER snapshot held during the save: only that one is retried (the older one is gone)', async () => {
    const { rerender } = render(<Form />)
    type('what_text', 'my edit')
    type('why_text', 'my why')
    await adopt(R2_WHAT)                                       // held: WHAT conflicts
    rerender(<Form pending />)
    type('what_text', 'A what')                          // deferred
    await adopt({ rev: 3, values: { what_text: 'R3 what', why_text: 'R3 why' } })   // held instead: WHY conflicts
    rerender(<Form pending={false} />)
    expect(hidden('__narrative_rev').value).toBe('1')    // retried, still conflicts on WHY only
    expect(heldNotice()!.textContent).toMatch(/^WHY was updated/)
    type('why_text', 'B why')
    expect(hidden('__narrative_rev').value).toBe('3')    // rev 3 lands, never rev 2
    expect(el('what_text').value).toBe('R3 what')
    expect(el('why_text').value).toBe('R3 why')
  })

  it('(4e) re-rendering after an old success never replays its cleanup or retries anything', async () => {
    const ok: SS = { success: true, narrativeRev: 2, narrative: { what_text: 'saved', why_text: 'B why' } }
    const { rerender } = render(<Form saveState={ok} />)
    expect(el('what_text').value).toBe('saved')
    type('what_text', 'typing after the save')
    rerender(<Form saveState={ok} pending />)
    rerender(<Form saveState={ok} pending={false} />)
    rerender(<Form saveState={ok} />)
    expect(el('what_text').value).toBe('typing after the save')
    await adopt({ rev: 3, values: { what_text: 'R3 what', why_text: 'B why' } })
    expect(heldNotice()).toBeTruthy()                    // WHAT is still dirty
    expect(hidden('__narrative_rev').value).toBe('2')
  })

  // MUTATION: skip the draft re-persist after adoption (drop the writeDraft block in adoptHeld) -> red
  it('(7) draft re-persisted against the ADOPTED rev: stored draft carries rev 2; a remount at rev 2 restores WHY into the form', async () => {
    writeDraft(DRAFT, { rev: 0, texts: { why_text: 'ancient why' } }, Date.now())
    const { unmount } = render(<Form draftKey={DRAFT} />)
    const recoveryBefore = localStorage.getItem(RECOVERY)
    type('what_text', 'my what')
    type('why_text', 'my why')
    await adopt(R2_WHAT)
    type('what_text', 'A what')
    expect(hidden('__narrative_rev').value).toBe('2')
    expect(el('why_text').value).toBe('my why')
    expect(readDraft(DRAFT)!.data).toEqual({ rev: 2, texts: { why_text: 'my why' } })
    expect(localStorage.getItem(RECOVERY)).toBe(recoveryBefore)
    unmount()
    render(<Form draftKey={DRAFT} initial={R2_WHAT} />)
    expect(el('why_text').value).toBe('my why')
    expect(screen.queryByText(/my why/, { selector: "p" })).toBeNull()   // not offered as recovery (only the ancient draft is)
    expect(screen.getByText(/ancient why/)).toBeTruthy()
    expect(hidden('__narrative_rev').value).toBe('2')
  })
  it('(7) a refused draft write sets storageDegraded, never throws, and the adoption still happens', async () => {
    render(<Form draftKey={DRAFT} />)
    type('what_text', 'my what')
    type('why_text', 'my why')
    await adopt(R2_WHAT)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota') })
    expect(() => type('what_text', 'A what')).not.toThrow()
    expect(hidden('__narrative_rev').value).toBe('2')
    expect(api!.storageDegraded).toBe(true)
  })

  // MUTATION: compare without sameIgnoringNewlineStyle (strict ===) -> red
  it('(5) CRLF original + identical LF-typed text counts as reverted', async () => {
    const initial: Snap = { rev: 1, values: { what_text: 'a\r\nb', why_text: 'B why' } }
    render(<Form initial={initial} />)
    type('what_text', 'a\nb!')
    await adopt({ rev: 2, values: { what_text: 'R2 what', why_text: 'B why' } })
    expect(heldNotice()).toBeTruthy()
    type('what_text', 'a\nb')
    expect(heldNotice()).toBeNull()
    expect(el('what_text').value).toBe('R2 what')
    expect(hidden('__narrative_rev').value).toBe('2')
  })

  it('(6) Codex R2 #1 sequence: a field that returns to its old value in the newer snapshot never leaves stale text under the newer rev', async () => {
    render(<Form />)
    type('what_text', 'x')
    type('why_text', 'y')
    await adopt({ rev: 3, values: { what_text: 'A what', why_text: 'C why' } })   // WHAT looks unchanged; only WHY conflicts
    expect(heldNotice()!.textContent).toMatch(/^WHY was updated/)
    expect(hidden('__narrative_rev').value).toBe('1')
    type('why_text', 'B why')
    expect(hidden('__narrative_rev').value).toBe('3')
    expect(el('why_text').value).toBe('C why')
    expect(hidden('__base_why_text').value).toBe('C why')
    expect(el('what_text').value).toBe('x')                                  // typed, and its base is the rev-3 value
    expect(hidden('__base_what_text').value).toBe('A what')
  })
})
