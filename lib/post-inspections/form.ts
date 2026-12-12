// lib/post-inspections/form.ts
//
// Pure, client-safe helpers for the Post Inspections form builder (PR2).
// No server deps — imported by the builder UI, the renderer, and actions.

export type QuestionType =
  | 'choice' | 'checklist_cina' | 'yes_no' | 'time'
  | 'number' | 'short_text' | 'long_text' | 'photo'

export type FlagOperator = 'equals' | 'not_equals' | 'gt' | 'gte' | 'lt' | 'lte'
export type FlagSeverity = 'warning' | 'serious'

export type FlagRule = {
  when: FlagOperator
  value: string | number
  severity: FlagSeverity
}

/** A question as edited in the builder. sort_order = array index (×10 on save). */
export type QuestionDraft = {
  question_key: string
  section_label: string
  label: string
  type: QuestionType
  options: string[]
  required: boolean
  flag_rule: FlagRule | null
}

export const QUESTION_TYPE_META: Record<QuestionType, {
  label: string
  hint: string
  hasOptions: boolean
  flagOperators: FlagOperator[]
}> = {
  checklist_cina: { label: 'C / I / N-A check', hint: 'One-tap Complete · Incomplete · N/A', hasOptions: false, flagOperators: ['equals', 'not_equals'] },
  choice:         { label: 'Multiple choice',   hint: 'Pick one from custom options',        hasOptions: true,  flagOperators: ['equals', 'not_equals'] },
  yes_no:         { label: 'Yes / No',          hint: 'Two-segment answer',                  hasOptions: false, flagOperators: ['equals'] },
  number:         { label: 'Number',            hint: 'Numeric input',                       hasOptions: false, flagOperators: ['equals', 'gt', 'gte', 'lt', 'lte'] },
  time:           { label: 'Time',              hint: 'HH:MM picker',                        hasOptions: false, flagOperators: [] },
  short_text:     { label: 'Short text',        hint: 'Single-line answer',                  hasOptions: false, flagOperators: [] },
  long_text:      { label: 'Long text',         hint: 'Multi-line answer',                   hasOptions: false, flagOperators: [] },
  photo:          { label: 'Photo',             hint: 'Camera capture on filing',            hasOptions: false, flagOperators: [] },
}

export const QUESTION_TYPES = Object.keys(QUESTION_TYPE_META) as QuestionType[]

/** Canonical stored answer tokens (labels are display-only). */
export const CINA_CHOICES = [
  { value: 'complete', label: 'Complete' },
  { value: 'incomplete', label: 'Incomplete' },
  { value: 'na', label: 'N/A' },
] as const

export const YES_NO_CHOICES = [
  { value: 'yes', label: 'Yes' },
  { value: 'no', label: 'No' },
] as const

export const FLAG_OPERATOR_LABELS: Record<FlagOperator, string> = {
  equals: 'is', not_equals: 'is not', gt: '>', gte: '≥', lt: '<', lte: '≤',
}

/** Choice list for equals/not_equals flag values; null = free numeric input. */
export function flagValueChoices(
  q: Pick<QuestionDraft, 'type' | 'options'>,
): { value: string; label: string }[] | null {
  if (q.type === 'choice') {
    return q.options
      .map((o) => o.trim())
      .filter((o) => o !== '')
      .map((o) => ({ value: o, label: o }))
  }
  if (q.type === 'checklist_cina') return CINA_CHOICES.map((c) => ({ ...c }))
  if (q.type === 'yes_no') return YES_NO_CHOICES.map((c) => ({ ...c }))
  return null
}

export function flagRuleSummary(q: QuestionDraft): string | null {
  if (!q.flag_rule) return null
  const sev = q.flag_rule.severity === 'serious' ? 'Serious' : 'Warning'
  const choices = flagValueChoices(q)
  const valueLabel =
    choices?.find((c) => c.value === String(q.flag_rule!.value))?.label ?? String(q.flag_rule.value)
  return `${sev} when answer ${FLAG_OPERATOR_LABELS[q.flag_rule.when]} ${valueLabel}`
}

/** Evaluate a flag rule against an answer. Empty answers never flag. */
export function evaluateFlagRule(rule: FlagRule | null, value: string | number | null | undefined): boolean {
  if (!rule || value === null || value === undefined || value === '') return false
  if (rule.when === 'equals') return String(value) === String(rule.value)
  if (rule.when === 'not_equals') return String(value) !== String(rule.value)
  const n = typeof value === 'number' ? value : Number(value)
  const target = typeof rule.value === 'number' ? rule.value : Number(rule.value)
  if (!Number.isFinite(n) || !Number.isFinite(target)) return false
  switch (rule.when) {
    case 'gt': return n > target
    case 'gte': return n >= target
    case 'lt': return n < target
    case 'lte': return n <= target
    default: return false
  }
}

/** Validate a draft question set; returns human-readable errors (empty = valid). */
export function validateQuestions(questions: QuestionDraft[]): string[] {
  const errors: string[] = []
  if (questions.length === 0) errors.push('Add at least one question.')
  const seenKeys = new Set<string>()
  questions.forEach((question, i) => {
    const name = question.label.trim()
    const at = `Question ${i + 1}${name ? ` ("${name}")` : ''}`
    if (!name) errors.push(`${at}: label is required.`)
    if (seenKeys.has(question.question_key)) errors.push(`${at}: duplicate question key.`)
    seenKeys.add(question.question_key)
    if (question.type === 'choice') {
      const opts = question.options.map((o) => o.trim())
      if (opts.length < 2 || opts.some((o) => !o)) {
        errors.push(`${at}: multiple choice needs at least 2 non-empty options.`)
      } else if (new Set(opts).size !== opts.length) {
        errors.push(`${at}: options must be unique.`)
      }
    }
    const rule = question.flag_rule
    if (rule) {
      const meta = QUESTION_TYPE_META[question.type]
      if (rule.severity !== 'warning' && rule.severity !== 'serious') {
        errors.push(`${at}: flag severity must be warning or serious.`)
      }
      if (!meta.flagOperators.includes(rule.when)) {
        errors.push(`${at}: flag rule operator "${rule.when}" is not valid for ${meta.label}.`)
      } else {
        const choices = flagValueChoices(question)
        if (choices) {
          if (!choices.some((c) => c.value === String(rule.value))) {
            errors.push(`${at}: flag value must be one of the answer options.`)
          }
        } else if (!Number.isFinite(Number(rule.value))) {
          errors.push(`${at}: flag rule needs a numeric value.`)
        }
      }
    }
  })
  return errors
}

// ── Section grouping & builder list operations (pure; no mutation) ──

export type SectionGroup = { label: string; items: { q: QuestionDraft; index: number }[] }

/** Group questions into ordered sections (order = first occurrence). */
export function groupBySection(questions: QuestionDraft[]): SectionGroup[] {
  const groups: SectionGroup[] = []
  const byLabel = new Map<string, SectionGroup>()
  questions.forEach((q, index) => {
    let g = byLabel.get(q.section_label)
    if (!g) {
      g = { label: q.section_label, items: [] }
      byLabel.set(q.section_label, g)
      groups.push(g)
    }
    g.items.push({ q, index })
  })
  return groups
}

/** Swap with the neighbour inside the same section; no-op (same ref) at edges. */
export function moveQuestion(questions: QuestionDraft[], key: string, dir: 'up' | 'down'): QuestionDraft[] {
  const idx = questions.findIndex((q) => q.question_key === key)
  if (idx < 0) return questions
  const section = questions[idx].section_label
  const within = questions
    .map((q, i) => ({ q, i }))
    .filter((x) => x.q.section_label === section)
  const pos = within.findIndex((x) => x.i === idx)
  const neighbour = dir === 'up' ? within[pos - 1] : within[pos + 1]
  if (!neighbour) return questions
  const next = [...questions]
  next[idx] = questions[neighbour.i]
  next[neighbour.i] = questions[idx]
  return next
}

/** Move a whole section block up/down; no-op (same ref) at edges. */
export function moveSection(questions: QuestionDraft[], label: string, dir: 'up' | 'down'): QuestionDraft[] {
  const groups = groupBySection(questions)
  const idx = groups.findIndex((g) => g.label === label)
  const target = dir === 'up' ? idx - 1 : idx + 1
  if (idx < 0 || target < 0 || target >= groups.length) return questions
  const reordered = [...groups]
  ;[reordered[idx], reordered[target]] = [reordered[target], reordered[idx]]
  return reordered.flatMap((g) => g.items.map((x) => x.q))
}

export function renameSection(questions: QuestionDraft[], from: string, to: string): QuestionDraft[] {
  return questions.map((q) => (q.section_label === from ? { ...q, section_label: to } : q))
}

export function deleteSection(questions: QuestionDraft[], label: string): QuestionDraft[] {
  return questions.filter((q) => q.section_label !== label)
}

/** New blank question (C/I/N-A default — the dominant type on these forms). */
export function makeQuestion(sectionLabel: string): QuestionDraft {
  return {
    question_key: crypto.randomUUID(),
    section_label: sectionLabel,
    label: '',
    type: 'checklist_cina',
    options: [],
    required: true,
    flag_rule: null,
  }
}
