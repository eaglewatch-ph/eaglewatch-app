// lib/post-inspections/default-template.ts
//
// The "standard" starter form, transcribed from ANE's live Google Form
// ("ANE Check / Logbook Audit Form", captured 2026-07-04 — see the PR2
// plan appendix for the verbatim source). Identity questions from the
// original (supervisor, area, shift, tower, post code, guard name) are
// NOT seeded: the app captures those structurally on filing (PR3).
// question_key values are assigned at insert time by the action.
//
// Deliberate divergences from the verbatim capture (owner, 2026-07-10;
// ANE's live form republished as v2 to match): the two "Supervisor
// visitation" count questions are dropped (supervisor presence is now
// proven structurally — every round is a GPS-verified submission, and
// the compliance matrix measures it), "Breaktime taken" keeps no flag
// rule (rounds early in the shift would fire false NO BREAKTIME
// warnings), and comments are optional.

import type { QuestionDraft } from './form'

export type SeedQuestion = Omit<QuestionDraft, 'question_key'>

const cina = (label: string): SeedQuestion => ({
  section_label: 'Equipment turnover',
  label,
  type: 'checklist_cina',
  options: [],
  required: true,
  flag_rule: { when: 'equals', value: 'incomplete', severity: 'serious' },
})

export const STANDARD_TEMPLATE_NAME = 'Post Inspection Form'

export const STANDARD_TEMPLATE_QUESTIONS: SeedQuestion[] = [
  { section_label: 'Basic information', label: 'Photo of guard and post', type: 'photo', options: [], required: true, flag_rule: null },
  { section_label: 'Post turnover', label: 'Time in', type: 'time', options: [], required: true, flag_rule: null },
  { section_label: 'Post turnover', label: 'Time out', type: 'time', options: [], required: false, flag_rule: null },
  { section_label: 'Post turnover', label: 'Minutes late', type: 'number', options: [], required: true, flag_rule: { when: 'gt', value: 15, severity: 'warning' } },
  cina('Radio status'),
  cina('Firearm'),
  cina('Stop and Go sign'),
  cina('Metal detector'),
  cina('Manual clicker'),
  cina('Podium'),
  cina('Tire clamp'),
  { section_label: 'Breaktime', label: 'Breaktime taken', type: 'choice', options: ['Less than 30 mins', 'More than 30 mins', 'NO BREAKTIME'], required: true, flag_rule: null },
  { section_label: 'Breaktime', label: 'With reliever?', type: 'yes_no', options: [], required: true, flag_rule: null },
  { section_label: 'Comments', label: 'Additional comments / observations', type: 'long_text', options: [], required: false, flag_rule: null },
]
