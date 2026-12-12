// lib/ai-grammar/filing-normalise.ts
//
// Pure, client-safe helpers for the filing-time review step (PR 3b).
//
// PERSIST RULES. The recorder (ai_grammar_record_filing) derives use/edit/keep/
// superseded by comparing the text the save action SAVED with each decision's
// finalText, character for character. So every segment we send, and every
// finalText we return, must already be in the form the save action persists:
//   trim      — inspections (rm_mic_concerns, sa_recommendation) and DAR handover
//               notes: the actions store `text.trim() || null`.
//   untrimmed — everything else (CI / UIR narrative, IAS, DAR unmanned_reason):
//               stored as typed, '' ⇒ null. ("as-is" and "blank ⇒ null" differ only
//               for a blank value, and blank/short text is never sent.)
// NEWLINES. Fields filed through a FormData surface (CI / UIR narrative, the two inspection
// fields) reach the save action as multipart/form-data, and every browser's multipart encoding
// turns each LF / lone CR into CRLF (WHATWG HTML "multipart/form-data encoding algorithm"; prod
// stores every multi-line CI/UIR narrative as CRLF). So their persisted form is CRLF, and that is
// what segments, checks and finalText carry — then use/keep/edit match the saved bytes exactly,
// the recorder's history write (column = final text) holds, and the reviewer's field-state lookup
// (source_hash of the column text) finds the filing check. A loaded baseline and the textarea
// (always LF) are both normalised, so the comparison is newline-insensitive. Typed-parameter
// surfaces (IAS, DAR) send JSON, which keeps LF: their fields are left alone. The model is sent
// LF text (lfNewlines) and its suggestion is converted back with persistedForm (filing.ts).
// The per-surface parity tests (Tasks 5-11) compare these functions with the
// real save actions' persistence.
//
// `import type` ONLY from ./filing — that module is server-only.
import { MIN_CHECK_LENGTH } from './config'
import { crlfNewlines, lfNewlines } from './newlines'
import { detectFactDrift, type DriftFlag } from './fact-drift'
import type { Category } from './categories'
import type { FilingReadyItem } from './filing'
import {
  CI_NARRATIVE_FIELDS, UIR_NARRATIVE_FIELDS, NARRATIVE_FIELD_LABELS,
} from '@/lib/reports/narrative-fields'
import { PS_SP_LABEL_OVERRIDES } from '@/lib/inspections/sp-check-labels'

export type PersistRule = 'trim' | 'untrimmed'

const TRIMMED_FIELDS: ReadonlySet<string> = new Set(['rm_mic_concerns', 'sa_recommendation', 'handover_notes'])

export function ruleFor(field: string): PersistRule {
  return TRIMMED_FIELDS.has(field) ? 'trim' : 'untrimmed'
}

/** Fields that only ever reach their save action as multipart/form-data (see NEWLINES above). */
const MULTIPART_FIELDS: ReadonlySet<string> = new Set<string>([
  ...CI_NARRATIVE_FIELDS, ...UIR_NARRATIVE_FIELDS, 'rm_mic_concerns', 'sa_recommendation',
])


/** The text exactly as the save action will persist it; `null` = it persists as null. */
export function persistedForm(field: string, text: string | null | undefined): string | null {
  const t = MULTIPART_FIELDS.has(field) ? crlfNewlines(text ?? '') : (text ?? '')
  if (ruleFor(field) === 'trim') {
    const trimmed = t.trim()
    return trimmed === '' ? null : trimmed
  }
  return t === '' ? null : t
}

export function segmentKey(field: string, rowKey?: string): string {
  return rowKey ? `${field}:${rowKey}` : field
}

export type FilingHostSegment = {
  field: string
  rowKey?: string
  /** Shown on the card; never sent to the server. */
  label: string
  text: string
  /** Edit surfaces only: the text as LOADED. A segment whose persisted form equals
   *  this is not sent (owner decision 4). `undefined` = new-report semantics (send). */
  baseline?: string | null
}
export type WireSegment = { field: string; rowKey?: string; text: string }

export function buildFilingSegments(entries: FilingHostSegment[]): FilingHostSegment[] {
  const out: FilingHostSegment[] = []
  for (const e of entries) {
    const text = persistedForm(e.field, e.text)
    if (text === null || text.trim().length < MIN_CHECK_LENGTH) continue
    // Newline-insensitive: a textarea only ever holds LF, while a loaded value can hold CRLF (any record saved through
    // multipart), so a line-break-only difference is never the writer's edit and must not be re-checked (and paid for).
    if (e.baseline !== undefined && lfNewlines(persistedForm(e.field, e.baseline) ?? '') === lfNewlines(text)) continue
    const seg: FilingHostSegment = { field: e.field, label: e.label, text }
    if (e.rowKey) seg.rowKey = e.rowKey
    out.push(seg)
  }
  return out
}

export function formDataSegments(
  fd: FormData,
  fields: ReadonlyArray<{ field: string; label: string }>,
  baselines?: Partial<Record<string, string | null>>,
): FilingHostSegment[] {
  return buildFilingSegments(fields.map(({ field, label }) => {
    const raw = fd.get(field)
    const seg: FilingHostSegment = { field, label, text: typeof raw === 'string' ? raw : '' }
    if (baselines) seg.baseline = baselines[field] ?? null
    return seg
  }))
}

export function toWireSegments(segments: FilingHostSegment[]): WireSegment[] {
  return segments.map((s) => (s.rowKey ? { field: s.field, rowKey: s.rowKey, text: s.text } : { field: s.field, text: s.text }))
}

// ── Field lists (labels are what the writer sees) ───────────────────────────
export const CI_FILING_FIELDS = CI_NARRATIVE_FIELDS.map((field) => ({ field, label: NARRATIVE_FIELD_LABELS[field] }))
export const UIR_FILING_FIELDS = UIR_NARRATIVE_FIELDS.map((field) => ({ field, label: NARRATIVE_FIELD_LABELS[field] }))
/** McDonald's inspection (new + edit): the labels its form shows. */
export const INSPECTION_FILING_FIELDS = [
  { field: 'rm_mic_concerns', label: 'RM/MIC Concerns' },
  { field: 'sa_recommendation', label: 'SA Recommendation' },
] as const
/** Planet Sports inspection (new + edit): same fields, the retail labels its form shows (lib/inspections/sp-check-labels.ts). */
export const PS_INSPECTION_FILING_FIELDS = [
  { field: 'rm_mic_concerns', label: PS_SP_LABEL_OVERRIDES.rm_mic_concerns },
  { field: 'sa_recommendation', label: 'SA Recommendation' },
] as const
export const IAS_EDIT_FILING_FIELDS = [
  { field: 'deviation', label: 'Deviation' },
  { field: 'incident_who', label: 'Who' },
  { field: 'incident_what', label: 'What' },
  { field: 'incident_where', label: 'Where' },
  { field: 'incident_why', label: 'Why' },
] as const
/** The IAS sheet has no deviation input (master plan item 6). */
export const IAS_SHEET_FILING_FIELDS = IAS_EDIT_FILING_FIELDS.filter((f) => f.field !== 'deviation')

// ── What the step shows ─────────────────────────────────────────────────────
export type ReviewItem = {
  checkId: string
  key: string
  field: string
  rowKey?: string
  label: string
  original: string
  suggested: string
  categories: Category[]
  driftFlags: DriftFlag[]
  missingNumbers: string[]
  missingNames: string[]
}

/** The server returns an item for EVERY checked segment, including ones the model left unchanged
 *  (filing.ts fetchReadyItems) — those are not suggestions. Items for text this attempt did not send
 *  are dropped too (never show a check for older text). */
export function toReviewItems(items: FilingReadyItem[], segments: FilingHostSegment[]): ReviewItem[] {
  const byKey = new Map(segments.map((s) => [segmentKey(s.field, s.rowKey), s]))
  const out: ReviewItem[] = []
  for (const it of items) {
    const key = segmentKey(it.field, it.rowKey)
    const seg = byKey.get(key)
    if (!seg) continue
    if (it.original !== seg.text) continue
    if (it.suggested === it.original) continue
    const drift = detectFactDrift(it.original, it.suggested)
    const item: ReviewItem = {
      checkId: it.checkId, key, field: it.field, label: seg.label,
      original: it.original, suggested: it.suggested, categories: it.categories,
      driftFlags: drift.flags, missingNumbers: drift.missingNumbers, missingNames: drift.missingNames,
    }
    if (it.rowKey) item.rowKey = it.rowKey
    out.push(item)
  }
  return out
}

// ── What the writer decided ─────────────────────────────────────────────────
export type ItemChoice = { choice: 'use' } | { choice: 'keep' } | { choice: 'edit'; text: string }
export type FilingDecision = { checkId: string; finalText: string | null }
export type FilingChange = { key: string; field: string; rowKey?: string; original: string; final: string }
export type FilingGrammar = { token: string; decisions: FilingDecision[]; changes: FilingChange[] }

function finalTextFor(item: ReviewItem, c: ItemChoice): string {
  if (c.choice === 'keep') return item.original
  const raw = c.choice === 'use' ? item.suggested : c.text
  // A blank / whitespace-only result (empty after trim) falls back to the original BEFORE the
  // persisted form is applied: on an untrimmed field persistedForm('   ') would keep the padding.
  if (raw.trim() === '') return item.original
  return persistedForm(item.field, raw) ?? item.original
}

export function buildGrammar(token: string, items: ReviewItem[], choices: Record<string, ItemChoice>): FilingGrammar {
  const decisions: FilingDecision[] = []
  const changes: FilingChange[] = []
  for (const item of items) {
    const final = finalTextFor(item, choices[item.checkId] ?? { choice: 'keep' })
    decisions.push({ checkId: item.checkId, finalText: final })
    if (final !== item.original) {
      const change: FilingChange = { key: item.key, field: item.field, original: item.original, final }
      if (item.rowKey) change.rowKey = item.rowKey
      changes.push(change)
    }
  }
  return { token, decisions, changes }
}

/** Skip = "kept mine" for every shown item, so the reviewer sees "The writer kept their wording". */
export function skipAll(token: string, items: ReviewItem[]): FilingGrammar {
  return buildGrammar(token, items, {})
}

export function finalTextByKey(g: FilingGrammar): Record<string, string> {
  return Object.fromEntries(g.changes.map((c) => [c.key, c.final]))
}

/** FormData surfaces: changed fields + the two hidden fields. Never touches the DOM. */
export function writeGrammarToFormData(fd: FormData, g: FilingGrammar): void {
  for (const c of g.changes) fd.set(c.field, c.final) // FormData surfaces never carry a rowKey
  fd.set('__grammar_token', g.token)
  fd.set('__grammar_decisions', JSON.stringify(g.decisions))
}

/** Typed-parameter surfaces (saveIasRecord, editIasIncident, submitDAR, submitDarForDate). */
export function grammarParam(g: FilingGrammar): { token: string; decisions: FilingDecision[] } {
  return { token: g.token, decisions: g.decisions }
}
