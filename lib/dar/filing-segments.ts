// lib/dar/filing-segments.ts
//
// DAR filing-step segments (PR 3b). Pure and client-safe. DAR `entry_notes` are never sent (owner decision 6:
// neither DAR UI lets anyone type them). Texts are normalised by buildFilingSegments into the PERSISTED form:
// `unmanned_reason` as typed (submit-core writes it as-is, and only on a row with no guard), `handover_notes`
// trimmed (performDarSubmit / saveHandoverNote store notes.trim()).
import { buildFilingSegments, type FilingChange, type FilingHostSegment } from '@/lib/ai-grammar/filing-normalise'

export type Shift = 'DS' | 'NS'
const SHIFT_LABEL: Record<Shift, string> = { DS: 'Day shift', NS: 'Night shift' }

export type UnmannedCard = {
  postId: string
  shift: Shift
  postCode: string
  postName: string
  guardId: string | null
  unmannedReason: string | null
  /** The reason as LOADED, only when that row had already been submitted. undefined ⇒ new-report semantics. */
  baseline: string | null | undefined
}

export function unmannedSegments(cards: UnmannedCard[]): FilingHostSegment[] {
  return buildFilingSegments(cards.filter((c) => c.guardId === null).map((c) => ({
    field: 'unmanned_reason',
    rowKey: `${c.postId}:${c.shift}`,
    label: `Unmanned reason · ${c.postCode} ${c.postName} (${SHIFT_LABEL[c.shift]})`,
    text: c.unmannedReason ?? '',
    ...(c.baseline !== undefined ? { baseline: c.baseline } : {}),
  })))
}

export function handoverSegments(
  values: Partial<Record<Shift, string>>,
  loaded: Partial<Record<Shift, string>> | null,
): FilingHostSegment[] {
  return buildFilingSegments((['DS', 'NS'] as const).filter((s) => values[s] !== undefined).map((s) => ({
    field: 'handover_notes',
    rowKey: s,
    label: `Handover notes · ${SHIFT_LABEL[s]}`,
    text: values[s] ?? '',
    ...(loaded ? { baseline: loaded[s] ?? '' } : {}),
  })))
}

export type AdminRow = {
  post_id: string; shift: Shift; post_code: string; post_name: string; guard_id: string | null
  unmanned_reason?: string | null; draft_or_submitted: 'draft' | 'submitted' | 'amended'
}

/**
 * Admin DAR: `loaded*` are the props the page rendered with (refreshed by router.refresh() after a save).
 * A row / note counts as "loaded text" only when the DAR was already SUBMITTED: a draft has never been through
 * a filing step (and saveDARDraft cannot run on a submitted DAR), so a draft-era reason or note is new.
 */
export function adminDarSegments(args: {
  rows: AdminRow[]
  loadedRows: AdminRow[]
  handover: { shift: Shift; notes: string }[]
  loadedHandover: { shift: Shift; notes: string }[]
}): FilingHostSegment[] {
  const resubmit = args.loadedRows.some((r) => r.draft_or_submitted !== 'draft')
  const loadedByKey = new Map(args.loadedRows.map((r) => [`${r.post_id}:${r.shift}`, r]))
  const cards: UnmannedCard[] = args.rows.map((r) => {
    const loaded = loadedByKey.get(`${r.post_id}:${r.shift}`)
    return {
      postId: r.post_id, shift: r.shift, postCode: r.post_code, postName: r.post_name,
      guardId: r.guard_id, unmannedReason: r.unmanned_reason ?? null,
      baseline: resubmit && loaded && loaded.draft_or_submitted !== 'draft' ? (loaded.unmanned_reason ?? null) : undefined,
    }
  })
  const values = Object.fromEntries(args.handover.map((h) => [h.shift, h.notes])) as Partial<Record<Shift, string>>
  const loaded = resubmit
    ? (Object.fromEntries(args.loadedHandover.map((h) => [h.shift, h.notes])) as Partial<Record<Shift, string>>)
    : null
  return [...unmannedSegments(cards), ...handoverSegments(values, loaded)]
}

export function applyUnmannedFinal<T extends { post_id: string; shift: Shift; unmanned_reason?: string | null }>(rows: T[], changes: FilingChange[]): T[] {
  const byKey = new Map(changes.filter((c) => c.field === 'unmanned_reason').map((c) => [c.rowKey, c.final]))
  return rows.map((r) => (byKey.has(`${r.post_id}:${r.shift}`) ? { ...r, unmanned_reason: byKey.get(`${r.post_id}:${r.shift}`)! } : r))
}

export function applyHandoverFinal<T extends { shift: Shift; notes: string }>(handover: T[], changes: FilingChange[]): T[] {
  const byShift = new Map(changes.filter((c) => c.field === 'handover_notes').map((c) => [c.rowKey, c.final]))
  return handover.map((h) => (byShift.has(h.shift) ? { ...h, notes: byShift.get(h.shift)! } : h))
}
