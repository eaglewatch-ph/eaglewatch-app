'use client'

// app/dashboard/admin/website-leads/WebsiteLeadsClient.tsx
// Thin client wrapper around QueuePageShell for the Website Leads section.
// Mirrors the GuardMovementClient idiom: URL-driven filter handlers via
// useSearchParams + router.replace, server actions on transition/assign.

import { useCallback, useState } from 'react'
import { useSearchParams } from 'next/navigation'
import { useUrlParams } from '@/lib/use-url-params'
import Link from 'next/link'
import ParamLink from '@/components/admin/list/ParamLink'
import BulkSelectToggle from '@/components/admin/queue-page/BulkSelectToggle'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import ExportCsvButton from '@/components/admin/queue-page/ExportCsvButton'
import type { SectionPayload } from '@/components/admin/queue-page/types'
import type { InquiryRow, ApplicationRow } from '@/lib/website-leads/types'
import { toast } from 'sonner'
import { updateInquiryStatus, updateApplicationStatus, assignLead, revertLastStatusChange, rewindStatus, restoreLead, emailProposal, getApplicantDocumentSignedUrl, bulkScaffoldClients, scheduleSurvey, cancelSurvey, updateLeadDetails, deleteLead, type LeadEditFields } from './actions'
import { agingLabel } from '@/lib/website-leads/aging'
import { buildInquiryConfig, buildApplicationConfig } from './configs'
import { WebsiteLeadsNewItemsBanner } from './WebsiteLeadsNewItemsBanner'
import WebsiteLeadHighlighter from './WebsiteLeadHighlighter'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { openPendingTab } from '@/lib/ui/new-tab-fallback'

type Props = {
  tab: 'inquiries' | 'applications'
  mine: boolean
  inquirySections: SectionPayload<InquiryRow>[]
  applicationSections: SectionPayload<ApplicationRow>[]
  oldestNew: string | null
  admins: { id: string; name: string }[]
  currentUserId: string | null
  canManage: boolean
  /** canEditSection(access, 'website-leads') — view-only admins get no edit controls. */
  canEdit: boolean
  serverNowMs: number
  newCounts: { inquiries: number; applications: number }
  /** Raw `?q=` as the server applied it — echoed into the search box. */
  searchQuery: string
  /** Unfiltered row count for the "N of M" denominator; undefined when unfiltered. */
  grandTotal?: number
}

export default function WebsiteLeadsClient({
  tab,
  mine,
  inquirySections,
  applicationSections,
  oldestNew,
  admins,
  currentUserId,
  canManage,
  canEdit,
  serverNowMs,
  newCounts,
  searchQuery,
  grandTotal,
}: Props) {
  const safeRefresh = useSafeRefresh()
  const params = useSearchParams()
  const { writeParams, hrefWith } = useUrlParams()

  // ── URL helper ─────────────────────────────────────────────────────────
  // Via useUrlParams: useSearchParams lags a pending navigation, so a second
  // control used inside that window would drop the first change.
  function pushParam(key: string, value: string | null) {
    writeParams((next) => {
    if (value == null || value === '') {
      next.delete(key)
    } else {
      next.set(key, value)
    }
    // Reset per-status pagination on filter change. `per_page` counts: shrinking
    // the page size while on page 4 can land past the end of the filtered set.
    if (['q', 'type', 'per_page'].includes(key)) {
      for (const s of ['new', 'contacted', 'qualified', 'quoted', 'won', 'lost',
                        'screening', 'interview', 'hired', 'rejected']) {
        next.delete(`${s}_page`)
      }
    }
    })
  }

  // ── Filter values from URL ──────────────────────────────────────────────
  // Echo the server's trimmed `q` (not the raw param) so the box shows exactly
  // what was filtered on.
  const searchValue = searchQuery
  const activePillId = params.get('type') ?? null
  const sortRaw = params.get('sort') ?? null
  const sort: { key: string; dir: 'asc' | 'desc' } | null = sortRaw
    ? (() => {
        const [key, dirRaw] = sortRaw.split(':')
        const dir = dirRaw === 'asc' || dirRaw === 'desc' ? dirRaw : null
        return key && dir ? { key, dir } : null
      })()
    : null

  // ── Transition handlers ─────────────────────────────────────────────────
  // An auto-assign is a silent side effect of the status change, so it has to be
  // announced — otherwise a lead acquires an owner with nothing on screen saying so.
  const announceClaim = useCallback((r: { ok: true; claimed?: boolean } | { ok: false; error: string }) => {
    if (r.ok && r.claimed) toast.success('Assigned to you')
  }, [])

  const onTransitionInquiry = useCallback(
    async (id: string, from: string, to: string, reason?: string) => {
      const r = await updateInquiryStatus(id, from as any, to as any, reason)
      if (r.ok) { announceClaim(r); await safeRefresh() }
      return r
    },
    [safeRefresh, announceClaim],
  )

  const onTransitionApplication = useCallback(
    async (id: string, from: string, to: string, reason?: string) => {
      const r = await updateApplicationStatus(id, from as any, to as any, reason)
      if (r.ok) { announceClaim(r); await safeRefresh() }
      return r
    },
    [safeRefresh, announceClaim],
  )

  const onTransition = tab === 'inquiries' ? onTransitionInquiry : onTransitionApplication

  const onAssign = useCallback(
    async (id: string, userId: string | null) => {
      const table =
        tab === 'inquiries' ? 'website_inquiries' : 'website_applications'
      const r = await assignLead(table, id, userId)
      if (r.ok) void safeRefresh()
      return r
    },
    [tab, safeRefresh],
  )

  const onEmailProposal = useCallback(
    async (id: string, opts: { rate: string | null; guards: string | null }) => {
      const r = await emailProposal(id, opts)
      if (r.ok) void safeRefresh()
      return r
    },
    [safeRefresh],
  )

  const openDoc = useCallback(
    async (applicationId: string, path: string) => {
      const tab = openPendingTab() // inside the click, before the signing call (a late window.open is dropped by the pop-up blocker)
      try {
        const r = await getApplicantDocumentSignedUrl(applicationId, path)
        if (r.ok) tab.show(r.data.url, 'Could not open the file. Try again.', 'file')
        return r
      } finally { tab.cancel() }
    },
    [],
  )

  const onBulkScaffold = useCallback(async (ids: string[]) => {
    const r = await bulkScaffoldClients(ids)
    if (r.ok) {
      const total = r.matched + r.created
      toast.success(
        `Scaffolded ${total} client${total === 1 ? '' : 's'} — ${r.matched} matched, ${r.created} created` +
          (r.skipped ? `, ${r.skipped} skipped` : ''),
      )
      void safeRefresh()
    } else {
      toast.error(r.error)
    }
    return r
  }, [safeRefresh])

  const onScheduleSurvey = useCallback(async (id: string, args: { date: string; note: string | null }) => {
    const r = await scheduleSurvey(id, args)
    if (r.ok) await safeRefresh()
    return r
  }, [safeRefresh])

  const onCancelSurvey = useCallback(async (id: string) => {
    const r = await cancelSurvey(id)
    if (r.ok) await safeRefresh()
    return r
  }, [safeRefresh])

  // ── Lead management (Super Admin / Dept Manager only) ───────────────────
  const onUpdateDetails = useCallback(async (id: string, fields: LeadEditFields) => {
    const t = tab === 'inquiries' ? 'website_inquiries' as const : 'website_applications' as const
    const r = await updateLeadDetails(t, id, fields)
    if (r.ok) {
      toast.success('Lead updated')
      await safeRefresh()
    }
    return r
  }, [tab, safeRefresh])

  const onDelete = useCallback(async (id: string) => {
    const t = tab === 'inquiries' ? 'website_inquiries' as const : 'website_applications' as const
    const r = await deleteLead(t, id)
    if (r.ok) {
      // Same "last action, briefly" idea as the status undo: the lead is in the
      // Trash either way, but the toast saves a trip there for a misclick. The
      // action is only offered when we actually know which archive row to put
      // back — never a button that might no-op.
      toast.success(tab === 'inquiries' ? 'Inquiry deleted' : 'Application deleted', {
        duration: 10_000,
        ...(r.trashId
          ? {
              action: {
                label: 'Undo',
                onClick: async () => {
                  const restored = await restoreLead(r.trashId as string)
                  if (restored.ok) {
                    toast.success('Lead restored')
                    void safeRefresh()
                  } else {
                    toast.error(restored.error)
                  }
                },
              },
            }
          : {}),
      })
      await safeRefresh()
    }
    return r
  }, [tab, safeRefresh])

  const onUndo = useCallback(async (id: string) => {
    const t = tab === 'inquiries' ? 'website_inquiries' as const : 'website_applications' as const
    const r = await revertLastStatusChange(t, id)
    if (r.ok) {
      toast.success('Status change undone')
      await safeRefresh()
    }
    return r
  }, [tab, safeRefresh])

  const onRewind = useCallback(async (id: string, to: string) => {
    const t = tab === 'inquiries' ? 'website_inquiries' as const : 'website_applications' as const
    const r = await rewindStatus(t, id, to)
    if (r.ok) {
      toast.success(`Rewound to ${to}`)
      await safeRefresh()
    }
    return r
  }, [tab, safeRefresh])

  // ── Sort commit ─────────────────────────────────────────────────────────
  const onSortCommit = useCallback(
    (key: string | null, dir: 'asc' | 'desc' | null) => {
      writeParams((next) => {
        if (!key || !dir) {
          next.delete('sort')
        } else {
          next.set('sort', `${key}:${dir}`)
        }
      })
    },
    [writeParams],
  )

  // ── Bulk selection (inquiries tab only — "Scaffold clients") ─────────────
  const [bulkMode, setBulkMode] = useState(false)

  // ── Build config ────────────────────────────────────────────────────────
  const table = tab === 'inquiries' ? 'website_inquiries' : 'website_applications'
  const wiring = { onTransition, onAssign, onEmailProposal, openDoc, onBulkScaffold, onScheduleSurvey, onCancelSurvey, onUpdateDetails, onDelete, onUndo, onRewind, canManage, canEdit, viewerId: currentUserId, serverNowMs, admins, table } as const

  const inquiryConfig = buildInquiryConfig(wiring)
  const appConfig = buildApplicationConfig(wiring)
  const config = tab === 'inquiries' ? inquiryConfig : appConfig

  // ── Sections ────────────────────────────────────────────────────────────
  const sections =
    tab === 'inquiries'
      ? (inquirySections as SectionPayload<InquiryRow | ApplicationRow>[])
      : (applicationSections as SectionPayload<InquiryRow | ApplicationRow>[])

  // ── Result summary ──────────────────────────────────────────────────────
  // Without this a search reads as "several empty sections" — the shell keeps
  // every status section rendered, so there's no other signal that a search
  // matched 3 rows rather than nothing.
  const clearAllHref = `?tab=${tab}`

  function hrefWithout(key: string): string {
    return hrefWith((next) => next.delete(key))
  }

  // Removals go through the same writer as additions, so an export clicked right after sees them.
  function clearAll() {
    writeParams((next) => {
      for (const k of [...next.keys()]) next.delete(k)
      next.set('tab', tab)
    })
  }

  function chip(key: string, label: string) {
    return { key, label, clearHref: hrefWithout(key), onClear: () => writeParams((next) => next.delete(key)) }
  }

  const activeFilters = [
    ...(searchValue ? [chip('q', `“${searchValue}”`)] : []),
    ...(mine ? [chip('mine', 'My leads')] : []),
  ]

  // ── SLA metric card ─────────────────────────────────────────────────────
  const configWithMetric = {
    ...config,
    resultSummary: {
      sectionTotals: sections.map((s) => s.totalRows),
      activeFilters,
      clearAllHref,
      onClearAll: clearAll,
      // 'lead', not 'inquiry' — ResultSummary pluralizes by appending "s",
      // which would render "inquirys".
      noun: 'lead',
      grandTotal,
    },
    metricConfig: oldestNew
      ? {
          metrics: [
            {
              label: 'Oldest new lead',
              value: `${agingLabel(oldestNew, serverNowMs)} old`,
              tone: 'yellow' as const,
              hint: `Received ${formatPhtDateTime(oldestNew, 'medium')} — oldest still-uncontacted lead`,
            },
          ],
        }
      : undefined,
  }

  // ── "My leads" toggle ───────────────────────────────────────────────────
  // Both this and the tab links read `mine` from the pending query, not the rendered prop.
  function toggleMine(next: URLSearchParams) {
    if (next.get('mine') === '1') {
      next.delete('mine')
    } else {
      next.set('mine', '1')
    }
  }

  // ── Tab links (keep only the mine param) ────────────────────────────────
  function toTab(t: string) {
    return (next: URLSearchParams) => {
      const keepMine = next.get('mine') === '1'
      for (const k of [...next.keys()]) next.delete(k)
      next.set('tab', t)
      if (keepMine) next.set('mine', '1')
    }
  }

  return (
    <>
      <WebsiteLeadHighlighter />
      <WebsiteLeadsNewItemsBanner tab={tab} />

      {/* Tab bar + controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <nav className="flex gap-1 rounded-lg border border-gray-200 bg-gray-50 p-1" aria-label="Leads tabs">
          <ParamLink
            mutate={toTab('inquiries')}
            scroll
            aria-current={tab === 'inquiries' ? 'page' : undefined}
            className={cn(TAP_MD, 'inline-flex items-center rounded px-3 py-1.5 text-sm font-medium transition-colors', tab === 'inquiries'
                ? 'bg-white text-gray-900 shadow-sm'
                : 'text-gray-600 hover:text-gray-900')}
          >
            Inquiries
            {newCounts.inquiries > 0 && (
              <span className="ml-1.5 inline-flex items-center justify-center rounded-full bg-blue-100 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-blue-700" title={`${newCounts.inquiries} new ${newCounts.inquiries === 1 ? 'inquiry' : 'inquiries'}`}>
                {newCounts.inquiries}
              </span>
            )}
          </ParamLink>
          <ParamLink
            mutate={toTab('applications')}
            scroll
            aria-current={tab === 'applications' ? 'page' : undefined}
            className={cn(TAP_MD, 'inline-flex items-center rounded px-3 py-1.5 text-sm font-medium transition-colors', tab === 'applications'
                ? 'bg-white text-gray-900 shadow-sm'
                : 'text-gray-600 hover:text-gray-900')}
          >
            Applications
            {newCounts.applications > 0 && (
              <span className="ml-1.5 inline-flex items-center justify-center rounded-full bg-blue-100 px-1.5 py-0.5 text-[11px] font-semibold leading-none text-blue-700" title={`${newCounts.applications} new ${newCounts.applications === 1 ? 'application' : 'applications'}`}>
                {newCounts.applications}
              </span>
            )}
          </ParamLink>
        </nav>

        <div className="flex items-center gap-2">
          {tab === 'inquiries' && canEdit && (
            <BulkSelectToggle
              bulkMode={bulkMode}
              onBulkModeChange={setBulkMode}
              variant="medium"
            />
          )}
          {currentUserId && (
            <ParamLink
              mutate={toggleMine}
              className={cn(TAP_MD, 'inline-flex items-center rounded-md border px-3 py-1.5 text-sm font-medium transition-colors', mine
                  ? 'border-blue-600 bg-blue-600 text-white hover:bg-blue-700'
                  : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50')}
            >
              {mine ? 'My leads ✓' : 'My leads'}
            </ParamLink>
          )}
          {canManage && (
            <Link
              href="/dashboard/admin/website-leads/trash"
              className={cn(TAP_MD, 'inline-flex items-center rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50')}
              title="Restore deleted leads"
            >
              Trash
            </Link>
          )}
          <ExportCsvButton exportPath="/dashboard/admin/website-leads/export" />
        </div>
      </div>

      <QueuePageShell
        config={configWithMetric as any}
        sections={sections as any}
        getRowId={(r) => (r as { id: string }).id}
        getRowKind={(r) => (r as { status: string }).status}
        clearFiltersHref={clearAllHref}
        onClearFilters={clearAll}
        searchValue={searchValue}
        activePillId={activePillId}
        detachmentId={null}
        onSearchCommit={(v) => pushParam('q', v)}
        onPillCommit={(v) => pushParam('type', v)}
        onDetachmentCommit={() => {/* no detachment filter for leads */}}
        onPerPageCommit={(n) => pushParam('per_page', String(n))}
        bulkMode={tab === 'inquiries' && canEdit && bulkMode}
        sort={sort}
        onSortCommit={onSortCommit}
      />
    </>
  )
}
