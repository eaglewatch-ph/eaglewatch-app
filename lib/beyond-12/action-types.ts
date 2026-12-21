// Result shapes of the Beyond 12 server actions. Types only: a 'use server' file may export nothing but async functions.

export type Beyond12ActionState = {
  /** Plain English, always set on a failure (a queued report shows it long after the form is gone). */
  error?: string
  /** 'invalid' = Final refused (the field names are in `missing`); 'duplicate' = the same guard/date/type is already filed;
   *  'guard_moved' = the picked guard is no longer on this detachment (`missing` = ['guard_id']);
   *  'rate_limit_exceeded' = the hourly cap (the offline replay reads it to hold the rest of the backlog, #304). */
  code?: 'invalid' | 'duplicate' | 'guard_moved' | 'rate_limit_exceeded'
  /** Database field names (`time_out_at`, `recalled_guard_id` ...). */
  missing?: string[]
  duplicateId?: string
  /** Seconds until a rate limit refills. The offline replay treats an error as transient (keeps the queued report) ONLY when this is set. */
  retryAfter?: number
}

export type Beyond12GuardHit = {
  id: string
  full_name: string
  guard_code: string | null
  detachment_id: string | null
  detachment_name: string | null
  in_detachment: boolean
}

/** What the form sends back when "Open it" is not enough: a guard moved on, the report changed under them, etc. */
export const BEYOND_12_MESSAGES = {
  retry: 'Could not save this report. Please try again.',
  noCoverage: 'You no longer cover this detachment.',
  guardMoved: 'This guard is no longer on this detachment. Pick the guard again, or check which detachment the guard is on now.',
  stale: 'Someone else changed this report. Reload to see it.',
  locked: 'Both departments have acknowledged this report. Ask an admin to reopen it.',
  legacy: 'This is an old guard report. It cannot be changed.',
  duplicate: 'A report for this guard on this date already exists. Open the report list to check it.',
  ackDenied: 'Only Post Deployment or Manhour can acknowledge this.',
  ackStale: 'This report changed. Review it again.',
  notFinal: 'This report is not final yet. It can be acknowledged once it is completed as Final.',
  reopenDenied: 'Only an admin can reopen a report.',
  reopenReason: 'Give a reason of at least 5 characters.',
  reopenTooLong: 'Keep the reason to 500 characters or fewer.',
} as const

/** Shown to a guard on the retired self-filing page and above their own old reports. */
export const BEYOND_12_GUARD_MESSAGE = 'Guards no longer file this report. Tell your Supervisor or SIC — they file it in EagleWatch.'
