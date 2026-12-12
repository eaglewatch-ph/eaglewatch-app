import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { useNarrativeForm, NarrativeConflictNotice, type NarrativeFormApi } from '../narrative-form'
import { readDraft, writeDraft } from '@/lib/forms/draft-storage'
import type { NarrativeField } from '@/lib/reports/narrative-fields'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

// Task 10a (Codex P2 7 -> R2 #1, #4): newline-style-only input is not dirty; a reverted field leaves the stored draft;
// planAdopt / adopt keep their all-or-nothing semantics (no partial adoption).
const FIELDS: NarrativeField[] = ['what_text', 'why_text']
type Snap = Parameters<typeof useNarrativeForm>[0]['initial']
const INITIAL: Snap = { rev: 1, values: { what_text: 'A what', why_text: 'B why' } }
let api: NarrativeFormApi | null = null

function Form({ initial = INITIAL, draftKey }: { initial?: Snap; draftKey?: string }) {
  const form = useNarrativeForm({ fields: FIELDS, initial, draftKey })
  api = form
  return (
    <form>
      {form.baseInputs}
      <NarrativeConflictNotice form={form} />
      <textarea {...form.field('what_text')} />
      <textarea {...form.field('why_text')} />
    </form>
  )
}
const el = (n: string) => document.querySelector<HTMLTextAreaElement>(`textarea[name="${n}"]`)!
const hidden = (n: string) => document.querySelector<HTMLInputElement>(`input[name="${n}"]`)!
const type = (n: string, value: string) => fireEvent.input(el(n), { target: { value } })
const adopt = (next: Snap) => act(async () => { api!.adopt(next) })

beforeEach(() => { api = null; localStorage.clear() })
afterEach(() => vi.useRealTimers())

describe('newline-equivalent input is not dirty', () => {
  // MUTATION: make field().onInput add to dirty unconditionally (drop the sameIgnoringNewlineStyle check) -> red
  it('snapshot "a\\r\\nb", input "a\\nb": not dirty, so a following adopt of that field advances silently', async () => {
    const initial: Snap = { rev: 1, values: { what_text: 'a\r\nb', why_text: 'B why' } }
    render(<Form initial={initial} />)
    type('what_text', 'a\nb')
    await adopt({ rev: 2, values: { what_text: 'AI what', why_text: 'B why' } })
    expect(api!.conflicts).toEqual([])
    expect(el('what_text').value).toBe('AI what')
    expect(hidden('__narrative_rev').value).toBe('2')
    expect(screen.queryByRole('status')).toBeNull()
  })
  // MUTATION: make sameIgnoringNewlineStyle always return true -> red
  it('a real edit is still dirty: the same adopt is held behind the conflict notice', async () => {
    const initial: Snap = { rev: 1, values: { what_text: 'a\r\nb', why_text: 'B why' } }
    render(<Form initial={initial} />)
    type('what_text', 'a\nb and more')
    await adopt({ rev: 2, values: { what_text: 'AI what', why_text: 'B why' } })
    expect(api!.conflicts).toEqual(['what_text'])
    expect(el('what_text').value).toBe('a\nb and more')
    expect(hidden('__narrative_rev').value).toBe('1')
  })
  // MUTATION: keep dirty.add unconditional AND skip the dirty.delete on the clean branch -> red
  it('typing a real edit and then back to the newline-equivalent original makes the field clean again', async () => {
    const initial: Snap = { rev: 1, values: { what_text: 'a\r\nb', why_text: 'B why' } }
    render(<Form initial={initial} />)
    type('what_text', 'a\nb!')
    type('what_text', 'a\nb')
    await adopt({ rev: 2, values: { what_text: 'AI what', why_text: 'B why' } })
    expect(api!.conflicts).toEqual([])
    expect(el('what_text').value).toBe('AI what')
  })
})

describe('a reverted field clears its stored draft', () => {
  // MUTATION: skip the reduced-draft write / removal when a field becomes clean -> red
  it('edit -> debounce persists -> restore the original text => stored draft removed; remount restores nothing', async () => {
    vi.useFakeTimers()
    const first = render(<Form draftKey="k" />)
    type('what_text', 'typed')
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(readDraft('k')?.data).toEqual({ rev: 1, texts: { what_text: 'typed' } })
    type('what_text', 'A what')
    expect(readDraft('k')).toBeNull()
    first.unmount()
    expect(readDraft('k')).toBeNull()   // the unmount flush must not bring it back
    render(<Form draftKey="k" />)
    expect(el('what_text').value).toBe('A what')
    expect(readDraft('k:recovery')).toBeNull()
  })
  // MUTATION: leave the pending debounce timer running when a field becomes clean -> red
  it('reverting before the debounce fires never writes a draft (the pending timer is cancelled)', async () => {
    vi.useFakeTimers()
    render(<Form draftKey="k" />)
    type('what_text', 'typed')
    type('what_text', 'A what')
    expect(vi.getTimerCount()).toBe(0)
    await act(async () => { vi.advanceTimersByTime(1000) })
    expect(readDraft('k')).toBeNull()
  })
  // MUTATION: on revert drop the whole capture instead of only the clean field -> red
  it('two dirty fields: reverting one keeps only the other in the stored draft; remount restores only the other', async () => {
    vi.useFakeTimers()
    const first = render(<Form draftKey="k" />)
    type('what_text', 'typed what')
    type('why_text', 'typed why')
    await act(async () => { vi.advanceTimersByTime(600) })
    expect(readDraft('k')?.data).toEqual({ rev: 1, texts: { what_text: 'typed what', why_text: 'typed why' } })
    type('what_text', 'A what')
    expect(readDraft('k')?.data).toEqual({ rev: 1, texts: { why_text: 'typed why' } })
    first.unmount()
    render(<Form draftKey="k" />)
    expect(el('what_text').value).toBe('A what')
    expect(el('why_text').value).toBe('typed why')
  })
  // MUTATION: persist the reduced draft only through the debounce (not immediately) -> red
  it('the reduced draft is written immediately, not after the debounce', () => {
    vi.useFakeTimers()
    render(<Form draftKey="k" />)
    type('what_text', 'typed what')
    type('why_text', 'typed why')
    type('what_text', 'A what')
    expect(readDraft('k')?.data).toEqual({ rev: 1, texts: { why_text: 'typed why' } })
  })
  // MUTATION: drop the try/catch in draft-storage removeDraft (let removeItem's throw escape) -> red
  it('a storage that throws never breaks reverting (localStorage can throw)', () => {
    vi.useFakeTimers()
    render(<Form draftKey="k" />)
    type('what_text', 'typed')
    const spyRemove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('denied') })
    const spySet = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    // React does NOT throw a handler's error out of fireEvent: it reports it to window 'error'. So `expect(() => type(...)).not.toThrow()` was
    // vacuous; collect the reported errors instead (preventDefault keeps jsdom from logging them).
    const reported: unknown[] = []
    const onError = (e: ErrorEvent) => { reported.push(e.error); e.preventDefault() }
    window.addEventListener('error', onError)
    try {
      type('what_text', 'A what')
      expect(reported).toEqual([])
    } finally {
      // restored even when the assertion fails, so a red run cannot leak throwing storage into the next test
      window.removeEventListener('error', onError)
      spyRemove.mockRestore(); spySet.mockRestore()
    }
  })
  // MUTATION: in field().onInput's clean branch, remove the stored draft unconditionally (drop the wasDirty/wasCaptured check, call removeDraft) -> red
  it('a field the user never touched leaves an existing stored draft of another field alone', () => {
    writeDraft('k', { rev: 1, texts: { why_text: 'earlier why' } }, Date.now())
    render(<Form draftKey="k" />)
    expect(el('why_text').value).toBe('earlier why')
    type('what_text', 'A what')   // identical to the snapshot: nothing to persist or remove
    expect(readDraft('k')?.data).toEqual({ rev: 1, texts: { why_text: 'earlier why' } })
  })
})

describe('Codex R2 #1 regression: no partial adoption', () => {
  // MUTATION: adopt the clean fields' text (setEl for plan.reconcile) while a conflict holds the update -> red
  it('rev 1 -> type WHAT -> rev 2 (WHAT+WHY) held -> rev 3 (WHAT changed, WHY back to B) held -> Reload: all at rev 3, Save posts rev 3 with WHY = B', async () => {
    render(<Form />)
    type('what_text', 'my what')
    await adopt({ rev: 2, values: { what_text: 'A2', why_text: 'B2' } })
    expect(el('what_text').value).toBe('my what')
    expect(el('why_text').value).toBe('B why')           // WHY not adopted behind the conflict
    expect(hidden('__narrative_rev').value).toBe('1')
    expect(hidden('__base_why_text').value).toBe('B why')
    await adopt({ rev: 3, values: { what_text: 'A3', why_text: 'B why' } })
    expect(api!.conflicts).toEqual(['what_text'])
    expect(el('why_text').value).toBe('B why')
    expect(hidden('__narrative_rev').value).toBe('1')
    fireEvent.click(screen.getByRole('button', { name: /Reload WHAT/ }))
    expect(el('what_text').value).toBe('A3')
    expect(el('why_text').value).toBe('B why')
    expect(hidden('__narrative_rev').value).toBe('3')
    const fd = new FormData(document.querySelector('form')!)
    expect(fd.get('__narrative_rev')).toBe('3')
    expect(fd.get('why_text')).toBe('B why')
    expect(fd.get('__base_why_text')).toBe('B why')
    expect(fd.get('__base_what_text')).toBe('A3')
  })
  // MUTATION: make keepMine adopt the held-back snapshot (advance snapRef/setSnapshot to it) instead of dropping it -> red (base rev becomes 2)
  it('"Keep mine" keeps the typed text at the OLD rev (the server then refuses the stale save)', async () => {
    render(<Form />)
    type('what_text', 'my what')
    await adopt({ rev: 2, values: { what_text: 'A2', why_text: 'B2' } })
    fireEvent.click(screen.getByRole('button', { name: /Keep mine/ }))
    expect(el('what_text').value).toBe('my what')
    expect(el('why_text').value).toBe('B why')
    expect(hidden('__narrative_rev').value).toBe('1')
  })
})
