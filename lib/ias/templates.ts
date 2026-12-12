// lib/ias/templates.ts
//
// Hard-coded IAS narrative templates organized by common-offense category.
// Phase 1.5 will swap this for a `discipline_offenses` DB lookup; the shape
// is intentionally compatible.

export type IasTemplate = {
  id: string
  label: string
  offense: string
  who: string
  what: string
  where: string
  when: string
  why: string
}

export const IAS_TEMPLATES: readonly IasTemplate[] = [
  {
    id: 'awol_no_notif',
    label: 'AWOL — no notification',
    offense: 'Absence without leave — failure to notify supervisor',
    who: '[Guard name]',
    what: 'Did not report for assigned shift; no advance notice.',
    where: '[Detachment / post name]',
    when: '[Date and shift time]',
    why: 'Pending guard explanation. No proof of incapacity or emergency presented.',
  },
  {
    id: 'late_report',
    label: 'Late report for duty',
    offense: 'Tardiness — late report for duty',
    who: '[Guard name]',
    what: 'Reported [X hours / minutes] after scheduled shift start.',
    where: '[Detachment / post name]',
    when: '[Date and shift time]',
    why: '[Stated reason — verify against time of texted/called supervisor]',
  },
  {
    id: 'no_3rd_day_update',
    label: 'Missing 3rd-day leave updates',
    offense: 'Failure to file required 3rd-day leave updates during leave',
    who: '[Guard name]',
    what: 'Did not contact supervisor on days [list dates] as required for leave longer than 3 days.',
    where: 'Leave from [start] to [end]',
    when: '[Specific 3rd-day report dates missed]',
    why: "[Guard's explanation if any]",
  },
  {
    id: 'incomplete_uniform',
    label: 'Incomplete uniform / PPE',
    offense: 'Reported for duty with incomplete uniform / PPE',
    who: '[Guard name]',
    what: 'Reported lacking [specify: cap / nameplate / shoulder cord / PPE item].',
    where: '[Detachment / post name]',
    when: '[Date and shift time]',
    why: '[Reason given]',
  },
  {
    id: 'sleeping_on_post',
    label: 'Sleeping on post',
    offense: 'Sleeping on post during duty hours',
    who: '[Guard name]',
    what: 'Observed sleeping at post by [observer name/role] during active duty.',
    where: '[Specific post location]',
    when: '[Date and time observed]',
    why: "[Guard's explanation if any — note this is a major offense]",
  },
  {
    id: 'chronic_arrival',
    label: 'Chronic failure to report (arrival)',
    offense: 'Chronic failure to report / confirm arrival for duty',
    who: '[Guard name]',
    what: 'Failed to confirm arrival for duty on multiple occasions within the review window.',
    where: '[Detachment / post name]',
    when: '[Window of dates]',
    why: '[To be filled by the guard during investigation]',
  },
  {
    id: 'other',
    label: 'Other (blank template)',
    offense: '',
    who: '',
    what: '',
    where: '',
    when: '',
    why: '',
  },
] as const
