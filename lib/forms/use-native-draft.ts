// lib/forms/use-native-draft.ts
'use client'

// Draft auto-save for forms whose draftable fields are ALL always-rendered,
// UNCONTROLLED native inputs (spec §4.3). Save path: listen to input/change
// on the form, debounce, serialize FormData. Restore path (mount effect
// only — SSR-safe): set .value / .checked on the uncontrolled controls.
//
// HARD CONTRACT (spec §2): this hook must NOT be pointed at React-controlled
// inputs — setting .value does not update React state — and it cannot restore
// a field that is not mounted. Forms with controlled or conditional draftable
// fields use useControlledDraft instead. No synthetic-event syncing.

import { useCallback, useEffect, useRef, useState } from 'react'
import { isPristine, readDraft, removeDraft, writeDraft } from './draft-storage'
import { useDraftPaused } from './draft-pause-context'

// Fields never drafted by default (spec §4.5): custom-widget-backed values a
// restored form wouldn't visibly reflect, live-capture GPS, server-computed
// values, and file inputs. Names starting with `_` (the repo's not-submitted
// picker convention) are always dropped. Extend per-form via opts.exclude.
export const DEFAULT_DRAFT_EXCLUDES = [
  'photo', 'photo_url', 'photo_source', 'photos', 'photo_urls',
  'latitude', 'longitude',
  'prescribed_hours', 'time_since_last_activity_mins', 'now',
  'detachment_id',
  'incident_type', 'risk_category',
  'overall_rating', 'logbook_rating',
  'guard_id', 'guard_name',
  'uniform_hygiene_deviations',
] as const

interface Options {
  storageKey: string
  exclude?: string[]
  /** Gate for unstable keys (e.g. an id that resolves after mount). */
  enabled?: boolean
  debounceMs?: number
  ttlMs?: number
}

function serializeForm(form: HTMLFormElement, excluded: Set<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const fd = new FormData(form)
  for (const [name, value] of fd.entries()) {
    if (excluded.has(name) || name.startsWith('_')) continue
    if (typeof value !== 'string') continue // drop File/Blob
    const prev = out[name]
    if (prev !== undefined) {
      out[name] = Array.isArray(prev) ? [...prev, value] : [prev, value]
    } else {
      out[name] = value
    }
  }
  // FormData omits unchecked checkboxes, which makes "unchecked" and "not
  // captured" indistinguishable on restore (matters when a default is
  // checked, e.g. the revise form). Capture unchecked boxes explicitly.
  for (const el of Array.from(form.elements)) {
    if (
      el instanceof HTMLInputElement &&
      el.type === 'checkbox' &&
      el.name &&
      !excluded.has(el.name) &&
      !el.name.startsWith('_') &&
      !(el.name in out)
    ) {
      out[el.name] = false
    }
  }
  return out
}

function restoreInto(form: HTMLFormElement, data: Record<string, unknown>, excluded: Set<string>): void {
  for (const [name, value] of Object.entries(data)) {
    if (excluded.has(name) || name.startsWith('_')) continue  // never restore what we would not save
    const el = form.elements.namedItem(name)
    if (!el) continue // conditional/unmounted field — cannot restore, by design
    if (el instanceof RadioNodeList) {
      // Setting .value on a RadioNodeList checks the radio with that value.
      if (typeof value === 'string') el.value = value
    } else if (el instanceof HTMLInputElement) {
      if (el.type === 'file') continue
      if (el.type === 'checkbox') el.checked = value === 'on' || value === true
      else if (typeof value === 'string') el.value = value
    } else if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      if (typeof value === 'string') el.value = value
    }
  }
}

export function useNativeDraft(
  formRef: React.RefObject<HTMLFormElement | null>,
  { storageKey, exclude, enabled = true, debounceMs = 500, ttlMs }: Options,
): { restoredAt: number | null; discard: () => void; clear: () => void; flush: (atSubmit?: boolean) => void } {
  const [restoredAt, setRestoredAt] = useState<number | null>(null)
  const restoredOnce = useRef(false)
  // Paused (see DraftPauseContext): no write, no remove. Part of the save effect's deps, so its cleanup cancels a queued timer.
  const paused = useDraftPaused()
  const pausedRef = useRef(paused)
  useEffect(() => { pausedRef.current = paused })
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const persistRef = useRef<((atSubmit?: boolean) => void) | null>(null)
  // Freeze the exclude set on first use — excludes are static per form.
  const excludedRef = useRef<Set<string> | null>(null)
  if (excludedRef.current === null) {
    excludedRef.current = new Set([...DEFAULT_DRAFT_EXCLUDES, ...(exclude ?? [])])
  }

  // Restore once, on mount or when `enabled` flips true. Runs in an effect
  // only (never during render) → SSR-safe, no hydration mismatch.
  useEffect(() => {
    if (!enabled || restoredOnce.current) return
    const form = formRef.current
    if (!form) return
    restoredOnce.current = true
    const draft = readDraft(storageKey, ttlMs)
    if (!draft) return
    restoreInto(form, draft.data, excludedRef.current!)
    setRestoredAt(draft.savedAt)
  }, [enabled, storageKey, ttlMs, formRef])

  // Save on input/change, debounced.
  useEffect(() => {
    if (!enabled || paused) return
    const form = formRef.current
    if (!form) return
    const persist = (atSubmit?: boolean) => {
      const data = serializeForm(form, excludedRef.current!)
      if (isPristine(data)) return
      writeDraft(storageKey, data, Date.now(), atSubmit)
    }
    persistRef.current = persist
    const onEdit = () => {
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => {
        timer.current = null
        persist()
      }, debounceMs)
    }
    form.addEventListener('input', onEdit)
    form.addEventListener('change', onEdit)
    return () => {
      form.removeEventListener('input', onEdit)
      form.removeEventListener('change', onEdit)
      if (timer.current) clearTimeout(timer.current)
      persistRef.current = null
    }
  }, [enabled, paused, storageKey, debounceMs, formRef])

  // Write a pending debounced edit NOW. A submit that locks the form (a
  // disabled fieldset) must call this first: FormData omits disabled controls,
  // so a timer that fires after the lock would see a pristine snapshot and
  // skip the write, losing an edit made within the debounce window. `atSubmit`: see writeDraft; the timer is dropped even
  // when the slot is left to another tab.
  const flush = useCallback((atSubmit?: boolean) => {
    if (!timer.current) return
    clearTimeout(timer.current)
    timer.current = null
    persistRef.current?.(atSubmit)
  }, [])

  // clear()/discard() are called by consumers AFTER an awaited action, from the callback they captured at submit time, so
  // they read the CURRENT pause through a ref, not the render they were created in. Accepted trade-off: a lock that lands
  // while the action is in flight keeps the draft even if the first account's filing really succeeded (the client cannot tell
  // which account the action ran as); the restored-draft banner's Discard recovers it once that account is back.
  const clear = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    if (pausedRef.current) return
    removeDraft(storageKey)
  }, [storageKey])

  const discard = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    if (!pausedRef.current) removeDraft(storageKey)
    formRef.current?.reset() // visibly back to server defaults
    setRestoredAt(null)
  }, [storageKey, formRef])

  return { restoredAt, discard, clear, flush }
}
