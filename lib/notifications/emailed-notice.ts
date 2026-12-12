// lib/notifications/emailed-notice.ts
//
// "Email accepted, in-app row not written" retry support (#2235, #2246). A cron that advances a cursor only once its notice was
// DELIVERED (#2208) throws when the in-app insert failed after the provider had already accepted the email; the next run then re-sends
// the whole notice and everybody gets a second email. This module records, per occurrence, that the email for it was accepted, so the
// retry can restrict the send to ['in_app'] and still deliver the missing inbox copy.
//
// Doctrine kept (idempotency.ts): a possible duplicate beats a lost notice. The marker is written ONLY after `emailSent === true`
// (confirmed provider acceptance); every unknown or failed state (marker unreadable, marker write lost, any new id in the set) resolves
// toward ONE extra email, never a lost one.
//
// Marker value (app_settings, text) = JSON { gen, ids }:
//   gen = sha16(cursorBefore)  - the cursor value the run read BEFORE its send. The cursor only moves when the occurrence completes, so a
//         later recurrence of the same content ({G} -> {} -> {G}) reads a different cursor and is a NEW occurrence.
//   ids = the ids the email covered (the "added" ids a digest names, or [noticeKey] for single-notice crons).
// A retry run is "the same occurrence" iff its gen matches AND every id it would email is already in marker.ids (a set that shrank or
// churned unrelatedly stays in-app only; any genuinely NEW id goes out in full and the marker grows to the union).
// The marker is invalidated with every cursor write (advanceCursorAndClearMarker: one multi-row upsert), so it can never outlive the cursor
// generation it was written in. A cursor that only ever moves FORWARD to values it never held before (the DAR work-date cursor, written by a
// conditional update) needs no reset: the old marker's gen no longer matches, so channelsForOccurrence ignores it.
//
// Logging follows h14: constant messages, allowlisted ids/codes, never `.message` text.
import { createHash } from 'node:crypto'

export type EmailedMarker = { gen: string; ids: string[] }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Sb = any

const sha16 = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16)

/** The key of the marker that rides along a cursor key. */
export const emailedMarkerKey = (cursorKey: string): string => `${cursorKey}.emailed_occurrence`

/** Occurrence generation: stable across retries of one occurrence, different once the cursor has moved. */
export function occurrenceGen(cursorBefore: string): string {
  return sha16(cursorBefore)
}

/** Parse a stored marker; '' / null / anything malformed is "no marker" (=> a full send: the duplicate direction). */
export function parseEmailedMarker(raw: string | null | undefined): EmailedMarker | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as unknown
    if (!v || typeof v !== 'object') return null
    const { gen, ids } = v as { gen?: unknown; ids?: unknown }
    if (typeof gen !== 'string' || !Array.isArray(ids) || !ids.every((i) => typeof i === 'string')) return null
    return { gen, ids: ids as string[] }
  } catch {
    return null
  }
}

/** The channels a send of this occurrence may use: ['in_app'] only when a confirmed email for THIS occurrence (same gen) already covers
 *  every id the send would email; otherwise undefined (no restriction, a full send). An empty id list never restricts. */
export function channelsForOccurrence(raw: string | null, cursorBefore: string, ids: readonly string[]): ['in_app'] | undefined {
  const marker = parseEmailedMarker(raw)
  if (!marker || ids.length === 0 || marker.gen !== occurrenceGen(cursorBefore)) return undefined
  const covered = new Set(marker.ids)
  return ids.every((id) => covered.has(id)) ? ['in_app'] : undefined
}

/** The marker value to store after an accepted email: the union with an earlier marker of the same occurrence, else just these ids. */
export function markerAfterEmail(raw: string | null, cursorBefore: string, ids: readonly string[]): string {
  const gen = occurrenceGen(cursorBefore)
  const prev = parseEmailedMarker(raw)
  const merged = prev && prev.gen === gen ? [...new Set([...prev.ids, ...ids])] : [...new Set(ids)]
  return JSON.stringify({ gen, ids: merged.sort() } satisfies EmailedMarker)
}

/** Read the marker row. A read error is logged and answered with null (=> email again: the duplicate direction). '' reads as no marker. */
export async function readEmailedMarker(sb: Sb, markerKey: string): Promise<string | null> {
  try {
    const { data, error } = await sb.from('app_settings').select('value').eq('key', markerKey).maybeSingle()
    if (error) {
      console.error('[emailed-notice] marker read failed', { code: error.code ?? 'unknown', error })
      return null
    }
    const v = (data?.value as string | undefined) ?? ''
    return v === '' ? null : v
  } catch (error) {
    console.error('[emailed-notice] marker read threw', { error })
    return null
  }
}

/** Store the marker after an accepted email. A write error is logged only (=> a retry may email again: the duplicate direction). */
export async function writeEmailedMarker(sb: Sb, markerKey: string, value: string): Promise<void> {
  try {
    const { error } = await sb.from('app_settings').upsert({ key: markerKey, value }, { onConflict: 'key' })
    if (error) console.error('[emailed-notice] marker write failed', { code: error.code ?? 'unknown', error })
  } catch (error) {
    console.error('[emailed-notice] marker write threw', { error })
  }
}

/** Advance the cursor AND reset the marker in ONE statement (a single multi-row INSERT ... ON CONFLICT): the marker can never outlive
 *  the cursor generation it was written in. An error THROWS (as the cursor upsert it replaces did): the run fails and the cron retries. */
export async function advanceCursorAndClearMarker(sb: Sb, cursorKey: string, cursorValue: string, markerKey: string): Promise<void> {
  const { error } = await sb.from('app_settings').upsert(
    [{ key: cursorKey, value: cursorValue }, { key: markerKey, value: '' }],
    { onConflict: 'key' },
  )
  if (error) throw new Error(`app_settings cursor upsert failed (code ${error.code ?? 'unknown'})`)
}

/** Reset just the marker (a run that does not fire and writes no cursor, e.g. mcdo's quiet days). An error THROWS like the cursor write. */
export async function clearEmailedMarker(sb: Sb, markerKey: string): Promise<void> {
  const { error } = await sb.from('app_settings').upsert({ key: markerKey, value: '' }, { onConflict: 'key' })
  if (error) throw new Error(`app_settings cursor upsert failed (code ${error.code ?? 'unknown'})`)
}

/** One run's view of an occurrence: the restriction to send with, and the recorder to call with the send result. */
export type EmailedOccurrence = {
  /** Pass to the notifier's `restrictChannels`; undefined = no restriction. */
  restrictChannels: ['in_app'] | undefined
  /** True when a marker already covers this occurrence (callers holding a cadence slot skip the gate: nothing to email). */
  inAppOnly: boolean
  /** Call right after the send, BEFORE the in-app throw check: records the accepted email so the retry stays in-app only. */
  record: (res: { emailSent: boolean }) => Promise<void>
}

/** Read the marker for this run's occurrence (cursor value read at run start + the ids it would email) and decide the channels. */
export async function beginEmailedOccurrence(
  sb: Sb, cursorKey: string, cursorBefore: string, ids: readonly string[],
  /** The marker value when the caller already read it (mcdo reads it with its other settings); undefined = read it here. */
  preReadRaw?: string | null,
): Promise<EmailedOccurrence> {
  const markerKey = emailedMarkerKey(cursorKey)
  const raw = preReadRaw !== undefined ? (preReadRaw === '' ? null : preReadRaw) : await readEmailedMarker(sb, markerKey)
  const restrictChannels = channelsForOccurrence(raw, cursorBefore, ids)
  return {
    restrictChannels,
    inAppOnly: restrictChannels !== undefined,
    record: async (res) => {
      if (res.emailSent) await writeEmailedMarker(sb, markerKey, markerAfterEmail(raw, cursorBefore, ids))
    },
  }
}
