// lib/ai-grammar/budget-resume.ts
//
// When a budget-paused AI check starts again. Spec §17.1 O2: at the cap new AI calls pause "until the 1st of the next PHT
// month (automatic resume)"; the SQL side measures spend by the same PHT calendar month (ai_grammar_pht_month_bounds,
// month_to = first of next month, PHT). Pure — the caller passes the PHT day (server-side todayPHT / getRequestTodayPHT),
// so no clock is read here and the same value is safe to hand to a client as a plain string.
import { monthBoundsPHT } from '@/lib/datetime/pht'

/** The PHT calendar day (YYYY-MM-DD) the paused budget resumes: the 1st of the month AFTER `todayPht`'s month. */
export function budgetResumeDate(todayPht: string): string {
  return monthBoundsPHT(todayPht.slice(0, 7)).to
}
