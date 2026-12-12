// lib/offline/stable-submission-id.ts
// One client_submission_id per UNCHANGED submission payload (#2327). The existing idempotency (`*_client_submission_id_key`, the action's
// probe) only works when a double tap, an unchanged retry and a queued copy all carry the SAME id; a fresh crypto.randomUUID() per tap
// defeats it. But a server `{error}` does not prove nothing was saved (the write can commit and the response drop), so an EDITED retry
// must NOT reuse the earlier id (the earlier row's id would acknowledge an edit that never landed): the id is bound to a key of the
// payload the server receives, and a different key mints a new id.
// Pure (no React). Storage goes through draft-storage's try/catch wrappers; a storage failure leaves the in-memory ref only.
import { readDraft, writeDraft } from '@/lib/forms/draft-storage'

export type SubmissionMemo = { id: string; snapshotKey: string }
export type PendingPhotoIdentity = { name: string; size: number; lastModified: number }

// Per-attempt noise that is not an edit: the id itself, the AI-review token and decisions (differs per check; the final texts are already
// in their own fields, and the decisions vanish when a retry runs offline or the kinds read fails), the automatic GPS re-capture, and the
// computed activity age (SP forms post `online ? minsSinceLast : null`, recomputed per render).
const EXCLUDED = new Set(['client_submission_id', '__grammar_token', '__grammar_decisions', 'latitude', 'longitude', 'accuracy', 'time_since_last_activity_mins'])

/** A stable serialisation of what the action receives: every string entry (sorted by name, multi-values in submit order) plus each
 *  pending photo's name / size / lastModified (never its bytes). Rewritten field texts ARE part of the key; the EXCLUDED names are not. */
export function snapshotKeyOf(fd: FormData, pending: PendingPhotoIdentity[] = []): string {
  const byName = new Map<string, string[]>()
  for (const [k, v] of fd.entries()) {
    if (typeof v !== 'string' || EXCLUDED.has(k)) continue
    const list = byName.get(k)
    if (list) list.push(v)
    else byName.set(k, [v])
  }
  const fields = [...byName.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const photos = pending.map((p) => [p.name, p.size, p.lastModified])
  return JSON.stringify([fields, photos])
}

function readMemo(storageKey: string): SubmissionMemo | null {
  const d = readDraft(storageKey)?.data
  return d && typeof d.id === 'string' && typeof d.snapshotKey === 'string' ? { id: d.id, snapshotKey: d.snapshotKey } : null
}

/** The id for this attempt. Same key as the last attempt (this mount's ref, else a persisted memo of the same draft) -> that id; a
 *  different key -> a new id, remembered in the ref and best-effort persisted under `storageKey` (a sub-key of the form's draft, so the
 *  existing draft clear on success removes it). `nowMs` is the caller's Date.now() (invariant: no clock default in client code). */
export function stableSubmissionId(
  ref: { current: SubmissionMemo | null },
  storageKey: string,
  snapshotKey: string,
  nowMs: number,
): string {
  const prev = ref.current ?? readMemo(storageKey)
  if (prev && prev.snapshotKey === snapshotKey) {
    ref.current = prev
    return prev.id
  }
  const next: SubmissionMemo = { id: crypto.randomUUID(), snapshotKey }
  ref.current = next
  writeDraft(storageKey, { id: next.id, snapshotKey: next.snapshotKey }, nowMs)
  return next.id
}
