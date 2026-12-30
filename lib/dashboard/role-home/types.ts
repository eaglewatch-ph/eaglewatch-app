import type { ReactNode } from 'react'
import type { SaTodaySoundoffState } from '@/lib/dashboard/role-home/fetchers/sa/soundoff-state'
import type {
  DisciplineKpis,
  DeviationCaseRow,
  RbtdCaseRow,
  TopListEntry,
} from '@/app/dashboard/admin/discipline-cases/lib/types'

export type RoleHomeRole = 'guard' | 'supervisor' | 'sa' | 'discipline_officer'

// Grows per phase. Keys kebab-case, role-prefixed ('sup-' supervisor, 'gd-' guard, 'sa-' sa, 'do-').
export type RoleHomeCardKey =
  | 'sup-sites-board'
  | 'sup-out-guards'
  | 'sup-soundoff-compliance'
  | 'sup-allowance'
  | 'sup-onboarding'
  | 'sup-day-offs'
  | 'sup-birthdays'
  | 'sup-incidents'
  | 'sup-inbox'
  | 'gd-where-to-report'
  | 'gd-manpower'
  | 'gd-emergency'
  | 'gd-years-of-service'
  | 'gd-streak'
  | 'gd-hours'
  | 'gd-attendance'
  | 'gd-training'
  | 'gd-requests'
  | 'gd-recent-soundoffs'
  | 'gd-uirs'
  | 'gd-next-day-off'
  | 'gd-doc-expiry'
  | 'gd-inbox'
  | 'sa-duty-today'
  | 'sa-stores-board'
  | 'sa-uir-queue'
  | 'sa-inspection-staleness'
  | 'sa-noncompliance'
  | 'sa-tamper-risk'
  | 'sa-manhour-deviation'
  | 'sa-payroll'
  | 'sa-signed-dmc-due'
  | 'sa-inspections-filed'
  | 'sa-incidents'
  | 'sa-manpower-idof'
  | 'sa-coverage-sparkline'
  | 'sa-guards-terminated'
  | 'sa-closed-store-guards'
  | 'sa-ended-manhours'
  | 'sa-onduty-missing-guard-code'
  | 'sa-inbox'
  // discipline-officer
  | 'do-needs-action' | 'do-stalled' | 'do-awaiting-ias' | 'do-biometric-pending'
  | 'do-recent-actions' | 'do-new-cases' | 'do-actioned-rate' | 'do-rtb-due'
  | 'do-top-detachments' | 'do-top-supervisors' | 'do-by-source' | 'do-recently-voided'

/** SA home client filter. 'all' aggregates the per-client cards across the SA's
 *  assigned clients; a specific value narrows to that client. From ?client=. */
export type SaClientFilter = 'all' | 'McDonalds' | 'Planet Sports' | 'Other'

/** Clients the reusable SA loaders (buildSoundoffPageData / loadNonComplianceData
 *  / loadManhourDeviationData) accept. 'Other' has no loader. */
export type SaLoaderClient = 'McDonalds' | 'Planet Sports'

/** SA-home-only scope, attached to RoleHomeContext.sa. */
export type SaHomeScope = {
  /** Viewer auth flags. The reusable SA loaders key on viewerUserId, so these
   *  reflect the VIEWER (a super-admin in preview), not the subject SA. */
  viewerIsAdmin: boolean
  viewerIsSa: boolean
  /** Clients the VIEWER heads (sa_head_client_ids()). Only ever non-empty on a viewer's OWN home —
   *  [] in admin preview (?as=), because the predicate answers for the viewer, not the subject. */
  headClientIds: string[]
  /** Detachments of the head clients that belong to McDonalds / Planet Sports (covered by the Stores
   *  board's sound-off loaders, so never "Other" coverage). [] when headClientIds is. */
  headBoardDetachmentIds: string[]
  /** Subject SA's resolved store scope (drives tiles + 'My stores'). */
  storeIds: string[]
  stores: { id: string; name: string; clientName: string | null; detachmentId: string | null }[]
  /** detachmentId -> client name for EVERY detachment in ctx.detachmentIds (own + head scope). The per-client
   *  cards bucket a detachment through this when no store row carries it (Planet Sports stores may have a NULL
   *  detachment_id). */
  detachmentClients: Record<string, string | null>
  /** Tiles the subject is assigned to (subset, canonical order). */
  clients: Exclude<SaClientFilter, 'all'>[]
  /** Active filter (default 'all'). */
  clientFilter: SaClientFilter
  /** Today's duty state — pre-fetched by the page to avoid a double-fetch in DutyTodayCard. */
  todayState?: SaTodaySoundoffState
}

/** DO home scope, attached to RoleHomeContext.do. */
export type DoHomeScope = {
  months: number
  today: string                  // PHT yyyy-mm-dd
  kpis: DisciplineKpis
  deviationRows: DeviationCaseRow[]
  rbtdRows: RbtdCaseRow[]
  topSupervisors: TopListEntry[]
  awaitingIas: number
}

/** Resolved, role-scoped context handed to every card. Grows per phase. */
export type RoleHomeContext = {
  role: RoleHomeRole
  viewerUserId: string
  /** Supervisor/SA: the resolved detachment scope. Guard: their home detachment(s). */
  detachmentIds: string[]
  /** The caller's own employee id (guard/sa/supervisor), null for pure-admin preview without subject. */
  employeeId: string | null
  /** Set when a super-admin previews another subject ('view-as'). */
  previewEmployeeId?: string | null
  /** Supervisors portal only: the page's search params, so a card's link keeps the header's pick. */
  portalScope?: Record<string, string | undefined>
  /** Populated only on the SA home. */
  sa?: SaHomeScope
  /** Populated only on the DO home. */
  do?: DoHomeScope
}

export type RoleHomeCardDef = {
  key: RoleHomeCardKey
  /** Human title shown by the error boundary + skeleton + (optionally) the card. */
  title: string
  /** Which role homes this card appears on. */
  roles: RoleHomeRole[]
  /** Grid span on the ≥sm 2-col layout. Default 1. */
  span?: 1 | 2
  /** Async Server Component that fetches its own scoped data and renders a CardShell. */
  Component: (props: { ctx: RoleHomeContext }) => ReactNode | Promise<ReactNode>
}
