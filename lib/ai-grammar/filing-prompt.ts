// lib/ai-grammar/filing-prompt.ts
//
// The filing-time schema (spec §17.5.2): one generic keyed schema shared by
// every kind, `key` = field or field:rowKey. Reuses the review system prompt
// (lib/ai-grammar/prompt.ts) plus one line naming the report type, and reuses
// the §17.4.4 categories rule (non-empty iff the text changed).
import { CATEGORIES, type Category } from './categories'
import { SYSTEM_PROMPT, inferCategories, normaliseForCompare } from './prompt'
import type { GrammarKind } from './kinds'

export type FilingSegment = { key: string; text: string }
export type FilingResultSegment = { key: string; text: string; categories: Category[] }
export type FilingModelOutput = { segments: FilingResultSegment[] }
export type FilingValidationError = { error: string }

const REPORT_LABEL: Record<GrammarKind, string> = {
  ci: 'a Critical Incident report',
  uir: 'an Unusual Incident Report',
  ias: 'an Incident Assessment Sheet (disciplinary case narrative)',
  inspection: 'a site inspection report',
  dar: 'a Daily Activity Report',
}

export function filingSystemPrompt(kind: GrammarKind): string {
  return `${SYSTEM_PROMPT}\n\nThis text is from ${REPORT_LABEL[kind]}.`
}

export function filingOutputSchema(): object {
  return {
    type: 'object',
    properties: {
      segments: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            key: { type: 'string' },
            text: { type: 'string' },
            categories: { type: 'array', items: { type: 'string', enum: [...CATEGORIES] } },
          },
          required: ['key', 'text', 'categories'],
          additionalProperties: false,
        },
      },
    },
    required: ['segments'],
    additionalProperties: false,
  }
}

export function buildFilingUserContent(segments: FilingSegment[]): string {
  return JSON.stringify({ segments: segments.map((s) => ({ key: s.key, text: s.text })) })
}

export function validateFilingOutput(raw: unknown, sent: FilingSegment[]): FilingModelOutput | FilingValidationError {
  if (typeof raw !== 'object' || raw === null || !('segments' in raw)) return { error: 'Missing segments' }
  const segments = (raw as { segments: unknown }).segments
  if (!Array.isArray(segments)) return { error: 'segments is not an array' }

  const sentByKey = new Map(sent.map((s) => [s.key, s.text]))
  const seenKeys = new Set<string>()
  const out: FilingResultSegment[] = []

  for (const s of segments) {
    if (typeof s !== 'object' || s === null) return { error: 'Malformed segment' }
    const { key, text, categories } = s as Record<string, unknown>
    if (typeof key !== 'string' || !sentByKey.has(key)) return { error: `Unexpected key: ${String(key)}` }
    if (seenKeys.has(key)) return { error: `Duplicate key: ${key}` }
    if (typeof text !== 'string') return { error: `Missing text for ${key}` }
    // Same as the review validator (prompt.ts): a blank replacement would save
    // an empty narrative if the writer tapped "Use". (2d, Codex #6)
    if (text.trim() === '') return { error: `Empty text for ${key}` }
    if (!Array.isArray(categories) || !categories.every((c) => typeof c === 'string' && (CATEGORIES as readonly string[]).includes(c))) {
      return { error: `Invalid categories for ${key}` }
    }
    seenKeys.add(key)
    // Same degrade-per-segment rule as validateModelOutput (prompt.ts), sharing its normaliseForCompare and
    // inferCategories: whitespace-only differences are NOT a change (prompt rule 8; narratives are persisted
    // untrimmed), so unchanged → the sent text with no categories whatever the model sent; changed with no categories
    // → kept with inferred ones. A rejection would fail the whole check and bill every retry. Every other check
    // above stays a hard rejection.
    const original = sentByKey.get(key)!
    if (normaliseForCompare(text) === normaliseForCompare(original)) {
      out.push({ key, text: original, categories: [] })
      continue
    }
    out.push({ key, text, categories: categories.length === 0 ? inferCategories(original, text) : (categories as Category[]) })
  }
  if (seenKeys.size !== sentByKey.size) return { error: 'Returned key set does not equal sent key set' }
  return { segments: out }
}
