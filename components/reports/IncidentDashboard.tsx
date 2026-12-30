'use client'

import Link from 'next/link'
import { useState, useMemo, useTransition, useEffect, useCallback, useId, useRef } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import IncidentTable, { type IncidentRow } from './IncidentTable'
import { viewStateForId } from '@/lib/reports/incident-deeplink'
import { isFutureDated } from '@/lib/reports/incident-flags'
import IncidentViewSheet from '@/components/reports/IncidentViewSheet'
import {
  type RecipientPrefs,
  type RecipientChannel,
  normalizeRecipientPrefs,
  AUTO_GROUP_KEYS,
  GROUP_DISPLAY_ORDER,
  FIXED_CHANNEL,
  type AutoGroupKey,
} from '@/lib/reports/incident-recipients'
import {
  foldBulkPreview,
  groupAddresses,
  incidentsWithGroup,
  addressSites,
  ownerLinkForAddress,
  type BulkFoldPreview,
  type BulkRecipientPreviewData,
  type PreviewAddress,
} from '@/lib/reports/bulk-recipient-preview'
import CiEmailPreviewDialog from '@/components/reports/CiEmailPreviewDialog'
import BounceCheckFailedNote from '@/components/reports/BounceCheckFailedNote'
import SearchableSelect from '@/components/SearchableSelect'
import SaFilterSelect from '@/components/reports/SaFilterSelect'
import ViewToggle from '@/components/ui/ViewToggle'
import CardColumnsControl from '@/components/admin/CardColumnsControl'
import CiBulkConfirmModal, { CiBulkRecipientFields } from '@/components/reports/CiBulkConfirmModal'
import {
  ciBulkCap,
  formatCiBulkSummary,
  type CiBulkModalMode,
  type CiBulkSummary,
} from '@/lib/critical-incidents/bulk-summary'
import { useTableView } from '@/lib/use-table-view'
import { useCardColumns } from '@/lib/use-card-columns'
import type { RiskCategory } from '@/types/reports'
import { todayPHT, phtDateOf, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { download } from '@/lib/share-or-download'
import { escapeCsvCell } from '@/lib/csv'
import {
  bulkUpdateIncidentStatus,
  bulkReopenIncidents,
  bulkResendIncidentEmail,
  reassignIncidents,
  getBulkCiRecipientPreview,
} from '@/app/dashboard/reports/securityassistant/critical-incident/actions'
import { softDeleteIncidents } from '@/app/dashboard/admin/reports-trash/actions'
import { useRowSelection, type RowSelection } from '@/components/admin/bulk/useRowSelection'
import { displayOrder } from '@/lib/reports/display-order'
import { useUrlParams } from '@/lib/use-url-params'
import BulkBar, { type BulkBarAction } from '@/components/admin/bulk/BulkBar'
import ReassignDialog, { type ReassignResult } from '@/components/admin/bulk/ReassignDialog'
import AssignOwnerDialog from '@/components/reports/AssignOwnerDialog'
import {
  assignIncident,
  bulkAssignIncidents,
  type AssignableUser,
} from '@/app/dashboard/reports/securityassistant/critical-incident/assign-actions'
import { TAP_ALWAYS, TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { maybeDoneText, actionFailureText, failedText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const RISK_DOT: Record<RiskCategory, string> = {
  blue: 'bg-blue-500', red: 'bg-red-500', orange: 'bg-orange-500', green: 'bg-green-500',
}
const RISK_BAR: Record<RiskCategory, string> = {
  blue: 'bg-blue-400', red: 'bg-red-400', orange: 'bg-orange-400', green: 'bg-green-500',
}
const CODE_LABEL: Record<RiskCategory, string> = {
  blue: 'Code Blue', red: 'Code Red', orange: 'Code Orange', green: 'Code Green',
}
const RISK_COLORS: Record<RiskCategory, string> = {
  blue: 'bg-blue-400', red: 'bg-red-400', orange: 'bg-orange-400', green: 'bg-green-500',
}

/** Deferred from PR1 (the route didn't exist yet) — the Statistics page, now built. */
const STATS = '/dashboard/reports/securityassistant/critical-incident/stats'

interface Props {
  /** URL key of the open quick-look sheet (default `view`). */
  sheetParam?: string
  allRecords: IncidentRow[]
  /** Every non-deleted incident in the table, counted server-side. Equal to
   *  `allRecords.length` unless the loader's row cap actually bit — which is
   *  the only case that renders the truncation notice. */
  totalIncidentCount: number
  isElevated: boolean
  /** Admins get the batch status controls (Mark Resolved / Reviewed & Send Email). */
  isAdmin: boolean
  /** Drives the per-row Assign control's "Take this case" affordance
   *  (assignMode) for a non-admin viewer — an SA may take an unowned/other's
   *  case, a supervisor (D15b: reachable now that a case can be shared with
   *  them) may not. */
  isSa: boolean
  /** Super-admins get an additional bulk Delete (→ Trash) action. */
  isSuperAdmin?: boolean
  /** Server hint: the CI AI switch admits this admin and their classification can
   *  edit reports-sa, so the side sheet may look up the AI pending count. */
  aiNudgeHint?: boolean
  /** The viewing user's own SA (employee) id, if they are a Security Assistant. */
  currentSaId: string | null
  currentSaName: string | null
  /** The viewing user's auth id — drives the per-row "Edit" action (admins can
   *  edit any incident; a non-admin can edit only the reports they submitted). */
  userId: string
  /** Saved To recipient list, prefilled into the batch review-email dialog. */
  notificationEmails: string
  /** Saved CC list, prefilled into the batch review-email dialog. */
  notificationCc?: string
  /** Saved BCC list, prefilled into the batch review-email dialog. */
  notificationBcc?: string
  /** IDs of incidents that have a live (unrevoked, unexpired) public share link. */
  liveShareIds?: string[]
  /** Resolved standing ops mailbox address(es), shown in the batch email dialog's
   *  "always added to To" hint. Empty when the admin has disabled it. */
  opsMailbox?: string[]
  /** Saved per-category group prefs — seeds the bulk modal toggles. Falls back to all-on defaults. */
  recipientPrefs?: RecipientPrefs
  /** Admins and SAs with an active profile — options for the Assign owner picker. */
  assignableUsers: AssignableUser[]
  /** Server-computed (todayPHT()) — never derive from the device clock here,
   *  or the server HTML and the device clock can disagree and fail hydration. */
  today: string
  /** Server-computed (Date.now()) — same rule as `today`; used for the
   *  future-dated check, which must resolve identically on server and client. */
  nowMs: number
}

/** One toast per bulk run, in the tone the counts call for. */
function toastBulkSummary(s: CiBulkSummary) {
  if (s.tone === 'error') toast.error(s.message)
  else if (s.tone === 'warning') toast.warning(s.message)
  else toast.success(s.message)
}

function StatCard({ label, value, color, href }: { label: string; value: number; color: string; href?: string }) {
  const classes = `rounded-xl border p-4 ${color}`
  const body = (
    <>
      <p className="text-2xl font-bold">{value}</p>
      <p className="text-xs font-medium mt-0.5 opacity-80">{label}</p>
    </>
  )
  if (href) {
    return (
      <Link href={href} className={`${classes} block transition-colors hover:brightness-95 ${TAP_ALWAYS}`}>
        {body}
      </Link>
    )
  }
  return <div className={classes}>{body}</div>
}

function SectionHeading({ dotColor, label, count, countColor }: {
  dotColor: string; label: string; count: number; countColor: string
}) {
  return (
    <div className="flex items-center gap-2 mb-2">
      <span className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${dotColor}`} />
      <h2 className="text-sm font-semibold text-gray-800">
        {label}
        <span className={`ml-1.5 text-xs font-normal rounded-full px-2 py-0.5 ${countColor}`}>{count}</span>
      </h2>
    </div>
  )
}

/** After a bulk run, only the rows the server reported as FAILED (failed + rollbackFailed)
 *  stay ticked, so the admin can retry exactly those; skipped rows moved on. No failures
 *  empties the selection.
 *
 *  `own` is the run's section and ticks the failed rows now. The refresh drops the processed rows
 *  from it, which would otherwise reset the selection: keepOnNextReset (after setAll, which would
 *  drop it) lets the failed ones survive. It is armed on EVERY section in `all`, so a failed row
 *  stays ticked wherever it lands (a review send that failed and could not be rolled back sits in
 *  email_sent, i.e. moves into Reviewed & Email Sent). Every bulk run arms it, resend included (a
 *  row skipped because it changed leaves the section, which resets it). An armed keep that no reset
 *  consumes is dropped when the refreshed rows arrive (the dropKeep effect in the component), and
 *  one the user outruns is cancelled by cancelRetention (any filter change, toggle or Clear). */
function keepOnlyFailed(own: RowSelection, all: RowSelection[], failedIds: string[] | undefined) {
  if (!failedIds || failedIds.length === 0) { own.clear(); return }
  own.setAll(failedIds)
  for (const sel of all) sel.keepOnNextReset(failedIds)
}

function exportCSV(records: IncidentRow[], dateFrom?: string, dateTo?: string) {
  const headers = ['Ref', 'Date of Incident', 'Date Reported', 'Risk Code', 'Incident Type', 'Detachment', 'Security Assistant', 'Status']
  const rows = records.map(r => [
    r.incident_ref ?? '',
    new Date(r.incident_date).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' }),
    new Date(r.created_at).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' }),
    CODE_LABEL[r.risk_category as RiskCategory] ?? r.risk_category,
    r.incident_type ?? '',
    r.detachments?.name ?? '',
    r.security_assistants?.full_name ?? '',
    r.status,
  ].map(escapeCsvCell).join(','))
  const csv = [headers.map(escapeCsvCell).join(','), ...rows].join('\n')
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
  const suffix = dateFrom && dateTo
    ? `${dateFrom}_to_${dateTo}`
    : dateFrom ? `from_${dateFrom}`
    : dateTo   ? `until_${dateTo}`
    : todayPHT()
  download(blob, `incidents-${suffix}.csv`)
}

function TrendChart({ records, today }: { records: IncidentRow[]; today: string }) {
  const months = useMemo(() => {
    // Bucket by PHT month, never the browser's. `getFullYear()`/`getMonth()`
    // read the RUNTIME zone: an incident in the first 8 hours of the 1st (PHT)
    // falls into the previous month's bar, and the same record renders into
    // different bars on the server (UTC) and in the browser (PHT).
    // Everything below is a "YYYY-MM" string comparison on PHT-derived keys.
    // `today` is server-computed — never derive it from Date.now() here, or
    // the server HTML and the device clock can disagree and fail hydration.
    const [nowY, nowM] = today.split('-').map(Number)
    return Array.from({ length: 6 }, (_, i) => {
      // Build each month from scratch — no mutation between iterations. UTC
      // constructors + a UTC-pinned formatter keep the label host-TZ-stable.
      const d = new Date(Date.UTC(nowY, nowM - 1 - (5 - i), 1))
      const key = d.toISOString().slice(0, 7)
      const monthLabel = d.toLocaleString('en-PH', { month: 'short', timeZone: 'UTC' })
      const yearLabel  = d.getUTCFullYear().toString()
      const counts: Record<RiskCategory, number> = { blue: 0, red: 0, orange: 0, green: 0 }
      records.forEach(r => {
        if (phtDateOf(r.incident_date).slice(0, 7) === key) {
          counts[r.risk_category as RiskCategory]++
        }
      })
      const total = Object.values(counts).reduce((a, b) => a + b, 0)
      return { monthLabel, yearLabel, counts, total }
    })
  }, [records, today])

  const maxTotal = Math.max(...months.map(m => m.total), 1)
  const BAR_H = 96 // px — reserved for bars only

  return (
    <div className="bg-white rounded-xl border border-gray-200 p-5">
      <div className="flex items-center justify-between mb-4">
        <div className="flex items-center gap-3">
          <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Monthly Trend (Last 6 Months)</p>
          <Link href={STATS} className={`text-xs font-medium text-blue-700 hover:underline ${TAP_ALWAYS} block`}>Statistics →</Link>
        </div>
        <div className="flex gap-3 flex-wrap">
          {(Object.keys(RISK_COLORS) as RiskCategory[]).map(cat => (
            <div key={cat} className="flex items-center gap-1">
              <span className={`w-2 h-2 rounded-sm ${RISK_COLORS[cat]}`} />
              <span className="text-xs text-gray-500">{CODE_LABEL[cat].replace('Code ', '')}</span>
            </div>
          ))}
        </div>
      </div>

      {/* Bar area — fixed height, bars grow from bottom */}
      <div className="flex items-end gap-2" style={{ height: `${BAR_H}px` }}>
        {months.map(({ monthLabel, yearLabel, counts, total }) => {
          const barH = total > 0 ? Math.max(Math.round((total / maxTotal) * BAR_H), 8) : 0
          return (
            <div key={`${monthLabel}-${yearLabel}`} className="flex-1 flex flex-col justify-end" style={{ height: '100%' }}>
              {/* Count above bar */}
              {total > 0 && (
                <p className="text-xs font-semibold text-gray-600 text-center mb-1">{total}</p>
              )}
              <div
                className="w-full flex flex-col-reverse rounded overflow-hidden"
                style={{ height: `${barH}px` }}
              >
                {(Object.keys(counts) as RiskCategory[]).map(cat => counts[cat] > 0 ? (
                  <div
                    key={cat}
                    className={`w-full ${RISK_COLORS[cat]}`}
                    style={{ flex: counts[cat] }}
                    title={`${CODE_LABEL[cat]}: ${counts[cat]}`}
                  />
                ) : null)}
              </div>
            </div>
          )
        })}
      </div>

      {/* Month labels below — separate from bar area */}
      <div className="flex gap-2 mt-2">
        {months.map(({ monthLabel, yearLabel }) => (
          <div key={`${monthLabel}-${yearLabel}`} className="flex-1 text-center">
            <p className="text-xs text-gray-500 font-medium">{monthLabel}</p>
            <p className="text-xs text-gray-400">{yearLabel}</p>
          </div>
        ))}
      </div>
    </div>
  )
}

const ALL_ON_GROUPS: RecipientPrefs = normalizeRecipientPrefs({})

/**
 * Client-side mirror of `getBulkCiRecipientPreview`'s result, plus the
 * loading/error states the fetch can be in. `idle` = no lookup in flight or
 * needed (modal closed, or on the no-checklist "Mark Resolved" step).
 * Deliberately never collapses `loading`/`error` into "nothing on file" —
 * see the caption/disable logic in `AutoGroupChecklist` below.
 */
type BulkRecipientPreview =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: BulkRecipientPreviewData }

const GROUP_LABELS: Record<AutoGroupKey, string> = {
  sa_ops: "Each incident's reporting SA + ops",
  client_recipients: "Each incident's Client recipients",
  client_cc: "Each client's standing CC",
  client_bcc: "Each client's standing BCC",
  detachment_email: "Each incident's Detachment email",
}

/** Static explanation of what a group is, shown under its row regardless of
 *  what the lookup found. The CC/BCC ones spell out the visibility rule
 *  because that is the part a sender can get wrong. */
const GROUP_CAPTIONS: Partial<Record<AutoGroupKey, string>> = {
  client_cc: "Each incident's own client's standing CC list — visible to all recipients.",
  client_bcc: "Each incident's own client's standing BCC list — hidden from the other recipients of the email.",
}

/** Addresses shown per group before the "+N more" fold. */
const ADDRESS_PREVIEW_LIMIT = 6

/** Short en-PH / Asia/Manila date for the "hard-bounced <date>" badge —
 *  mirrors the per-incident send modal's `fmtWarnDate`. */
function fmtWarnDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'Asia/Manila' })
}

/** "· 3 of 12" when an address only covers part of the selection; nothing when
 *  it covers all of it (that's the default reading, so saying it is noise). */
function coverageSuffix(addr: PreviewAddress, total: number): string {
  return addr.incidents >= total ? '' : ` · ${addr.incidents} of ${total}`
}

/**
 * The resolved addresses for one auto-group (or one folded channel), with the
 * long tail behind a "+N more" toggle so a 30-site selection doesn't push the
 * send button off screen.
 */
function AddressList({ addresses, total, bounced, tone = 'muted', sites, linkForAddress }: {
  addresses: PreviewAddress[]
  total: number
  bounced: Map<string, { occurredAt: string }>
  tone?: 'muted' | 'strong'
  /** Per-address site coverage (group rows only — the fold box unions everything). */
  sites?: Map<string, { sites: string[]; truncated: boolean }> | null
  /** Resolves a bounced address to its owning record's edit page, or null if none. */
  linkForAddress?: (email: string) => string | null
}) {
  const [expanded, setExpanded] = useState(false)
  const hidden = addresses.length - ADDRESS_PREVIEW_LIMIT
  const shown = expanded ? addresses : addresses.slice(0, ADDRESS_PREVIEW_LIMIT)
  return (
    <span className={tone === 'strong' ? 'text-blue-900' : 'text-gray-500'}>
      {shown.map((a, i) => {
        const bounce = bounced.get(a.email.toLowerCase())
        // `addressSites` inserts an entry (possibly with an empty `sites`
        // array) for any address whose only contributing variant has no
        // resolved detachment names (an orphaned/deleted site link) — guard
        // on length so that case renders no tooltip instead of a bare
        // "Covers: " or "Covers:  + more sites".
        const covRaw = sites?.get(a.email.toLowerCase())
        const cov = covRaw && covRaw.sites.length > 0 ? covRaw : null
        const covText = cov ? `Covers: ${cov.sites.join(', ')}${cov.truncated ? ' + more sites' : ''}` : undefined
        const bounceText = bounce ? `Hard-bounced ${fmtWarnDate(bounce.occurredAt)}` : undefined
        // aria-label only when there's a real coverage note to add (item 1's
        // gate) — otherwise leave the span's accessible name as its own text
        // content so we don't shadow the bounce `⚠` span's own title for no
        // reason. When both are present, fold the bounce note in too, since
        // an aria-label on this span would otherwise hide it from AT users.
        const addressAriaLabel = covText ? [a.email, bounceText, covText].filter(Boolean).join('. ') : undefined
        const fixHref = bounce ? linkForAddress?.(a.email) ?? null : null
        const fixTitle = 'Opens the first incident’s record carrying this address — the same address may also be on file elsewhere.'
        return (
          <span key={a.email}>
            {i > 0 && ', '}
            <span className={bounce ? 'text-red-700' : undefined}
              title={covText} aria-label={addressAriaLabel}>
              {a.email}
              {bounce && <span title={bounceText}> ⚠</span>}
            </span>
            {fixHref && (
              // tap-ok: inline prose link inside a running address list — a 44px box would break the line flow
              <a className="text-blue-600 underline hover:no-underline ml-0.5" target="_blank" rel="noreferrer"
                title={fixTitle} aria-label={`Fix ${a.email} — ${fixTitle}`}
                href={fixHref}>fix →</a>
            )}
            <span className="text-gray-400">{coverageSuffix(a, total)}</span>
          </span>
        )
      })}
      {hidden > 0 && !expanded && (
        <>
          {' '}
          <button type="button" className={`underline hover:no-underline ${TAP_MD}`} onClick={() => setExpanded(true)}>
            +{hidden} more
          </button>
        </>
      )}
      {expanded && hidden > 0 && (
        <>
          {' '}
          <button type="button" className={`underline hover:no-underline ${TAP_MD}`} onClick={() => setExpanded(false)}>
            show fewer
          </button>
        </>
      )}
    </span>
  )
}

/**
 * Copies the whole folded To/CC/BCC preview as plain text — a sender who
 * wants to eyeball or forward the recipient list outside the dialog
 * shouldn't have to hand-select the wrapped spans. "Copied ✓" borrows the
 * `role="status"` / `aria-live` treatment from the coverage report's inline
 * editors (`CoverageEditors.tsx`) but not their placement: those keep the
 * Save button's label fixed and put "Saved ✓" in a sibling, whereas this
 * replaces the button's own label for 2s — deliberate for a compact inline
 * button, at the cost of briefly changing its accessible name and width.
 */
function CopyRecipientsButton({ fold }: { fold: BulkFoldPreview }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const t = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(t)
  }, [copied])
  const copy = async () => {
    const text = [
      fold.to.length ? `To: ${fold.to.map((a) => a.email).join(', ')}` : null,
      fold.cc.length ? `CC: ${fold.cc.map((a) => a.email).join(', ')}` : null,
      fold.bcc.length ? `BCC: ${fold.bcc.map((a) => a.email).join(', ')}` : null,
    ].filter(Boolean).join('\n')
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
    } catch {
      // Clipboard unavailable (permissions/insecure context) — button just doesn't confirm.
    }
  }
  return (
    <button type="button" onClick={copy}
      className={`text-xs text-blue-700 underline hover:no-underline shrink-0 ${TAP_MD}`}>
      {copied ? <span role="status" aria-live="polite" aria-atomic="true">Copied ✓</span> : 'Copy all recipients'}
    </button>
  )
}

/**
 * Per-group include/channel checklist for the bulk "Review & email" and bulk
 * "Resend email" dialogs — identical layout + copy in both, driven by the
 * shared `bulkGroups` state, so a client's standing CC/BCC toggle is visible
 * (and off-able) on every bulk send surface, not just the first-send one.
 *
 * Every group lists the ACTUAL addresses it resolves to across the selection,
 * matching the per-incident send modal (`RecipientGroupToggles`), plus a
 * folded "these emails will go to" summary. A bulk send is N emails with N
 * different recipient sets, so each address carries the number of selected
 * incidents that reach it.
 *
 * `preview` greys out a group once the lookup confirms NONE of the selected
 * incidents have an address for it — a disabled row is purely presentational
 * (the checked value + send fold are untouched either way, since an empty
 * group folds to nothing regardless). `loading` / `error` / `idle` leave every
 * row enabled: an unknown answer must never read as "nothing on file".
 */
function AutoGroupChecklist({ groups, setGroups, opsMailbox, preview, fold, manualTo }: {
  groups: RecipientPrefs
  setGroups: (updater: (g: RecipientPrefs) => RecipientPrefs) => void
  opsMailbox: string[]
  preview: BulkRecipientPreview
  /** Folded preview of the whole selection, or null while it isn't known. */
  fold: BulkFoldPreview | null
  /** Live value of the manual To textarea — decides the empty-To warning's wording. */
  manualTo: string
}) {
  const data = preview.status === 'ready' ? preview.data : null
  const total = data?.totalChecked ?? 0
  // Drives the deferred render of the by-site breakdown below.
  const [breakdownOpen, setBreakdownOpen] = useState(false)
  const bounced = useMemo(
    () => new Map((data?.bounced ?? []).map((b) => [b.email.toLowerCase(), b])),
    [data],
  )
  // Only offer a deep-linked "Set them up →" when the whole selection shares
  // one client — a mixed selection has no single coverage row to land on.
  const singleClientId = useMemo(() => {
    if (!data) return null
    const ids = new Set(data.variants.flatMap((v) => v.clientIds))
    return ids.size === 1 ? [...ids][0] : null
  }, [data])
  const coverageHref = `/dashboard/admin/reports/ci-email-coverage${singleClientId ? `?client=${singleClientId}` : ''}`
  // Not memoized — AddressList isn't itself React.memo'd (it re-renders with
  // its parent regardless of prop identity), so a useCallback here would
  // only add ceremony, not skip any work. Defined once per render and
  // reused across the group-row map below, rather than an inline literal
  // per row, purely to keep the map body readable.
  const linkForAddress = (e: string) => {
    if (!data) return null
    const owner = ownerLinkForAddress(data.variants, e)
    if (!owner) return null
    return owner.kind === 'detachment'
      ? `/dashboard/admin/clients/detachments/${owner.id}`
      : `/dashboard/admin/clients/companies?client=${owner.id}`
  }

  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-xs font-medium text-gray-600">Auto-recipient groups (applied per incident):</p>
        {preview.status === 'loading' && <span className="text-xs text-gray-400">Resolving recipients…</span>}
      </div>
      {preview.status === 'error' && (
        <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded px-2 py-1">
          Couldn&apos;t resolve the recipients for this selection ({preview.message}) — the groups below are left on,
          and each email still goes to whoever is on file for its own incident.
        </p>
      )}
      {GROUP_DISPLAY_ORDER.map((key) => {
        const label = GROUP_LABELS[key]
        const fixed = FIXED_CHANNEL[key]
        const addresses = data ? groupAddresses(data.variants, key) : []
        const covered = data ? incidentsWithGroup(data.variants, key) : 0
        const invalid = (data?.invalid ?? []).filter((iv) => iv.key === key)
        // Only worth computing (and only meaningful) once the selection spans
        // more than one variant — a single-variant selection has one site by
        // definition, so every address trivially "covers" all of it.
        const sites = data && data.variants.length > 1 ? addressSites(data.variants, key) : null
        // Only ever disable once the lookup positively confirms zero addresses.
        const rowDisabled = !!data && covered === 0 && invalid.length === 0
        return (
          // Bordered row box mirrors the per-incident send modal
          // (RecipientGroupToggles) — with an address list under each toggle,
          // the two surfaces need the same visual grouping to stay readable.
          <div key={key} className="rounded-md border border-gray-200 bg-gray-50 px-2.5 py-2">
            <div className="flex items-center justify-between gap-2 text-sm">
              <label className={`flex items-center gap-2 ${TAP_MD} ${rowDisabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'}`}>
                {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_MD and forwards the tap */}
                <input type="checkbox" className="rounded border-gray-300 text-blue-600 focus:ring-blue-500 disabled:cursor-not-allowed"
                  checked={groups[key].include}
                  disabled={rowDisabled}
                  onChange={(e) => setGroups((g) => ({ ...g, [key]: { ...g[key], include: e.target.checked } }))} />
                <span>Include {label}</span>
              </label>
              {fixed ? (
                <span className={`text-xs font-medium uppercase tracking-wide text-gray-500 border border-gray-300 rounded px-1.5 py-0.5${!groups[key].include ? ' opacity-50' : ''}`}
                  aria-label={`${label} channel: ${fixed.toUpperCase()}`}
                  title={key === 'client_bcc'
                    ? 'Blind-copied — hidden from everyone else on the email'
                    : 'Copied — visible to all recipients'}>
                  {fixed}
                </span>
              ) : (
                <select className={`text-base md:text-xs border-gray-300 rounded disabled:opacity-50 ${TAP_SELECT_MD}`}
                  value={groups[key].channel}
                  disabled={!groups[key].include}
                  onChange={(e) => setGroups((g) => ({ ...g, [key]: { ...g[key], channel: e.target.value as RecipientChannel } }))}
                  aria-label={`${label} channel`}>
                  <option value="to">To</option>
                  <option value="cc">CC</option>
                </select>
              )}
            </div>
            {GROUP_CAPTIONS[key] && (
              <p className="pl-6 text-xs text-gray-400">{GROUP_CAPTIONS[key]}</p>
            )}
            {key === 'sa_ops' && opsMailbox.length > 0 && (
              <p className="pl-6 text-xs text-gray-400">Ops mailbox: {opsMailbox.join(', ')}</p>
            )}
            {data && (
              <p className="pl-6 text-xs text-gray-500 break-words">
                {addresses.length > 0
                  ? <AddressList addresses={addresses} total={total} bounced={bounced} sites={sites} linkForAddress={linkForAddress} />
                  : invalid.length === 0 && (
                      <span className="text-gray-400">
                        None of the {total} selected incident{total === 1 ? '' : 's'} has an address on file for this.
                        {key !== 'sa_ops' && (
                          // tap-ok: inline prose link at the end of a sentence — a 44px box would break the line flow
                          <> <a href={coverageHref} target="_blank" rel="noreferrer" className="text-blue-600 underline hover:no-underline"
                               aria-label={`Set up ${label} on the coverage report`}>Set them up →</a></>
                        )}
                      </span>
                    )}
                {invalid.map((iv) => {
                  const hasFixTarget = iv.key === 'detachment_email' ? !!iv.detachmentId : !!iv.clientId
                  return (
                    <span key={iv.email} className="ml-1 text-amber-700">
                      ⚠ {iv.email} (invalid — excluded)
                      {hasFixTarget && (
                        // tap-ok: inline prose link inside a running note — a 44px box would break the line flow
                        <> <a className="text-blue-600 underline hover:no-underline" target="_blank" rel="noreferrer"
                             title="Opens the first incident's record carrying this address — the same address may also be on file elsewhere."
                             aria-label={`Fix ${iv.email} — opens the first incident's record carrying this address; the same address may also be on file elsewhere.`}
                             href={iv.key === 'detachment_email'
                               ? `/dashboard/admin/clients/detachments/${iv.detachmentId}`
                               : `/dashboard/admin/clients/companies?client=${iv.clientId}`}>fix →</a></>
                      )}
                    </span>
                  )
                })}
              </p>
            )}
          </div>
        )
      })}

      {data && data.variants.length > 1 && (
        // Children are rendered only while open. <details> hides its content
        // visually but React still mounts and reconciles it, and this list is
        // up to one header + five group lines PER VARIANT — a 200-incident
        // selection of mostly-distinct address sets is ~1000 nodes. That cost
        // would otherwise be paid on every re-render of this component, which
        // includes every keystroke in the manual To/CC/BCC boxes above (that
        // state lives in the parent). max-h-48 bounds the viewport, not the tree.
        <details className="text-xs text-gray-600" onToggle={(e) => setBreakdownOpen(e.currentTarget.open)}>
          <summary className="cursor-pointer select-none text-gray-500 hover:text-gray-700">
            View breakdown by site ({data.variants.length} distinct recipient sets)
          </summary>
          {breakdownOpen && (
          <div className="mt-1.5 space-y-1.5 max-h-48 overflow-y-auto pr-1">
            {/* Index key: `data.variants` comes whole from one lookup fetch and is
                never reordered/filtered in place — the groups/fold state above it
                doesn't touch this array, only re-derives from it — so there's no
                stable content field (site list can be empty/"Unknown site" and
                isn't unique) worth deriving over the array's own position. */}
            {data.variants.map((v, i) => (
              <div key={i} className="rounded border border-gray-200 bg-white px-2 py-1.5">
                <p className="font-medium text-gray-700">
                  {v.detachments.map((d) => d.name).join(', ') || 'Unknown site'}
                  {v.siteCount > v.detachments.length && ` +${v.siteCount - v.detachments.length} more site${v.siteCount - v.detachments.length === 1 ? '' : 's'}`}
                  <span className="font-normal text-gray-400"> · {v.count} incident{v.count === 1 ? '' : 's'}</span>
                </p>
                {GROUP_DISPLAY_ORDER.filter((k) => (v.groups[k] ?? []).length > 0).map((k) => (
                  <p key={k} className="text-gray-500 break-words">
                    <span className="text-gray-400">{GROUP_LABELS[k]}:</span> {v.groups[k].join(', ')}
                  </p>
                ))}
                {GROUP_DISPLAY_ORDER.every((k) => (v.groups[k] ?? []).length === 0) && (
                  <p className="text-gray-400">No addresses on file — these sends are skipped unless a manual To is set.</p>
                )}
              </div>
            ))}
          </div>
          )}
        </details>
      )}

      {fold && (
        <div className="rounded-md bg-blue-50 border border-blue-200 px-2.5 py-2 text-xs text-blue-900 space-y-0.5">
          <div className="flex items-start justify-between gap-2">
            <div className="break-words">
              <span className="font-semibold">
                {fold.totalIncidents === 1 ? 'This email will go to (To):' : 'These emails will go to (To):'}
              </span>{' '}
              {fold.to.length > 0
                ? <AddressList addresses={fold.to} total={fold.totalIncidents} bounced={bounced} tone="strong" />
                : <span className="text-blue-700">— nobody yet —</span>}
            </div>
            <CopyRecipientsButton fold={fold} />
          </div>
          {fold.cc.length > 0 && (
            <div className="break-words">
              <span className="font-semibold">CC:</span>{' '}
              <AddressList addresses={fold.cc} total={fold.totalIncidents} bounced={bounced} tone="strong" />
            </div>
          )}
          {fold.bcc.length > 0 && (
            <div className="break-words">
              <span className="font-semibold">BCC:</span>{' '}
              <AddressList addresses={fold.bcc} total={fold.totalIncidents} bounced={bounced} tone="strong" />
            </div>
          )}
          {fold.skipped > 0 && (
            <p className="text-red-700">
              ⚠ {fold.skipped} of {fold.totalIncidents} incident{fold.totalIncidents === 1 ? '' : 's'} would reach
              nobody and {fold.skipped === 1 ? 'is' : 'are'} skipped
              {manualTo.trim() === '' ? ' — add a To address above to include them.' : '.'}
            </p>
          )}
        </div>
      )}
      {data?.bounceCheckFailed && <BounceCheckFailedNote />}
    </div>
  )
}

export default function IncidentDashboard({ sheetParam = 'view', allRecords, totalIncidentCount, isElevated, isAdmin, isSa, isSuperAdmin = false, currentSaId, currentSaName, userId, notificationEmails, notificationCc = '', notificationBcc = '', liveShareIds = [], opsMailbox = [], recipientPrefs, assignableUsers, today, nowMs, aiNudgeHint = false }: Props) {
  // Only true once the loader's cap is genuinely reached. Sorting is in-memory
  // over the loaded window, so if that window is ever a subset the page has to
  // say so rather than let "oldest first" imply the oldest on record.
  const truncated = totalIncidentCount > allRecords.length

  // Incidents dated after they were filed — always a typo, and the default
  // newest-first order parks them permanently at the top of Active Incidents.
  // Counted over ALL loaded records, not the filtered set: the point is to
  // surface them even when the current filters happen to hide them.
  const futureDated = useMemo(() => {
    return allRecords.filter((r) => isFutureDated(r.incident_date, nowMs))
  }, [allRecords, nowMs])

  // The Total / Resolved & Pending Review / Reviewed & Email Sent stat cards
  // below count over the FULL loaded set — every client, no date bound at all
  // (the on-page date filter is empty by default). Their Statistics links need
  // a window wide enough to hold every one of those rows on the same
  // basis=incident axis the RPC filters on, or the two pages disagree. Derived
  // from the data itself (earliest/latest incident_date actually on file)
  // rather than a fixed lookback, so the link stays exact as the corpus grows
  // — a hardcoded "last 90 days" would silently drift out of sync the moment
  // the true history got longer than that.
  // The Unresolved card needs the same treatment on the FILED axis: it links
  // with basis=filed, so its window must span every open case's created_at. A
  // fixed lookback drifts the moment a case stays open longer than the window.
  const { incident: incidentDateBounds, filed: filedDateBounds } = useMemo(() => {
    if (allRecords.length === 0) return { incident: { from: today, to: today }, filed: { from: today, to: today } }
    const span = (pick: (r: IncidentRow) => string) => {
      let min = pick(allRecords[0])
      let max = min
      for (const r of allRecords) {
        const v = pick(r)
        if (new Date(v).getTime() < new Date(min).getTime()) min = v
        if (new Date(v).getTime() > new Date(max).getTime()) max = v
      }
      return { from: phtDateOf(min), to: phtDateOf(max) }
    }
    return { incident: span((r) => r.incident_date), filed: span((r) => r.created_at) }
  }, [allRecords, today])
  // client=all: the loader's own query has no client scope, so the default
  // McDonald's-only Statistics view would undercount every one of these links.
  const statsAllClientsHref = useCallback((extra: string) =>
    `${STATS}?client=all&basis=incident&from=${incidentDateBounds.from}&to=${incidentDateBounds.to}${extra}`,
    [incidentDateBounds],
  )

  const liveShareSet = useMemo(() => new Set(liveShareIds), [liveShareIds])
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const searchParams = useSearchParams()
  const dateRangeLabelId = useId()
  const [search, setSearch] = useState('')
  const [riskFilter, setRiskFilter] = useState('')
  const [detFilter, setDetFilter] = useState('')
  // SAs default to their own submissions; admins/supervisors default to All SA.
  const [saFilter, setSaFilter] = useState(isElevated ? '' : (currentSaId ?? ''))
  const [ownerFilter, setOwnerFilter] = useState('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [view, changeView] = useTableView('ewIncidentView')
  const [cardCols, setCardCols] = useCardColumns('eaglewatch.incidents.cardCols.v1')

  const [bulkModal, setBulkModal] = useState<null | { mode: CiBulkModalMode; ids: string[] }>(null)
  const [emails, setEmails] = useState(notificationEmails)
  const [cc, setCc] = useState(notificationCc)
  const [bcc, setBcc] = useState(notificationBcc)
  const [bulkGroups, setBulkGroups] = useState<RecipientPrefs>(recipientPrefs ?? ALL_ON_GROUPS)
  const [bulkError, setBulkError] = useState<string | null>(null)
  const [bulkPending, startBulk] = useTransition()
  const [deleteBusy, startDelete] = useTransition()
  // Bulk-delete dialog: the target ({ ids, clear }) is captured at click time — each of the three
  // queue sections passes its own clear callback, and the count in the title is the array sent to
  // the action — and kept in its own state, with `open` driven separately so the copy does not
  // blank during the close animation.
  const [deleteTarget, setDeleteTarget] = useState<{ ids: string[]; clear: () => void }>({ ids: [], clear: () => {} })
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [recipientPreview, setRecipientPreview] = useState<BulkRecipientPreview>({ status: 'idle' })
  const [emailPreviewOpen, setEmailPreviewOpen] = useState(false)
  // Row-level "Preview email" (admins): the incident whose email is being previewed with the saved recipient list.
  const [rowPreviewId, setRowPreviewId] = useState<string | null>(null)
  const closeRowPreview = useCallback(() => setRowPreviewId(null), [])
  const [exporting, setExporting] = useState(false)

  // Reassign dialog state — null = closed, {ids} = open
  const [reassign, setReassign] = useState<{ ids: string[] } | null>(null)

  // Bulk "Assign owner…" state — null = closed, {ids} = open. AssignOwnerDialog
  // owns its own picker open state, so this just gates whether the bar renders.
  const [assignBulk, setAssignBulk] = useState<{ ids: string[] } | null>(null)

  // Quick-look sheet: which incident is open + the section snapshot for prev/next.
  // Initialised from a ?view=<id> deep link so "Copy link" and the dashboard's
  // Critical Incidents pill rows land here with the sheet already open.
  const [viewState, setViewState] = useState<{ id: string; orderedIds: string[] } | null>(
    () => viewStateForId(allRecords, searchParams.get(sheetParam)),
  )
  const openRow = viewState ? (allRecords.find((r) => r.id === viewState.id) ?? null) : null

  // Stable handlers so the sheet's keydown listener (which depends on onNavigate)
  // doesn't churn on every dashboard re-render (filter/search keystrokes).
  const navigateView = useCallback((id: string) => setViewState((s) => (s ? { ...s, id } : s)), [])
  const closeView = useCallback((o: boolean) => { if (!o) setViewState(null) }, [])
  // Stable too: the bulk dialog and the email preview each register a document keydown listener whose
  // effect depends on these, so an inline arrow would re-register it (moving it to the END of the
  // listener order) on every dashboard render.
  const closeBulkModal = useCallback(() => setBulkModal(null), [])
  const closeEmailPreview = useCallback(() => setEmailPreviewOpen(false), [])

  // Keep the URL's ?view param in sync with the open sheet so the link stays
  // copyable and prev/next updates it. No server component on this route reads
  // ?view (the CI page reads no searchParams), so the write is SHALLOW. It is the
  // History API via useUrlParams, so the address bar moves in the same frame
  // instead of after a full RSC round-trip (see lib/use-url-params.ts). Only
  // write when the param actually differs, which no-ops on mount (state was
  // derived from the URL) and under StrictMode's double effect-fire.
  const { writeParams } = useUrlParams()
  useEffect(() => {
    const current = new URLSearchParams(window.location.search).get(sheetParam)
    const desired = viewState?.id ?? null
    if (current === desired) return
    writeParams((q) => { if (desired) q.set(sheetParam, desired); else q.delete(sheetParam) }, { shallow: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewState?.id])

  // SA options = the SAs present in the records, plus the viewer themselves (so
  // a never-filed SA still appears and their default selection resolves).
  const saOptions = useMemo(() => {
    const byId = new Map<string, string>()
    for (const r of allRecords) {
      if (r.sa_id) byId.set(r.sa_id, r.security_assistants?.full_name ?? '—')
    }
    if (currentSaId && !byId.has(currentSaId)) byId.set(currentSaId, currentSaName ?? 'You')
    return Array.from(byId, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
  }, [allRecords, currentSaId, currentSaName])

  // Owner filter options = every owner present in the records, plus every
  // assignable user (so a fresh officer with zero cases still appears).
  const ownerOptions = useMemo(() => {
    const byId = new Map<string, string>()
    for (const r of allRecords) if (r.assigned_to) byId.set(r.assigned_to, r.owner?.full_name ?? 'Owner')
    for (const u of assignableUsers) if (!byId.has(u.id)) byId.set(u.id, u.name)
    return [
      { value: '__unowned', label: 'Unowned' },
      ...Array.from(byId, ([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label)),
    ]
  }, [allRecords, assignableUsers])

  // Detachment filter options = the detachments present in the records.
  const detOptions = useMemo(() => {
    const names = new Set<string>()
    for (const r of allRecords) { if (r.detachments?.name) names.add(r.detachments.name) }
    return Array.from(names).sort((a, b) => a.localeCompare(b)).map(name => ({ value: name, label: name }))
  }, [allRecords])

  // Per-row edit capability mirrors the detail page's gate
  // (canEdit = isAdmin || userId === submitted_by). Admins can edit any incident;
  // a non-admin sees Edit only on the reports they personally submitted. The set
  // is built once so the table predicate stays O(1) per row.
  const ownIncidentIds = useMemo(
    () => new Set(allRecords.filter((r) => r.submitted_by === userId).map((r) => r.id)),
    [allRecords, userId],
  )
  const canEditRow = useCallback(
    (id: string) => isAdmin || ownIncidentIds.has(id),
    [isAdmin, ownIncidentIds],
  )

  // Per-row Assign / Take control, shared by every <IncidentTable> instance.
  // assignIncident does NOT revalidate server-side (the list page is heavy),
  // so this refreshes the view itself; bulkAssignIncidents (below) already
  // revalidates the list path — never call router.refresh() after that one.
  const renderAssign = useCallback((row: IncidentRow) => (
    <AssignOwnerDialog
      variant="compact"
      ids={[row.id]}
      assignedTo={row.assigned_to ?? null}
      viewerId={userId}
      isAdmin={isAdmin}
      isSa={isSa}
      submittedBy={row.submitted_by ?? null}
      users={assignableUsers}
      onAssign={async (ids, uid) => {
        const res = await assignIncident(ids[0], uid)
        // The action returned (ok or a returned error): the server answered, so a stale connection-lost toast goes (h34).
        const owed = noteServerReached()
        // Awaited: the dialog's own busy flag (disabled Assign / Take, no second write) holds through the probe and the refresh being issued, not just until the action returns (not until the refreshed rows land).
        if ('ok' in res) { toast.success(uid ? 'Owner updated' : 'Owner cleared'); await safeRefresh() }
        else if (owed) await safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
        return res
      }}
    />
  ), [userId, isAdmin, isSa, assignableUsers, safeRefresh])

  const filtered = useMemo(() => {
    const q = search.toLowerCase().trim()
    // PHT day bounds. `new Date('2026-08-01')` is UTC midnight = 8 AM PHT, so
    // "from Aug 1" used to silently drop every incident filed before 8 AM that
    // day; `new Date(d + 'T23:59:59')` is worse still — no zone, so it parses
    // in the RUNTIME zone and the filter differs between SSR and the browser.
    const from = dateFrom ? Date.parse(phtDayBoundsUtc(dateFrom).gteUtc) : null
    const to   = dateTo   ? Date.parse(phtDayBoundsUtc(dateTo).lteUtc)   : null
    return allRecords.filter(r => {
      if (riskFilter && r.risk_category !== riskFilter) return false
      if (saFilter && r.sa_id !== saFilter) return false
      if (ownerFilter === '__unowned' ? !!r.assigned_to : ownerFilter && r.assigned_to !== ownerFilter) return false
      if (detFilter && r.detachments?.name !== detFilter) return false
      if (from || to) {
        const t = new Date(r.incident_date).getTime()
        if (from && t < from) return false
        if (to   && t > to)   return false
      }
      if (q) {
        return (
          (r.incident_type ?? '').toLowerCase().includes(q) ||
          (r.detachments?.name ?? '').toLowerCase().includes(q) ||
          (r.security_assistants?.full_name ?? '').toLowerCase().includes(q) ||
          (r.incident_ref ?? '').toLowerCase().includes(q)
        )
      }
      return true
    })
  }, [allRecords, search, riskFilter, saFilter, ownerFilter, detFilter, dateFrom, dateTo])

  const unresolved  = filtered.filter(r => r.status === 'unresolved')
  const resolved    = filtered.filter(r => r.status === 'resolved')
  const emailSent   = filtered.filter(r => r.status === 'email_sent')

  // Each section's on-screen order, as its IncidentTable reports it (the sort
  // lives inside the table). Selection ranges and the quick-look sheet's
  // prev/next follow this, not the server order. displayOrder() covers the
  // effect lag after a filter change and the first render (order still []).
  const [activeOrder, setActiveOrder] = useState<string[]>([])
  const [reviewOrder, setReviewOrder] = useState<string[]>([])
  const [sentOrder, setSentOrder] = useState<string[]>([])
  const activeIds = unresolved.map((r) => r.id)
  const reviewIds = resolved.map((r) => r.id)
  const sentIds = emailSent.map((r) => r.id)
  const activeDisplay = displayOrder(activeIds, activeOrder)
  const reviewDisplay = displayOrder(reviewIds, reviewOrder)
  const sentDisplay = displayOrder(sentIds, sentOrder)

  // Selection: one instance per section. It resets when the section's row SET
  // changes; a re-sort keeps it.
  // keepOnMembershipChange: a refresh or filter change keeps the ticks of rows still in the section
  // instead of wiping them (a bulk run's own refresh included), so ticks made around a bulk reopen survive.
  const KEEP_TICKS = { keepOnMembershipChange: true } as const
  const activeSel = useRowSelection(activeIds, activeDisplay, KEEP_TICKS)
  const reviewSel = useRowSelection(reviewIds, reviewDisplay, KEEP_TICKS)
  const sentSel   = useRowSelection(sentIds, sentDisplay, KEEP_TICKS)
  // A bulk run arms keepOnNextReset for the membership change its refresh causes. When the refreshed
  // rows arrive with the row set unchanged nothing consumes it, so drop it here. This effect is
  // declared AFTER the hooks', so on a changed set their own reset (which uses the keep) ran first.
  const dropActiveKeep = activeSel.dropKeep, dropReviewKeep = reviewSel.dropKeep, dropSentKeep = sentSel.dropKeep
  useEffect(() => { dropActiveKeep(); dropReviewKeep(); dropSentKeep() }, [allRecords, dropActiveKeep, dropReviewKeep, dropSentKeep])
  // The user acting before the refresh lands (any filter/search change, a toggle or Clear in ANY section)
  // cancels every pending keep, so the refresh cannot re-tick rows the user has since moved on from.
  // A section's own toggle/clear already drops its own keep; the other sections' are dropped here.
  // Counts the user's moves-on so a bulk call that was in flight when one happened can tell (doReopen).
  const retentionCancels = useRef(0)
  const cancelRetention = () => { retentionCancels.current++; dropActiveKeep(); dropReviewKeep(); dropSentKeep() }
  const guardSel = (sel: RowSelection) => ({
    onToggle: (id: string, opts?: { shift?: boolean }) => { cancelRetention(); sel.toggle(id, opts) },
    onTogglePage: (ids: string[], checked: boolean) => { cancelRetention(); sel.togglePage(ids, checked) },
    onClear: () => { cancelRetention(); sel.clear() },
  })
  const activeGuard = guardSel(activeSel), reviewGuard = guardSel(reviewSel), sentGuard = guardSel(sentSel)
  const filterSetter = <T,>(set: (v: T) => void) => (v: T) => { cancelRetention(); set(v) }

  const total = filtered.length
  const riskCounts: Record<RiskCategory, number> = { blue: 0, red: 0, orange: 0, green: 0 }
  for (const r of filtered) riskCounts[r.risk_category as RiskCategory]++

  const isFiltered = search || riskFilter || saFilter || ownerFilter || detFilter || dateFrom || dateTo

  // Resolved recipients for the currently-open bulk modal. Both the
  // 'email_sent' (Review & email) and 'resend' branches send real emails and
  // share AutoGroupChecklist, so both get the lookup — keyed off
  // `bulkModal.ids`, which is already the right id set for whichever branch
  // opened the modal (reviewSel.ids vs sentSel.ids; set at the button
  // onClick, see openResendModal / the "Mark Reviewed & Send Email" action).
  // 'resolved' mode has no checklist, so it's left at 'idle'.
  useEffect(() => {
    // Close a leftover email preview whenever the selection or mode changes —
    // otherwise reopening the bulk dialog would pop the preview straight back
    // open, showing the PREVIOUS selection's first incident.
    setEmailPreviewOpen(false)
    if (
      !bulkModal
      || (bulkModal.mode !== 'email_sent' && bulkModal.mode !== 'resend')
      || bulkModal.ids.length > ciBulkCap(bulkModal.mode)
    ) {
      setRecipientPreview({ status: 'idle' })
      return
    }
    let cancelled = false
    setRecipientPreview({ status: 'loading' })
    getBulkCiRecipientPreview(bulkModal.ids)
      .then((res) => {
        if (cancelled) return
        if (!res.ok || !res.data) {
          setRecipientPreview({ status: 'error', message: res.error ?? 'Lookup failed.' })
          return
        }
        setRecipientPreview({ status: 'ready', data: res.data })
      })
      .catch((e) => {
        if (cancelled) return
        setRecipientPreview({ status: 'error', message: actionFailureText(e, failedText('The recipient lookup')) })
      })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bulkModal?.mode, bulkModal?.ids.join(',')]) // csv-ok: effect dependency key, not a CSV row

  // Who each of the pending emails actually reaches, folded through the same
  // pure builder the send uses. Null until the lookup lands — a preview that
  // guessed while the addresses were still unknown would be worse than none.
  const bulkFold = useMemo<BulkFoldPreview | null>(() => {
    if (recipientPreview.status !== 'ready') return null
    return foldBulkPreview({
      variants: recipientPreview.data.variants,
      prefs: bulkGroups,
      toRaw: emails,
      ccRaw: cc,
      bccRaw: bcc,
    })
  }, [recipientPreview, bulkGroups, emails, cc, bcc])

  // ---- Bulk action handlers ----

  function runBulk() {
    // A second Enter/click before the first settles must not start a second batch (the dialog's own buttons are off while pending; this covers any other caller).
    if (!bulkModal || bulkPending) return
    setBulkError(null)
    const { mode, ids } = bulkModal
    startBulk(async () => {
      let rejected = false // set in the catch: a signed-out rejection skips the re-read (below)
      let signedOut = false // a signed-out rejection skips the re-read: a signed-out page GET redirects to /login and drops the open dialog
      // Neither bulk action revalidatePath()s, so the ONE repaint is this `finally`. It runs on every settled attempt: the email modes save the recipient defaults before they can return { error }, and a rejection mid-loop may follow sends and claims that already landed.
      try {
        const res = mode === 'resend'
          ? await bulkResendIncidentEmail(ids, emails, cc, bcc, bulkGroups)
          : await bulkUpdateIncidentStatus(
              ids, mode,
              mode === 'email_sent' ? emails : undefined,
              mode === 'email_sent' ? cc : undefined,
              mode === 'email_sent' ? bcc : undefined,
              mode === 'email_sent' ? bulkGroups : undefined,
            )
        noteServerReached() // the server answered; the `finally` repaint covers a refresh owed by an earlier rejection
        // { error } is refused before any status write (cap, read failure, nothing
        // eligible). The email modes may already have saved the recipient defaults,
        // which is why the `finally` still repaints. Shown in the dialog, which stays open.
        if ('error' in res) { setBulkError(res.error); return }
        toastBulkSummary(formatCiBulkSummary(mode, res))
        const sel = mode === 'resend' ? sentSel : mode === 'resolved' ? activeSel : reviewSel
        keepOnlyFailed(sel, [activeSel, reviewSel, sentSel], [...(res.failedIds ?? []), ...(res.notStarted ?? [])])
        setBulkModal(null)
      } catch (e) {
        rejected = true
        signedOut = isSignedOutRejection(e)
        addBreadcrumbLazy('action.rejected', 'incident-dash:bulk-status')
        // Shown ONCE, in the modal: a rejection leaves the modal open (nothing above closed it),
        // so that is where the admin is looking and where Retry is — a toast would repeat it.
        const [verb, partial] = mode === 'resend' ? ['Resend', 'Some emails may already be sent.']
          : mode === 'email_sent' ? ['Review & email', 'Some emails may already be sent.']
          : ['Mark resolved', 'Some incidents may already be updated.']
        setBulkError(actionFailureText(e, `${verb} failed — check your connection and try again. ${partial}`))
      } finally {
        // Awaited inside startBulk: the bulk buttons (bulkPending) stay locked until the refreshed rows land, so a re-select + second bulk action cannot act on the old statuses.
        if (rejected) { if (!signedOut) await safeRefresh({ startTransition: startBulk }) }
        else await safeRefresh({ startTransition: startBulk })
      }
    })
  }

  function deleteSelected(ids: string[], clear: () => void) {
    if (ids.length === 0) return
    setDeleteTarget({ ids, clear })
    setDeleteOpen(true)
  }

  function runDeleteSelected() {
    const { ids, clear } = deleteTarget
    startDelete(async () => {
      try {
        const res = await softDeleteIncidents(ids)
        const owed = noteServerReached() // the server answered (ok or a returned error): a stale connection-lost toast goes (h34)
        if (!res.ok) {
          toast.error(res.error)
          if (owed) void safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
          return
        }
        clear()
        toast.success(`${res.count} moved to Trash.`, {
          duration: 6000,
          action: { label: 'View Trash', onClick: () => router.push('/dashboard/admin/reports-trash?tab=ci') },
          cancel: { label: 'View audit log', onClick: () => router.push('/dashboard/admin/audit-log?resource=sa_critical_incident:') },
        })
        // The action revalidates on success (reports-trash), so its response already re-renders the route: no refresh.
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'incident-dash:bulk-delete')
        // The call rejected, so some or all rows may already be in Trash: refresh once so the list shows the truth.
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'in Trash')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      } finally {
        setDeleteOpen(false)
      }
    })
  }

  async function doReassign(ids: string[], r: ReassignResult) {
    // reassignIncidents no longer revalidatePath()s. It writes in chunks of 50, so it can return
    // { updated > 0, error } (a later chunk failed): repaint whenever anything was written, but
    // only report success when nothing failed. A rejection may follow committed chunks, so it
    // repaints too (and keeps the selection, since we cannot tell what landed).
    let res: Awaited<ReturnType<typeof reassignIncidents>>
    try {
      res = await reassignIncidents(ids, r)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'incident-dash:reassign')
      toast.error(actionFailureText(e, 'Reassign failed — check your connection and try again. Some incidents may already be reassigned.'))
      if (!isSignedOutRejection(e)) await safeRefresh() // awaited: the reassign dialog stays busy through the probe and the refresh being issued (not until the refreshed rows land)
      return
    }
    const owed = noteServerReached() // the server answered (ok or a returned error): a stale connection-lost toast goes (h34)
    if (res.error) {
      toast.error(res.error)
      // Reconcile from what actually landed: the written rows leave the selection (and the
      // dialog's count), the rest stay so the admin can retry them.
      if (res.updatedIds.length > 0) {
        for (const sel of [activeSel, reviewSel, sentSel]) sel.togglePage(res.updatedIds, false)
        setReassign((s) => {
          if (!s) return s
          const ids = s.ids.filter((id) => !res.updatedIds.includes(id))
          return ids.length > 0 ? { ids } : null // everything landed: nothing left to retry, close the dialog
        })
      }
    } else {
      toast.success(`Reassigned ${res.updated}${res.skipped ? ` · ${res.skipped} unchanged` : ''}`)
      if (res.ownershipSkipped) {
        toast.warning('The new SA has no login yet — case ownership was not transferred (detachment/SA still updated).')
      }
      setReassign(null)
      activeSel.clear()
      reviewSel.clear()
      sentSel.clear()
    }
    if (res.updated > 0) await safeRefresh()
    else if (owed) await safeRefresh() // nothing was written, so nothing revalidated: run the owed recovery refresh
  }

  async function doReopen(ids: string[], to: 'resolved' | 'unresolved', sel: RowSelection) {
    // bulkReopenIncidents doesn't revalidatePath(). A returned { error } was refused
    // before any write (cap, read failure, nothing eligible), so there's no repaint. Counts
    // come back on success. A rejection may have landed with only the response lost, so
    // repaint once and keep the selection for a retry.
    let res: Awaited<ReturnType<typeof bulkReopenIncidents>>
    const cancelsBefore = retentionCancels.current
    try {
      res = await bulkReopenIncidents(ids, to)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'incident-dash:reopen')
      toast.error(actionFailureText(e, 'Reopen failed — check your connection and try again.'))
      if (!isSignedOutRejection(e)) void safeRefresh()
      return
    }
    const owed = noteServerReached() // the server answered (ok or a returned error): a stale connection-lost toast goes (h34)
    if ('error' in res) {
      toast.error(res.error)
      if (owed) void safeRefresh() // a returned error revalidated nothing: run the owed recovery refresh
      return
    }
    toastBulkSummary(formatCiBulkSummary(to === 'resolved' ? 'reopen_resolved' : 'reopen_unresolved', res))
    // The user filtered, toggled or cleared during the await: leave their selection alone (re-ticking could select a row the new filter hides, clearing would wipe a row they ticked since).
    if (retentionCancels.current === cancelsBefore) keepOnlyFailed(sel, [activeSel, reviewSel, sentSel], res.failedIds)
    void safeRefresh() // no lock is held on this path (the bulk bar stays enabled), so it is not awaited
  }

  function openResendModal(ids: string[]) {
    // Always re-seed from the saved defaults so stale `emails`/`cc`/`bulkGroups` state
    // (e.g. left over from a since-closed "Review & email" dialog on the same shared
    // state) is never carried into a resend.
    setBulkError(null)
    setEmails(notificationEmails)
    setCc(notificationCc)
    setBcc(notificationBcc)
    setBulkGroups(recipientPrefs ?? ALL_ON_GROUPS)
    setBulkModal({ mode: 'resend', ids })
  }

  async function exportSelected(ids: string[]) {
    if (ids.length === 0 || exporting) return
    setExporting(true)
    try {
      // POST, not a GET URL: the old ?ids= link was capped at 200 and dropped the rest silently.
      const res = await fetch('/api/export/critical-incident', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      })
      if (!res.ok) {
        const msg = await res.json().then((b: { error?: string }) => b?.error).catch(() => null)
        toast.error(msg ?? 'Export failed — try again.')
        return
      }
      const blob = await res.blob()
      const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'CI_selected.xlsx'
      download(blob, name)
    } catch {
      toast.error('Export failed — check your connection and try again.')
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="space-y-6">

      {truncated && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <span className="font-semibold">Showing the {allRecords.length.toLocaleString('en-PH')} most recent
          of {totalIncidentCount.toLocaleString('en-PH')} incidents.</span>{' '}
          Filters, sorting and CSV export cover the loaded {allRecords.length.toLocaleString('en-PH')} only —
          sorting oldest-first shows the oldest of these, not the oldest on record.
        </div>
      )}

      {futureDated.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <span className="font-semibold">
            {futureDated.length === 1
              ? '1 incident is dated in the future.'
              : `${futureDated.length} incidents are dated in the future.`}
          </span>{' '}
          An incident can&apos;t happen after it was reported, so the date was almost
          certainly mistyped — and it will sit at the top of the list until it&apos;s
          corrected.{' '}
          {futureDated.slice(0, 4).map((r, i) => (
            <span key={r.id}>
              {i > 0 && ', '}
              <button type="button" onClick={() => setViewState({ id: r.id, orderedIds: futureDated.map((f) => f.id) })}
                className={`font-medium underline hover:no-underline ${TAP_MD}`}>
                {r.incident_ref ?? r.detachments?.name ?? 'Open'}
              </button>
            </span>
          ))}
          {futureDated.length > 4 && ` +${futureDated.length - 4} more`}
        </div>
      )}

      {/* Summary Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <StatCard label="Total Incidents"           value={total}             color="bg-gray-50 border-gray-200 text-gray-800" href={statsAllClientsHref('')} />
        <StatCard label="Unresolved"                value={unresolved.length} color="bg-red-50 border-red-200 text-red-900" href={`${STATS}?client=all&stage=open&basis=filed&from=${filedDateBounds.from}&to=${filedDateBounds.to}&view=board`} />
        <StatCard label="Resolved & Pending Review" value={resolved.length}   color="bg-yellow-50 border-yellow-200 text-yellow-900" href={statsAllClientsHref('&stage=resolved')} />
        <StatCard label="Reviewed & Email Sent"     value={emailSent.length}  color="bg-green-50 border-green-200 text-green-900" href={statsAllClientsHref('&stage=emailed')} />
      </div>

      {/* Risk Distribution Bar */}
      {total > 0 && (
        <div className="bg-white rounded-xl border border-gray-200 p-5">
          <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-3">Risk Code Distribution</p>
          <div className="flex h-5 rounded-full overflow-hidden gap-0.5 mb-3">
            {(Object.keys(riskCounts) as RiskCategory[]).map(cat => {
              const pct = total > 0 ? (riskCounts[cat] / total) * 100 : 0
              return pct > 0 ? (
                <div key={cat} className={`${RISK_BAR[cat]} transition-all`} style={{ width: `${pct}%` }}
                  title={`${CODE_LABEL[cat]}: ${riskCounts[cat]}`} />
              ) : null
            })}
          </div>
          <div className="flex flex-wrap gap-4">
            {(Object.keys(riskCounts) as RiskCategory[]).map(cat => (
              <div key={cat} className="flex items-center gap-1.5">
                <span className={`w-2.5 h-2.5 rounded-full flex-shrink-0 ${RISK_DOT[cat]}`} />
                <span className="text-xs text-gray-600">{CODE_LABEL[cat]}</span>
                <span className="text-xs font-semibold text-gray-800">{riskCounts[cat]}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Trend Chart */}
      <TrendChart records={allRecords} today={today} />

      {/* Filter Bar */}
      <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
        {/* Row 1: search + dropdowns */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1 min-w-48">
            <svg className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35M17 11A6 6 0 1 1 5 11a6 6 0 0 1 12 0z" />
            </svg>
            <input
              type="text"
              aria-label="Search incidents"
              placeholder="Search by type, detachment, SA, or ref…"
              value={search}
              onChange={e => filterSetter(setSearch)(e.target.value)}
              className={`w-full pl-9 pr-3 py-2 text-base md:text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_MD}`}
            />
          </div>

          <select
            value={riskFilter}
            onChange={e => filterSetter(setRiskFilter)(e.target.value)}
            aria-label="Filter by risk code"
            className={`text-base md:text-sm border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white ${TAP_SELECT_MD}`}
          >
            <option value="">All Risk Codes</option>
            <option value="blue">Code Blue</option>
            <option value="red">Code Red</option>
            <option value="orange">Code Orange</option>
            <option value="green">Code Green</option>
          </select>

          <SaFilterSelect
            value={saFilter}
            onChange={filterSetter(setSaFilter)}
            options={saOptions}
            selfId={currentSaId}
          />

          <SearchableSelect
            value={ownerFilter}
            onChange={filterSetter(setOwnerFilter)}
            options={ownerOptions}
            placeholder="All owners"
            emptyText="No matching owner."
            ariaLabel="Filter by owner"
            className="min-w-[180px]"
          />

          <SearchableSelect
            value={detFilter}
            onChange={filterSetter(setDetFilter)}
            options={detOptions}
            placeholder="All Detachments"
            emptyText="No matching detachment."
            ariaLabel="Filter by detachment"
            className="min-w-[200px]"
          />
        </div>

        {/* Row 2: date range + actions */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-2" role="group" aria-labelledby={dateRangeLabelId}>
            <span id={dateRangeLabelId} className="text-xs font-medium text-gray-500 whitespace-nowrap">Incident Date</span>
            <input
              type="date"
              aria-label="Incident date from"
              value={dateFrom}
              onChange={e => filterSetter(setDateFrom)(e.target.value)}
              className={`text-base md:text-sm border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white ${TAP_MD}`}
            />
            <span className="text-xs text-gray-400" aria-hidden="true">to</span>
            <input
              type="date"
              aria-label="Incident date to"
              value={dateTo}
              onChange={e => filterSetter(setDateTo)(e.target.value)}
              className={`text-base md:text-sm border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white ${TAP_MD}`}
            />
          </div>

          {isFiltered && (
            <button
              onClick={() => { cancelRetention(); setSearch(''); setRiskFilter(''); setSaFilter(''); setOwnerFilter(''); setDetFilter(''); setDateFrom(''); setDateTo('') }}
              className={`text-sm text-gray-500 hover:text-gray-800 px-2 py-2 rounded-lg hover:bg-gray-100 transition-colors ${TAP_MD}`}
            >
              Clear all
            </button>
          )}

          <div className="ml-auto flex items-center gap-2">
            {view === 'cards' && (
              <CardColumnsControl value={cardCols} onChange={setCardCols} />
            )}
            <ViewToggle view={view} onChange={changeView} />
          </div>

          <button
            onClick={() => exportCSV(filtered, dateFrom, dateTo)}
            className={`flex items-center gap-1.5 text-sm text-gray-600 border border-gray-300 rounded-lg px-3 py-2 hover:bg-gray-50 transition-colors ${TAP_MD}`}
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
            </svg>
            Export CSV {isFiltered && <span className="text-xs text-blue-600 font-semibold">({filtered.length})</span>}
          </button>
        </div>
      </div>

      {/* Active Incidents */}
      <div>
        <SectionHeading dotColor="bg-red-500" label="Active Incidents" count={unresolved.length}
          countColor="text-red-700 bg-red-50 border border-red-200" />
        <IncidentTable
          rows={unresolved} showResolved={false} view={view}
          sortStorageKey="eaglewatch.incidents.sort.active.v1"
          selectable={isAdmin}
          isSelected={activeSel.isSelected}
          onToggle={activeGuard.onToggle}
          onTogglePage={activeGuard.onTogglePage}
          onView={(id) => setViewState({ id, orderedIds: activeDisplay })}
          onOrderChange={setActiveOrder}
          liveShareIds={liveShareSet}
          onPreview={isAdmin ? setRowPreviewId : undefined}
          canEdit={canEditRow}
          cardCols={cardCols}
          viewerId={userId}
          renderAssign={renderAssign}
          now={nowMs}
        />
        {isAdmin && activeSel.count > 0 && (() => {
          const actions: BulkBarAction[] = [
            {
              key: 'mark-resolved',
              label: 'Mark Resolved',
              tone: 'primary',
              onClick: () => { setBulkError(null); setBulkModal({ mode: 'resolved', ids: activeSel.ids }) },
              disabled: bulkPending,
            },
            {
              key: 'reassign',
              label: 'Reassign…',
              onClick: () => setReassign({ ids: activeSel.ids }),
            },
            {
              key: 'assign-owner',
              label: 'Assign owner…',
              onClick: () => setAssignBulk({ ids: activeSel.ids }),
            },
            {
              key: 'export',
              label: 'Export selected',
              disabled: exporting,
              onClick: () => { void exportSelected(activeSel.ids) },
            },
            ...(isSuperAdmin ? [{
              key: 'delete',
              label: 'Delete',
              tone: 'danger' as const,
              onClick: () => deleteSelected(activeSel.ids, activeSel.clear),
              disabled: deleteBusy,
            }] : []),
          ]
          return (
            <BulkBar
              count={activeSel.count}
              actions={actions}
              onClear={activeGuard.onClear}
            />
          )
        })()}
      </div>

      {/* Resolved & Pending Review */}
      <div>
        <SectionHeading dotColor="bg-yellow-400" label="Resolved & Pending Review" count={resolved.length}
          countColor="text-yellow-700 bg-yellow-50 border border-yellow-200" />
        <div className="opacity-90">
          <IncidentTable
            rows={resolved} showResolved={true} view={view}
            sortStorageKey="eaglewatch.incidents.sort.review.v1"
            selectable={isAdmin}
            isSelected={reviewSel.isSelected}
            onToggle={reviewGuard.onToggle}
            onTogglePage={reviewGuard.onTogglePage}
            onView={(id) => setViewState({ id, orderedIds: reviewDisplay })}
            onOrderChange={setReviewOrder}
            liveShareIds={liveShareSet}
            onPreview={isAdmin ? setRowPreviewId : undefined}
            canEdit={canEditRow}
            cardCols={cardCols}
            viewerId={userId}
            renderAssign={renderAssign}
            now={nowMs}
          />
        </div>
        {isAdmin && reviewSel.count > 0 && (() => {
          const actions: BulkBarAction[] = [
            {
              key: 'mark-reviewed',
              label: 'Mark Reviewed & Send Email',
              tone: 'primary',
              onClick: () => { setBulkError(null); setEmails(notificationEmails); setCc(notificationCc); setBcc(notificationBcc); setBulkGroups(recipientPrefs ?? ALL_ON_GROUPS); setBulkModal({ mode: 'email_sent', ids: reviewSel.ids }) },
              disabled: bulkPending,
            },
            {
              key: 'reopen',
              label: 'Reopen → Active',
              onClick: () => doReopen(reviewSel.ids, 'unresolved', reviewSel),
            },
            {
              key: 'reassign',
              label: 'Reassign…',
              onClick: () => setReassign({ ids: reviewSel.ids }),
            },
            {
              key: 'assign-owner',
              label: 'Assign owner…',
              onClick: () => setAssignBulk({ ids: reviewSel.ids }),
            },
            {
              key: 'export',
              label: 'Export selected',
              disabled: exporting,
              onClick: () => { void exportSelected(reviewSel.ids) },
            },
            ...(isSuperAdmin ? [{
              key: 'delete',
              label: 'Delete',
              tone: 'danger' as const,
              onClick: () => deleteSelected(reviewSel.ids, reviewSel.clear),
              disabled: deleteBusy,
            }] : []),
          ]
          return (
            <BulkBar
              count={reviewSel.count}
              actions={actions}
              onClear={reviewGuard.onClear}
            />
          )
        })()}
      </div>

      {/* Reviewed & Email Sent */}
      <div>
        <SectionHeading dotColor="bg-green-500" label="Reviewed & Email Sent" count={emailSent.length}
          countColor="text-green-700 bg-green-50 border border-green-200" />
        <div className="opacity-90">
          <IncidentTable
            rows={emailSent} showResolved={true} view={view}
            sortStorageKey="eaglewatch.incidents.sort.sent.v1"
            selectable={isAdmin}
            isSelected={sentSel.isSelected}
            onToggle={sentGuard.onToggle}
            onTogglePage={sentGuard.onTogglePage}
            onView={(id) => setViewState({ id, orderedIds: sentDisplay })}
            onOrderChange={setSentOrder}
            liveShareIds={liveShareSet}
            onPreview={isAdmin ? setRowPreviewId : undefined}
            canEdit={canEditRow}
            cardCols={cardCols}
            viewerId={userId}
            renderAssign={renderAssign}
            now={nowMs}
          />
        </div>
        {isAdmin && sentSel.count > 0 && (() => {
          const actions: BulkBarAction[] = [
            {
              key: 'reopen-resolved',
              label: 'Reopen → Resolved',
              onClick: () => doReopen(sentSel.ids, 'resolved', sentSel),
            },
            {
              key: 'resend',
              label: 'Resend email',
              tone: 'primary',
              onClick: () => openResendModal(sentSel.ids),
            },
            {
              key: 'reassign',
              label: 'Reassign…',
              onClick: () => setReassign({ ids: sentSel.ids }),
            },
            {
              key: 'assign-owner',
              label: 'Assign owner…',
              onClick: () => setAssignBulk({ ids: sentSel.ids }),
            },
            {
              key: 'export',
              label: 'Export selected',
              disabled: exporting,
              onClick: () => { void exportSelected(sentSel.ids) },
            },
            ...(isSuperAdmin ? [{
              key: 'delete',
              label: 'Delete',
              tone: 'danger' as const,
              onClick: () => deleteSelected(sentSel.ids, sentSel.clear),
              disabled: deleteBusy,
            }] : []),
          ]
          return (
            <BulkBar
              count={sentSel.count}
              actions={actions}
              onClear={sentGuard.onClear}
            />
          )
        })()}
      </div>

      {/* Batch status confirmation (admin) */}
      {bulkModal && (
        <CiBulkConfirmModal
          mode={bulkModal.mode}
          count={bulkModal.ids.length}
          pending={bulkPending}
          error={bulkError}
          confirmBlocked={bulkModal.mode !== 'resolved' && (
            // Structurally impossible to reach anyone: every group off
            // and no manual To. Known without the lookup.
            (AUTO_GROUP_KEYS.every((k) => !bulkGroups[k].include) && emails.trim() === '')
            // Or the resolved preview says not one of the selected
            // incidents has a To recipient. Every send would abort on
            // the server's EMPTY-TO GUARD.
            || (!!bulkFold && bulkFold.totalIncidents > 0 && bulkFold.skipped === bulkFold.totalIncidents)
          )}
          onConfirm={runBulk}
          onCancel={closeBulkModal}
          onPreview={bulkModal.mode !== 'resolved' && bulkModal.ids.length > 0 ? () => setEmailPreviewOpen(true) : null}
        >
          {bulkModal.mode !== 'resolved' && (
            <>
              <CiBulkRecipientFields to={emails} cc={cc} bcc={bcc} onTo={setEmails} onCc={setCc} onBcc={setBcc} />
              <AutoGroupChecklist groups={bulkGroups} setGroups={setBulkGroups} opsMailbox={opsMailbox} preview={recipientPreview} fold={bulkFold} manualTo={emails} />
            </>
          )}
        </CiBulkConfirmModal>
      )}

      {bulkModal && bulkModal.ids.length > 0 && (
        <CiEmailPreviewDialog
          open={emailPreviewOpen}
          onClose={closeEmailPreview}
          incidentId={bulkModal.ids[0]}
          toRaw={emails}
          ccRaw={cc}
          bccRaw={bcc}
          groups={bulkGroups}
          selectionNote={bulkModal.ids.length > 1
            ? `Showing 1 of the ${bulkModal.ids.length} selected incidents. Each one is sent as its own email, and the recipients differ per incident — the folded list is in the dialog behind this one.`
            : undefined}
        />
      )}

      {rowPreviewId && (
        <CiEmailPreviewDialog
          open
          onClose={closeRowPreview}
          incidentId={rowPreviewId}
          toRaw={notificationEmails}
          ccRaw={notificationCc}
          bccRaw={notificationBcc}
          groups={recipientPrefs}
        />
      )}

      {/* Reassign dialog */}
      <ReassignDialog
        open={!!reassign}
        count={reassign?.ids.length ?? 0}
        withSa
        onConfirm={(r) => doReassign(reassign!.ids, r)}
        onClose={() => setReassign(null)}
      />

      {/* Bulk "Assign owner…" — bulkAssignIncidents already revalidates the
          list path, so no router.refresh() here (never both). */}
      {assignBulk && (
        <div className="fixed bottom-20 left-1/2 z-40 -translate-x-1/2 rounded-lg border bg-white px-3 py-2 shadow-lg">
          <span className="mr-2 text-sm text-gray-700">{assignBulk.ids.length} selected —</span>
          {/* admin-only bar: an admin picks, so the filer is irrelevant */}
          <AssignOwnerDialog
            ids={assignBulk.ids}
            assignedTo={null}
            viewerId={userId}
            isAdmin={isAdmin}
            isSa={isSa}
            submittedBy={null}
            users={assignableUsers}
            onAssign={async (ids, uid) => {
              if (!uid) return { error: 'Pick an owner for a bulk assign.' }
              const res = await bulkAssignIncidents(ids, uid)
              if ('ok' in res) {
                toast.success(`Assigned ${res.updated}`)
                setAssignBulk(null)
                activeSel.clear(); reviewSel.clear(); sentSel.clear()
              }
              return res
            }}
          />
          <button type="button" className={`ml-2 text-xs text-gray-500 underline ${TAP_ALWAYS}`} onClick={() => setAssignBulk(null)}>Cancel</button>
        </div>
      )}

      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete ${deleteTarget.ids.length} incident${deleteTarget.ids.length > 1 ? 's' : ''}?`}
        description="They move to Trash — a super-admin can restore them."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={deleteBusy}
        onConfirm={runDeleteSelected}
      />

      <IncidentViewSheet
        open={viewState !== null}
        onOpenChange={closeView}
        row={openRow}
        orderedIds={viewState?.orderedIds ?? []}
        onNavigate={navigateView}
        isAdmin={isAdmin}
        userId={userId}
        notificationEmails={notificationEmails}
        notificationCc={notificationCc}
        notificationBcc={notificationBcc}
        recipientPrefs={recipientPrefs}
        shareLinkLive={openRow ? liveShareSet.has(openRow.id) : false}
        nowMs={nowMs}
        aiNudgeHint={aiNudgeHint}
      />

    </div>
  )
}
