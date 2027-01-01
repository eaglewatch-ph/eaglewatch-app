// lib/forms/draft-storage.ts
// Pure localStorage layer for form draft auto-save (PWA PR4, spec §4.1).
// No React. Every function is a safe no-op when window/storage is
// unavailable or throws (SSR, Safari private mode, quota).
//
// Envelope + the `ew:draft:v1:` namespace are versioned so PR3/PR5's offline
// submit queue can add a sibling namespace (e.g. `ew:queue:v1:`) and reuse
// these primitives without collision.

export const DRAFT_PREFIX = 'ew:draft:v1:'

export const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000 // 7 days

/**
 * Same-tab signal so UI (e.g. DraftResumePill on a list page) can re-check
 * after a draft is removed/cleared on the *same* page load — notably when
 * FlashToast prefix-clears on the success-redirect landing page. Cross-tab
 * changes already surface via the native `storage` event.
 */
const DRAFT_CHANGE_EVENT = 'ew:draft-change'

function emitDraftChange(): void {
  if (typeof window === 'undefined') return
  try { window.dispatchEvent(new Event(DRAFT_CHANGE_EVENT)) } catch { /* ignore */ }
}

export function subscribeDraftChange(cb: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener(DRAFT_CHANGE_EVENT, cb)
  return () => window.removeEventListener(DRAFT_CHANGE_EVENT, cb)
}

export interface DraftEnvelope {
  v: 1
  savedAt: number
  data: Record<string, unknown>
}

export function draftKey(formId: string, userId: string, recordId?: string): string {
  return `${DRAFT_PREFIX}${formId}:${userId}${recordId ? `:${recordId}` : ''}`
}

// What THIS page last wrote, restored or held back for a Submit, by key, in the form readDraftData gives. Page memory, so one per tab: the stored slot is
// shared by every tab and holds whatever was typed last, while a queued report may claim only what its own page had (#776).
const pageDrafts = new Map<string, string>()

/** A snapshot of that memory. */
export function pageDraftData(): Record<string, string> {
  return Object.fromEntries(pageDrafts)
}

export function readDraft(
  key: string,
  ttlMs: number = DEFAULT_TTL_MS,
): { data: Record<string, unknown>; savedAt: number } | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<DraftEnvelope> | null
    const valid =
      parsed !== null &&
      typeof parsed === 'object' &&
      parsed.v === 1 &&
      typeof parsed.savedAt === 'number' &&
      typeof parsed.data === 'object' &&
      parsed.data !== null
    if (!valid || Date.now() - parsed.savedAt! > ttlMs) {
      window.localStorage.removeItem(key)
      return null
    }
    pageDrafts.set(key, JSON.stringify(parsed.data)) // photo and native drafts are restored without a rewrite
    return { data: parsed.data as Record<string, unknown>, savedAt: parsed.savedAt! }
  } catch {
    try { window.localStorage.removeItem(key) } catch { /* ignore */ }
    return null
  }
}

/** Returns false when nothing was stored: storage refused the write (quota, denied site data, SSR), or `atSubmit` left the slot.
 *  `atSubmit` is a write made on a Submit's behalf, at the tap or around storing the report on the phone: a stored draft this
 *  page did not write or restore (another tab's) stays, and only this page's memory takes the data. When storage cannot be
 *  read, the slot and the memory both stay: it may be another tab's, and what this page stored is still its own (#776).
 *  `savedAt` is REQUIRED — this module is client-reachable and a clock-reading
 *  default is exactly what `npm run lint:clock-render` blocks. Every real
 *  caller already writes from an effect/handler/debounce timer (post-mount),
 *  so `Date.now()` at the call site is safe — it's the DEFAULT that isn't. */
export function writeDraft(key: string, data: Record<string, unknown>, savedAt: number, atSubmit = false): boolean {
  if (typeof window === 'undefined') return false
  try {
    if (atSubmit) {
      const read = readDraftData([key], []) // null: could not be read, which is not "no draft there"
      if (!read) return false
      if (read[key] !== undefined && read[key] !== pageDrafts.get(key)) {
        pageDrafts.set(key, JSON.stringify(data))
        return false
      }
    }
    const envelope: DraftEnvelope = { v: 1, savedAt, data }
    // Only a draft that did not exist yet is a change worth announcing: autosave rewrites the same key on every
    // keystroke burst, and subscribers (DraftResumePill, NewAddressBanner) just need to learn that one appeared.
    const isNew = window.localStorage.getItem(key) === null
    window.localStorage.setItem(key, JSON.stringify(envelope))
    pageDrafts.set(key, JSON.stringify(data))
    if (isNew) emitDraftChange()
    return true
  } catch { return false /* quota / private mode — the form still works */ }
}

export function removeDraft(key: string): void {
  if (typeof window === 'undefined') return
  pageDrafts.delete(key)
  try { window.localStorage.removeItem(key); emitDraftChange() } catch { /* ignore */ }
}

/**
 * Remove every draft whose key starts with `prefix`. This is how redirect
 * forms clear on the landing page without knowing the userId (prefix =
 * `ew:draft:v1:<formId>:`).
 */
export function clearDraftsByPrefix(prefix: string): void {
  if (typeof window === 'undefined') return
  for (const k of pageDrafts.keys()) if (k.startsWith(prefix)) pageDrafts.delete(k)
  try {
    const doomed: string[] = []
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i)
      if (k && k.startsWith(prefix)) doomed.push(k)
    }
    for (const k of doomed) window.localStorage.removeItem(k)
    emitDraftChange()
  } catch { /* ignore */ }
}

/**
 * The data of each stored draft under these names, as one string per storage key: the `exact` keys plus every key that starts
 * with one of `prefixes`. A key with no readable draft is left out. The envelope's `savedAt` is not part of the string, so two
 * reads compare what was typed. Null when storage cannot be read: the caller must not take that for "no drafts".
 */
export function readDraftData(exact: string[], prefixes: string[]): Record<string, string> | null {
  if (typeof window === 'undefined') return null
  try {
    const keys = new Set(exact)
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i)
      if (k && prefixes.some((p) => k.startsWith(p))) keys.add(k)
    }
    const out: Record<string, string> = {}
    for (const k of keys) {
      const raw = window.localStorage.getItem(k)
      if (raw === null) continue
      try {
        const data = (JSON.parse(raw) as Partial<DraftEnvelope> | null)?.data
        if (data) out[k] = JSON.stringify(data)
      } catch { /* not a draft envelope: nothing to compare */ }
    }
    return out
  } catch { return null }
}

/**
 * Removes the drafts of ONE record scope: keys `<prefix><userId>:<scope>` and their `:`-subkeys, for every user under `prefix` (a form's
 * `ew:draft:v1:<formId>:`). A user id never contains ':', so the first ':' after the prefix ends it and the rest must be the scope.
 * Used when the session cannot name the user: it clears the submitted record's draft without touching another record's.
 */
export function clearDraftsByPrefixScope(prefix: string, scope: string): void {
  if (typeof window === 'undefined') return
  const inScope = (k: string): boolean => {
    if (!k.startsWith(prefix)) return false
    const rest = k.slice(prefix.length)
    const at = rest.indexOf(':')
    if (at < 0) return false
    const tail = rest.slice(at + 1)
    return tail === scope || tail.startsWith(`${scope}:`)
  }
  for (const k of pageDrafts.keys()) if (inScope(k)) pageDrafts.delete(k)
  try {
    const doomed: string[] = []
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i)
      if (k && inScope(k)) doomed.push(k)
    }
    for (const k of doomed) window.localStorage.removeItem(k)
    emitDraftChange()
  } catch { /* ignore */ }
}

/**
 * True when every value is empty-ish ('', whitespace, null, undefined,
 * false). Both hooks use this for the pristine-skip rule: never clobber a
 * stored draft by writing an all-blank snapshot.
 */
export function isPristine(data: Record<string, unknown>): boolean {
  return Object.values(data).every(
    (v) =>
      v === null ||
      v === undefined ||
      v === false ||
      (typeof v === 'string' && v.trim() === ''),
  )
}
