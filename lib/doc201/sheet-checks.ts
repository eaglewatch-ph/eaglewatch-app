// Pure: the "To check" list of the 201 files audit (#596): papers where HR's tracker sheet and the app disagree. The lines live in
// doc201_sheet_checks; which skip reasons of the originals upload become lines, how they read and when one counts as settled.

import type { OriginalsSkipReason } from './originals-plan'

/**
 * Plain wording of every skip reason that is listed; null = not listed (a guard who left or was not found, a paper the app does
 * not hold, an expired or undone one: nothing to settle against the sheet). The reasons with wording are exactly the ones
 * doc201_sheet_checks accepts (its CHECK, 20270326100000).
 */
export const SHEET_CHECK_LABELS = {
  expiry_differs: 'The app has a different expiry date',
  before_issue: "The sheet's passed date is before the app's issue date",
  verify_expiry: 'The sheet note says to verify the expiry',
  doubted: 'The re-audit did not find the original',
  expiry_misfit: 'The sheet expiry is blank, or does not fit the ORIGINAL Passed date',
  unreadable_date: 'A date in the sheet could not be read',
  original_in_future: "The sheet's ORIGINAL Passed date is in the future",
  name_differs: "The sheet and the app have different names for this guard code",
  left_in_sheet: null,
  not_found: null,
  left_in_app: null,
  no_document: null,
  expired: null,
  undone: null,
} as const satisfies Record<OriginalsSkipReason, string | null>

export type SheetCheckReason = {
  [K in OriginalsSkipReason]: (typeof SHEET_CHECK_LABELS)[K] extends string ? K : never
}[OriginalsSkipReason]

export const isSheetCheckReason = (reason: string): reason is SheetCheckReason =>
  Object.hasOwn(SHEET_CHECK_LABELS, reason) && SHEET_CHECK_LABELS[reason as OriginalsSkipReason] !== null

/** "The sheet is right" writes the sheet's expiry; every other disagreement is corrected in the sheet. */
export const offersSheetDate = (reason: SheetCheckReason): boolean => reason === 'expiry_differs'

/**
 * A date disagreement is over as soon as the app holds the sheet's date, before any later upload closes the line. Only for
 * expiry_differs: the other reasons are not about the two dates differing (a before_issue line has equal dates by construction).
 */
export function isSettled(line: { reason: SheetCheckReason; sheetExpiry: string | null }, appExpiry: string | null): boolean {
  return line.reason === 'expiry_differs' && line.sheetExpiry !== null && line.sheetExpiry === appExpiry
}

/** The part of an originals plan the sync reads. */
export interface SheetCheckPlan {
  toMark: { employeeId: string; docKey: string }[]
  already: { employeeId: string; docKey: string }[]
  skipped: {
    reason: OriginalsSkipReason
    employeeId: string | null
    docKey: string
    sheetExpiry: string | null
    passed: string | null
    appExpiry: string | null
  }[]
}

export interface SheetCheckSync {
  rows: { employee_id: string; doc_key: string; reason: SheetCheckReason; sheet_expiry: string | null; sheet_original_date: string | null; app_expiry: string | null }[]
  scope: { employee_id: string; doc_key: string }[]
}

/**
 * What one upload tells doc201_sheet_checks_sync. `scope` = every paper the sheet settles or disputes; an open line in scope that is
 * not in `rows` closes as agreed. Papers skipped for a reason with no wording say nothing about a disagreement and stay out of both,
 * except expired and undone: there the two dates agree. When the sheet lists a paper twice and one row agrees with the app, the paper
 * agrees: listing the other row would offer an outdated date as "the sheet is right".
 */
export function toSheetCheckSync(plan: SheetCheckPlan): SheetCheckSync {
  const key = (p: { employeeId: string | null; docKey: string }) => `${p.employeeId}|${p.docKey}`
  const agreed = new Map<string, { employee_id: string; doc_key: string }>()
  const agrees = (employeeId: string, docKey: string) => agreed.set(key({ employeeId, docKey }), { employee_id: employeeId, doc_key: docKey })
  for (const p of [...plan.toMark, ...plan.already]) agrees(p.employeeId, p.docKey)
  for (const p of plan.skipped) if (p.employeeId && (p.reason === 'expired' || p.reason === 'undone')) agrees(p.employeeId, p.docKey)

  const rows = new Map<string, SheetCheckSync['rows'][number]>()
  for (const p of plan.skipped) {
    if (!p.employeeId || !isSheetCheckReason(p.reason) || agreed.has(key(p)) || rows.has(key(p))) continue
    rows.set(key(p), {
      employee_id: p.employeeId, doc_key: p.docKey, reason: p.reason,
      sheet_expiry: p.sheetExpiry, sheet_original_date: p.passed, app_expiry: p.appExpiry,
    })
  }
  return {
    rows: [...rows.values()],
    scope: [...agreed.values(), ...[...rows.values()].map(({ employee_id, doc_key }) => ({ employee_id, doc_key }))],
  }
}
