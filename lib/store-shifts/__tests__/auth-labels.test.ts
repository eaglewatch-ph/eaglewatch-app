import { describe, it, expect } from 'vitest'
import {
  AUTH_LABELS, manHoursHint, idofPostsOnLabel, idofPostsWeekLabel,
  temporaryNote, closedStoresNote, relieversHint,
} from '../auth-labels'

describe('auth-labels', () => {
  it('carries the owner-decided wording', () => {
    expect(AUTH_LABELS.scheduledManHours).toBe('Scheduled (duty windows)')
    expect(AUTH_LABELS.authorizedManHours).toBe('Authorized man-hrs (IDOF ledger)')
    expect(AUTH_LABELS.authorizedHeadcount).toBe('Authorized (permanent IDOF)')
    expect(AUTH_LABELS.headcountTip).toBe("Permanent IDOF only. Manpower's 'Required Guards' also counts temporary IDOFs.")
  })

  it('names the store-row headcount, which is always today', () => {
    expect(AUTH_LABELS.authorizedToday).toBe('Authorized today (permanent IDOF)')
    expect(AUTH_LABELS.authorizedTodayCsv).toBe('Authorized today')
  })

  it('labels the same-day and weekly post counts with the long date', () => {
    expect(idofPostsOnLabel('2026-09-01')).toBe('IDOF posts on Sep 1, 2026')
    expect(idofPostsWeekLabel('2026-09-01')).toBe('IDOF posts in the week of Sep 1, 2026')
  })

  it('hints name the date and the basis', () => {
    expect(manHoursHint('2026-09-01')).toContain('permanent IDOF lines on Sep 1, 2026')
    expect(relieversHint('as of Sep 1, 2026')).toBe(
      'Net Required Reliever = daily authorized regular (permanent) ÷ work-rest ratio (per store). Authorized as of Sep 1, 2026.',
    )
  })

  it('temporaryNote: null when nothing was left out, otherwise says what', () => {
    expect(temporaryNote({ augment: 0, reduce: 0, stores: 0 })).toBeNull()
    expect(temporaryNote({ augment: 2, reduce: 1, stores: 3 })).toBe(
      'Not included: +2 temporary augmentation (tenant-paid) · −1 temporary reduction · 3 stores',
    )
    expect(temporaryNote({ augment: 1, reduce: 0, stores: 1 })).toBe(
      'Not included: +1 temporary augmentation (tenant-paid) · 1 store',
    )
  })

  it('closedStoresNote: counts closures that are included vs left out', () => {
    expect(closedStoresNote(0, 0)).toBeNull()
    expect(closedStoresNote(1, 0)).toBe('Includes 1 store closed since this date.')
    expect(closedStoresNote(2, 3)).toBe(
      'Includes 2 stores closed since this date. 3 closed stores have no termination date and are left out.',
    )
    expect(closedStoresNote(0, 1)).toBe('1 closed store has no termination date and is left out.')
    expect(closedStoresNote(0, 0, 1)).toBe('1 store was closed on that date (it reopened later) and is left out.')
    expect(closedStoresNote(0, 0, 2)).toBe('2 stores were closed on that date (they reopened later) and are left out.')
    expect(closedStoresNote(1, 1, 2)).toBe(
      'Includes 1 store closed since this date. 1 closed store has no termination date and is left out. 2 stores were closed on that date (they reopened later) and are left out.',
    )
  })
})
