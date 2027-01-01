'use client'

import { photoHref } from '@/lib/storage/media-href'
import { startTransition, useEffect, useMemo, useRef, useState, useActionState, type ReactNode } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import TabNav from '@/components/master-lists/TabNav'
import { TabActive } from '@/components/master-lists/TabActive'
import EagerUploader from '@/components/reports/EagerUploader'
import type { Detachment, Client, TimekeepingMode, SupervisorDayOff } from '@/types/master-lists'
import type { BatchOption } from './batch-options'
import { ScreeningCriteriaFields } from '@/components/screening/ScreeningCriteriaFields'
import type { RawScreeningCriteria, ResolvedScreeningCriteria } from '@/lib/screening/types'
import { isValidPhPhone } from '@/lib/detachments/phone'
import { EMAIL_COLLISION_WARNING, MISSING_RECIPIENTS_NUDGE } from '@/lib/detachments/remediation'
import { formatDistance, hasConfirmedDuplicate, type SimilarDetachment } from '@/lib/detachments/similar-names'
import { findSimilarDetachmentNames } from './similar-name-actions'
import type { PoolStanding } from '@/lib/detachments/pools'
import { loadFailedText } from '@/lib/ui/failure-text'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { cn } from '@/lib/utils'
import { useToday } from '@/lib/datetime/today-context'
import CloseStoreWarning from '@/components/admin/clients/CloseStoreWarning'
import { useUrlParams } from '@/lib/use-url-params'
import { useDetachmentFocusFieldListener, focusFormFieldByName } from '@/lib/detachments/focus-field'
import { useDetachmentFormDirtyListener, announceDetachmentFormSaved } from '@/lib/detachments/form-dirty'
import { addDaysPHT } from '@/lib/datetime/pht'
import type { DetachmentFormState } from '@/lib/detachments/lifecycle-form'
import { RadioRow, REOPEN_MISTAKE_LABEL, REOPEN_REOPENED_LABEL } from './reopen-radio'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { MCDO_CLIENT_ID } from '@/lib/mcdo-stores/constants'
import { CLASSIFICATION_LABELS, type ReconClassification } from '@/app/dashboard/reports/securityassistant/mcdonalds/stores/reconcile/types'
import OptionListCombobox from '@/components/managed-combobox/OptionListCombobox'
import ClientPicker from '@/components/clients/ClientPicker'
import DetachmentPicker from '@/components/pickers/DetachmentPicker'
import FirstManhoursLine from './new/FirstManhoursLine'
import NewSupervisorsSection from './new/NewSupervisorsSection'
import { requiresInitialSetup } from './new/initial-setup'
import { NOT_SAVED_PREFIX } from './new/create-nudge'
import type { ManagedOption, OptionListPerms } from '@/lib/option-lists/types'

const DETACHMENT_STATUS_LABELS: Record<string, string> = {
  operational: 'Operational',
  single_post: 'Single Post',
  terminated: 'Terminated',
}

/** One row of the near-duplicate panel: link out to the site plus the context
 *  needed to tell it apart from the one being entered. */
function renderSimilarRow(m: SimilarDetachment) {
  return (
    <>
      <Link href={`/dashboard/admin/clients/detachments/${m.id}`}
        target="_blank" rel="noopener noreferrer"
        className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium underline hover:no-underline')}>
        {m.name}
      </Link>
      <span className="text-amber-700">
        {' — '}
        {DETACHMENT_STATUS_LABELS[m.status] ?? m.status}
        {m.city ? `, ${m.city}` : ''}
        {m.distanceKm != null ? `, ${formatDistance(m.distanceKm)} away` : ''}
      </span>
    </>
  )
}

export const FORM_ID = 'detachment-form'
const CARD = 'rounded-xl border border-gray-200 bg-white p-4 space-y-4'
const CARD_TITLE = 'text-base font-semibold text-gray-900'
const SAVED_WITH_FORM = 'Saved with Save Detachment.'

// Tab ids are deep-linked from other pages (manhours, supervisors, dar, deployment) — never rename an id; labels may change.
const TABS: { id: string; label: string; count?: number }[] = [
  { id: 'basic',        label: 'Basic Info' },
  { id: 'sub-detachments', label: 'Sub-detachments' },
  { id: 'manhours',     label: 'Authorized Manhours' },
  { id: 'dar',          label: 'Timekeeping & DAR' },
  { id: 'supervisors',  label: 'Supervisors' },
  { id: 'requirements', label: 'Requirements' },
  { id: 'deployment',   label: 'Deployment' },
  { id: 'dmc-billing',  label: 'Documents & Billing' },
]

/** ARIA + lookup attributes for one tab body (the invalid-field jump finds a field's tab through data-tab-panel). */
// Lady guard flag + LG height. The LG height input shows only while the flag is ticked, but its value stays in the form as a hidden
// input when the flag is off, so an unrelated save never clears a stored LG height.
function LadyGuardFields({ defaultRequired, defaultHeight }: { defaultRequired: boolean; defaultHeight: string }) {
  const [required, setRequired] = useState(defaultRequired)
  const [height, setHeight] = useState(defaultHeight)
  return (
    <>
      <div className="flex items-center gap-2 pt-6">
        {/* tap-ok: native checkbox — the sibling <label htmlFor> below carries TAP_MD and forwards the tap */}
        <input type="checkbox" id="lady_guard_required" name="lady_guard_required" checked={required}
          onChange={(e) => setRequired(e.target.checked)}
          className="h-4 w-4 rounded border-gray-300 text-blue-600" />
        <label htmlFor="lady_guard_required" className={cn(TAP_MD, 'flex items-center text-sm font-medium text-gray-700')}>Lady guard required</label>
      </div>
      {required ? (
        <div>
          <label htmlFor="lg_height_req" className="block text-sm font-medium text-gray-700 mb-1">Height (LG)</label>
          <input type="text" id="lg_height_req" name="lg_height_req" value={height} onChange={(e) => setHeight(e.target.value)}
            placeholder="e.g. 5'3&quot; and above"
            className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
        </div>
      ) : (
        <input type="hidden" name="lg_height_req" value={height} />
      )}
    </>
  )
}

const panelProps = (id: string) => ({
  id: `panel-${id}`, role: 'tabpanel' as const, 'aria-labelledby': `tab-${id}`, 'data-tab-panel': id,
})

interface DetachmentFormProps {
  /** Open job-spec differences between the master sheet and this detachment (from the daily check); 0 / absent shows nothing. */
  sheetDifferenceCount?: number
  action: (prevState: DetachmentFormState, formData: FormData) => Promise<DetachmentFormState>
  initialWarning?: string
  clients: (Pick<Client, 'id' | 'name'> & { client_number?: number | null })[]
  /** Offer "Add “…” as a new client" in the Company picker (clients-edit; server-gated too). */
  canAddClient?: boolean
  /** `active: false` marks the store's current batch when it was deactivated (edit page only). */
  batches: BatchOption[]
  cityOptions: ManagedOption[]
  cityPerms: OptionListPerms
  /** loadOptionListOrEmpty fell back to an empty list: the picker says so. */
  cityDegraded: boolean
  uniformTypeOptions: ManagedOption[]
  uniformTypePerms: OptionListPerms
  uniformTypeDegraded: boolean
  defaultValues?: Partial<Detachment>
  manhoursSlot?: ReactNode
  supervisorsTabSlot?: ReactNode
  // Timekeeping & DAR tab slots — server-rendered components from page.tsx
  // because they need DB-loaded data (enrollment state, supervisors, active
  // coverage) and live outside this client component.
  darEnrollmentSlot?: ReactNode
  darCoverageSlot?: ReactNode
  // Arrival Sound-off per-detachment enrollment toggle (PR5c) — sits alongside
  // DAR enrollment at the top of the Timekeeping & DAR tab.
  arrivalSoundoffSlot?: ReactNode
  // The four-step DAR setup checklist, first on the Timekeeping & DAR tab. Omitted on the create form.
  darChecklistSlot?: ReactNode
  // PR 3: Open-DAR quick-link rendered at the top of the Timekeeping & DAR tab.
  // Null when the detachment isn't enrolled in DAR (page.tsx decides).
  openDarSlot?: ReactNode
  // LMS Phase-2: read-only list of curricula assigned to this detachment
  // (directly or via its client). Server-rendered in page.tsx via AssignedTrainingTracks.
  trainingTracksSlot?: ReactNode
  // Experience D3: per-detachment exit-timing chart (Deployment tab).
  // Server-rendered in page.tsx via DetachmentExitTimingPanel.
  exitTimingSlot?: ReactNode
  // Its companion on the same row: this site's Total-experience stock +
  // 12-month sparkline (DetachmentExperienceStockPanel). Same visibility gate
  // as exitTimingSlot, so in practice the two arrive together — the layout
  // below still handles one alone rather than leaving a dead column.
  experienceStockSlot?: ReactNode
  userId: string
  // Screening criteria: this detachment's own row + resolved (client-merged) row
  detachmentScreening?: RawScreeningCriteria | null
  clientScreening?: ResolvedScreeningCriteria | null
  /** PR6d-1: when set, this create came from a won website inquiry. Renders a
   *  hidden `from_inquiry` input so createDetachment can stamp the breadcrumb. */
  fromInquiryId?: string
  /** PR6d-1: the inquiry's guard count, prefilled into the new detachment's first manhours line (day shift, every day). */
  idofSeedNumGuards?: number | null
  /** C.2: client-level CI recipient default. When the detachment's own
   *  client_email_recipients is empty AND this array is non-empty, show a muted
   *  "Inherits N from {clientName}" hint under the field that hides as soon as
   *  the user types. */
  clientDefaultRecipients?: string[]
  /** C.2: name of the client whose default recipients are shown in the hint. */
  clientName?: string
  /** IDs of "single-post-dominant" clients (e.g. Planet Sports, McDonald's).
   *  Drives two behaviours on the Status field: a NEW site under such a client
   *  defaults to Single Post, and any site left "Operational" under one shows a
   *  non-blocking warning (an Operational store silently drops out of that
   *  client's inspection form). Empty/omitted → neither fires. */
  singlePostDominantClientIds?: string[]
  /** McDo store type (shown only while the picked company is McDonald's): the post's classification on Reconcile, the store it is linked
   *  to, and whether this viewer may change it (reports-sa edit; the server gates it again). */
  mcdoStoreType?: { classification: ReconClassification | null; linkedStoreCode: string | null; canClassify: boolean }
  /** How many sub-detachments sit under THIS detachment (edit only). When > 0 it is a main detachment: the "Part of"
   *  picker is replaced by a note, and the main-office box is off. */
  subCount?: number
  /** Assigned supervisors (permanent-out hidden, as the tab's table). Omitted on the create form. */
  supervisorCount?: number
  /** Name of the main detachment this one is part of, to label the picker's initial value. */
  parentName?: string | null
  /** Whether this sub is really counted with its main right now (the page asks groupPools' own liveness rule): a live sub
   *  of an ended main stands alone although parent_detachment_id is kept. Omitted = pooled. */
  poolStanding?: PoolStanding
  /** The page's read of this detachment's subs failed: subCount 0 would read as "no subs", so keep the Part-of picker and
   *  the main-office box locked (the integrity trigger would refuse the save anyway) and say why. */
  subsFailed?: boolean
  /** The Sub-detachments panel (list, Remove, checklist Add). It saves on its own, so it renders OUTSIDE the
   *  <form> element (its inputs must never post with Save Detachment, and Enter in it must not submit). */
  subDetachmentsSlot?: ReactNode
}

export default function DetachmentForm({
  sheetDifferenceCount = 0,
  action,
  initialWarning,
  clients,
  canAddClient = false,
  batches,
  cityOptions,
  cityPerms,
  cityDegraded,
  uniformTypeOptions,
  uniformTypePerms,
  uniformTypeDegraded,
  defaultValues = {},
  manhoursSlot,
  supervisorsTabSlot,
  darEnrollmentSlot,
  darCoverageSlot,
  arrivalSoundoffSlot,
  darChecklistSlot,
  openDarSlot,
  trainingTracksSlot,
  exitTimingSlot,
  experienceStockSlot,
  userId,
  detachmentScreening,
  clientScreening,
  fromInquiryId,
  idofSeedNumGuards,
  clientDefaultRecipients = [],
  clientName = '',
  singlePostDominantClientIds = [],
  mcdoStoreType,
  subCount = 0,
  supervisorCount,
  parentName = null,
  poolStanding = 'pooled',
  subsFailed = false,
  subDetachmentsSlot,
}: DetachmentFormProps) {
  // Initial tab driven by the `?tab=` query param so external links (e.g.
  // the Manhour Deviation page's clickable detachment name) can deep-link
  // straight to the Manhours / IDOF view.
  const searchParams = useSearchParams()
  const tabParam = searchParams.get('tab')
  const urlTab = tabParam && TABS.some((tab) => tab.id === tabParam) ? tabParam : null
  const [activeTab, setActiveTab] = useState(urlTab ?? 'basic')
  // A link on this same page does not remount the form, so follow the URL when it names another tab. A URL that
  // drops `tab` leaves the person where they are.
  const [seenUrlTab, setSeenUrlTab] = useState(urlTab)
  if (seenUrlTab !== urlTab) {
    setSeenUrlTab(urlTab)
    if (urlTab) setActiveTab(urlTab)
  }
  const { writeParams } = useUrlParams()
  const [dirty, setDirty] = useState(false)
  // Every edit bumps the revision; a submit remembers the revision its FormData was taken at. A save only clears
  // "unsaved" when nothing was edited since — an edit made while the save was pending is not in what was saved.
  const editRev = useRef(0)
  const submittedRev = useRef(0)
  function markDirty() { editRev.current += 1; setDirty(true) }
  // The Supervisors slot (server-rendered) changes submitted data without a bubbling change event.
  useDetachmentFormDirtyListener(markDirty)
  const [invalidTab, setInvalidTab] = useState<string | null>(null)
  // The server page never reads `tab`, so the write is shallow (shallow-params rule): no RSC round trip.
  function selectTab(id: string) {
    setActiveTab(id)
    setInvalidTab(null)
    writeParams((sp) => { if (id === 'basic') sp.delete('tab'); else sp.set('tab', id) }, { shallow: true })
  }
  // C-jump: the "N% complete" list asks for a field; switch to its tab, then focus it once the body un-hides.
  useDetachmentFocusFieldListener(({ tab, field }) => {
    selectTab(tab)
    window.requestAnimationFrame(() => focusFormFieldByName(field))
  })
  // The browser fires `invalid` on every bad field in one validation pass; only the FIRST may move the tab.
  const invalidPass = useRef(false)
  function handleInvalid(e: React.FormEvent<HTMLFormElement>) {
    if (invalidPass.current) return
    invalidPass.current = true
    queueMicrotask(() => { invalidPass.current = false })
    const el = e.target as HTMLElement
    const tabId = el.closest<HTMLElement>('[data-tab-panel]')?.dataset.tabPanel
    if (!tabId) return
    if (tabId !== activeTab) {
      selectTab(tabId) // also remembers the tab in ?tab=; it clears the note, which is set right after
      // After the tab body un-hides: bring the field into view so the next Save can report it.
      requestAnimationFrame(() => { el.scrollIntoView?.({ block: 'center' }); (el as HTMLInputElement).focus?.() })
    }
    setInvalidTab(TABS.find((t) => t.id === tabId)?.label ?? null)
  }
  // Counts ride on the tab labels: "Sub-detachments (5)" on a main, "Supervisors (3)" when the count is known.
  const tabs = useMemo(
    () => TABS.map((t) => {
      if (t.id === 'sub-detachments' && subCount > 0) return { ...t, count: subCount }
      if (t.id === 'supervisors' && supervisorCount !== undefined) return { ...t, count: supervisorCount }
      return t
    }),
    [subCount, supervisorCount],
  )
  const [state, formAction, isPending] = useActionState(action, {} as DetachmentFormState)
  useEffect(() => {
    if (!state?.ok) return
    if (editRev.current === submittedRev.current) setDirty(false)
    setInvalidTab(null)
    announceDetachmentFormSaved()
  }, [state])
  const today = useToday()
  const [photoState, setPhotoState] = useState<{ pending: boolean; hasError: boolean; urls: string[] }>({ pending: false, hasError: false, urls: [] })
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [contactErr, setContactErr] = useState<string | null>(null)
  // C.2: track whether the CI recipients field is empty so the inherit hint
  // can be shown/hidden reactively as the user types (mirrors the phone-hint
  // onBlur/state approach, but uses onChange to hide immediately on first keystroke).
  const [recipientsFieldEmpty, setRecipientsFieldEmpty] = useState(
    () => (defaultValues.client_email_recipients ?? []).join(', ').trim() === '',
  )
  const dv = defaultValues
  const currentPhotoLink = photoHref(dv.photo_url)

  // ── Status ↔ single-post-dominant client wiring (rules B + E) ──────────────
  // A site under a client like Planet Sports / McDonald's should be Single Post
  // (those clients' inspection forms hard-filter to single_post; an Operational
  // store silently vanishes from them). We DEFAULT a new site under such a
  // client to Single Post, and WARN whenever any site is left Operational under
  // one. Status is controlled so we can set it programmatically; the Company
  // select stays uncontrolled (its `key`-based re-init on soft-nav is load-
  // bearing) and we mirror its value into state via onChange + an effect.
  const isEditing = !!dv.id
  // A store created without a batch (the IDOF import stub) may stay batchless on edit; the server grandfathers it.
  const batchRequired = !isEditing || !!dv.batch_id
  // What the database held when this form last heard from it (edit only): the page's values, then the committed
  // status/dates from every action response that carries them. Posted as hidden inputs so the server can tell a
  // stale tab from a real change. A later response WITHOUT `lifecycle` must not reset it — useActionState replaces
  // the whole state on every submit.
  const [base, setBase] = useState<{ status: string; startDate: string | null; endDate: string | null }>(
    { status: dv.status ?? '', startDate: dv.start_date ?? null, endDate: dv.end_date ?? null },
  )
  useEffect(() => { if (state.lifecycle) setBase(state.lifecycle) }, [state.lifecycle])
  // The McDo classification the server held when this form last heard from it (posted as mcdo_store_type_expected); it moves with
  // every save that changed it, or the next save of the same choice would read as stale.
  const [storeTypeBase, setStoreTypeBase] = useState<ReconClassification | null>(mcdoStoreType?.classification ?? null)
  useEffect(() => { if (state.storeType) setStoreTypeBase(state.storeType.classification) }, [state.storeType])
  const [reopenKind, setReopenKind] = useState<'mistake' | 'reopened' | null>(null)
  // What is typed in Termination date, for the warning about a store being closed now. The field itself stays uncontrolled.
  const [typedEndDate, setTypedEndDate] = useState('')
  const dominantSet = new Set(singlePostDominantClientIds)
  const [clientId, setClientId] = useState(dv.client_id ?? '')
  // A Company-picker "Add client" in flight: Save waits, or the old client_id is submitted.
  const [clientAdding, setClientAdding] = useState(false)
  // A City / Uniform Type picker write (add / rename / merge / undo) in flight: Save waits, or the old value is submitted.
  const [cityBusy, setCityBusy] = useState(false)
  const [uniformTypeBusy, setUniformTypeBusy] = useState(false)
  const [statusTouched, setStatusTouched] = useState(false)
  const [status, setStatus] = useState<string>(
    dv.status ?? (!isEditing && dominantSet.has(dv.client_id ?? '') ? 'single_post' : 'operational'),
  )
  // Creating an active store also takes its first manhours line and at least one supervisor.
  const needsSetup = !isEditing && requiresInitialSetup(status)
  // Mirrored so the first manhours line's start date can follow it.
  const [basicStartDate, setBasicStartDate] = useState(dv.start_date ?? '')
  // Re-sync when the prefilled client changes via a soft (RSC) navigation —
  // e.g. the inquiry-conversion "Create client" redirect adds ?client_id=….
  // Mirrors the uncontrolled select's `key`-based re-init; re-applies the smart
  // default only while the user hasn't manually picked a status (create only).
  useEffect(() => {
    const next = dv.client_id ?? ''
    setClientId(next)
    if (!isEditing && !statusTouched) {
      setStatus(dominantSet.has(next) ? 'single_post' : 'operational')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dv.client_id])

  function handleClientChange(next: string) {
    markDirty() // the picker writes its hidden input programmatically, so no bubbling change reaches the form
    setClientId(next)
    // Smart default: only auto-steer status while creating and the user hasn't
    // overridden it. On edit we never move an existing site's status.
    if (!isEditing && !statusTouched) {
      setStatus(dominantSet.has(next) ? 'single_post' : 'operational')
    }
  }

  // Main / sub grouping. A sub has a main (parent); the Eaglewatch main office has neither a main nor subs.
  const [parentId, setParentId] = useState(dv.parent_detachment_id ?? '')
  const [isMainOffice, setIsMainOffice] = useState(dv.is_main_office === true)
  // Area is controlled so the Part-of picker can follow it (it offers only mains in the same area). `detachments.area` is
  // NOT NULL, so the 'NCR' fallback only matters on create.
  const [area, setArea] = useState(dv.area ?? 'NCR')
  // Must be a STABLE reference: DetachmentPicker re-runs its search effect whenever searchOpts changes identity.
  // Same company as this detachment (live as the Company picker changes); never itself, never another sub,
  // never the main office. The integrity trigger is the backstop for same company + area.
  // The link step validates against the STORED company/area, so a main in a not-yet-saved company would be refused
  // although the form looks consistent: while the Company differs from the saved one, LOCK the picker but keep submitting the
  // STORED parent — clearing it would make a company-only edit of an existing sub silently unlink it (the link step reads
  // an empty value as "no parent"). The integrity trigger then refuses a client change for a linked sub with its own copy.
  const companyChanged = isEditing && clientId !== (dv.client_id ?? '')
  // Same rule as the Company: the link step validates against the STORED area, so while the Area differs from the saved one,
  // LOCK the picker but keep submitting the STORED parent (clearing it would make an area-only edit of an existing sub silently
  // unlink it). The integrity trigger refuses an area change for a linked sub with its own copy.
  const areaChanged = isEditing && area !== (dv.area ?? 'NCR')
  useEffect(() => {
    setParentId(dv.parent_detachment_id ?? '')
  }, [companyChanged, areaChanged, dv.parent_detachment_id])
  const partOfOpts = useMemo(
    () => ({ clientId: clientId || undefined, area: area || undefined, excludeIds: dv.id ? [dv.id] : [], onlyTopLevel: true, notMainOffice: true, activeOnly: true }),
    [clientId, area, dv.id],
  )

  // Creating: nothing is stored yet, so a main picked for the previous area would be stale (the picker offers mains of the
  // CURRENT area only) — clear it; the picker is re-keyed on the area while creating, so it remounts empty. Editing keeps the
  // stored parent (see areaChanged above).
  function handleAreaChange(next: string) {
    setArea(next)
    if (!isEditing && next !== area) setParentId('')
  }

  function handleStatusChange(next: string) {
    setStatus(next)
    setStatusTouched(true)
    setTypedEndDate('') // the date field remounts empty
  }

  // ── Near-duplicate name guard ──────────────────────────────────────────────
  // Advisory panel under the Name field. Warns rather than blocks because the
  // fleet legitimately contains near-identical names ("Mcdo Zhovek",
  // "McDo Zhovek Qurvax", "McDo Zhovek Road Caloocan" are three
  // real sites). Only an exact normalised collision under the same client asks
  // for a confirmation tick — and the server re-checks, so a fast submit that
  // outruns this debounce is still caught. See lib/detachments/similar-names.
  const [nameValue, setNameValue] = useState(dv.name ?? '')
  const [similar, setSimilar] = useState<SimilarDetachment[]>([])
  const [confirmSimilar, setConfirmSimilar] = useState(false)

  useEffect(() => {
    const n = nameValue.trim()
    if (!n || !clientId) { setSimilar([]); return }
    let cancelled = false
    const timer = setTimeout(() => {
      // On the edit page this runs straight after mount — not before the page
      // has finished streaming in (lib/ui/stream-settled.ts).
      whenStreamSettled()
        .then(() => (cancelled ? null : findSimilarDetachmentNames({ name: n, clientId, excludeId: dv.id ?? null })))
        .then((rows) => { if (!cancelled && rows) setSimilar(rows) })
        .catch(() => { if (!cancelled) setSimilar([]) }) // advisory only — never block on lookup failure
    }, 350)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [nameValue, clientId, dv.id])

  const needsDuplicateConfirm = hasConfirmedDuplicate(similar)
  // Split by tier: the two groups make different claims ("identical name" vs
  // "looks similar"), so a single header would mislabel a mixed list.
  const exactMatches = similar.filter((m) => m.tier === 'duplicate')
  const similarMatches = similar.filter((m) => m.tier !== 'duplicate')

  const clientIsDominant = dominantSet.has(clientId)
  const selectedClientName = clients.find((c) => c.id === clientId)?.name ?? 'this client'
  // Rule B: non-blocking warning when a dominant client's site is Operational.
  const showSinglePostWarning = clientIsDominant && status === 'operational'

  const saveWarning = state?.warning ?? initialWarning
  // The banner's jump button.
  const warningAction = !saveWarning || saveWarning.startsWith(NOT_SAVED_PREFIX) ? null
    : saveWarning.includes(EMAIL_COLLISION_WARNING) ? 'Review email fields'
    : 'Add recipients'

  // EagerUploader uploads photos immediately on selection. By submit time the
  // hidden <input name="photo_url"> already carries the finished URL — real
  // FormData auto-reads it. We only gate on pending/error state.
  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setUploadError(null)
    setInvalidTab(null) // a submit only reaches here once the browser found every field valid
    if (photoState.hasError) { setUploadError('Photo failed to upload — retry or remove it.'); return }
    if (photoState.pending) { setUploadError('Photo is still uploading — wait a moment.'); return }
    const fd = new FormData(e.currentTarget)
    submittedRev.current = editRev.current
    startTransition(() => { formAction(fd) })
  }

  return (
    <>
      <form id={FORM_ID} action={formAction} onSubmit={handleSubmit} onInvalidCapture={handleInvalid}
        onChange={markDirty}>
        {isEditing && (
          <>
            <input type="hidden" name="initial_status" value={base.status} />
            <input type="hidden" name="initial_start_date" value={base.startDate ?? ''} />
            <input type="hidden" name="initial_end_date" value={base.endDate ?? ''} />
          </>
        )}
        <TabNav activeTab={activeTab} onChange={selectTab} sticky
          tabs={needsSetup ? tabs.map((t) => (t.id === 'manhours' || t.id === 'supervisors' ? { ...t, mark: 'Required' } : t)) : tabs} />

        {/* Tab 1: Basic Info — three cards: who the site is, where it is and how to reach it, how it looks. */}
        <div {...panelProps('basic')} className={activeTab !== 'basic' ? 'hidden' : 'space-y-4'}>
          <section className={CARD}>
            <h3 className={CARD_TITLE}>Identity</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Detachment ID</label>
                <input type="text" name="detachment_id" defaultValue={dv.detachment_id ?? ''}
                  placeholder="e.g. 1, 2, 3"
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500')} />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Status</label>
                <select name="status" value={status} onChange={(e) => handleStatusChange(e.target.value)}
                  className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}>
                  <option value="operational">Operational</option>
                  <option value="single_post">Single Post</option>
                  <option value="terminated">Terminated</option>
                </select>
                {showSinglePostWarning && (
                  <p className="mt-1.5 flex items-start gap-1.5 text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-md px-2 py-1.5">
                    <span aria-hidden="true">⚠️</span>
                    <span>
                      Most <span className="font-medium">{selectedClientName}</span> sites are Single Post.
                      An Operational store won&apos;t appear in that client&apos;s inspection form — pick{' '}
                      <button type="button" onClick={() => handleStatusChange('single_post')}
                        className={cn(TAP_MD, 'font-medium underline hover:no-underline')}>
                        Single Post
                      </button>{' '}
                      if this is a one-guard site.
                    </span>
                  </p>
                )}
                {isEditing && base.status === 'terminated' && !!base.endDate && status !== 'terminated' && (
                  <fieldset className="mt-2 space-y-1">
                    <legend className="text-xs text-gray-600">Why is this store being reactivated?</legend>
                    <RadioRow checked={reopenKind === 'mistake'} onSelect={() => setReopenKind('mistake')}
                      label={REOPEN_MISTAKE_LABEL} value="mistake" required />
                    <RadioRow checked={reopenKind === 'reopened'} onSelect={() => setReopenKind('reopened')}
                      label={REOPEN_REOPENED_LABEL} value="reopened" required />
                    {reopenKind === 'reopened' && (
                      <div className="pl-6">
                        <label htmlFor="reopened_on" className="block text-sm font-medium text-gray-700 mb-1">Reopened on</label>
                        <input id="reopened_on" type="date" name="reopened_on" defaultValue={today}
                          min={addDaysPHT(base.endDate, 1)} max={today} required
                          className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
                      </div>
                    )}
                  </fieldset>
                )}
              </div>
              <div>
                <label htmlFor="detachment-client" className="block text-sm font-medium text-gray-700 mb-1">Company</label>
                {/* key on dv.client_id so the uncontrolled picker re-initialises when the
                    prefilled client changes via a soft (RSC) navigation — e.g. after the
                    "Create client" conversion redirect adds ?client_id=… (it reads
                    defaultValue on mount only). We mirror the value into `clientId` state
                    (onChange + the effect above) to drive the Status default/warning. */}
                <ClientPicker key={`client-${dv.client_id ?? 'none'}`} id="detachment-client" name="client_id"
                  clients={clients} defaultValue={dv.client_id ?? ''}
                  onChange={handleClientChange} onBusyChange={setClientAdding} canAddClient={canAddClient} />
              </div>
              {mcdoStoreType && clientId === MCDO_CLIENT_ID && (
                <fieldset disabled={!mcdoStoreType.canClassify} className="sm:col-span-2 text-sm text-gray-700">
                  <legend className="block text-sm font-medium text-gray-700 mb-1">McDo store type</legend>
                  <input type="hidden" name="mcdo_store_type_expected" value={storeTypeBase ?? ''} />
                  <div className="flex flex-wrap gap-x-6">
                    <label className={cn(TAP_MD, 'flex items-center gap-2')}>
                      {/* tap-ok: native radio — the wrapping <label> above carries TAP_MD and forwards the tap */}
                      <input type="radio" name="mcdo_store_type" value="corporate" defaultChecked={storeTypeBase !== 'franchise'} />
                      <span>Corporate — link on Reconcile</span>
                    </label>
                    <label className={cn(TAP_MD, 'flex items-center gap-2')}>
                      {/* tap-ok: native radio — the wrapping <label> above carries TAP_MD and forwards the tap */}
                      <input type="radio" name="mcdo_store_type" value="franchise" defaultChecked={storeTypeBase === 'franchise'}
                        disabled={!!mcdoStoreType.linkedStoreCode} />
                      <span>Franchise</span>
                    </label>
                  </div>
                  {!mcdoStoreType.canClassify && <p className="mt-1 text-xs text-gray-500">Read-only access to McDo reconciliation.</p>}
                  {mcdoStoreType.linkedStoreCode && <p className="mt-1 text-xs text-gray-500">Linked to store {mcdoStoreType.linkedStoreCode} — unlink on Reconcile first.</p>}
                  {!mcdoStoreType.linkedStoreCode && storeTypeBase && storeTypeBase !== 'franchise' && (
                    <p className="mt-1 text-xs text-gray-500">Currently marked {CLASSIFICATION_LABELS[storeTypeBase]} on Reconcile; Corporate leaves that as it is.{storeTypeBase === 'roving' && ' Franchise works here only while its store list is empty; otherwise change it on Reconcile.'}</p>
                  )}
                </fieldset>
              )}
              {fromInquiryId && <input type="hidden" name="from_inquiry" value={fromInquiryId} />}
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  Name <span className="text-red-500">*</span>
                </label>
                <input type="text" name="name" required defaultValue={dv.name ?? ''}
                  onChange={(e) => setNameValue(e.target.value)}
                  aria-describedby={similar.length > 0 ? 'similar-detachments' : undefined}
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
                {similar.length > 0 && (
                  <div id="similar-detachments" role="status"
                    className="mt-1.5 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-md px-2 py-1.5">
                    {exactMatches.length > 0 && (
                      <>
                        <p className="flex items-start gap-1.5">
                          <span aria-hidden="true">⚠️</span>
                          <span>
                            This client already has {exactMatches.length === 1 ? 'a site' : 'sites'} with
                            the same name:
                          </span>
                        </p>
                        <ul className="mt-1 ml-5 space-y-1">
                          {exactMatches.map((m) => (
                            <li key={m.id}>{renderSimilarRow(m)}</li>
                          ))}
                        </ul>
                      </>
                    )}
                    {similarMatches.length > 0 && (
                      <>
                        <p className={`flex items-start gap-1.5${exactMatches.length > 0 ? ' mt-2' : ''}`}>
                          <span aria-hidden="true">{exactMatches.length > 0 ? '↳' : '⚠️'}</span>
                          <span>
                            {exactMatches.length > 0
                              ? 'Also similarly named:'
                              : 'This client has a similarly-named site — check you’re not re-adding one:'}
                          </span>
                        </p>
                        <ul className="mt-1 ml-5 space-y-1">
                          {similarMatches.map((m) => (
                            <li key={m.id}>{renderSimilarRow(m)}</li>
                          ))}
                        </ul>
                      </>
                    )}
                    {needsDuplicateConfirm && (
                      <label className={cn(TAP_MD, 'mt-2 flex items-center gap-1.5 font-medium')}>
                        {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_MD and forwards the tap */}
                        <input type="checkbox" name="confirm_similar" checked={confirmSimilar}
                          onChange={(e) => setConfirmSimilar(e.target.checked)}
                          className="rounded border-amber-400" />
                        Save anyway — this is a separate site
                      </label>
                    )}
                  </div>
                )}
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Start Date</label>
                <input type="date" name="start_date" defaultValue={dv.start_date ?? ''}
                  onChange={(e) => setBasicStartDate(e.target.value)}
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
              </div>
              {status === 'terminated' && (
                <div>
                  <label htmlFor="end_date" className="block text-sm font-medium text-gray-700 mb-1">Termination date</label>
                  {/* A legacy stored date after today (never edited here) must not trip the browser's own max check on an unrelated save; the server judges "after today" only when the date changes. */}
                  <input id="end_date" type="date" name="end_date" defaultValue={base.endDate ?? ''} max={base.endDate && base.endDate > today ? undefined : today}
                    required={!isEditing || base.status !== 'terminated' || !!base.endDate}
                    onChange={(e) => setTypedEndDate(e.target.value)}
                    className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
                  <p className="text-xs text-gray-400 mt-1">The store&apos;s last day served.</p>
                  {dv.id && base.status !== 'terminated' && (
                    <div className="mt-1.5">
                      <CloseStoreWarning stores={{ mode: 'ids', ids: [dv.id] }} endDate={typedEndDate} today={today} />
                    </div>
                  )}
                  {isEditing && base.status === 'terminated' && !base.endDate && (
                    <p className="mt-1.5 text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-md px-2 py-1.5">
                      No termination date recorded — add the store&apos;s last day served if you know it.
                    </p>
                  )}
                </div>
              )}
            </div>
          </section>
          <section className={CARD}>
            <h3 className={CARD_TITLE}>Location &amp; contact</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="sm:col-span-2">
                <label className="block text-sm font-medium text-gray-700 mb-1">Address 1</label>
                <input type="text" name="address_1" defaultValue={dv.address_1 ?? ''}
                  placeholder="Street / Building / Unit"
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-sm font-medium text-gray-700 mb-1">Address 2</label>
                <input type="text" name="address_2" defaultValue={dv.address_2 ?? ''}
                  placeholder="Barangay / Subdivision"
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
              </div>
              <div>
                <label htmlFor="detachment-city" className="block text-sm font-medium text-gray-700 mb-1">
                  City <span className="text-red-500">*</span>
                </label>
                <OptionListCombobox
                  listKey="city"
                  id="detachment-city"
                  boundRecord={dv.id ? { table: 'detachments', id: dv.id } : undefined}
                  name="city"
                  required
                  ariaLabel="City"
                  placeholder="— Select city —"
                  defaultValue={dv.city ?? ''}
                  options={cityOptions}
                  canAdd={cityPerms.canAdd}
                  canManage={cityPerms.canManage}
                  degraded={cityDegraded}
                  onBusyChange={setCityBusy}
                onChange={markDirty}
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  Area <span className="text-red-500">*</span>
                </label>
                <select name="area" required value={area} onChange={(e) => handleAreaChange(e.target.value)}
                  className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}>
                  <option value="NCR">NCR</option>
                  <option value="Luzon">Luzon</option>
                  <option value="Visayas">Visayas</option>
                  <option value="Mindanao">Mindanao</option>
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Contact Number</label>
                <input type="tel" name="contact_number" defaultValue={dv.contact_number ?? ''}
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}
                  onBlur={(e) => setContactErr(e.target.value && !isValidPhPhone(e.target.value)
                    ? 'Looks invalid — use 0917 123 4567 or a landline like (02) 8888-0000.' : null)} />
                {contactErr && <p className="text-xs text-red-600 mt-1">{contactErr}</p>}
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Detachment Email</label>
                <input type="email" name="email" defaultValue={dv.email ?? ''}
                  placeholder="contact@example.com"
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
                <p className="text-xs text-gray-500 mt-1">This detachment&apos;s own email address — NOT where Critical Incident notices go. Those recipients live in the &quot;Client Email Recipients&quot; field.</p>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Primary Contact</label>
                <input type="text" name="primary_contact" defaultValue={dv.primary_contact ?? ''}
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
              </div>
              <div className="sm:col-span-2">
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  Client Email Recipients
                  <span className="text-gray-400 font-normal ml-1">(comma-separated)</span>
                </label>
                <input type="text" name="client_email_recipients"
                  defaultValue={(dv.client_email_recipients ?? []).join(', ')}
                  placeholder="email1@example.com, email2@example.com"
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}
                  onChange={(e) => setRecipientsFieldEmpty(e.target.value.trim() === '')} />
                <p className="text-xs text-gray-500 mt-1">Who receives Critical Incident notices for this site.</p>
                {recipientsFieldEmpty && clientDefaultRecipients.length > 0 && (
                  <p className="text-xs text-gray-500 mt-1">
                    Inherits {clientDefaultRecipients.length} from {clientName}: {clientDefaultRecipients.join(', ')}
                    <br />
                    Filling this field overrides the client default for this site.
                  </p>
                )}
              </div>
            </div>
          </section>
          <section className={CARD}>
            <h3 className={CARD_TITLE}>Photo &amp; map</h3>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Photo</label>
              <EagerUploader
                name="photo_url"
                folder="detachments"
                userId={userId}
                accept="image/*"
                capture={undefined}
                onStateChange={setPhotoState}
              />
              {currentPhotoLink && (
                <p className="text-xs text-gray-500 mt-1">
                  Current: <a href={currentPhotoLink} target="_blank" rel="noreferrer" className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-600 hover:underline')}>View photo</a>
                </p>
              )}
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Map Location (Embed URL)</label>
              <input type="url" name="map_embed_url" defaultValue={dv.map_embed_url ?? ''}
                placeholder="https://www.google.com/maps/embed?pb=..."
                className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
              <p className="text-xs text-gray-400 mt-1">
                Paste a Google Maps <b>embed URL</b> (Maps → Share → Embed a map → copy the <code>src</code> value from the iframe code). Regular share links won&apos;t display inline.
              </p>
              {dv.map_embed_url && /maps\/embed/.test(dv.map_embed_url) ? (
                <div className="mt-3 rounded-lg overflow-hidden border border-gray-200">
                  <iframe src={dv.map_embed_url} width="100%" height="300"
                    style={{ border: 0 }} loading="lazy" referrerPolicy="no-referrer-when-downgrade" />
                </div>
              ) : dv.map_embed_url ? (
                <p className="text-xs text-gray-500 mt-2">
                  <a href={dv.map_embed_url} target="_blank" rel="noreferrer"
                    className={cn(TAP_MD, 'inline-flex items-center md:inline text-blue-600 hover:underline')}>Open link →</a> (not an embed URL, preview unavailable)
                </p>
              ) : null}
            </div>
          </section>
        </div>

        {/* Tab 2: Sub-detachments — the grouping fields (Part of / main office) stay INSIDE the form, so they post
            with Save Detachment from any tab (a missing parent_detachment_id would read as "unlink"). The panel that
            lists, removes and adds subs saves on its own and renders outside the form, below. */}
        <div {...panelProps('sub-detachments')} className={activeTab !== 'sub-detachments' ? 'hidden' : 'space-y-4'}>
          <section className={CARD}>
            <h3 className={CARD_TITLE}>Main / sub-detachment</h3>
            <p className="text-xs text-gray-500">{SAVED_WITH_FORM}</p>
            {dv.parent_detachment_id && parentName && (
              <p className="text-sm text-gray-700" data-testid="pooled-with">
                {poolStanding === 'pooled' ? 'Pooled with' : 'Linked to'}{' '}
                <Link href={`/dashboard/admin/clients/detachments/${dv.parent_detachment_id}?tab=sub-detachments`}
                  className={cn(TAP_MD, 'inline-flex items-center font-medium text-blue-600 hover:underline')}>
                  {parentName}
                </Link>
                {poolStanding === 'main-ended'
                  ? ', which has ended — this detachment is counted on its own.'
                  : poolStanding === 'self-ended'
                    ? ', but this detachment has ended — it is no longer counted with it.'
                    : ' — its regular guards and relievers are counted with that main detachment.'}
              </p>
            )}
            {subCount > 0 ? (
              <p className="text-sm text-gray-700" data-testid="main-detachment-note">
                Main detachment · {subCount} sub-detachment{subCount === 1 ? '' : 's'} — manage them below
              </p>
            ) : (
              <div>
                <span className="block text-sm font-medium text-gray-700 mb-1">Part of (main detachment)</span>
                {/* key on the stored parent so the uncontrolled picker re-initialises after a soft navigation. */}
                <DetachmentPicker key={`part-of-${dv.parent_detachment_id ?? 'none'}-${companyChanged ? 'locked' : 'open'}-${areaChanged ? 'area-locked' : 'area-open'}-${isEditing ? '' : area}`} name="parent_detachment_id"
                  defaultValue={dv.parent_detachment_id ?? ''} defaultLabel={parentName ?? ''}
                  disabled={companyChanged || areaChanged || subsFailed}
                  searchOpts={partOfOpts} placeholder="Search main detachment by name…"
                  onChange={(d) => { markDirty(); setParentId(d?.id ?? ''); if (d) setIsMainOffice(false) }} />
                {subsFailed && (
                  <p className="mt-1 text-xs text-rose-700" data-testid="subs-failed-note">
                    {loadFailedText("this detachment's sub-detachments")} Part of / main office stay locked until they load.
                  </p>
                )}
                {(companyChanged || areaChanged) && (
                  <p className="mt-1 text-xs text-amber-700" data-testid="part-of-company-hint">
                    {dv.parent_detachment_id
                      ? `This is a sub-detachment of ${parentName || 'its main detachment'}. Unlink it from its main detachment first (on the main detachment's page), then change its ${companyChanged ? 'company' : 'area'}.`
                      : companyChanged
                        ? 'Save the company change first, then pick the main detachment.'
                        : 'Save the area change first, then pick the main detachment.'}
                  </p>
                )}
                <p className="mt-1 text-xs text-gray-500">
                  Same company and area. Its regular guards and relievers are counted together with the main detachment.
                </p>
              </div>
            )}
            <div>
              <label className={cn(TAP_MD, 'flex items-center gap-2 text-sm font-medium text-gray-700')}>
                {/* tap-ok: native checkbox — the wrapping <label> carries TAP_MD and forwards the tap */}
                <input type="checkbox" name="is_main_office" checked={isMainOffice}
                  disabled={subCount > 0 || !!parentId || subsFailed}
                  onChange={(e) => setIsMainOffice(e.target.checked)} />
                Eaglewatch main office
              </label>
              {/* A disabled box posts nothing, which the save reads as "not the main office": keep the stored flag. */}
              {subsFailed && isMainOffice && <input type="hidden" name="is_main_office" value="on" />}
              <p className="mt-1 text-xs text-gray-500">Only one detachment. SAs count as on duty only here.</p>
            </div>
            {isMainOffice && (
              <p className="text-sm text-gray-700">The Eaglewatch main office is never grouped.</p>
            )}
          </section>
          {!isEditing && (
            <p className="text-sm text-gray-500">Save the detachment first, then add sub-detachments here.</p>
          )}
        </div>

        {/* Tab 3: Authorized Manhours */}
        <div {...panelProps('manhours')} className={activeTab !== 'manhours' ? 'hidden' : 'space-y-4'}>
          <section className={CARD}>
            <h3 className={CARD_TITLE}>Staffing rules</h3>
            <p className="text-xs text-gray-500">{SAVED_WITH_FORM}</p>
            <div className="max-w-xs">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Workrest Ratio</label>
                <select name="reliever_ratio" defaultValue={dv.reliever_ratio ?? '5:1'}
                  className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}>
                  <option value="4:1">4:1</option>
                  <option value="5:1">5:1</option>
                  <option value="6:1">6:1</option>
                </select>
              </div>
            </div>
          </section>
          {manhoursSlot ?? (isEditing ? (
            <p className="text-sm text-gray-500 py-8 text-center">
              Save the detachment first to manage authorized manhours.
            </p>
          ) : (
            <FirstManhoursLine required={needsSetup} storeStatus={status} detachmentStartDate={basicStartDate}
              seedNumGuards={idofSeedNumGuards} />
          ))}
        </div>

        {/* Tab 4: Timekeeping & DAR — enrollment, timekeeping mode, deadlines,
            MD-BDO pattern, and cross-detachment supervisor coverage. */}
        <div {...panelProps('dar')} className={activeTab !== 'dar' ? 'hidden' : 'space-y-4'}>
          {darChecklistSlot}
          {openDarSlot}
          {darEnrollmentSlot}
          {arrivalSoundoffSlot}

          <div className="rounded-xl border border-gray-200 bg-white p-4 space-y-4">
            <h3 className="text-base font-semibold text-gray-900">Timekeeping &amp; deadlines</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-2">Timekeeping Mode</label>
                <div className="flex gap-4">
                  {(['phone_soundoff', 'biometrics'] as TimekeepingMode[]).map((mode) => (
                    <label key={mode} className={cn(TAP_MD, 'flex items-center gap-2 text-sm text-gray-700 cursor-pointer')}>
                      {/* tap-ok: native radio — the wrapping <label> above carries TAP_MD and forwards the tap */}
                      <input
                        type="radio"
                        name="timekeeping_mode"
                        value={mode}
                        defaultChecked={(dv.timekeeping_mode ?? 'phone_soundoff') === mode}
                        className="h-4 w-4 border-gray-300 text-blue-600"
                      />
                      {mode === 'phone_soundoff' ? 'Phone Sound-off' : 'Biometrics'}
                    </label>
                  ))}
                </div>
                <p className="text-xs text-gray-500 mt-2">
                  Phone Sound-off: guards file their own attendance from a phone (current default for most detachments).
                  Biometrics: time clock at the post.
                </p>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">MD-BDO Pattern</label>
                <select
                  name="md_bdo_pattern"
                  defaultValue={dv.md_bdo_pattern ?? ''}
                  className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}
                >
                  <option value="">— None —</option>
                  <option value="4:1">4:1</option>
                  <option value="5:1">5:1</option>
                  <option value="6:1">6:1</option>
                </select>
                <p className="text-xs text-gray-500 mt-1">Manning Day : Beat-Day-Off ratio. Drives roster scheduling.</p>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  DAR Submit Deadline
                  <span className="text-gray-400 font-normal ml-1">(minutes)</span>
                </label>
                <input
                  type="number"
                  name="dar_submit_deadline_minutes"
                  min="1"
                  defaultValue={dv.dar_submit_deadline_minutes ?? 120}
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}
                />
                {/* This label was accurate as intent and wrong as description until
                    2026-09-14: the code counted from midnight of the work date, so
                    120 meant 02:00 that same morning and every DAR was late. Now it
                    counts from the last shift end, and the second sentence names the
                    fallback for the four enrolled sites with no duty windows set. */}
                <p className="text-xs text-gray-500 mt-1">
                  Minutes after the last shift of the day ends before the DAR is flagged as late.
                  With no duty hours set below, it counts from midnight at the end of the work date.
                </p>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  Payroll Batch {batchRequired ? <span className="text-red-500">*</span> : null}
                </label>
                <select name="batch_id" required={batchRequired} defaultValue={dv.batch_id ?? ''}
                  className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}>
                  <option value="">Choose a batch…</option>
                  {batches.map((b) => <option key={b.id} value={b.id}>{b.batch_number == null ? 'Current batch (details unavailable)' : `Batch ${b.batch_number}${b.active === false ? ' (inactive)' : ''}`}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Shift Cut-off Time</label>
                <input type="time" name="shift_cutoff_time" defaultValue={dv.shift_cutoff_time ?? ''}
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
              </div>

              {/* Attendance filing start. Not the contract start (Basic Info) and
                  not the DAR rollout — this is the day guard attendance began
                  being filed HERE. Streak logic reads it to tell "this site
                  wasn't on the app yet" (say nothing) from "a filing was missed"
                  (flag it). See duty_streak_start_evidence(). */}
              <div className="sm:col-span-2">
                <label className="block text-sm font-medium text-gray-700 mb-1">
                  Attendance filing started
                </label>
                <div className="flex flex-wrap items-center gap-3">
                  <input
                    type="date"
                    name="dtr_filing_start_date"
                    defaultValue={dv.dtr_filing_start_date ?? ''}
                    className={cn(TAP_MD, 'border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}
                  />
                  <label className={cn(TAP_MD, 'inline-flex items-center gap-2 text-sm text-gray-700')}>
                    {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_MD and forwards the tap */}
                    <input
                      type="checkbox"
                      name="dtr_filing_start_confirmed"
                      defaultChecked={dv.dtr_filing_start_source === 'confirmed'}
                      className="rounded border-gray-300"
                    />
                    Confirmed correct
                  </label>
                  {dv.dtr_filing_start_source === 'inferred' && (
                    <span className="text-xs rounded-full bg-amber-50 text-amber-700 border border-amber-200 px-2 py-0.5">
                      Auto-detected — needs review
                    </span>
                  )}
                </div>
                <p className="text-xs text-gray-500 mt-1">
                  The first day this site filed guard attendance in the app. Before this date, a
                  missing day means the site wasn&apos;t live yet; on or after it, a missing day is a
                  missed filing. Distinct from the contract Start Date on Basic Info.
                </p>
              </div>
            </div>
          </div>

          {darCoverageSlot}
        </div>

        {/* Tab 5: Supervisors. On Add Detachment the people and the day-off are saved with the form. On a saved detachment the
            tab saves by itself and renders outside the <form>, below. */}
        {!isEditing && (
          <div {...panelProps('supervisors')} className={activeTab !== 'supervisors' ? 'hidden' : 'space-y-4'}>
            <TabActive active={activeTab === 'supervisors'}>
              <NewSupervisorsSection required={needsSetup} />
            </TabActive>
            <section className={CARD}>
              <h3 className={CARD_TITLE}>Supervisor day-off</h3>
              <p className="text-xs text-gray-500">{SAVED_WITH_FORM}</p>
              <div className="flex flex-wrap gap-2" role="group" aria-label="Supervisor day-off">
                {([
                  { value: 'standard',  label: 'Standard (rotating)' },
                  { value: 'monday',    label: 'Mon' },
                  { value: 'tuesday',   label: 'Tue' },
                  { value: 'wednesday', label: 'Wed' },
                  { value: 'thursday',  label: 'Thu' },
                  { value: 'friday',    label: 'Fri' },
                  { value: 'saturday',  label: 'Sat' },
                  { value: 'sunday',    label: 'Sun' },
                ] as { value: SupervisorDayOff; label: string }[]).map((opt) => (
                  <label key={opt.value} className={cn(TAP_MD, 'inline-flex min-w-[44px] items-center justify-center gap-1.5 rounded-full border border-gray-300 px-3 text-sm text-gray-700 cursor-pointer has-[:checked]:border-blue-500 has-[:checked]:bg-blue-50')}>
                    {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_MD and forwards the tap */}
                    <input type="checkbox" name="supervisor_day_off" value={opt.value}
                      defaultChecked={(dv.supervisor_day_off ?? []).includes(opt.value)}
                      className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500" />
                    {opt.label}
                  </label>
                ))}
              </div>
              <p className="text-xs text-gray-400 mt-1">Pick one or more. Empty = unset.</p>
            </section>
          </div>
        )}

        {/* Tab 6: Requirements */}
        <div {...panelProps('requirements')} className={activeTab !== 'requirements' ? 'hidden' : 'space-y-4'}>
          <p className="text-xs text-gray-500">Used to screen applicants for this site (inherits the client&apos;s values when blank).</p>
          {sheetDifferenceCount > 0 && (
            <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              Differs from the master sheet ({sheetDifferenceCount}) —{' '}
              <a href="/dashboard/admin/clients/detachments/maintenance/master-sheet?tab=differences" className={cn(TAP_MD, 'inline-flex items-center underline')}>view</a>
            </p>
          )}
          <ScreeningCriteriaFields scopeLabel="detachment" own={detachmentScreening ?? null} inherited={clientScreening ?? null} />
          {trainingTracksSlot}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Min. Years Experience</label>
              <input
                type="number"
                name="min_years_experience"
                min="0"
                step="0.5"
                defaultValue={dv.min_years_experience ?? ''}
                placeholder="No minimum"
                className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}
              />
              <p className="mt-1 text-xs text-gray-500">
                Guards posted here below this total experience (EW + outside) are flagged in the Below-site-minimum anomaly and on the Placement / Guard Fit map.
              </p>
            </div>
            <div>
              <label htmlFor="height_req" className="block text-sm font-medium text-gray-700 mb-1">Height (SG)</label>
              <input type="text" id="height_req" name="height_req" defaultValue={dv.height_req ?? ''}
                placeholder="e.g. 5'4&quot; and above"
                className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
            </div>
            <LadyGuardFields defaultRequired={dv.lady_guard_required ?? false} defaultHeight={dv.lg_height_req ?? ''} />
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Education Requirement</label>
              <input type="text" name="education_req" defaultValue={dv.education_req ?? ''}
                placeholder="e.g. College level"
                className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
              <p className="text-xs text-gray-500 mt-1">Kept on the detachment record only — applicant screening uses the minimum education above.</p>
            </div>
            <div>
              <label htmlFor="detachment-uniform-type" className="block text-sm font-medium text-gray-700 mb-1">Uniform Type</label>
              <OptionListCombobox
                listKey="uniform_type"
                id="detachment-uniform-type"
                boundRecord={dv.id ? { table: 'detachments', id: dv.id } : undefined}
                name="uniform_type"
                ariaLabel="Uniform Type"
                placeholder="— None —"
                defaultValue={dv.uniform_type ?? ''}
                options={uniformTypeOptions}
                canAdd={uniformTypePerms.canAdd}
                canManage={uniformTypePerms.canManage}
                degraded={uniformTypeDegraded}
                onBusyChange={setUniformTypeBusy}
              onChange={markDirty}
              />
            </div>
            <div className="flex items-center gap-2 pt-6">
              {/* tap-ok: native checkbox — the sibling <label htmlFor> below carries TAP_MD and forwards the tap */}
              <input type="checkbox" id="iot_required" name="iot_required"
                defaultChecked={dv.iot_required ?? false}
                className="h-4 w-4 rounded border-gray-300 text-blue-600" />
              <label htmlFor="iot_required" className={cn(TAP_MD, 'flex items-center text-sm font-medium text-gray-700')}>IOT Required</label>
            </div>
            {/* Yes / No / not set: the sheet import never guesses, so "not set" must survive a save (a checkbox cannot say it) */}
            <div>
              <label htmlFor="ppe_exposed" className="block text-sm font-medium text-gray-700 mb-1">PPE / exposed post</label>
              <select id="ppe_exposed" name="ppe_exposed" defaultValue={dv.ppe_exposed == null ? '' : String(dv.ppe_exposed)}
                className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm')}>
                <option value="">Not set</option>
                <option value="true">Yes</option>
                <option value="false">No</option>
              </select>
            </div>
            <div>
              <label htmlFor="ojt_allowance" className="block text-sm font-medium text-gray-700 mb-1">OJT allowance</label>
              <select id="ojt_allowance" name="ojt_allowance" defaultValue={dv.ojt_allowance == null ? '' : String(dv.ojt_allowance)}
                className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm')}>
                <option value="">Not set</option>
                <option value="true">Yes</option>
                <option value="false">No</option>
              </select>
            </div>
          </div>
          <div>
            <label htmlFor="additional_req" className="block text-sm font-medium text-gray-700 mb-1">Additional requirements interview</label>
            <textarea id="additional_req" name="additional_req" rows={3} defaultValue={dv.additional_req ?? ''}
              className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
          </div>
          <div>
            <label htmlFor="final_interview_by" className="block text-sm font-medium text-gray-700 mb-1">Final interview by</label>
            <input type="text" id="final_interview_by" name="final_interview_by" defaultValue={dv.final_interview_by ?? ''}
              className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
          </div>
        </div>

        {/* Tab 7: Deployment */}
        <div {...panelProps('deployment')} className={activeTab !== 'deployment' ? 'hidden' : 'space-y-4'}>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">OJT Days</label>
              <input type="number" name="ojt_days" min="0" defaultValue={dv.ojt_days ?? ''}
                className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
            </div>
            <div className="flex items-center gap-2 pt-6">
              {/* tap-ok: native checkbox — the sibling <label htmlFor> below carries TAP_MD and forwards the tap */}
              <input type="checkbox" id="final_interview_done" name="final_interview_done"
                defaultChecked={dv.final_interview_done ?? false}
                className="h-4 w-4 rounded border-gray-300 text-blue-600" />
              <label htmlFor="final_interview_done" className={cn(TAP_MD, 'flex items-center text-sm font-medium text-gray-700')}>
                Final Interview Done
              </label>
            </div>
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">Remarks</label>
            <textarea name="remarks" rows={3} defaultValue={dv.remarks ?? ''}
              className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
          </div>
          {/* Experience pair — churn (exit timing) beside stock (total
              experience). Read together they answer "is this site keeping its
              people, and is the service it holds growing or draining"; the
              chart needs the width, the single figure does not, so 2:1 at lg
              and stacked below it. Either one alone spans the full row rather
              than leaving a dead column. */}
          {(exitTimingSlot || experienceStockSlot) && (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
              {exitTimingSlot && (
                <div className={experienceStockSlot ? 'lg:col-span-2' : 'lg:col-span-3'}>
                  {exitTimingSlot}
                </div>
              )}
              {experienceStockSlot && (
                <div className={exitTimingSlot ? '' : 'lg:col-span-3'}>{experienceStockSlot}</div>
              )}
            </div>
          )}
        </div>

        {/* Tab 8: Documents & Billing */}
        <div {...panelProps('dmc-billing')} className={activeTab !== 'dmc-billing' ? 'hidden' : 'space-y-4'}>
          <section className={CARD}>
            <h3 className={CARD_TITLE}>Daily Duty Order (DDO)</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">DDO email pause</label>
                <select
                  name="ddo_email_paused"
                  defaultValue={dv.ddo_email_paused === true ? 'pause' : dv.ddo_email_paused === false ? 'send' : 'inherit'}
                  className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}
                >
                  <option value="inherit">Inherit client</option>
                  <option value="pause">Pause this site</option>
                  <option value="send">Force-send (override paused client)</option>
                </select>
                <p className="text-xs text-gray-500 mt-1">Controls whether this site receives DDO PDF emails. &quot;Inherit&quot; follows the client&apos;s setting; the global pause always wins.</p>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">DDO auto-email</label>
                <select
                  name="ddo_auto_email_enabled"
                  defaultValue={dv.ddo_auto_email_enabled === true ? 'on' : dv.ddo_auto_email_enabled === false ? 'off' : 'inherit'}
                  className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}
                >
                  <option value="inherit">Inherit client</option>
                  <option value="on">Auto-email this site</option>
                  <option value="off">Do not auto-email this site</option>
                </select>
                <div className="mt-1.5 flex items-center gap-2">
                  <label className="text-xs text-gray-600">On day of month (blank = inherit client)</label>
                  <input
                    type="number"
                    name="ddo_email_day"
                    min={1}
                    max={31}
                    step={1}
                    defaultValue={dv.ddo_email_day != null ? String(dv.ddo_email_day) : ''}
                    placeholder="Inherit"
                    className={cn(TAP_MD, 'w-24 border border-gray-300 rounded-lg px-2 py-1 text-base md:text-sm')}
                  />
                </div>
                <p className="text-xs text-gray-500 mt-1">Overrides the client&apos;s cadence for this site. Requires the global master switch in Settings; the global pause always wins.</p>
              </div>

              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">DDO Shift Duration (hours)</label>
                <input type="number" name="ddo_shift_hours" min="1" defaultValue={(dv as Record<string, unknown>).ddo_shift_hours as number ?? 12}
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')} />
                <p className="text-xs text-gray-500 mt-1">Shown as &quot;Time of Shift&quot; on this detachment&apos;s Duty Detail Orders. Usually 12; set 24 for 24-hour posts.</p>
              </div>
            </div>
          </section>
          <div className="rounded-xl border border-gray-200 bg-white p-4 space-y-4">
            <h3 className="text-base font-semibold text-gray-900">DMC Signatory</h3>
            <p className="text-sm text-gray-500">
              The signatory whose name and title appears on the printed DMC document for this detachment.
              Leave blank to inherit from the client-level default.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Signatory Name</label>
                <input
                  type="text"
                  name="dmc_signatory_name"
                  defaultValue={(dv as Record<string, unknown>).dmc_signatory_name as string ?? ''}
                  placeholder="e.g. Juan dela Cruz"
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Signatory Title</label>
                <input
                  type="text"
                  name="dmc_signatory_title"
                  defaultValue={(dv as Record<string, unknown>).dmc_signatory_title as string ?? ''}
                  placeholder="e.g. Operations Manager"
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Signatory Email</label>
                <input
                  type="email"
                  name="dmc_signatory_email"
                  defaultValue={(dv as Record<string, unknown>).dmc_signatory_email as string ?? ''}
                  placeholder="signatory@client.com"
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Signatory Phone</label>
                <input
                  type="tel"
                  name="dmc_signatory_phone"
                  defaultValue={(dv as Record<string, unknown>).dmc_signatory_phone as string ?? ''}
                  placeholder="+63 917 000 0000"
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}
                />
              </div>
            </div>
          </div>
        </div>
      </form>
      {/* Loads its own data the first time the tab is shown. Its controls must never post with Save Detachment. */}
      {isEditing && (
        <div {...panelProps('supervisors')} className={activeTab !== 'supervisors' ? 'hidden' : 'space-y-4'}>
          <TabActive active={activeTab === 'supervisors'}>{supervisorsTabSlot}</TabActive>
        </div>
      )}
      {subDetachmentsSlot && (
        <div data-testid="sub-detachments-outside-form"
          className={activeTab !== 'sub-detachments' ? 'hidden' : 'mt-4 space-y-4'}>
          {subDetachmentsSlot}
        </div>
      )}
      <div data-testid="save-bar"
        className="sticky bottom-0 z-20 -mx-4 sm:-mx-6 mt-6 border-t border-gray-200 bg-white/95 pl-4 sm:pl-6 pr-20 md:pr-6 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur">
        {/* pr-20 below md keeps the content clear of the floating quick-create button (QuickCreateFab, z-40). */}
        {(uploadError || state?.error) && (
          <p role="alert" className="text-sm text-red-600 mb-2">{uploadError ?? state.error}</p>
        )}
        {invalidTab && !uploadError && !state?.error && (
          <p role="alert" className="text-sm text-red-600 mb-2">Fix the highlighted field on {invalidTab}.</p>
        )}
        {saveWarning && !uploadError && !state?.error && (
          <div role="status" aria-live="polite"
            className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded px-3 py-2 mb-2 flex items-center justify-between gap-3">
            <span>{saveWarning}</span>
            {/* Both labels point back to Basic Info, where the email fields and the recipients field live. */}
            {warningAction && (
              <button type="button" onClick={() => selectTab('basic')} className={cn(TAP_MD, 'shrink-0 underline font-medium')}>
                {warningAction}
              </button>
            )}
          </div>
        )}
        {state?.ok && !uploadError && !dirty && (
          <p role="status" aria-live="polite" className="text-sm text-emerald-700 mb-2">Saved ✓ — your changes are live.</p>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" form={FORM_ID} disabled={isPending || photoState.pending || clientAdding || cityBusy || uniformTypeBusy}
            className={cn(TAP_MD, 'px-4 py-2 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50')}>
            {photoState.pending ? 'Uploading photo…' : clientAdding ? 'Adding client…' : isPending ? 'Saving…' : 'Save Detachment'}
          </button>
          <Link href="/dashboard/admin/clients/detachments"
            className={cn(TAP_MD, 'inline-flex items-center px-4 py-2 text-sm text-gray-600 hover:text-gray-900')}>
            Cancel
          </Link>
          <span className="text-xs text-gray-500">
            {dirty ? <span className="font-medium text-amber-700">Unsaved changes</span>
              : !isEditing ? 'Save Detachment saves every tab.'
              : activeTab === 'supervisors' ? 'This tab saves by itself.'
              : 'Save Detachment saves every tab except Supervisors.'}
          </span>
        </div>
      </div>
    </>
  )
}
