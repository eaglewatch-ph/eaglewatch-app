// Shared shapes of the Promotion Order pages. Client-safe: no server-only import here.
import type { Position, Shift } from '@/lib/allowance/types'

/** What is printed, compared, fingerprinted and totalled: "8700.00", a literal such as "Pro-Rated", or null for none. Zero is a number. */
export type CanonicalAmount = string | null
export type AmountSource = 'recorded' | 'standard' | 'none' | 'not_on_paper'
export type OrderState = 'waiting' | 'signed' | 'cancelled'
export type OrderKind = 'app' | 'paper'

// ---- today's people ------------------------------------------------------------------------------------------------------------

/** One assignment that belongs on an order, as it stands today at one site. */
export interface FactLine {
  detachmentId: string
  employeeId: string
  /** "Last, First M." */
  name: string
  position: Position
  shift: Shift
  /** The wording on the order: the typed label, else the short form of the position. */
  label: string
  supervisorSince: string | null
  positionSince: string | null
  client: string | null
  agency: string | null
  /** This site's OWN recorded amount, never the pooled one. null = nothing recorded here. */
  recorded: CanonicalAmount
  /** For someone counted on a main detachment from this sub: the main's own recorded amount. Else null. */
  mainRecorded: CanonicalAmount
  /** A roster placeholder, not a real record: the order cannot be saved with it. */
  isPlaceholder: boolean
}

export interface FactSite {
  id: string
  name: string
  location: string
  status: string
  clientName: string | null
  area: string | null
  /** The main detachment when this site is a live sub, else null. */
  mainId: string | null
  lines: FactLine[]
  /** People whose position is blank or not one of the known ones: left off the sheet, shown as a warning. */
  unknownPosition: { employeeId: string; name: string; position: string | null }[]
  commander: SiteCommander
}

export type SiteCommander =
  | { kind: 'one'; employeeId: string; name: string }
  /** Two or more: the first by name, then id, stands for the site. */
  | { kind: 'several'; employeeId: string; name: string; all: { employeeId: string; name: string }[] }
  | { kind: 'none' }

// ---- a sheet --------------------------------------------------------------------------------------------------------------------

/** A stored row: one person at one site. Rows that print as one line share `printNo`. */
export interface OrderLine {
  printNo: number
  employeeId: string | null
  name: string
  position: string | null
  shift: string | null
  label: string | null
  supervisorSince: string | null
  positionSince: string | null
  client: string | null
  agency: string | null
  amount: CanonicalAmount
  source: AmountSource
}
export interface OrderSite {
  detachmentId: string | null
  name: string
  location: string | null
  lines: OrderLine[]
}
/** One line of the printed sheet. `siteName` is set only when the person has one line per site. */
export interface PrintedLine {
  printNo: number
  employeeId: string | null
  name: string
  siteName: string | null
  label: string
  supervisorSince: string | null
  positionSince: string | null
  amount: CanonicalAmount
  source: AmountSource
}
export interface SignatureLine {
  slotNo: number
  roleLabel: string
  name: string
  title: string | null
  signedOn: string | null
}
/** The final display text that is frozen with the order. */
export interface OrderHeader {
  siteNames: string[]
  location: string
  /** "December 30, 2026" */
  dateText: string
  /** "Generated" time as printed. */
  generatedAt: string
}

// ---- what changed ---------------------------------------------------------------------------------------------------------------

export type OrderChange =
  /** `position`, `shift` and `amount` are what the order would print for them; they count in the difference. */
  | { kind: 'added'; employeeId: string | null; name: string; label: string; since: string | null; position?: string | null; shift?: string | null; amount?: CanonicalAmount }
  /** `reason` = "resigned Dec 3", "moved to another detachment", ... or null when nothing recorded says why. */
  | { kind: 'removed'; employeeId: string | null; name: string; label: string | null; reason: string | null }
  | { kind: 'position' | 'shift' | 'label'; employeeId: string | null; name: string; from: string | null; to: string | null; since: string | null }
  | { kind: 'amount'; employeeId: string | null; name: string; from: CanonicalAmount; to: CanonicalAmount }
/** What an order lists as changed. `notCompared`: a detachment (`name`) whose earlier order does not list its people. */
export type ListedChange = OrderChange | { kind: 'notCompared'; name: string }
/** Shown, but never changes the status. */
export type OrderNote = { kind: 'name' | 'supervisorSince' | 'positionSince'; employeeId: string | null; name: string; from: string | null; to: string | null }

// ---- a saved order --------------------------------------------------------------------------------------------------------------

export interface SavedOrder {
  id: string
  kind: OrderKind
  /** null for a paper order. */
  number: string | null
  orderDate: string
  state: OrderState
  signedAt: string | null
  layoutVersion: number | null
  header: OrderHeader | null
  madeOn: string
  createdAt: string
  createdByName: string | null
  cancelledAt: string | null
  cancelledByName: string | null
  cancelReason: string | null
  peopleListed: boolean
  paperFullySigned: boolean | null
  version: number
  requestKey: string
  batchNo: number
  sites: OrderSite[]
  signatures: SignatureLine[]
  changes: ListedChange[] | null
  allowanceBefore: string | null
  allowanceAfter: string | null
}
export interface OrderFile {
  fileId: string
  pageNo: number | null
  mime: string
  bytes: number
  readable: boolean
  reason: string | null
  uploadedAt: string
  uploadedByName: string | null
  /** Numbers of the other orders on the same scan. */
  alsoOn: string[]
}

// ---- status ---------------------------------------------------------------------------------------------------------------------

export type SiteStatus = 'none' | 'outdated' | 'waiting' | 'signed'
export interface OrderRef { id: string; number: string | null; kind: OrderKind; orderDate: string; state: OrderState }
export interface SiteOrderStatus {
  status: SiteStatus
  newest: OrderRef | null
  /** The newest SIGNED order dated today or before: the one in force. */
  countsToday: OrderRef | null
  changes: OrderChange[]
  notes: OrderNote[]
  /** Of today's difference with `newest`; null when there is none or nothing to compare. */
  fingerprint: string | null
  waived: boolean
  /** A paper without typed-in people. */
  notChecked: boolean
  signedCount: number
  signatureCount: number
  waitingDays: number | null
}

// ---- before saving --------------------------------------------------------------------------------------------------------------

export type ReadinessItem =
  /** Stops the save (#823). */
  | { kind: 'placeholder'; employeeId: string; name: string; detachmentId: string }
  | { kind: 'no-officer' }
  | { kind: 'nobody'; detachmentId: string }
  /** Warnings: the order can still be saved. */
  | { kind: 'no-supervisor-since'; people: { employeeId: string; name: string }[] }
  | { kind: 'no-position-since'; people: { employeeId: string; name: string }[] }
  | { kind: 'amount-not-recorded'; people: { employeeId: string; name: string; prints: CanonicalAmount; detachmentId: string }[] }
  | { kind: 'no-commander'; detachmentId: string; siteName: string }
  | { kind: 'several-commanders'; detachmentId: string; siteName: string; names: string[] }
  | { kind: 'unknown-position'; detachmentId: string; siteName: string; names: string[] }
  | { kind: 'officer-blank'; roleLabel: string; title: string }

/** Kinds that refuse the save. Everything else is a warning. */
export const BLOCKING_READINESS: ReadonlySet<ReadinessItem['kind']> = new Set(['placeholder', 'no-officer', 'nobody'])

/** One order as it would be saved now, exactly as the user sees it. */
export interface OrderDraft {
  orderDate: string
  header: OrderHeader
  layoutVersion: number
  /** `seenOrderId` = the newest order of the site that is not cancelled, as shown on the page. */
  sites: (OrderSite & { detachmentId: string; seenOrderId: string | null })[]
  printed: PrintedLine[]
  signatures: { roleLabel: string; name: string; title: string | null }[]
  changes: ListedChange[] | null
  allowanceBefore: string | null
  allowanceAfter: string | null
  readiness: ReadinessItem[]
  /** Earliest date allowed: the newest order's date over its sites, or null. */
  minDate: string | null
}
export interface DraftSet {
  orders: OrderDraft[]
  /** Over everything that will be printed plus each site's seenOrderId; without the "generated" time. */
  fingerprint: string
}
