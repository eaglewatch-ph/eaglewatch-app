import { describe, expect, it } from 'vitest'
import { validateQuestions } from './form'
import { STANDARD_TEMPLATE_NAME, STANDARD_TEMPLATE_QUESTIONS } from './default-template'

describe('standard starter template', () => {
  const withKeys = STANDARD_TEMPLATE_QUESTIONS.map((q, i) => ({ ...q, question_key: `k${i}` }))
  it('passes validation once keys are assigned', () => {
    expect(validateQuestions(withKeys)).toEqual([])
  })
  it('matches the ANE form shape (v2, 2026-07-10 revision)', () => {
    expect(STANDARD_TEMPLATE_NAME).toBe('Post Inspection Form')
    expect(STANDARD_TEMPLATE_QUESTIONS).toHaveLength(14)
    expect(STANDARD_TEMPLATE_QUESTIONS.filter((q) => q.type === 'checklist_cina')).toHaveLength(7)
    const sections = [...new Set(STANDARD_TEMPLATE_QUESTIONS.map((q) => q.section_label))]
    expect(sections).toEqual([
      'Basic information', 'Post turnover', 'Equipment turnover',
      'Breaktime', 'Comments',
    ])
    // Spec's own flag-rule examples are represented:
    expect(STANDARD_TEMPLATE_QUESTIONS.find((q) => q.label === 'Minutes late')?.flag_rule)
      .toEqual({ when: 'gt', value: 15, severity: 'warning' })
    expect(STANDARD_TEMPLATE_QUESTIONS.find((q) => q.label === 'Firearm')?.flag_rule)
      .toEqual({ when: 'equals', value: 'incomplete', severity: 'serious' })
    // 2026-07-10 revision guarantees:
    expect(STANDARD_TEMPLATE_QUESTIONS.some((q) => q.section_label === 'Supervisor visitation')).toBe(false)
    expect(STANDARD_TEMPLATE_QUESTIONS.find((q) => q.label === 'Breaktime taken')?.flag_rule).toBeNull()
    expect(STANDARD_TEMPLATE_QUESTIONS.find((q) => q.label === 'Additional comments / observations')?.required).toBe(false)
  })
})
