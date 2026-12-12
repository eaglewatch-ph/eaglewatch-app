import { describe, it, expect } from 'vitest'
import { SA_FIX_LABELS, SA_DIALOG_COPY, SA_REQUEST_WORDS } from '@/lib/sa-payroll/corrections/sa-wording'
import { REQUEST_ERRORS, REVIEW_ERRORS } from '@/lib/sa-payroll/corrections/request-messages'
import { CORRECTIONS_PAGE_PATH, CORRECTION_ADMIN_PATHS } from '@/lib/sa-payroll/corrections/revalidate-paths'
import { KINDS_FOR_OPEN } from '@/lib/sa-payroll/corrections/rules'
import { CORRECTION_KINDS } from '@/lib/sa-payroll/corrections/types'

describe('sa-wording', () => {
  it('a Start with no End: the four SA-worded fixes, exactly', () => {
    expect(SA_FIX_LABELS.unpaired_start).toEqual({
      add_end: 'I forgot to file my End — it was at …',
      correct_time: 'My Start time was wrong — it should be …',
      mark_day_off: "I wasn't on duty / it was my day off",
      trash: 'This Start was filed by mistake',
    })
  })
  it('an End with no Start: the three SA-worded fixes, exactly', () => {
    expect(SA_FIX_LABELS.orphan_end).toEqual({
      add_start: 'I forgot to file my Start — it was at …',
      correct_time: 'My End time was wrong — it should be …',
      trash: 'This End was filed by mistake',
    })
  })
  it('has a label for every fix the rules offer, and none the rules do not', () => {
    for (const open of ['unpaired_start', 'orphan_end'] as const) {
      expect(Object.keys(SA_FIX_LABELS[open]).sort()).toEqual([...KINDS_FOR_OPEN[open]].sort())
    }
  })
  it('dialog copy', () => {
    expect(SA_DIALOG_COPY.title).toBe('Request a correction')
    expect(SA_DIALOG_COPY.submit).toBe('Send request')
    expect(SA_DIALOG_COPY.note).toBe('A reviewer will check this before anything changes. You still can\'t submit this period until the sound-off is fixed.')
  })
})

describe('SA_REQUEST_WORDS', () => {
  it('has wording for every correction kind (a new kind cannot ship without it)', () => {
    expect(Object.keys(SA_REQUEST_WORDS).sort()).toEqual([...CORRECTION_KINDS].sort())
  })
})

describe('shared constants', () => {
  it('revalidate paths', () => {
    expect(CORRECTION_ADMIN_PATHS).toEqual([
      '/dashboard/reports/admin/sa-payroll',
      '/dashboard/reports/admin/sa-payroll/compliance',
      '/dashboard/reports/admin/sa-payroll/open-duties',
    ])
    expect(CORRECTIONS_PAGE_PATH).toBe('/dashboard/reports/admin/sa-payroll/corrections')
  })
  it('message tables carry the exact fixed strings', () => {
    expect(REQUEST_ERRORS.alreadyWaiting).toBe('You already have a correction request waiting for this sound-off.')
    expect(REQUEST_ERRORS.tooMany).toBe('You already have 10 correction requests waiting. Wait for a reviewer to decide some, or cancel one.')
    expect(REVIEW_ERRORS.noteRequired).toBe('Add a note so the SA knows why.')
    expect(REVIEW_ERRORS.requestOutOfDateRejectNote).toBe('Sound-off changed — please request again.')
  })
})
