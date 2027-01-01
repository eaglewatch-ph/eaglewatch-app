// Pure: what the "Originals received" upload would do with the rows read from HR's sheet, against the app's guards, documents
// and hard-copy receipts. The receipt writer (doc201_record_hard_copy) checks again under its own lock; this decides what is
// offered to it.

import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { nameTokens, sameWord } from './code-name-mismatch'
import { ORIGINALS_DOC_KEYS, type OriginalsDoc, type OriginalsDocKey, type OriginalsRow } from './originals-sheet'

export interface OriginalsEmployee {
  id: string
  guardCode: string | null
  previousGuardCodes: string[] | null
  fullName: string | null
  status: string | null
}

export interface OriginalsRecord {
  employeeId: string
  docKey: OriginalsDocKey
  expiryDate: string | null
  issueDate: string | null
  generation: string | null
}

export interface OriginalsReceipt {
  id: number
  employeeId: string
  docKey: string
  action: 'received' | 'cleared'
  clearsId: number | null
  /** Set for the current-version lane only. */
  forGeneration: string | null
}

/** In the order they are tested: the first that matches is the one reported. */
export const ORIGINALS_SKIP_REASONS = [
  'left_in_sheet', 'not_found', 'left_in_app', 'name_differs', 'unreadable_date', 'original_in_future', 'expiry_misfit',
  'verify_expiry', 'doubted', 'no_document', 'expiry_differs', 'expired', 'before_issue', 'undone',
] as const
export type OriginalsSkipReason = (typeof ORIGINALS_SKIP_REASONS)[number]

export const ORIGINALS_SKIP_LABELS: Record<OriginalsSkipReason, string> = {
  left_in_sheet: 'The sheet says the guard has left',
  not_found: 'No guard with this code in the app',
  left_in_app: 'The guard has left, according to the app',
  name_differs: 'The code belongs to a different name in the app',
  unreadable_date: 'A date in the sheet could not be read',
  original_in_future: 'The ORIGINAL Passed date is in the future',
  expiry_misfit: 'The sheet expiry is blank, or does not fit the ORIGINAL Passed date',
  verify_expiry: 'The sheet note says to verify the expiry',
  doubted: 'The re-audit did not find the original',
  no_document: 'The app has no dated document of this type',
  expiry_differs: 'The app has a different expiry date',
  expired: 'The document has expired',
  before_issue: "Passed before the app's issue date",
  undone: 'The receipt was undone in the app',
}

export interface OriginalsToMark {
  employeeId: string
  docKey: OriginalsDocKey
  generation: string
  receivedOn: string
  /** The document's expiry at preview time: the save refuses it once that day has passed. */
  expiry: string
  guardCode: string
  guardName: string
}

/** A paper already received. The receipt does not say the two dates match, so both go to the To check list (#596). */
export type OriginalsAlready = Pick<OriginalsToMark, 'employeeId' | 'docKey' | 'guardCode' | 'guardName'> & {
  sheetExpiry: string
  passed: string
  appExpiry: string | null
  /** Another sheet row of this paper lists a different expiry than the one kept here. */
  otherSheetExpiry?: string
}

/** A guard the sheet lists under their own name, with or without papers: what it does not say about them is settled too (#596). */
export interface OriginalsCovered {
  employeeId: string
  /** The record's expiry per tracked document, for those that have one. */
  appExpiry: Partial<Record<OriginalsDocKey, string>>
}

export interface OriginalsSkipped {
  reason: OriginalsSkipReason
  docKey: OriginalsDocKey
  /** Code and name as the sheet has them: what HR would look for. */
  guardCode: string
  name: string
  /** The app's guard under that code (also for a row the sheet marks as left); null when none, or more than one. */
  employeeId: string | null
  appName: string | null
  /** The row of the sheet. */
  rowNo: number
  sheetExpiry: string | null
  appExpiry: string | null
  passed: string | null
}

export interface OriginalsPlan {
  toMark: OriginalsToMark[]
  already: OriginalsAlready[]
  skipped: OriginalsSkipped[]
  covered: OriginalsCovered[]
}

const LEFT = new Set<string>(EMPLOYEE_INACTIVE_STATUSES)

/** The same day twelve months on; a day that month lacks (29 Feb) clamps to its last day. */
function twelveMonthsAfter(date: string): string {
  const [y, m, d] = date.split('-').map(Number)
  const lastDay = new Date(Date.UTC(y + 1, m, 0)).getUTCDate()
  return `${y + 1}-${String(m).padStart(2, '0')}-${String(Math.min(d, lastDay)).padStart(2, '0')}`
}

/**
 * Stricter than the shared name checks, which forgive what they cannot judge: a receipt is only offered when both names are
 * "Surname, Given" (split at the first comma), every full sheet surname word is in the app's surname part, the first given
 * name (or initial) is one of the app's given part and so is every other full given word; a sheet surname word repeated
 * there counts for nothing. Anything inconclusive is left to a person.
 */
export function sameName(sheetName: string, appName: string | null): boolean {
  const comma = sheetName.indexOf(',')
  const appComma = appName?.indexOf(',') ?? -1
  if (comma < 0 || appComma < 0) return false
  const surnames = nameTokens(sheetName.slice(0, comma))
  const given = nameTokens(sheetName.slice(comma + 1))
  const appSurnames = nameTokens(appName!.slice(0, appComma))
  const appGiven = nameTokens(appName!.slice(appComma + 1)).filter((t) => !surnames.includes(t))
  const isGiven = (word: string) => appGiven.some((a) => (word.length === 1 ? a.startsWith(word) : sameWord(word, a)))
  const full = surnames.filter((t) => t.length >= 2)
  if (full.length === 0 || !full.every((t) => appSurnames.includes(t))) return false
  return given.length > 0 && isGiven(given[0]) && given.every((w) => w.length === 1 || isGiven(w))
}

function group<T>(items: T[], keyOf: (item: T) => string[]): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const item of items) {
    for (const key of keyOf(item)) {
      const list = out.get(key)
      if (list) list.push(item)
      else out.set(key, [item])
    }
  }
  return out
}

export function planOriginals(input: {
  rows: OriginalsRow[]
  employees: OriginalsEmployee[]
  records: OriginalsRecord[]
  receipts: OriginalsReceipt[]
  today: string
}): OriginalsPlan {
  const { today } = input
  const byCode = group(input.employees, (e) => (e.guardCode?.trim() ? [e.guardCode.trim()] : []))
  const byPreviousCode = group(input.employees, (e) => [...new Set((e.previousGuardCodes ?? []).map((c) => c.trim()).filter(Boolean))])
  /** Current code first; a previous code only when exactly one guard ever had it. No name fallback. */
  const findGuard = (code: string) => {
    const hits = byCode.get(code) ?? byPreviousCode.get(code)
    return hits?.length === 1 ? hits[0] : null
  }

  const records = new Map(input.records.map((r) => [`${r.employeeId}|${r.docKey}`, r]))
  // The latest receipt-state row per guard × document, as doc201_hard_copy_latest reads it: current lane only, and a
  // 'cleared' counts only when it undid a receipt (not a promise).
  const receivedIds = new Set(input.receipts.filter((r) => r.action === 'received').map((r) => r.id))
  const latest = new Map<string, OriginalsReceipt>()
  for (const r of input.receipts) {
    if (r.forGeneration === null) continue
    if (r.action === 'cleared' && !(r.clearsId !== null && receivedIds.has(r.clearsId))) continue
    const key = `${r.employeeId}|${r.docKey}`
    if (r.id > (latest.get(key)?.id ?? 0)) latest.set(key, r)
  }

  // A verify-expiry note on any row of a paper holds it, however many other rows list it without one.
  const verifyHeld = new Set(input.rows.flatMap((row) => {
    const guard = row.active ? findGuard(row.guardCode) : null
    return guard ? row.verify.map((key) => `${guard.id}|${key}`) : []
  }))

  const toMark = new Map<string, OriginalsToMark>()
  const already = new Map<string, OriginalsAlready>()
  const skipped: OriginalsSkipped[] = []

  function judge(row: OriginalsRow, doc: OriginalsDoc) {
    const matched = findGuard(row.guardCode)
    const guard = row.active ? matched : null
    const record = guard ? records.get(`${guard.id}|${doc.key}`) : undefined
    const skip = (reason: OriginalsSkipReason) => {
      skipped.push({
        reason, docKey: doc.key, guardCode: row.guardCode, name: row.name,
        employeeId: matched?.id ?? null, appName: matched?.fullName ?? null, rowNo: row.rowNo,
        sheetExpiry: doc.expiry, appExpiry: record?.expiryDate ?? null, passed: doc.passed,
      })
    }
    if (!row.active) return skip('left_in_sheet')
    if (!guard) return skip('not_found')
    if (guard.status && LEFT.has(guard.status)) return skip('left_in_app')
    // Surname alone is not enough: a reused code may belong to another guard of the same surname.
    if (!sameName(row.name, guard.fullName)) return skip('name_differs')
    const { passed, expiry } = doc
    if (!passed || doc.flags.includes('unreadable_date')) return skip('unreadable_date')
    if (passed > today) return skip('original_in_future')
    if (!expiry || expiry <= passed || expiry > twelveMonthsAfter(passed)) return skip('expiry_misfit')
    const key = `${guard.id}|${doc.key}`
    if (verifyHeld.has(key)) return skip('verify_expiry')
    if (doc.flags.includes('doubted')) return skip('doubted')

    const receipt = latest.get(key)
    const current = !!record?.generation && receipt?.forGeneration === record.generation
    const who = { employeeId: guard.id, docKey: doc.key, guardCode: guard.guardCode ?? row.guardCode, guardName: guard.fullName ?? row.name }
    if (current && receipt.action === 'received') {
      // Two rows for one paper: the first listed, unless only a later one agrees with the app.
      const held = already.get(key)
      if (!held || (held.sheetExpiry !== held.appExpiry && expiry === record.expiryDate)) {
        already.set(key, { ...who, sheetExpiry: expiry, passed, appExpiry: record.expiryDate })
      } else if (held.sheetExpiry !== expiry) {
        held.otherSheetExpiry = expiry
      }
      return
    }
    if (!record?.generation || !record.expiryDate) return skip('no_document')
    if (record.expiryDate !== expiry) return skip('expiry_differs')
    if (expiry < today) return skip('expired')
    if (record.issueDate && passed < record.issueDate) return skip('before_issue')
    if (current && receipt.action === 'cleared') return skip('undone')

    // Two rows for one paper: the later passed date, once.
    const chosen = toMark.get(key)
    if (!chosen || passed > chosen.receivedOn) toMark.set(key, { ...who, generation: record.generation, receivedOn: passed, expiry })
  }

  const covered = new Map<string, OriginalsCovered>()
  for (const row of input.rows) {
    for (const doc of row.docs) judge(row, doc)
    // The same three tests judge() makes before it reads a paper.
    const guard = row.active ? findGuard(row.guardCode) : null
    if (!guard || (guard.status && LEFT.has(guard.status)) || !sameName(row.name, guard.fullName)) continue
    const appExpiry: OriginalsCovered['appExpiry'] = {}
    for (const key of ORIGINALS_DOC_KEYS) {
      const expiry = records.get(`${guard.id}|${key}`)?.expiryDate
      if (expiry) appExpiry[key] = expiry
    }
    covered.set(guard.id, { employeeId: guard.id, appExpiry })
  }
  return { toMark: [...toMark.values()], already: [...already.values()], skipped, covered: [...covered.values()] }
}
