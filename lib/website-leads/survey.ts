// lib/website-leads/survey.ts
// Site-survey breadcrumb (`meta.survey`) + the daily-reminder due-window selector.
// `meta.survey_reminded_for` records the survey date a reminder has already
// fired for, so the daily cron sends at most once per scheduled date.
export type SurveyMeta = { date: string; note: string | null; at: string; by: string | null }

export function readSurvey(meta: Record<string, unknown> | null | undefined): SurveyMeta | null {
  const m = (meta ?? {}) as { survey?: unknown }
  const v = m.survey
  if (!v || typeof v !== 'object') return null
  const o = v as Partial<SurveyMeta>
  if (typeof o.date !== 'string' || !o.date) return null
  return { date: o.date, note: o.note ?? null, at: o.at ?? '', by: o.by ?? null }
}

export function isSurveyScheduled(meta: Record<string, unknown> | null | undefined): boolean {
  return readSurvey(meta) != null
}

export function markSurveyScheduled(
  meta: Record<string, unknown> | null | undefined,
  survey: SurveyMeta,
): Record<string, unknown> {
  const next = { ...((meta ?? {}) as Record<string, unknown>), survey }
  delete (next as { survey_reminded_for?: unknown }).survey_reminded_for // re-arm on (re)schedule
  return next
}

export function clearSurvey(meta: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const next = { ...((meta ?? {}) as Record<string, unknown>) }
  delete (next as { survey?: unknown }).survey
  delete (next as { survey_reminded_for?: unknown }).survey_reminded_for
  return next
}

/** Signed day delta from `fromYmd` to `toYmd` (both 'yyyy-mm-dd'); noon-UTC anchored (DST-safe). */
export function daysBetweenDateStrings(fromYmd: string, toYmd: string): number {
  const a = Date.parse(fromYmd + 'T12:00:00Z')
  const b = Date.parse(toYmd + 'T12:00:00Z')
  return Math.round((b - a) / 86400000)
}

export type SurveyDue = { id: string; date: string; note: string | null; daysUntil: number }

/** Rows whose scheduled survey falls within [today, today+leadDays] and has not
 *  already been reminded for that exact date. Soonest-first. */
export function selectSurveysDue(
  rows: readonly { id: string; meta: Record<string, unknown> | null }[],
  opts: { today: string; leadDays: number },
): SurveyDue[] {
  const out: SurveyDue[] = []
  for (const r of rows) {
    const survey = readSurvey(r.meta)
    if (!survey) continue
    const remindedFor = (r.meta as { survey_reminded_for?: unknown } | null)?.survey_reminded_for
    if (remindedFor === survey.date) continue
    const daysUntil = daysBetweenDateStrings(opts.today, survey.date)
    if (daysUntil < 0 || daysUntil > opts.leadDays) continue
    out.push({ id: r.id, date: survey.date, note: survey.note, daysUntil })
  }
  out.sort((a, b) => a.daysUntil - b.daysUntil)
  return out
}
