import { describe, expect, it } from 'vitest'
import {
  CINA_CHOICES, deleteSection, evaluateFlagRule, flagRuleSummary, flagValueChoices,
  groupBySection, makeQuestion, moveQuestion, moveSection,
  QUESTION_TYPE_META, renameSection, validateQuestions,
  type QuestionDraft,
} from './form'

const q = (over: Partial<QuestionDraft>): QuestionDraft => ({
  question_key: over.question_key ?? crypto.randomUUID(),
  section_label: 'S1',
  label: 'Label',
  type: 'short_text',
  options: [],
  required: true,
  flag_rule: null,
  ...over,
})

describe('validateQuestions', () => {
  it('rejects an empty list', () => {
    expect(validateQuestions([])).toEqual(['Add at least one question.'])
  })
  it('accepts a minimal valid list', () => {
    expect(validateQuestions([q({})])).toEqual([])
  })
  it('rejects blank labels', () => {
    expect(validateQuestions([q({ label: '  ' })]).join(' ')).toMatch(/label is required/)
  })
  it('rejects choice with fewer than 2 options / blank / duplicate options', () => {
    expect(validateQuestions([q({ type: 'choice', options: ['only'] })]).join(' ')).toMatch(/at least 2/)
    expect(validateQuestions([q({ type: 'choice', options: ['a', ' '] })]).join(' ')).toMatch(/at least 2 non-empty/)
    expect(validateQuestions([q({ type: 'choice', options: ['a', 'a'] })]).join(' ')).toMatch(/unique/)
  })
  it('rejects flag operators invalid for the type', () => {
    expect(validateQuestions([q({ type: 'photo', flag_rule: { when: 'equals', value: 'x', severity: 'warning' } })]).join(' ')).toMatch(/not valid/)
    expect(validateQuestions([q({ type: 'checklist_cina', flag_rule: { when: 'gt', value: 1, severity: 'warning' } })]).join(' ')).toMatch(/not valid/)
  })
  it('rejects equals-values outside the answer choices', () => {
    expect(validateQuestions([q({ type: 'checklist_cina', flag_rule: { when: 'equals', value: 'broken', severity: 'serious' } })]).join(' ')).toMatch(/one of the answer options/)
    expect(validateQuestions([q({ type: 'choice', options: ['a', 'b'], flag_rule: { when: 'equals', value: 'c', severity: 'warning' } })]).join(' ')).toMatch(/one of the answer options/)
  })
  it('accepts the spec examples', () => {
    expect(validateQuestions([
      q({ type: 'checklist_cina', flag_rule: { when: 'equals', value: 'incomplete', severity: 'serious' } }),
      q({ type: 'number', flag_rule: { when: 'gt', value: 15, severity: 'warning' } }),
    ])).toEqual([])
  })
  it('rejects non-numeric values on numeric operators and duplicate keys', () => {
    expect(validateQuestions([q({ type: 'number', flag_rule: { when: 'gt', value: 'abc', severity: 'warning' } })]).join(' ')).toMatch(/numeric/)
    const dup = q({ question_key: 'k1' })
    expect(validateQuestions([dup, q({ question_key: 'k1' })]).join(' ')).toMatch(/duplicate/)
  })
  it('rejects a non-numeric value on a number question using equals', () => {
    expect(validateQuestions([q({ type: 'number', flag_rule: { when: 'equals', value: 'abc', severity: 'warning' } })]).join(' ')).toMatch(/numeric/)
  })
  it('accepts a numeric value on a number question using equals', () => {
    expect(validateQuestions([q({ type: 'number', flag_rule: { when: 'equals', value: 15, severity: 'warning' } })])).toEqual([])
  })
  it('accepts a choice question with a valid flag_rule equals an option (regression)', () => {
    expect(validateQuestions([
      q({ type: 'choice', options: ['a', 'b'], flag_rule: { when: 'equals', value: 'a', severity: 'warning' } }),
    ])).toEqual([])
  })
})

describe('evaluateFlagRule', () => {
  it('never flags empty answers', () => {
    expect(evaluateFlagRule({ when: 'equals', value: 'incomplete', severity: 'serious' }, '')).toBe(false)
    expect(evaluateFlagRule({ when: 'gt', value: 15, severity: 'warning' }, null)).toBe(false)
  })
  it('equals / not_equals compare as strings', () => {
    expect(evaluateFlagRule({ when: 'equals', value: 'incomplete', severity: 'serious' }, 'incomplete')).toBe(true)
    expect(evaluateFlagRule({ when: 'not_equals', value: 'yes', severity: 'warning' }, 'no')).toBe(true)
  })
  it('numeric operators coerce', () => {
    expect(evaluateFlagRule({ when: 'gt', value: 15, severity: 'warning' }, '16')).toBe(true)
    expect(evaluateFlagRule({ when: 'gt', value: 15, severity: 'warning' }, '15')).toBe(false)
    expect(evaluateFlagRule({ when: 'lte', value: 5, severity: 'warning' }, '4')).toBe(true)
    expect(evaluateFlagRule({ when: 'gt', value: 15, severity: 'warning' }, 'abc')).toBe(false)
  })
})

describe('flagValueChoices / flagRuleSummary', () => {
  it('offers canonical tokens per type', () => {
    expect(flagValueChoices({ type: 'checklist_cina', options: [] })).toEqual([...CINA_CHOICES])
    expect(flagValueChoices({ type: 'choice', options: ['A', 'B'] })?.map((c) => c.value)).toEqual(['A', 'B'])
    expect(flagValueChoices({ type: 'number', options: [] })).toBeNull()
  })
  it('summarises with labels', () => {
    expect(flagRuleSummary(q({ type: 'checklist_cina', flag_rule: { when: 'equals', value: 'incomplete', severity: 'serious' } }))).toBe('Serious when answer is Incomplete')
    expect(flagRuleSummary(q({ type: 'number', flag_rule: { when: 'gt', value: 15, severity: 'warning' } }))).toBe('Warning when answer > 15')
    expect(flagRuleSummary(q({}))).toBeNull()
  })
  it('falls back to String(value) when no option matches', () => {
    expect(flagRuleSummary(q({ type: 'choice', options: ['a', 'b'], flag_rule: { when: 'equals', value: 'zzz', severity: 'warning' } }))).toBe('Warning when answer is zzz')
  })
  it('filters out blank/whitespace-only choice options', () => {
    expect(flagValueChoices({ type: 'choice', options: ['a', '', '  ', 'b'] })?.map((c) => c.value)).toEqual(['a', 'b'])
  })
})

describe('list operations', () => {
  const a = q({ question_key: 'a', section_label: 'S1' })
  const b = q({ question_key: 'b', section_label: 'S1' })
  const c = q({ question_key: 'c', section_label: 'S2' })
  const d = q({ question_key: 'd', section_label: 'S2' })
  const list = [a, b, c, d]

  it('groups by section preserving order', () => {
    const g = groupBySection(list)
    expect(g.map((x) => x.label)).toEqual(['S1', 'S2'])
    expect(g[0].items.map((x) => x.q.question_key)).toEqual(['a', 'b'])
    expect(g[1].items.map((x) => x.index)).toEqual([2, 3])
  })
  it('moves a question within its section only', () => {
    expect(moveQuestion(list, 'b', 'up').map((x) => x.question_key)).toEqual(['b', 'a', 'c', 'd'])
    expect(moveQuestion(list, 'b', 'down')).toBe(list) // edge of section: no-op
    expect(moveQuestion(list, 'c', 'up')).toBe(list)   // edge of section: no-op
  })
  it('moves a whole section', () => {
    expect(moveSection(list, 'S2', 'up').map((x) => x.question_key)).toEqual(['c', 'd', 'a', 'b'])
    expect(moveSection(list, 'S1', 'up')).toBe(list)
  })
  it('renames a section on all members', () => {
    expect(renameSection(list, 'S1', 'Renamed').filter((x) => x.section_label === 'Renamed')).toHaveLength(2)
  })
  it('deletes a whole section', () => {
    expect(deleteSection(list, 'S1').map((x) => x.question_key)).toEqual(['c', 'd'])
  })
  it('makeQuestion produces a valid default', () => {
    const made = makeQuestion('New section')
    expect(made.section_label).toBe('New section')
    expect(made.type).toBe('checklist_cina')
    expect(validateQuestions([{ ...made, label: 'x' }])).toEqual([])
  })
  it('every question type has meta', () => {
    expect(Object.keys(QUESTION_TYPE_META)).toHaveLength(8)
  })
})
