// lib/sa-payroll/assigned-stores-note.ts
//
// The one wording for "this is today's list, not that day's plan" (assigned-stores.ts keeps no history). Its own tiny module so the day page
// panel and the printed A2 both carry it, screen and paper cannot drift, and the PDF does not import the loader.
export const CURRENT_ASSIGNMENT_NOTE = 'Currently assigned stores. The assignment list keeps no history, so for a past day this is today’s list, not that day’s plan.'
