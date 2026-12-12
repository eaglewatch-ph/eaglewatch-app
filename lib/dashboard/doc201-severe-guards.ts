// Reader for the doc201-severe-guards anomaly rule: thin wrapper over the
// doc201_severe_by_guard RPC (migration 20260727210000_doc201_severe_by_guard,
// widened to seven doc types by 20260805120000_doc201_medical_docs).
//
// Threshold rationale: year-plus lapses are the MAJORITY state — 1,093 guards
// carry at least one, spread across 200+ detachments — so a rule on "has a
// year-plus lapse" would fire on nearly every site and mean nothing.
// Thresholding on the COUNT of year-plus docs per guard is what makes this an
// anomaly.
//
// The old note here promised to "revisit when the maximum grows". It has:
// adding APE + Chest PA took the maximum from 6 to 8 (one guard reaches 8/8).
// Measured against the 2026-07-23 export before importing it, the cohort at
// each candidate threshold is:
//
//   >= 5  ->  89 guards   (was 74 at six types)
//   >= 6  ->  14 guards
//
// 5 stays. >= 6 collapses the cohort to 14 and would drop genuinely-abandoned
// files; 89 is still a chase list a person can work through. What is retired
// is the old EQUIVALENCE, not the number: >= 5 used to coincide exactly with
// "every document this guard has is dead", and no longer does. The copy on the
// rule and its drill page was reworded to stop claiming otherwise.
export const DOC201_SEVERE_DOCS_THRESHOLD = 5

export type Doc201SevereGuardRow = {
  employeeId: string
  fullName: string
  guardCode: string | null
  detachmentId: string | null
  detachmentName: string
  employeeStatus: string
  severeDocs: number
  worstDaysOverdue: number
}

export async function getSevereDoc201Guards(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  today: string,
  threshold = DOC201_SEVERE_DOCS_THRESHOLD,
): Promise<Doc201SevereGuardRow[]> {
  const { data, error } = await supabase.rpc('doc201_severe_by_guard', {
    p_today: today,
    p_min_severe: threshold,
  })
  if (error) throw new Error(`doc201_severe_by_guard failed: ${error.message}`)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((data ?? []) as any[]).map((r) => ({
    employeeId: r.employee_id as string,
    fullName: r.full_name as string,
    guardCode: (r.guard_code ?? null) as string | null,
    detachmentId: (r.detachment_id ?? null) as string | null,
    detachmentName: r.detachment_name as string,
    employeeStatus: r.employee_status as string,
    severeDocs: Number(r.severe_docs),
    worstDaysOverdue: Number(r.worst_days_overdue),
  }))
}
