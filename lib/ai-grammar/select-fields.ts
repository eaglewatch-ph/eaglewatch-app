// The spec §7.4 state table over per-field facts. Pure: the caller supplies
// the hash so tests can use a readable fake and the server uses textHash.
import { MIN_CHECK_LENGTH } from './config'
import type { Category } from './categories'
import type { NarrativeField, NarrativeValues } from '@/lib/reports/narrative-fields'

// contract-v2 #3: CheckRow carries `categories` (2b's fetchFieldFacts maps it
// from ai_grammar_field_state) and FieldFacts carries `writerKept` (2b hard-
// codes false; 2c's `create or replace` adds the real filing-decisions join)
// end to end — Task B14's toItems() reads `check.categories` and the eventual
// SuggestionItem needs `writerKept` for the reviewer label.
export type CheckRow = {
  id: string
  field: NarrativeField
  source_hash: string
  original_text: string
  suggested_text: string
  drift_flags: string[]
  categories: Category[]
  rejected: boolean
}
export type LatestHistory = { new_hash: string | null; source: 'manual' | 'ai_approved' | 'ai_edited' }
export type FieldFacts = { check: CheckRow | null; latest: LatestHistory | null; writerKept: boolean }

export type FieldState =
  | { field: NarrativeField; state: 'skipped' }
  | { field: NarrativeField; state: 'clean'; reason: 'accepted' | 'no_change' | 'rejected' }
  | { field: NarrativeField; state: 'pending'; check: CheckRow; writerKept: boolean }
  | { field: NarrativeField; state: 'needs_check'; text: string }

export function isCheckable(text: string | null | undefined): text is string {
  return typeof text === 'string' && text.trim().length >= MIN_CHECK_LENGTH
}

export function classifyFields(input: {
  fields: readonly NarrativeField[]
  current: NarrativeValues
  facts: Partial<Record<NarrativeField, FieldFacts>>
  hash: (s: string) => string
}): FieldState[] {
  return input.fields.map((field): FieldState => {
    const text = input.current[field] ?? null
    if (!isCheckable(text)) return { field, state: 'skipped' }
    const h = input.hash(text)
    const f = input.facts[field]

    if (f?.latest && f.latest.source !== 'manual' && f.latest.new_hash === h) {
      return { field, state: 'clean', reason: 'accepted' }
    }
    const check = f?.check && f.check.source_hash === h ? f.check : null
    if (check) {
      if (input.hash(check.suggested_text) === h) return { field, state: 'clean', reason: 'no_change' }
      if (check.rejected) return { field, state: 'clean', reason: 'rejected' }
      return { field, state: 'pending', check, writerKept: f?.writerKept ?? false }
    }
    return { field, state: 'needs_check', text }
  })
}
