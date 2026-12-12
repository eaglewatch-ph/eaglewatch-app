// lib/sa-payroll/corrections/sa-wording.ts
// CLIENT-SAFE constants. How the Fix dialog words the fixes when the person asking is the Security Assistant themself
// (wording: 'sa'). Keyed by the open duty's kind, then by CorrectionKind; the keys are exactly the fixes KINDS_FOR_OPEN offers
// (a test pins that), so the SA never sees an option the reviewer's rules would refuse. The "…" is where the date + time
// inputs sit.

import type { CorrectionKind, OpenKind } from './types'

export const SA_FIX_LABELS: Record<OpenKind, Partial<Record<CorrectionKind, string>>> = {
  // a Start with no End
  unpaired_start: {
    add_end: 'I forgot to file my End — it was at …',
    correct_time: 'My Start time was wrong — it should be …',
    mark_day_off: "I wasn't on duty / it was my day off",
    trash: 'This Start was filed by mistake',
  },
  // an End with no Start
  orphan_end: {
    add_start: 'I forgot to file my Start — it was at …',
    correct_time: 'My End time was wrong — it should be …',
    trash: 'This End was filed by mistake',
  },
}

export const SA_DIALOG_COPY = {
  title: 'Request a correction',
  submit: 'Send request',
  note: "A reviewer will check this before anything changes. You still can't submit this period until the sound-off is fixed.",
} as const

/** What a request asked for, in the SA list ("Add an End at 8:00 PM"). Keys are every CorrectionKind (a test pins that). */
export const SA_REQUEST_WORDS: Record<CorrectionKind, string> = {
  correct_time: 'Correct the time', add_end: 'Add an End', add_start: 'Add a Start', mark_day_off: 'Mark as a day off', trash: 'Move to Trash',
}
