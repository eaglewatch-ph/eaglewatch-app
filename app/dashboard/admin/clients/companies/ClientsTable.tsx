'use client'

import { useEffect, useMemo, useState, useTransition } from 'react'
import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
import { toast } from 'sonner'
import DataTable, { type Column } from '@/components/master-lists/DataTable'
import { addClient, updateClient, deleteClient } from './actions'
import type { Client, ClientGroup } from '@/types/master-lists'
import ClientLogo from '@/components/clients/ClientLogo'
import ClientLogoUpload from '@/components/clients/ClientLogoUpload'
import ClientGroupPicker from '@/components/clients/ClientGroupPicker'
import { ScreeningCriteriaFields } from '@/components/screening/ScreeningCriteriaFields'
import { SECTORS } from '@/lib/showcase/sectors'
import HeadSaEditor, { type HeadSaRow } from './HeadSaEditor'
import ClientCadenceRollup from './ClientCadenceRollup'
import ClientExperienceStockPanel from './ClientExperienceStockPanel'
import ClientExitTimingPanel from './ClientExitTimingPanel'
import { parseEmailList, invalidEmails } from '@/lib/detachments/remediation'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import CompaniesToolbar from './CompaniesToolbar'
import {
  filterCompanies, sortCompanies, missingClientIdCount, companiesCsvColumns,
  type CompaniesFilter, type CompaniesSort,
} from '@/lib/clients/companies-view'
import { parseClientNumber, CLIENT_NUMBER_ERROR, CLIENT_SAVED_CRITERIA_FAILED } from '@/lib/clients/client-identity'
import { downloadCSV } from '@/lib/dashboard/csv-export'
import { todayPHT } from '@/lib/datetime/pht'
import { dayMonthYearYmd } from '@/lib/datetime/day-month-pht'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

// Stable defaults: a fresh [] / {} per render would re-run the memos below on every render.
const NO_GROUPS: ClientGroup[] = []
const NO_COUNTS: Record<string, number> = {}

interface ClientsTableProps {
  initialData: Client[]
  screeningByClient?: Record<string, any>
  /** Head SAs per client id (plain data, loaded by page.tsx). The editor writes through
   *  setClientHeadSas, which carries the real requireAdmin + requireSectionEdit gate.
   *  null = the grants could not be read: the editor locks (a save replaces the whole set). */
  headSasByClient?: Record<string, HeadSaRow[]> | null
  /** Affordance only — addClient/updateClient/deleteClient carry the real
   *  `requireSectionEdit('clients')` gate. False for an admin whose
   *  classification is read-only on the clients section. */
  canEdit?: boolean
  /** Whether to show the open client's Experience panels (exit timing + total
   *  experience). Affordance only — `getClientExitTiming` /
   *  `getClientExperienceStock` each re-check the same deployment-or-HR view
   *  gate, because a server action is its own POST endpoint. It also decides
   *  whether a viewer who CANNOT edit may open a client at all. */
  canSeeExperience?: boolean
  /** Whether those panels may offer their HR-gated extras (drill links, CSVs,
   *  the reconciliation strip). Every target self-gates on `human-resources`,
   *  so for anyone else they would only 302 / render an error line. */
  showHrLinks?: boolean
  /** Client Groups for the Group column, the filter and the group pickers. */
  groups?: ClientGroup[]
  /** Detachments per client id, for the CSV's Detachments column only. */
  detachmentCounts?: Record<string, number>
  /** True when the detachment read failed: counts would be zeros, so the CSV button is disabled instead. */
  detachmentCountsUnavailable?: boolean
  /** The client_groups read failed: no group picker (it would show "No group" for a company that has one), no group
   *  filter, no CSV (its Group column would be blank), and a one-line notice. */
  groupsUnavailable?: boolean
}

/** The edit-form field state derived from a client row. Single source of truth
 *  shared by the click path (handleOpen) and the `?client=<id>` deep-link seed
 *  path (the initial useState values below) — so a deep link can never open the
 *  form with stale/empty CC/BCC values that a save would then clobber. */
function editFieldsFor(row: Client) {
  return {
    editingId: row.id,
    emailRecipients: (row.client_email_recipients ?? []).join(', '),
    emailCc: (row.client_email_cc ?? []).join(', '),
    emailBcc: (row.client_email_bcc ?? []).join(', '),
    ddoEmailPaused: row.ddo_email_paused === true,
    ddoAutoEmail: row.ddo_auto_email_enabled === true,
    ddoEmailDay: row.ddo_email_day != null ? String(row.ddo_email_day) : '',
    // The identifiers the form OPENED with (sent back as the stale-form guard's seeds).
    seedNumber: row.client_number == null ? '' : String(row.client_number),
    seedGroup: row.client_group_id ?? '',
    uirsRequired: row.uirs_required === true,
  }
}

export default function ClientsTable({
  initialData, screeningByClient, headSasByClient = {}, canEdit = true,
  canSeeExperience = false, showHrLinks = false,
  groups = NO_GROUPS, detachmentCounts = NO_COUNTS, detachmentCountsUnavailable = false, groupsUnavailable = false,
}: ClientsTableProps) {
  const sp = useSearchParams()
  const pathname = usePathname()
  const safeRefresh = useSafeRefresh()

  // Deep-link seed: fix-links from the Critical Incident recipient panels land
  // here with `?client=<id>` so the admin opens straight onto that client's edit
  // form instead of a bare list. Resolved once from the FULL loaded row set
  // (mirrors the CaseExplorer `?case=` precedent — resolveSeedCase / ?case=) so
  // it doesn't depend on any client-side filter. `useMemo` only matters for
  // computing the value; it's the useState *initial* values below that make the
  // seed apply exactly once — React ignores a hook's initial-value argument on
  // every render after mount, so this can't re-fire or fight a later close.
  // Seeding is gated on there being SOMETHING to open: the edit form for an
  // admin who may write, or the read-only Experience panels for one who may
  // see them. A viewer with neither never seeds (the effect below then strips
  // the dangling `?client=` exactly as it does for an unknown id) — previously
  // that was every read-only viewer, because the form was all this page had.
  const canOpenProfile = canEdit || canSeeExperience
  const clientParam = canOpenProfile ? sp.get('client') : null
  const seedClient = useMemo(
    () => (clientParam ? initialData.find((c) => c.id === clientParam) ?? null : null),
    [initialData, clientParam],
  )
  const seedFields = seedClient ? editFieldsFor(seedClient) : null

  const [editingId, setEditingId] = useState<string | null>(seedFields?.editingId ?? null)
  const [data, setData] = useState(initialData)
  // addClient / updateClient revalidate this route, so the page re-renders with fresh `initialData` — but a
  // one-time useState ignores new props. Adopt them (state-from-props, adjusted during render): a new row
  // needs its server-assigned id, and an edited one comes back server-normalised, so rebuilding either
  // client-side from the form would be guesswork.
  const [seenInitial, setSeenInitial] = useState(initialData)
  if (initialData !== seenInitial) {
    setSeenInitial(initialData)
    setData(initialData)
    // The client being edited is gone from the fresh rows (e.g. deleted by another admin): close its form;
    // the ?client= mirror effect below then strips the param. A still-present client keeps the form open.
    if (editingId && !initialData.some((c) => c.id === editingId)) setEditingId(null)
  }
  const [showAddForm, setShowAddForm] = useState(false)
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  // The delete dialog has its own transition: `isPending` above also drives the add/edit form submit.
  // Target and open flag are separate so the id survives the dialog's close animation.
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [isDeleting, startDelete] = useTransition()
  const [emailRecipients, setEmailRecipients] = useState(seedFields?.emailRecipients ?? '')
  const [emailCc, setEmailCc] = useState(seedFields?.emailCc ?? '')
  const [emailBcc, setEmailBcc] = useState(seedFields?.emailBcc ?? '')
  const [ddoEmailPaused, setDdoEmailPaused] = useState(seedFields?.ddoEmailPaused ?? false)
  const [ddoAutoEmail, setDdoAutoEmail] = useState(seedFields?.ddoAutoEmail ?? false)
  const [ddoEmailDay, setDdoEmailDay] = useState(seedFields?.ddoEmailDay ?? '')
  // Captured ONCE, when the form opens. initialData can be adopted while the form stays open (above, and
  // reportFailure refreshes on purpose); seeds read from openRow would advance with it while the uncontrolled
  // inputs keep the old values, and a save would then pass the stale-form guard and restore old identifiers.
  const [seed, setSeed] = useState({ number: seedFields?.seedNumber ?? '', group: seedFields?.seedGroup ?? '', uirs: seedFields?.uirsRequired ?? false })
  // The "UIRs required" checkbox is controlled so an ON -> OFF untick can wait for its confirm dialog.
  const [uirsRequired, setUirsRequired] = useState(seedFields?.uirsRequired ?? false)
  const [uirsOffAsk, setUirsOffAsk] = useState(false)
  const [clientNumberError, setClientNumberError] = useState<string | null>(null)
  const [groupBusy, setGroupBusy] = useState(false)

  // List view: search / group filter / "No Client ID" chip / sort. `?group=` seeds the group filter (a deep link
  // from the Client Groups page); unknown ids are ignored. `?missing=1` seeds the chip (the Monday digest's link).
  const groupParam = sp.get('group')
  const groupSeed = groupParam && (groupParam === 'none' || groups.some((g) => g.id === groupParam)) ? groupParam : ''
  const [filter, setFilter] = useState<CompaniesFilter>({ q: '', groupId: groupSeed, missingOnly: sp.get('missing') === '1' })
  const [sort, setSort] = useState<CompaniesSort>('name')

  // Mirror the open edit form into `?client=` so the view is shareable /
  // bookmarkable, same History-API approach as CaseExplorer's `?case=` mirror
  // (replaceState only — no soft navigation, this is client-only UI state).
  // This also cleans up a stale/unknown `?client=` id: seedClient resolves to
  // null, editingId's initial value stays null, and this effect then strips the
  // dangling param on mount instead of leaving it in the address bar forever.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const current = params.get('client') ?? ''
    const next = editingId ?? ''
    if (current === next) return
    if (next) params.set('client', next)
    else params.delete('client')
    const search = params.toString()
    window.history.replaceState(null, '', search ? `${pathname}?${search}` : pathname)
  }, [editingId, pathname])

  // Same shallow mirror for the group filter (`?group=`): client-only UI state, replaceState only (h22).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const current = params.get('group') ?? ''
    if (current === filter.groupId) return
    if (filter.groupId) params.set('group', filter.groupId)
    else params.delete('group')
    const search = params.toString()
    window.history.replaceState(null, '', search ? `${pathname}?${search}` : pathname)
  }, [filter.groupId, pathname])

  // And for the "No Client ID" chip (`?missing=1`): turning it off removes the param (replaceState only, h22).
  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    if ((params.get('missing') === '1') === filter.missingOnly) return
    if (filter.missingOnly) params.set('missing', '1')
    else params.delete('missing')
    const search = params.toString()
    window.history.replaceState(null, '', search ? `${pathname}?${search}` : pathname)
  }, [filter.missingOnly, pathname])

  const groupNames = useMemo(() => Object.fromEntries(groups.map((g) => [g.id, g.name])) as Record<string, string>, [groups])
  const visible = useMemo(
    () => sortCompanies(filterCompanies(data, filter, groupNames), sort),
    [data, filter, groupNames, sort],
  )

  const allColumns: Column<Client>[] = [
    {
      key: 'name',
      label: 'Client Name',
      // The name opens the profile. It is the ONLY way in for a read-only
      // viewer — DataTable drops its whole Action column (Edit/Delete) when
      // `canEdit` is false, so before this there was no way to reach a client
      // at all without write rights.
      render: (row) => {
        const inner = (
          <>
            <ClientLogo name={row.name} logoUrl={row.logo_url} size={28} />
            <span>{row.name}</span>
            {(headSasByClient?.[row.id]?.length ?? 0) > 0 && (
              <span
                title="Head SA — acts as SA for every store of this client"
                className="rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[11px] text-blue-800"
              >
                Head SA: {headSasByClient![row.id].map((h) => h.fullName).join(', ')}
              </span>
            )}
            {row.logo_public && (
              <span
                title="Logo approved for public-facing pages"
                className="rounded border border-emerald-200 bg-emerald-50 px-1 py-0.5 text-[10px] uppercase tracking-wide text-emerald-700"
              >
                public
              </span>
            )}
          </>
        )
        if (!canOpenProfile) return <span className="flex items-center gap-2.5">{inner}</span>
        return (
          <button
            type="button"
            onClick={() => handleOpen(row)}
            className={cn(TAP_MD, 'flex items-center gap-2.5 rounded text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
          >
            {inner}
          </button>
        )
      },
    },
    {
      key: 'client_number',
      label: 'Client ID',
      render: (row) => row.client_number != null
        ? <span className="tabular-nums">{row.client_number}</span>
        : <span className="text-xs text-gray-400">—</span>,
    },
    {
      key: 'client_group_id',
      label: 'Group',
      render: (row) => row.client_group_id && groupNames[row.client_group_id]
        ? groupNames[row.client_group_id]
        : <span className="text-xs text-gray-400">—</span>,
    },
    {
      key: 'is_dmc_enabled',
      label: 'DMC',
      render: (row) => row.is_dmc_enabled ? (
        <span className="inline-flex items-center gap-1 text-xs text-green-700 bg-green-50 border border-green-200 rounded px-1.5 py-0.5">
          {row.signature_mode ?? 'paper'}
        </span>
      ) : (
        <span className="text-xs text-gray-400">off</span>
      ),
    },
    {
      key: 'uirs_required',
      label: 'UIRs required',
      render: (row) => row.uirs_required ? (
        <span className="inline-flex items-center gap-1 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded px-1.5 py-0.5">
          {row.uirs_required_since ? `UIRs required since ${dayMonthYearYmd(row.uirs_required_since) ?? row.uirs_required_since}` : 'UIRs required'}
        </span>
      ) : (
        <span className="text-xs text-gray-400">—</span>
      ),
    },
    {
      key: 'partner_since',
      label: 'Partner Since',
      render: (row) =>
        row.partner_since ? (
          // Date-only: anchor to noon UTC so the calendar day is stable (CLAUDE.md invariant #5).
          new Date(row.partner_since + 'T12:00:00Z').toLocaleDateString('en-PH', {
            year: 'numeric', month: 'short', day: 'numeric',
          })
        ) : (
          <span className="text-xs text-gray-400">—</span>
        ),
    },
    {
      key: 'created_at',
      label: 'Added',
      render: (row) => new Date(row.created_at).toLocaleDateString('en-PH', { timeZone: 'Asia/Manila' }),
    },
  ]
  // With the groups unread, every Group cell would be a blank "—": the column is dropped (the notice says it is off).
  const columns = groupsUnavailable ? allColumns.filter((c) => c.key !== 'client_group_id') : allColumns

  // Opens the client's profile: the Experience panels for anyone who may see
  // them, plus the edit form for anyone who may write. Seeding the form's
  // field state for a read-only viewer is harmless — the form never renders —
  // and keeps one open path rather than two that can drift.
  function handleOpen(row: Client) {
    const fields = editFieldsFor(row)
    setEditingId(fields.editingId)
    setEmailRecipients(fields.emailRecipients)
    setEmailCc(fields.emailCc)
    setEmailBcc(fields.emailBcc)
    setDdoEmailPaused(fields.ddoEmailPaused)
    setDdoAutoEmail(fields.ddoAutoEmail)
    setDdoEmailDay(fields.ddoEmailDay)
    setSeed({ number: fields.seedNumber, group: fields.seedGroup, uirs: fields.uirsRequired })
    setUirsRequired(fields.uirsRequired)
    setUirsOffAsk(false)
    setClientNumberError(null)
    setShowAddForm(false)
  }

  // todayPHT() is read in the click handler, never during render (invariant 5).
  function handleDownload() {
    downloadCSV(
      `companies-${todayPHT()}.csv`,
      visible.map((r) => ({
        ...r,
        group_name: r.client_group_id ? groupNames[r.client_group_id] ?? '' : '',
        detachments: detachmentCounts[r.id] ?? 0,
      })),
      companiesCsvColumns,
    )
  }

  // Strip `?client=` from the address bar synchronously, in the same tick the open
  // client is deleted (the mirror effect above does the same one render later).
  function clearClientParam() {
    const params = new URLSearchParams(window.location.search)
    if (!params.has('client')) return
    params.delete('client')
    const search = params.toString()
    window.history.replaceState(null, '', search ? `${pathname}?${search}` : pathname)
  }

  function handleDelete(id: string) {
    setError(null)
    setDeleteId(id)
    setDeleteOpen(true)
  }
  function runDelete() {
    const id = deleteId
    if (!id) return
    startDelete(async () => {
      try {
        const result = await deleteClient(id)
        // The server answered: a returned error revalidated nothing, so a refresh owed by an earlier rejected call (it may have landed) runs now;
        // the ok path revalidates the route itself.
        const refreshOwed = noteServerReached()
        if ('error' in result) {
          setError(result.error)
          toast.error(result.error)
          if (refreshOwed) await safeRefresh()
          return
        }
        setData((prev) => prev.filter((c) => c.id !== id))
        if (editingId === id) {
          setEditingId(null)
          clearClientParam()
        }
        toast.success('Client deleted')
      } catch (e) {
        if (isNextRedirect(e)) return // navigating away — no toast
        addBreadcrumbLazy('action.rejected', 'admin-clients:delete-client')
        // The call itself rejected (network drop, deploy): the delete may have landed with only the response lost.
        // A refresh (through the reachability probe) hands the table fresh rows, which the state-from-props sync adopts — the client row
        // disappears if the delete landed and stays if it did not. Awaited inside the transition so the dialog's lock holds until it settles.
        const msg = actionFailureText(e, maybeDoneText('Delete', 'deleted'))
        setError(msg)
        toast.error(msg)
        if (!isSignedOutRejection(e)) await safeRefresh()
      } finally {
        setDeleteOpen(false)
      }
    })
  }

  // addClient / updateClient return `{ error }` for domain failures, so a REJECTION here is infrastructure
  // (a stale action id after a deploy, a dropped connection, a gate that threw). In production a thrown
  // server error is redacted to a `digest` + boilerplate, and may have thrown after the write — same handling as any
  // other rejection: the may-already-be sentence and one re-read.
  async function reportFailure(e: unknown, verb: string, done: string, step: string) {
    if (isNextRedirect(e)) return // navigating away — no toast
    addBreadcrumbLazy('action.rejected', `admin-clients:${step}`)
    // The write may have landed with only the response lost (or a redacted server throw after it). Refresh once —
    // the state-from-props sync adopts the truth; the open form keeps what was typed.
    const msg = actionFailureText(e, maybeDoneText(verb, done))
    setError(msg)
    toast.error(msg)
    // Awaited inside the caller's transition: `pending` locks the form until the refresh settles; an unreachable server keeps the typed values and says so.
    if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
  }

  function handleAddSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setError(null)
    const formData = new FormData(e.currentTarget)
    startTransition(async () => {
      try {
        // addClient revalidates this route (see the state-from-props sync above) — no reload, no router.refresh() on SUCCESS (a rejected call re-reads once in the catch)
        const result = await addClient(formData)
        const refreshOwed = noteServerReached() // see runDelete: ok revalidates, a returned error repaints only when a refresh was owed
        if ('error' in result) {
          setError(result.error)
          toast.error(result.error)
          if (refreshOwed) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
          return
        }
        setShowAddForm(false)
        toast.success('Client added')
      } catch (e) {
        await reportFailure(e, 'Add', 'added', 'add-client')
      }
    })
  }

  function handleEditSubmit(e: React.FormEvent<HTMLFormElement>, id: string) {
    e.preventDefault()
    setError(null)
    const formData = new FormData(e.currentTarget)
    startTransition(async () => {
      try {
        // updateClient revalidates this route too (even on its "saved, but screening criteria…" error, which
        // keeps the form open) — no reload, no router.refresh() on SUCCESS (a rejected call re-reads once in the catch)
        const result = await updateClient(id, formData)
        const refreshOwed = noteServerReached() // see runDelete
        if ('error' in result) {
          // The client row (Client ID / Group included) WAS written: the form stays open for the criteria retry, so
          // its stale-form seeds move to what was just saved, or the retry would read our own write as someone else's.
          if (result.error === CLIENT_SAVED_CRITERIA_FAILED) {
            const n = parseClientNumber(String(formData.get('client_number') ?? ''))
            setSeed({ number: n.ok && n.value != null ? String(n.value) : '', group: String(formData.get('client_group_id') ?? ''), uirs: formData.get('uirs_required') === 'on' })
          }
          setError(result.error)
          toast.error(result.error)
          // CLIENT_SAVED_CRITERIA_FAILED revalidated the route; every other returned error did not
          if (refreshOwed && result.error !== CLIENT_SAVED_CRITERIA_FAILED) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
          return
        }
        // closing the form also strips `?client=` — the mirror effect above does it
        setEditingId(null)
        toast.success('Client saved')
      } catch (e) {
        await reportFailure(e, 'Save', 'saved', 'save-client')
      }
    })
  }

  const openRow = data.find((c) => c.id === editingId)

  return (
    <div className="space-y-4">
      {error && (
        <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-4 py-2">
          {error}
        </div>
      )}

      {/* Add form */}
      {canEdit && showAddForm && (
        <form
          onSubmit={handleAddSubmit}
          className="bg-blue-50 border border-blue-200 rounded-xl px-4 py-3 flex flex-wrap items-center gap-3"
        >
          <input
            name="name"
            aria-label="Client name"
            placeholder="Client name e.g. McDonald's"
            required
            autoFocus
            className={cn(TAP_MD, 'flex-1 text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500')}
          />
          <input
            name="client_number"
            inputMode="numeric"
            aria-label="Client ID"
            placeholder="Client ID e.g. 53"
            className={cn(TAP_MD, 'w-32 text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500')}
          />
          {!groupsUnavailable && <div className="w-56"><ClientGroupPicker groups={groups} canAddGroup={canEdit} onBusyChange={setGroupBusy} ariaLabel="Group" /></div>}
          <button
            type="submit"
            disabled={isPending || groupBusy}
            className={cn(TAP_MD, 'text-sm px-4 py-1.5 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50')}
          >
            Add
          </button>
          <button
            type="button"
            onClick={() => setShowAddForm(false)}
            className={cn(TAP_MD, 'text-sm text-gray-500 hover:text-gray-700')}
          >
            Cancel
          </button>
        </form>
      )}

      {/* The open client's read-only profile panels. Deliberately OUTSIDE the
          edit <form> below — these are measurements, not fields, and nothing in
          them should ride along with a Save — and deliberately ABOVE it: the
          edit form runs to screening criteria, three email lists and the
          training rollup, so anything after it opens below the fold. `key`
          remounts them per client, so one account's figures can never linger
          under another's name. */}
      {canSeeExperience && openRow && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs font-medium uppercase tracking-wide text-gray-500">
              Experience
            </span>
            {/* A viewer who can't edit gets no form below, so the form's own
                Cancel — the usual way this closes — never renders for them. */}
            {!canEdit && (
              <button
                type="button"
                onClick={() => setEditingId(null)}
                className={cn(TAP_MD, 'text-xs font-medium text-gray-500 hover:text-gray-700')}
              >
                Close
              </button>
            )}
          </div>
          {/* Churn beside stock, same 2:1 split the detachment profile's
              Deployment tab uses for the same pair: the chart needs the width,
              the single figure does not. */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
            <div className="lg:col-span-2">
              <ClientExitTimingPanel
                key={`exit-${openRow.id}`}
                clientId={openRow.id}
                showHrLinks={showHrLinks}
              />
            </div>
            <ClientExperienceStockPanel
              key={`stock-${openRow.id}`}
              clientId={openRow.id}
              clientName={openRow.name}
              showHrLinks={showHrLinks}
            />
          </div>
        </div>
      )}

      {/* Edit form */}
      {canEdit && openRow && (
        <form
          onSubmit={(e) => handleEditSubmit(e, openRow.id)}
          className="bg-yellow-50 border border-yellow-200 rounded-xl px-4 py-4 space-y-3"
        >
          <span className="text-sm font-medium text-gray-700">Editing: {openRow.name}</span>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor={`name-${openRow.id}`} className="block text-xs font-medium text-gray-600 mb-1">Client Name</label>
              <input
                id={`name-${openRow.id}`}
                name="name"
                defaultValue={openRow.name}
                required
                autoFocus
                className={cn(TAP_MD, 'w-full text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-yellow-500')}
              />
            </div>
            <div key={`client-number-${openRow.id}`}>
              <label htmlFor={`client-number-${openRow.id}`} className="block text-xs font-medium text-gray-600 mb-1">Client ID</label>
              <input
                id={`client-number-${openRow.id}`}
                name="client_number"
                inputMode="numeric"
                defaultValue={openRow.client_number ?? ''}
                placeholder="e.g. 53"
                onChange={(e) => setClientNumberError(parseClientNumber(e.target.value).ok ? null : CLIENT_NUMBER_ERROR)}
                aria-invalid={clientNumberError ? true : undefined}
                aria-describedby={clientNumberError ? `client-number-error-${openRow.id}` : undefined}
                className={cn(TAP_MD, 'w-full text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-yellow-500')}
              />
              {clientNumberError && <span id={`client-number-error-${openRow.id}`} role="alert" className="text-xs text-rose-700">{clientNumberError}</span>}
              {/* The values this form OPENED with: updateClient refuses the save if an import changed them meanwhile. */}
              <input type="hidden" name="client_number_seed" value={seed.number} />
              <input type="hidden" name="client_group_id_seed" value={seed.group} />
              <input type="hidden" name="uirs_required_seed" value={seed.uirs ? 'true' : 'false'} />
            </div>
            <div key={`client-group-${openRow.id}`}>
              <label htmlFor={`client-group-${openRow.id}`} className="block text-xs font-medium text-gray-600 mb-1">Group</label>
              {groupsUnavailable ? (
                <>
                  {/* Keeps the company's group as it is: the save never clears it while the list is unknown. */}
                  <input type="hidden" name="client_group_id" value={openRow.client_group_id ?? ''} />
                  <p id={`client-group-${openRow.id}`} className="text-xs text-gray-600 pt-2">Groups could not be loaded. Reload to change the group.</p>
                </>
              ) : (
                <ClientGroupPicker id={`client-group-${openRow.id}`} groups={groups} defaultValue={openRow.client_group_id ?? ''} canAddGroup={canEdit} onBusyChange={setGroupBusy} ariaLabel="Group" />
              )}
            </div>
            <label htmlFor={`dmc-enabled-${openRow.id}`} className={cn(TAP_MD, 'flex items-center gap-2 pt-5')}>
              {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
              <input
                type="checkbox"
                id={`dmc-enabled-${openRow.id}`}
                name="is_dmc_enabled"
                defaultChecked={openRow.is_dmc_enabled ?? false}
                className="h-4 w-4 rounded border-gray-300 text-blue-600"
              />
              <span className="text-sm font-medium text-gray-700">
                DMC Enabled
              </span>
            </label>
            <label htmlFor={`uirs-required-${openRow.id}`} className={cn(TAP_MD, 'flex items-center gap-2 pt-5')}>
              {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
              <input
                type="checkbox"
                id={`uirs-required-${openRow.id}`}
                name="uirs_required"
                checked={uirsRequired}
                onChange={(e) => {
                  // Switching OFF stops short days counting now: ask first. Ticking needs no confirm.
                  if (!e.target.checked && uirsRequired) setUirsOffAsk(true)
                  else setUirsRequired(e.target.checked)
                }}
                className="h-4 w-4 rounded border-gray-300 text-blue-600"
              />
              <span className="text-sm font-medium text-gray-700">UIRs required</span>
            </label>
            <div>
              <label htmlFor={`signature-mode-${openRow.id}`} className="block text-xs font-medium text-gray-600 mb-1">Signature Mode</label>
              <select
                id={`signature-mode-${openRow.id}`}
                name="signature_mode"
                defaultValue={openRow.signature_mode ?? 'paper'}
                className={cn(TAP_SELECT_MD, 'w-full text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-yellow-500')}
              >
                <option value="paper">Paper</option>
                <option value="digital">Digital</option>
                <option value="both">Both</option>
              </select>
            </div>
            <div>
              <label htmlFor={`dmc-portal-signatory-name-${openRow.id}`} className="block text-xs font-medium text-gray-600 mb-1">Portal Signatory Name</label>
              <input
                id={`dmc-portal-signatory-name-${openRow.id}`}
                type="text"
                name="dmc_portal_signatory_name"
                defaultValue={openRow.dmc_portal_signatory_name ?? ''}
                placeholder="e.g. Area Manager"
                className={cn(TAP_MD, 'w-full text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-yellow-500')}
              />
            </div>
            <div className="sm:col-span-2">
              <label htmlFor={`dmc-portal-email-${openRow.id}`} className="block text-xs font-medium text-gray-600 mb-1">Portal Email</label>
              <input
                id={`dmc-portal-email-${openRow.id}`}
                type="email"
                name="dmc_portal_email"
                defaultValue={openRow.dmc_portal_email ?? ''}
                placeholder="client-portal@example.com"
                className={cn(TAP_MD, 'w-full text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-yellow-500')}
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-gray-600 mb-1">Logo</label>
              <ClientLogoUpload
                clientId={openRow.id}
                name={openRow.name}
                logoUrl={openRow.logo_url}
                size={72}
              />
              <p className="mt-1 text-[11px] text-gray-500">
                Logo changes save immediately — separate from the Save button below.
              </p>
            </div>
            <div>
              <label htmlFor={`partner-since-${openRow.id}`} className="block text-xs font-medium text-gray-600 mb-1">Partner Since</label>
              <input
                id={`partner-since-${openRow.id}`}
                type="date"
                name="partner_since"
                defaultValue={openRow.partner_since ?? ''}
                className={cn(TAP_MD, 'w-full text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-yellow-500')}
              />
            </div>
            <label htmlFor={`logo-public-${openRow.id}`} className={cn(TAP_MD, 'flex items-center gap-2 pt-5')}>
              {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
              <input
                type="checkbox"
                id={`logo-public-${openRow.id}`}
                name="logo_public"
                defaultChecked={openRow.logo_public ?? false}
                className="h-4 w-4 rounded border-gray-300 text-blue-600"
              />
              <span className="text-sm font-medium text-gray-700">
                Logo OK for public pages
              </span>
            </label>
            <div className="sm:col-span-2">
              <span className="block text-xs font-medium text-gray-600 mb-1">Sectors</span>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                {SECTORS.map((s) => (
                  <label key={s} className={cn(TAP_MD, 'inline-flex items-center gap-1.5 text-sm text-gray-700')}>
                    {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
                    <input
                      type="checkbox"
                      name="sectors"
                      value={s}
                      defaultChecked={(openRow.sectors ?? []).includes(s)}
                      className="h-4 w-4 rounded border-gray-300 text-blue-600"
                    />
                    {s}
                  </label>
                ))}
              </div>
              <p className="mt-1 text-[11px] text-gray-500">Drives the per-sector logo overlay on eaglewatch.ph (only when &ldquo;Logo OK for public pages&rdquo; is on).</p>
            </div>
            <div className="sm:col-span-2">
              <label htmlFor={`client-email-recipients-${openRow.id}`} className="block text-xs font-medium text-gray-600 mb-1">
                CI Email Recipients
                <span className="text-gray-400 font-normal ml-1">(comma-separated — inherited by sites with no own recipients)</span>
              </label>
              <input
                id={`client-email-recipients-${openRow.id}`}
                type="text"
                name="client_email_recipients"
                value={emailRecipients}
                onChange={(e) => setEmailRecipients(e.target.value)}
                placeholder="email1@example.com, email2@example.com"
                className={cn(TAP_MD, 'w-full text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-yellow-500')}
              />
              {(() => {
                const bad = invalidEmails(parseEmailList(emailRecipients))
                return bad.length > 0 ? (
                  <span className="text-xs text-rose-700">
                    {bad.length} invalid: {bad.join(', ')}
                  </span>
                ) : null
              })()}
            </div>
            <div className="sm:col-span-2">
              <label htmlFor={`client-email-cc-${openRow.id}`} className="block text-xs font-medium text-gray-600 mb-1">
                CI Email CC
                <span className="text-gray-400 font-normal ml-1">(comma-separated)</span>
              </label>
              <input
                id={`client-email-cc-${openRow.id}`}
                type="text"
                name="client_email_cc"
                value={emailCc}
                onChange={(e) => setEmailCc(e.target.value)}
                placeholder="regional.manager@example.com"
                className={cn(TAP_MD, 'w-full text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-yellow-500')}
              />
              <p className="mt-1 text-[11px] text-gray-500">
                Copied on every Critical Incident email for this client&rsquo;s sites. Visible to all recipients. Applies even where a site has its own recipients.
              </p>
              {(() => {
                const bad = invalidEmails(parseEmailList(emailCc))
                return bad.length > 0 ? (
                  <span className="text-xs text-rose-700">{bad.length} invalid: {bad.join(', ')}</span>
                ) : null
              })()}
            </div>
            <div className="sm:col-span-2">
              <label htmlFor={`client-email-bcc-${openRow.id}`} className="block text-xs font-medium text-gray-600 mb-1">
                CI Email BCC
                <span className="text-gray-400 font-normal ml-1">(comma-separated)</span>
              </label>
              <input
                id={`client-email-bcc-${openRow.id}`}
                type="text"
                name="client_email_bcc"
                value={emailBcc}
                onChange={(e) => setEmailBcc(e.target.value)}
                placeholder="incident.archive@example.com"
                className={cn(TAP_MD, 'w-full text-base md:text-sm border border-gray-300 rounded-lg px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-yellow-500')}
              />
              <p className="mt-1 text-[11px] text-gray-500">
                Blind-copied on every Critical Incident email for this client&rsquo;s sites. <strong>Hidden from everyone else on the email.</strong> Applies even where a site has its own recipients.
              </p>
              {(() => {
                const bad = invalidEmails(parseEmailList(emailBcc))
                return bad.length > 0 ? (
                  <span className="text-xs text-rose-700">{bad.length} invalid: {bad.join(', ')}</span>
                ) : null
              })()}
            </div>
            <div className="sm:col-span-2">
              <ScreeningCriteriaFields scopeLabel="client" own={screeningByClient?.[openRow.id] ?? null} />
            </div>
            <div className="sm:col-span-2">
              <ClientCadenceRollup clientId={openRow.id} />
            </div>
            <div className="sm:col-span-2">
              <label className={cn(TAP_MD, 'inline-flex items-center gap-2 text-sm text-gray-700')}>
                {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
                <input
                  type="checkbox"
                  name="ddo_email_paused"
                  checked={ddoEmailPaused}
                  onChange={(e) => setDdoEmailPaused(e.target.checked)}
                  className="h-4 w-4 rounded border-gray-300"
                />
                Pause DDO emails for all this client&rsquo;s sites
              </label>
              <p className="text-xs text-gray-500 mt-0.5">Sites can override this individually (force-send). The global pause always wins.</p>
            </div>
            <div className="sm:col-span-2">
              <label className={cn(TAP_MD, 'inline-flex items-center gap-2 text-sm text-gray-700')}>
                {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
                <input
                  type="checkbox"
                  name="ddo_auto_email_enabled"
                  checked={ddoAutoEmail}
                  onChange={(e) => setDdoAutoEmail(e.target.checked)}
                  className="h-4 w-4 rounded border-gray-300"
                />
                Auto-email this client&rsquo;s DDOs each month
              </label>
              <div className="mt-1.5 flex items-center gap-2">
                <label htmlFor={`ddo-email-day-${openRow.id}`} className="text-xs text-gray-600">On day of month</label>
                <input
                  id={`ddo-email-day-${openRow.id}`}
                  type="number"
                  name="ddo_email_day"
                  min={1}
                  max={31}
                  step={1}
                  value={ddoEmailDay}
                  onChange={(e) => setDdoEmailDay(e.target.value)}
                  placeholder="1"
                  className={cn(TAP_MD, 'w-20 border border-gray-300 rounded-lg px-2 py-1 text-base md:text-sm')}
                />
              </div>
              <p className="text-xs text-gray-500 mt-0.5">Sites can override this (day + on/off). Requires the global &ldquo;Auto-email DDOs&rdquo; master switch in Settings. The global pause always wins.</p>
            </div>
          </div>
          <div className="flex gap-2 pt-1">
            <button
              type="submit"
              disabled={isPending || groupBusy || !!clientNumberError}
              className={cn(TAP_MD, 'text-sm px-4 py-1.5 bg-yellow-600 text-white rounded-lg hover:bg-yellow-700 disabled:opacity-50')}
            >
              Save
            </button>
            <button
              type="button"
              onClick={() => setEditingId(null)}
              className={cn(TAP_MD, 'text-sm text-gray-500 hover:text-gray-700')}
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {openRow && (
        <Link href={`/dashboard/admin/clients/companies/requirements?client=${openRow.id}`} className={cn(TAP_MD, 'inline-flex items-center text-sm font-medium text-link underline')}>
          Client requirements
        </Link>
      )}

      {/* Head SA: its own Save, so it sits OUTSIDE the client edit <form> above. A viewer who
          cannot write still sees the chips (and warnings) read-only. */}
      {openRow && canOpenProfile && (
        <HeadSaEditor
          key={`head-sa-${openRow.id}`}
          clientId={openRow.id}
          clientName={openRow.name}
          initial={headSasByClient == null ? null : (headSasByClient[openRow.id] ?? [])}
          canEdit={canEdit}
        />
      )}

      <CompaniesToolbar
        filter={filter}
        onFilter={setFilter}
        sort={sort}
        onSort={setSort}
        groups={groups}
        missingCount={missingClientIdCount(data)}
        onDownload={handleDownload}
        downloadDisabledReason={
          groupsUnavailable ? 'Groups could not be loaded. Reload to export.'
            : detachmentCountsUnavailable ? 'Detachment counts could not be loaded. Reload to export.' : undefined
        }
        groupsUnavailable={groupsUnavailable}
      />
      {groupsUnavailable && (
        <p role="status" className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-4 py-2">
          Client groups could not be loaded, so the Group column, filter and picker are off. Reload to try again.
        </p>
      )}

      <DataTable
        columns={columns}
        data={visible}
        onEdit={handleOpen}
        onDelete={handleDelete}
        emptyMessage={
          data.length > 0 ? 'No companies match.' : canEdit ? 'No clients yet. Add one above.' : 'No clients yet.'
        }
        canEdit={canEdit}
      />

      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="Delete this client?"
        description="This cannot be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runDelete}
      />
      <ConfirmActionDialog
        open={uirsOffAsk}
        onOpenChange={setUirsOffAsk}
        title={`Turn off UIRs required for ${openRow?.name ?? 'this client'}?`}
        description={`Missed-UIR days for ${openRow?.name ?? 'this client'} stop counting now. If you turn it back on later, days count only from that day.`}
        confirmLabel="Turn off"
        onConfirm={() => { setUirsRequired(false); setUirsOffAsk(false) }}
      />
      {canEdit && !showAddForm && !editingId && (
        <button
          onClick={() => setShowAddForm(true)}
          className={cn(TAP_MD, 'text-sm text-blue-600 hover:text-blue-800 font-medium')}
        >
          + Add Client
        </button>
      )}
    </div>
  )
}
