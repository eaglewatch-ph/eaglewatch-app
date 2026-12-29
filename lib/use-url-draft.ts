// lib/use-url-draft.ts
//
// Shared "draft" state for a single URL-backed text input.
//
// THE BUG THIS GUARDS AGAINST. A search/filter box keeps a local `draft`
// state, debounces a `router.push`/`router.replace` to write it into the
// URL, and then has a naive sync effect that adopts whatever comes back
// down from the URL/props:
//
//   useEffect(() => { setDraft(committedValue) }, [committedValue])   // EATS KEYSTROKES
//
// `committedValue` is this component's OWN last write, echoing back one RSC
// round-trip late (a `router.replace()` doesn't repaint until the new
// page's props land — on a heavy page that can be seconds). Adopting it
// unconditionally wipes anything typed since: the field visibly jumps
// backwards mid-word, and the search that runs is built from the mangled
// text. It reproduces only under a specific timing — type, pause long
// enough for the debounce to commit, then keep typing continuously with
// gaps shorter than the debounce — which is why it slips through casual
// manual testing.
//
// THE FIX (lifted from components/admin/queue-page/FilterBar.tsx, PR #848).
// Remember the value THIS hook instance last committed (`lastCommittedRef`).
// The sync effect then tells apart:
//   - our own echo (committedValue === lastCommittedRef.current, or its
//     trimmed form: callers/servers trim the query) → ignore
//   - a genuinely external change (Reset filters, a saved view, the back
//     button) → adopt it, and if the field has focus, restore the caret
//     instead of letting the browser slam it to the end.
//
// `lastCommittedRef` is only ever updated at the moment a value is ACTUALLY
// committed (inside `commit()`), never optimistically per keystroke — see
// the comment on `commit` below for why that distinction matters.
//
// Debouncing is opt-in (`debounceMs > 0`). Some callers commit on Enter or a
// button click instead (see TrashFilters.tsx) — pass `debounceMs: 0` (the
// default) and call `commit(value)` yourself; the echo-guard still applies.

'use client'

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { registerUrlDraft } from '@/lib/url-draft-registry'

export { flushPendingUrlDrafts } from '@/lib/url-draft-registry'

export interface UseUrlDraftOptions {
  /** Auto-commit `debounceMs` after the last keystroke. 0 (default) disables
   *  auto-commit — the caller decides when to fire `commit()` (Enter, a
   *  button, an immediate onChange). */
  debounceMs?: number
  /** Ref to the rendered <input>. Only used to preserve caret position when
   *  an external value is adopted while the field has focus; omit it and
   *  caret handling is simply skipped (fine for non-text controls). */
  inputRef?: React.RefObject<HTMLInputElement | null>
}

export interface UseUrlDraft {
  draft: string
  setDraft: (value: string) => void
  /** Push `value` up immediately, cancelling any pending debounced commit. */
  commit: (value: string) => void
  /**
   * Record `value` as committed WITHOUT calling `onCommit` — for a caller
   * that writes the URL itself through some other path (e.g. a sibling
   * field's own immediate write bundles this field's current draft into the
   * same request) and just needs this hook's echo-guard kept in sync with
   * what actually landed. Skipping this after such a write is the same bug
   * class all over again one level up: `lastCommittedRef` goes stale, so the
   * next legitimate echo mismatches it and gets wrongly adopted — wiping
   * whatever the user typed in the meantime.
   */
  markCommitted: (value: string) => void
  /** Cancel a pending debounced commit without discarding the draft (e.g. on unmount). */
  cancelPendingCommit: () => void
}

export function useUrlDraft(
  /** The value as committed in the URL/props right now. */
  committedValue: string,
  onCommit: (value: string) => void,
  { debounceMs = 0, inputRef }: UseUrlDraftOptions = {},
): UseUrlDraft {
  const [draft, setDraft] = useState(committedValue)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const typedOnRef = useRef('')

  // What WE last committed. Only `commit()` writes to it — never a keystroke
  // handler — so a value in flight (debounced, not yet actually sent) never
  // gets marked "committed" early. Marking it early would make the guard
  // blind to its own purpose: an echo of an OLDER commit landing after
  // several more keystrokes would then mismatch the (prematurely advanced)
  // ref and get wrongly adopted as "external", reproducing the very bug
  // this hook exists to prevent.
  const lastCommittedRef = useRef(committedValue)
  // Stored in a ref (not a plain closure var) so `commit` doesn't need
  // `onCommit` as a dependency — callers routinely pass a fresh inline
  // closure every render (it usually reads sibling filter state), and this
  // way the debounce timer always fires the LATEST closure, not a stale one
  // captured when the timer was scheduled.
  const onCommitRef = useRef(onCommit)
  onCommitRef.current = onCommit

  const markCommitted = useCallback((value: string) => {
    if (debounceRef.current) { clearTimeout(debounceRef.current); debounceRef.current = null }
    lastCommittedRef.current = value
  }, [])

  const commit = useCallback((value: string) => {
    markCommitted(value)
    onCommitRef.current(value)
  }, [markCommitted])

  const cancelPendingCommit = useCallback(() => {
    if (debounceRef.current) { clearTimeout(debounceRef.current); debounceRef.current = null }
  }, [])

  useEffect(() => cancelPendingCommit, [cancelPendingCommit])

  // Where the caret sat when an external change was adopted. Writing a new
  // value into a controlled input otherwise slams the caret to the end.
  const adoptCaretRef = useRef<number | null>(null)

  useEffect(() => {
    if (committedValue === lastCommittedRef.current) return
    // Callers commit `v.trim() || null` and the server trims too, so the echo
    // of "ana " arrives as "ana": still our own write, not an external change.
    if (committedValue === lastCommittedRef.current.trim()) return
    lastCommittedRef.current = committedValue
    const el = inputRef?.current
    if (el && document.activeElement === el && el.selectionStart != null) {
      adoptCaretRef.current = Math.min(el.selectionStart, committedValue.length)
    }
    setDraft(committedValue)
  }, [committedValue, inputRef])

  useLayoutEffect(() => {
    const caret = adoptCaretRef.current
    if (caret == null) return
    adoptCaretRef.current = null
    const el = inputRef?.current
    if (el && document.activeElement === el) el.setSelectionRange(caret, caret)
  }, [draft, inputRef])

  // Optional auto-commit debounce.
  useEffect(() => {
    if (!debounceMs) return
    if (draft === lastCommittedRef.current) return
    typedOnRef.current = window.location.pathname
    debounceRef.current = setTimeout(() => commit(draft), debounceMs)
    // Nulls the ref too: a non-null ref is what tells a flush a write is still owed.
    return cancelPendingCommit
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, debounceMs])

  useEffect(() => {
    if (!debounceMs) return
    return registerUrlDraft({
      flush: () => { if (debounceRef.current) commit(draftRef.current) },
      cancel: () => {
        if (!debounceRef.current) return
        cancelPendingCommit()
        // The write will never run, so its text must not stay in the box.
        setDraft(lastCommittedRef.current)
      },
      clear: () => {
        markCommitted('')
        setDraft('')
      },
      typedOn: () => typedOnRef.current,
    })
  }, [debounceMs, commit, markCommitted, cancelPendingCommit])

  return { draft, setDraft, commit, markCommitted, cancelPendingCommit }
}
