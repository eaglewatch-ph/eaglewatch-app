// lib/store-shifts/dq-digest-copy.ts
//
// Pure, client-safe copy for the Ask-SAs DIGEST card (migration 20261012100200_dq_confirm_post_digest.sql): one
// store_shifts.dq_confirm_post notification per SA login listing EVERY store (and shift) that login was asked about.
// The card carries payload.digest = true and payload.stores = [{ detachment_id, shift, store }, ...] and NO top-level
// detachment_id / shift / note: the renderer (lib/notifications/render-personal.ts) and the digest email both build
// their text from the stores list through this module, so the on-screen card and the email can never drift.
//
// The claims behind a digest are consumed, so the card must NEVER abbreviate ("and N more"): every store is listed.
// A digest of exactly one store reads as the single-store card (same title + note), so an SA asked about one store in
// a bulk run sees the card the single "Notify SA" button would have sent.

import { buildSaNote } from './dq-fix-suggest'
import { EVIDENCE_LOOKBACK_DAYS, type EvShift } from './dq-evidence'
import { escapeHtml } from '@/lib/notifications/email-body-lines'

export type DigestStore = { store: string; shift: EvShift }

/** Pure: the digest's stores from a notification payload, or null when the payload is not a (usable) digest.
 *  Entries with an unreadable shift are dropped; a missing store name becomes 'a store'. */
export function digestStoresFromPayload(payload: Record<string, unknown> | null | undefined): DigestStore[] | null {
  if (!payload || payload.digest !== true || !Array.isArray(payload.stores)) return null
  const out: DigestStore[] = []
  for (const s of payload.stores as unknown[]) {
    if (!s || typeof s !== 'object') continue
    const e = s as Record<string, unknown>
    if (e.shift !== 'day' && e.shift !== 'night') continue
    out.push({ store: typeof e.store === 'string' && e.store.trim() ? e.store.trim() : 'a store', shift: e.shift })
  }
  return out.length > 0 ? out : null
}

/** Pure: display order of a digest, whatever order the caller built it in: store name (case-insensitive), day before night. */
export function compareDigestStores(a: DigestStore, b: DigestStore): number {
  return a.store.localeCompare(b.store, 'en', { sensitivity: 'base' }) || (a.shift === b.shift ? 0 : a.shift === 'day' ? -1 : 1)
}
export function sortDigestStores(stores: DigestStore[]): DigestStore[] {
  return [...stores].sort(compareDigestStores)
}

const bullet = (s: DigestStore) => `• ${s.store} (${s.shift} shift)`

/** Pure: in-app card copy for a digest. One store ⇒ the single-store card. Several ⇒ title "Please confirm N store
 *  posts" and a body listing every store with its shift, then the question to answer. */
export function dqDigestCopy(stores: DigestStore[]): { title: string; body: string } {
  if (stores.length === 1) {
    const s = stores[0]
    return { title: `Please confirm a store post · ${s.store}`, body: buildSaNote(s.store, s.shift) }
  }
  return {
    title: `Please confirm ${stores.length} store posts`,
    body: [
      `Hi — these ${stores.length} store posts are authorized, but no sound-offs have been filed for them in the last ${EVIDENCE_LOOKBACK_DAYS} days:`,
      ...stores.map(bullet),
      'For each one: is the post still active, and what are its hours?',
    ].join('\n'),
  }
}

/** Pure: the one-line preview of a digest for a truncating widget (the home Inbox card clips its subtext to one
 *  line and collapses newlines): the stores, comma-separated, with their shifts. The full list stays on the card. */
export function dqDigestPreview(stores: DigestStore[]): string {
  return stores.map((s) => `${s.store} (${s.shift})`).join(', ')
}

/** Pure: email copy for a digest. No deep link (no SA page answers the question). The SA name and every store name are
 *  master data, so all are escaped into the HTML; the subject is plain text. */
export function dqDigestEmail(saName: string, stores: DigestStore[]): { subject: string; html: string } {
  const copy = dqDigestCopy(stores)
  const intro = stores.length === 1
    ? `<p>${escapeHtml(copy.body)}</p>`
    : [
        `<p>These ${stores.length} store posts are authorized, but no sound-offs have been filed for them in the last ${EVIDENCE_LOOKBACK_DAYS} days:</p>`,
        `<ul>${stores.map((s) => `<li>${escapeHtml(s.store)} (${s.shift} shift)</li>`).join('')}</ul>`,
        '<p>For each one: is the post still active, and what are its hours?</p>',
      ].join('\n')
  return {
    subject: `[Eagle Watch] ${copy.title}`,
    html: [
      `<p>Hi ${escapeHtml(saName)},</p>`,
      intro,
      '<p>Please reply to the office with the answer.</p>',
      '<p style="color:#6b7280;font-size:12px">Sent by an Eagle Watch admin from the store-shifts data-quality review — at most once per store and shift per week.</p>',
    ].join('\n'),
  }
}
