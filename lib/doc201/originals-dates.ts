// Pure: which new expiry dates the "Originals received" upload would load from HR's sheet, and which it holds back and why. It
// reads the originals plan, whose rows have already been through the name, left, unreadable, future, misfit, verify-note and
// doubted tests. The writer (doc201_sheet_date_apply) checks again under its own locks; this decides what is offered to it.

import type { OriginalsPlan, OriginalsRecord, OriginalsSkipReason } from './originals-plan'
import type { OriginalsDocKey } from './originals-sheet'

/** In the order they are tested. */
export const SHEET_DATE_HELD_REASONS = ['two_dates', 'pending_renewal', 'approved_renewal', 'app_right', 'before_issue'] as const
export type SheetDateHeldReason = (typeof SHEET_DATE_HELD_REASONS)[number]

export const SHEET_DATE_HELD_LABELS: Record<SheetDateHeldReason, string> = {
  two_dates: 'The sheet lists two different new dates',
  pending_renewal: 'A renewal is waiting for review',
  approved_renewal: "The app's date is from an approved renewal",
  app_right: 'Marked "the app is right" for these dates',
  before_issue: "The sheet expiry is on or before the app's issue date",
}

interface Paper {
  employeeId: string
  docKey: OriginalsDocKey
  guardCode: string
  guardName: string
}

export interface SheetDateChange extends Paper {
  /** The record the preview read: both null = the app has none. */
  generation: string | null
  appExpiry: string | null
  sheetExpiry: string
  /** The new date is before today. */
  expired: boolean
}

export interface SheetDateHeld extends Paper {
  reason: SheetDateHeldReason
  appExpiry: string | null
  sheetExpiry: string
  /** two_dates only. */
  otherSheetExpiry?: string
}

export interface SheetDates {
  toChange: SheetDateChange[]
  held: SheetDateHeld[]
}

/** Rows that are not about this guard's paper: what they say about its date settles nothing. */
const NOT_THIS_GUARD = new Set<OriginalsSkipReason>(['left_in_sheet', 'not_found', 'left_in_app', 'name_differs'])

const paperOf = (p: { employeeId: string | null; docKey: string }) => `${p.employeeId}:${p.docKey}`

export function planSheetDates(input: {
  plan: OriginalsPlan
  records: OriginalsRecord[]
  /** The date HR approved (latestApprovedExpiry), keyed `${employeeId}:${docKey}`. */
  approved: ReadonlyMap<string, string>
  /** Papers with a renewal waiting: pending, or approved and still being applied. */
  pending: { employeeId: string; docKey: string }[]
  /** Open To check lines answered "the app is right". */
  appRight: { employeeId: string; docKey: string; sheetExpiry: string | null; appExpiry: string | null }[]
  today: string
}): SheetDates {
  const { plan } = input
  const records = new Map(input.records.map((r) => [paperOf(r), r]))
  const pending = new Set(input.pending.map(paperOf))

  // A paper any row agrees on is not changed, whatever its other rows say.
  const agreed = new Set<string>(plan.toMark.map(paperOf))
  for (const p of plan.already) if (p.sheetExpiry === p.appExpiry) agreed.add(paperOf(p))
  for (const s of plan.skipped) {
    if (s.employeeId && !NOT_THIS_GUARD.has(s.reason) && s.sheetExpiry !== null && s.sheetExpiry === s.appExpiry) agreed.add(paperOf(s))
  }

  const candidates = new Map<string, Paper & { sheetExpiry: string; otherSheetExpiry?: string }>()
  const offer = (p: Paper, sheetExpiry: string | null | undefined) => {
    if (!sheetExpiry || agreed.has(paperOf(p))) return
    const seen = candidates.get(paperOf(p))
    if (!seen) candidates.set(paperOf(p), { ...p, sheetExpiry })
    else if (seen.sheetExpiry !== sheetExpiry) seen.otherSheetExpiry = sheetExpiry
  }
  for (const s of plan.skipped) {
    if (s.employeeId && (s.reason === 'no_document' || s.reason === 'expiry_differs')) {
      offer({ employeeId: s.employeeId, docKey: s.docKey, guardCode: s.guardCode, guardName: s.appName ?? s.name }, s.sheetExpiry)
    }
  }
  for (const p of plan.already) {
    const who = { employeeId: p.employeeId, docKey: p.docKey, guardCode: p.guardCode, guardName: p.guardName }
    offer(who, p.sheetExpiry)
    offer(who, p.otherSheetExpiry)
  }

  const toChange: SheetDateChange[] = []
  const held: SheetDateHeld[] = []
  for (const [key, { sheetExpiry, otherSheetExpiry, ...paper }] of candidates) {
    const record = records.get(key)
    // No version to compare the save against: not offered.
    if (record && !record.generation) continue
    const appExpiry = record?.expiryDate ?? null
    const hold = (reason: SheetDateHeldReason) => {
      held.push({ ...paper, reason, appExpiry, sheetExpiry, ...(otherSheetExpiry ? { otherSheetExpiry } : {}) })
    }
    if (otherSheetExpiry) hold('two_dates')
    else if (pending.has(key)) hold('pending_renewal')
    else if (appExpiry !== null && input.approved.get(key) === appExpiry) hold('approved_renewal')
    else if (input.appRight.some((a) => paperOf(a) === key && a.sheetExpiry === sheetExpiry && a.appExpiry === appExpiry)) hold('app_right')
    else if (record?.issueDate && record.issueDate >= sheetExpiry) hold('before_issue')
    else toChange.push({ ...paper, generation: record?.generation ?? null, appExpiry, sheetExpiry, expired: sheetExpiry < input.today })
  }
  return { toChange, held }
}

/**
 * The records with the new dates in memory, to plan the originals a second time for the preview: the version is kept (the save
 * carries a received receipt to the new one), and a paper the app does not hold yet gets a stand-in.
 */
export function withDatesApplied(records: OriginalsRecord[], toChange: SheetDateChange[]): OriginalsRecord[] {
  const next = new Map(records.map((r) => [paperOf(r), r]))
  for (const c of toChange) {
    const record = next.get(paperOf(c))
    next.set(paperOf(c), record
      ? { ...record, expiryDate: c.sheetExpiry }
      : { employeeId: c.employeeId, docKey: c.docKey, expiryDate: c.sheetExpiry, issueDate: null, generation: 'new-record' })
  }
  return [...next.values()]
}
