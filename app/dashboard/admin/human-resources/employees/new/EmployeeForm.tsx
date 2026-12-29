'use client'

import { photoHref } from '@/lib/storage/media-href'
import { LICENCE_REASON_MAX, type LicenceBlocked } from '@/lib/movements/licence-gate'
import Link from 'next/link'
import { startTransition, useActionState, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import TabNav from '@/components/master-lists/TabNav'
import EagerUploader from '@/components/reports/EagerUploader'
import SearchableSelect from '@/components/SearchableSelect'
import ModeOfTransportationInput from '@/components/ModeOfTransportationInput'
import TravelDurationInput from '@/components/TravelDurationInput'
import LinkedAccountsManager, { linkedLoginEmails, type LinkedAccountMeta } from '../LinkedAccountsManager'
import type {
  Employee, EmployeeType, EmployeeGender,
  EmployeeCivilStatus, EmploymentType,
} from '@/types/master-lists'
import { EDUCATION_LEVELS } from '@/lib/screening/education'
import OptionListCombobox from '@/components/managed-combobox/OptionListCombobox'
import type { ManagedOption, OptionListPerms } from '@/lib/option-lists/types'
import {
  GENDER_OPTIONS, CIVIL_STATUS_OPTIONS, EMPLOYMENT_TYPE_OPTIONS,
  GENDER_VALUES, CIVIL_STATUS_VALUES, EMPLOYMENT_TYPE_VALUES, POSITION_OPTIONS,
  POSITION_OPTION_GROUPS,
  preservedOption,
} from './employee-form-options'
import { ChevronDown, MapPin, OctagonAlert } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import type { EmployeeFormField } from '../actions'
import { cn } from '@/lib/utils'
import { makeUuid } from '@/lib/uuid'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'

const PRIOR_TAB = { id: 'prior-employment', label: 'Previous Employment' }
const BASE_TABS = [
  { id: 'personal',   label: 'Personal Information' },
  { id: 'address',    label: 'Address Information' },
  { id: 'assignment', label: 'Assignment Details' },
]
// Previous Employment sits between Address and Assignment, only when the caller supplies its panel.
const TABS_WITH_PRIOR = [BASE_TABS[0], BASE_TABS[1], PRIOR_TAB, BASE_TABS[2]]

// Maps each tab id to a human label for the "complete the fields on the X tab"
// hint shown when validation fails on a tab the admin isn't looking at.
const TAB_LABEL: Record<string, string> = {
  personal: 'Personal Information',
  address: 'Address Information',
  'prior-employment': 'Previous Employment',
  assignment: 'Assignment Details',
}

// bg-white is explicit: Tailwind's preflight makes form controls transparent, so without it they show the page grey
// while the Religion / City pickers (their own white trigger) look different.
const inputCls = 'w-full border border-input bg-card rounded-md px-3 py-2 text-base md:text-sm aria-invalid:border-destructive'
// Split so a <select> gets the WebKit-safe `h-11` sizing and an <input>/
// <textarea> gets the plain `min-h-[44px]` family — never append a TAP_* to
// the shared base itself (lib/ui/tap-target.ts warns against exactly this).
// Every single-line control is 40px from md up (the Religion / City combobox and SearchableSelect are h-10): inputs via md:h-10
// (their TAP_MD min-height wins below md), selects via the WebKit-safe h-* family, 44px below md. A textarea keeps its rows.
const fieldCls = cn(inputCls, TAP_MD, 'md:h-10')
const areaCls = cn(inputCls, TAP_MD)
// Not TAP_SELECT_MD (h-11 md:h-9): same 44px phone height, but pinned to 40px at md+ to match the other controls.
const selectCls = cn(inputCls, 'h-11 md:h-10 touch-manipulation')
// Phones (< md): label stacks above the control, left-aligned. md+: a 180px right-aligned label column that may wrap;
// pt-[9px] centres the first label line on a 38px (md) control's first line.
const labelCls = 'text-sm font-medium text-foreground md:text-right md:pt-[9px]'
const ROW_GRID = 'grid grid-cols-1 gap-1 md:grid-cols-[180px_1fr] md:gap-x-4 md:gap-y-0 md:items-start'
// Every label reserves the same star slot (invisible when the field is not required), so label text right edges line up.
const requiredMark = (required: boolean | undefined) => (
  <span aria-hidden="true" className={cn('ml-0.5 inline-block w-2.5 text-left text-danger-fg', !required && 'invisible')}>*</span>
)

// `field`: the input a save error belongs to; the form switches to its tab and shows the sentence under it (the top banner keeps it too).
type ActionState = { error?: string; field?: EmployeeFormField; licenceBlocked?: LicenceBlocked; linksVersion?: number; links?: { userId: string | null; linkedUserIds: string[] } }

// The input id of each field-bound error, and the tab it lives on.
const FIELD_ID: Record<EmployeeFormField, string> = {
  guard_code: 'employee-guard-code', first_name: 'employee-first-name', last_name: 'employee-last-name', position: 'employee-position',
}
const FIELD_TAB: Record<EmployeeFormField, string> = { guard_code: 'personal', first_name: 'personal', last_name: 'personal', position: 'assignment' }

interface EmployeeFormProps {
  /** Edit page, guards only: the Previous Employment editor. It owns its own
   *  server-action forms, so it renders as a sibling AFTER this <form> (nested
   *  forms are invalid HTML) and adds a tab between Address and Assignment. */
  priorEmploymentPanel?: React.ReactNode
  action: (prevState: ActionState, formData: FormData) => Promise<ActionState>
  detachments: { id: string; name: string }[]
  /** Pickers whose server read failed (plain string keys): each shows "Couldn't load …" with Retry above its picker, never an empty list that reads as "nothing to pick". */
  loadFailures?: Array<'detachments' | 'accounts'>
  profiles?: { id: string; email: string; full_name: string | null }[]
  defaultValues?: Partial<Employee>
  /** Create page only: hold the form back (render nothing) until it has first been allowed. Once shown it stays mounted, so a later re-render that withholds it again cannot discard what was typed. */
  withheld?: boolean
  submitLabel?: string
  userId: string
  /** Edit mode only: metadata for the employee's currently-linked accounts. */
  linkedMeta?: LinkedAccountMeta[]
  /** Hydration-safe relative-time anchor (server Date.now()), forwarded to
   *  LinkedAccountsManager. Required — a client-side `?? Date.now()` fallback
   *  would let the server HTML and the device clock disagree and fail
   *  hydration (#418). Every caller passes a real server value even though
   *  only edit mode renders LinkedAccountsManager. */
  now: number
  /** PR6d-1: when set, this create came from a hired website application.
   *  Renders a hidden `from_application` input so createEmployee can stamp the
   *  breadcrumb and import the applicant's free-text experience. */
  fromApplicationId?: string
  /** Whether the viewer may edit the human-resources section. Mirrors the
   *  requireSectionEdit('human-resources') gate on createEmployee /
   *  updateEmployee — without it a read-only admin sees a Save/Create button
   *  that always fails. */
  canEdit?: boolean
  /** Managed option lists (City, Religion): options with usage counts, and what
   *  the viewer may do to them. Loaded by the page (loadOptionListOrEmpty). */
  cityOptions: ManagedOption[]
  cityPerms: OptionListPerms
  cityDegraded: boolean
  religionOptions: ManagedOption[]
  religionPerms: OptionListPerms
  religionDegraded: boolean
}

function SectionHeader({ title, open, onToggle }: { title: string; open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      className={cn(TAP_MD, 'w-full flex items-center justify-between px-4 py-2.5 bg-muted text-foreground text-sm font-semibold rounded-md border hover:bg-muted/70 transition-colors')}
    >
      {title}
      <ChevronDown aria-hidden="true" className={cn('size-4 transition-transform', open && 'rotate-180')} />
    </button>
  )
}

// Injects the stored value as an extra <option> when it falls outside the
// canonical list, so editing a record whose value predates the current options
// (e.g. religion 'Other'/'Muslim'/'Aglipayan') doesn't blank the field — which
// would silently lose the value and fail the `required` check on a hidden tab.
function PreservedOption({ value, among }: { value?: string | null; among: readonly string[] }) {
  const extra = preservedOption(value, among)
  return extra ? <option value={extra}>{extra}</option> : null
}

// `htmlFor` is for a control that has no own wrapping <label>: a sibling label + the control's id (never a
// wrapping <label> around a ManagedCombobox: its popover is not portaled, so label activation would re-click
// the trigger — R-LABEL).
function FormRow({ label, required, htmlFor, children }: { label: string; required?: boolean; htmlFor?: string; children: React.ReactNode }) {
  return (
    <div className={ROW_GRID}>
      <label htmlFor={htmlFor} className={labelCls}>
        {label}{requiredMark(required)}
      </label>
      <div>{children}</div>
    </div>
  )
}

// Edit mode: the emails that are NOT a linked login's address, with a remove button each. Linked logins' addresses stay in the
// form as hidden emails[] inputs, in the SAME position as in the emails state, so a save posts the full list in today's order
// (the first entry stays the profile's primary email). Hidden and visible inputs share this one container to keep DOM order.
function WaitingEmails({ emails, linked, showBlank, onChange, onRemove }: {
  emails: string[]
  linked: Set<string>
  showBlank: boolean
  onChange: (index: number, value: string) => void
  onRemove: (index: number) => void
}) {
  // The row being typed in stays visible even if its text now equals a linked login's address (it would vanish mid-typing);
  // it folds into the hidden list on blur. The posted values are the same either way.
  const [focused, setFocused] = useState<number | null>(null)
  const isLinked = (v: string) => linked.has(v.trim().toLowerCase())
  const loneBlank = emails.length === 1 && !emails[0].trim() && !showBlank
  const visibleAt = (v: string, i: number) => i === focused || (!isLinked(v) && !loneBlank)
  const anyVisible = emails.some((v, i) => visibleAt(v, i))
  return (
    <div className="space-y-2">
      {anyVisible && (
        <p className="pt-1 text-xs font-medium text-muted-foreground">Waiting for first Google sign-in</p>
      )}
      {emails.map((value, i) => visibleAt(value, i) ? (
        <div key={i} className="flex items-center gap-2">
          <input
            type="email"
            name="emails[]"
            aria-label="Email waiting for first Google sign-in"
            value={value}
            onChange={(e) => onChange(i, e.target.value)}
            onFocus={() => setFocused(i)}
            onBlur={() => setFocused((cur) => (cur === i ? null : cur))}
            placeholder="Additional email"
            className={fieldCls}
          />
          <button
            type="button"
            onClick={() => onRemove(i)}
            className={cn(TAP_ICON_MD, 'flex items-center justify-center text-muted-foreground hover:text-danger-fg text-xl px-2')}
            aria-label="Remove email"
          >
            ×
          </button>
        </div>
      ) : (
        <input key={i} type="hidden" name="emails[]" value={value} />
      ))}
    </div>
  )
}

// A line under the controls column (md+) with no label of its own.
function FormNote({ children }: { children: React.ReactNode }) {
  return (
    <div className={ROW_GRID}>
      <div className="hidden md:block" aria-hidden="true" />
      <div>{children}</div>
    </div>
  )
}

// Plain-words status of the saved home pin (employees.latitude / geocode_precision). Edit mode only.
function homePinStatus(latitude: unknown, precision: unknown): { text: string; cls: string } {
  // A failed lookup leaves no latitude, so it must be read before the "not set" branch.
  if (precision === 'failed') {
    return { text: 'Home pin: address could not be found — check the address and save again', cls: 'text-danger-fg' }
  }
  if (latitude == null || latitude === '') {
    return { text: 'Home pin: not set yet — saving the address places it automatically.', cls: 'text-muted-foreground' }
  }
  switch (precision) {
    case 'rooftop': return { text: 'Home pin: exact address', cls: 'text-success-fg' }
    case 'range': return { text: 'Home pin: street-level', cls: 'text-success-fg' }
    case 'manual': return { text: 'Home pin: placed by hand', cls: 'text-success-fg' }
    case 'approximate': return { text: 'Home pin: approximate (barangay/city level)', cls: 'text-warning-fg' }
    default: return { text: 'Home pin: set', cls: 'text-muted-foreground' }
  }
}

/** Latches `withheld`: the body mounts the first time it is allowed (so its state starts from the right defaults) and never unmounts. */
export default function EmployeeForm(props: EmployeeFormProps) {
  const [shown, setShown] = useState(!props.withheld)
  if (!props.withheld && !shown) setShown(true)
  if (props.withheld && !shown) return null
  return <EmployeeFormBody {...props} />
}

function EmployeeFormBody({
  priorEmploymentPanel,
  action,
  detachments,
  loadFailures = [],
  profiles = [],
  defaultValues = {},
  submitLabel = 'Save employee',
  userId,
  linkedMeta = [],
  now,
  fromApplicationId,
  canEdit = false,
  cityOptions,
  cityPerms,
  cityDegraded,
  religionOptions,
  religionPerms,
  religionDegraded,
}: EmployeeFormProps) {
  const [activeTab, setActiveTab] = useState('personal')
  const hasPrior = priorEmploymentPanel != null
  const tabs = hasPrior ? TABS_WITH_PRIOR : BASE_TABS
  // Where the Address "Next" and Assignment "Prev" buttons lead.
  // The profile's "Previous employment" links land on /edit#prior-employment:
  // open that tab. Read after mount (never in render) so SSR and hydration agree.
  useEffect(() => {
    if (hasPrior && window.location.hash === '#prior-employment') setActiveTab(PRIOR_TAB.id)
  }, [hasPrior])
  const afterAddress = hasPrior ? PRIOR_TAB.id : 'assignment'
  const beforeAssignment = hasPrior ? PRIOR_TAB.id : 'address'
  const [state, formAction, pending] = useActionState(action, {})
  // A Religion / City picker write (add / rename / merge / undo) in flight: Save waits, or the old value is submitted.
  const [religionBusy, setReligionBusy] = useState(false)
  const [cityBusy, setCityBusy] = useState(false)
  const [personalOpen, setPersonalOpen] = useState(true)
  const [assignmentOpen, setAssignmentOpen] = useState(true)
  const [addressOpen, setAddressOpen] = useState(true)
  const [photoState, setPhotoState] = useState<{ pending: boolean; hasError: boolean; urls: string[] }>({ pending: false, hasError: false, urls: [] })
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [validationHint, setValidationHint] = useState<string | null>(null)
  const dv = defaultValues
  const currentPhotoLink = photoHref(dv.photo_url)
  // Create only: ONE submission key per form instance (#3383), kept across every send and error reply of this form, so a double click or a retry after a lost response is the SAME
  // submission to the database. Made on the first send, in the handler (never in render: it would differ between the server render and hydration). A successful create redirects away,
  // which ends this instance, so the next new-employee form gets its own key.
  const submissionIdRef = useRef<string | null>(null)

  // EagerUploader uploads photos immediately on selection. By submit time the
  // hidden <input name="photo_url"> already carries the finished URL — real
  // FormData auto-reads it. We only gate on pending/error state.
  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    setUploadError(null)
    setValidationHint(null)
    if (photoState.hasError) { setUploadError('Photo failed to upload — retry or remove it.'); return }
    if (photoState.pending) { setUploadError('Photo is still uploading — wait a moment.'); return }

    // The form carries `noValidate`, so native constraint validation does NOT
    // auto-block submit. We run it manually here so a required field on a tab
    // that's currently hidden (display:none) surfaces visibly instead of the
    // browser silently aborting with "an invalid form control is not focusable".
    const form = e.currentTarget
    if (!form.checkValidity()) {
      // Controls only: a section <fieldset> also matches :invalid (and is first in DOM
      // order), but its reportValidity() shows no bubble.
      const invalid = form.querySelector<HTMLElement>('input:invalid, select:invalid, textarea:invalid')
      if (invalid) {
        const tab = invalid.closest<HTMLElement>('[data-tab-section]')?.dataset.tabSection
        if (tab && tab !== activeTab) {
          // flushSync so the tab switch (which removes `hidden` from the target
          // section) COMMITS synchronously before we focus/reportValidity below —
          // otherwise the field can still be display:none on the next frame and
          // the browser silently ignores reportValidity().
          flushSync(() => {
            setActiveTab(tab)
            setValidationHint(`Please complete the required fields on the “${TAB_LABEL[tab] ?? tab}” tab.`)
          })
        }
        // Field is now on a visible tab — show the native bubble and put focus on it
        // on the next frame (after paint).
        // A managed picker (City / Religion) validates through an invisible aria-hidden proxy
        // input: report on the proxy (the bubble anchors there), then focus its VISIBLE trigger (the
        // proxy's previous sibling). reportValidity() runs the focusing steps for the control it reports on,
        // so it goes FIRST: the last focus() wins, and it must be the trigger.
        const focusTarget = invalid.getAttribute('aria-hidden') === 'true' && invalid.previousElementSibling instanceof HTMLElement
          ? invalid.previousElementSibling
          : invalid
        requestAnimationFrame(() => {
          if (typeof (invalid as HTMLInputElement).reportValidity === 'function') {
            (invalid as HTMLInputElement).reportValidity()
          }
          focusTarget.focus()
        })
      }
      return
    }

    const fd = new FormData(form)
    if (!(dv as { id?: string }).id) {
      if (submissionIdRef.current === null) submissionIdRef.current = makeUuid()
      fd.set('submission_id', submissionIdRef.current)
    }
    // useActionState's dispatch must run inside a transition; calling
    // it raw triggers a React state-machine corruption that crashes the
    // post-redirect render with "Cannot read properties of null
    // (reading 'removeChild')", leaving the destination page stuck on
    // its loading skeleton.
    startTransition(() => { formAction(fd) })
  }
  // Multi-email support — combine `email` (primary) + any extras from `emails[]`.
  // Always render at least one row so the field is never empty.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const initialEmails: string[] = (() => {
    const primary = (dv.email ?? '').trim()
    const extras = (dv.emails ?? []).filter(Boolean)
    const combined = Array.from(new Set([primary, ...extras].filter(Boolean)))
    return combined.length > 0 ? combined : ['']
  })()
  const [emails, setEmails] = useState<string[]>(initialEmails)
  // Edit mode: true once "+ Add email" was clicked, so a blank entry shows as an editable row. A lone blank entry that the
  // user never asked for stays a hidden input (it keeps the post identical to before: emails[] always carries one value).
  const [showBlankEmail, setShowBlankEmail] = useState(false)

  // Searchable picker state, backed by hidden inputs so the form still
  // serializes detachment_id / user_id in FormData.
  const [detachmentId, setDetachmentId] = useState<string>(dv.detachment_id ?? '')
  const [linkedUserId, setLinkedUserId] = useState<string>(dv.user_id ?? '')

  // Edit mode: the LinkedAccountsManager manages the full login set.
  const employeeId = (dv as { id?: string }).id
  const isEditMode = !!employeeId
  const currentDetachmentName = dv.detachment_id
    ? (detachments.find((d) => d.id === dv.detachment_id)?.name ?? 'Assigned (name unavailable)')
    : null

  // Guard code is the one field here that is CONTROLLED. The rest of the form
  // is uncontrolled (defaultValue), but the "archive the old code" affordance
  // below only appears once the value actually differs from what was loaded,
  // so it needs to track the live value.
  const originalGuardCode = (dv.guard_code ?? '').trim()
  const [guardCode, setGuardCode] = useState<string>(dv.guard_code ?? '')
  const guardCodeChanged = isEditMode && originalGuardCode !== '' && guardCode.trim() !== originalGuardCode

  // Enforce the required fields only when CREATING a new employee. ~all legacy
  // records have sparse data (e.g. employment_type is null on 10,988/11,023),
  // so hard-blocking edits would force admins to fill ~14 fields just to change
  // one detail. On edit we keep the * markers (data we'd like completed) and
  // still preserve stored values, but don't block partial saves. Format checks
  // (e.g. type=email) still apply on both paths via the manual checkValidity.
  const enforceRequired = !isEditMode
  const [primaryUserId, setPrimaryUserId] = useState<string>(dv.user_id ?? '')
  const [aliasUserIds, setAliasUserIds] = useState<string[]>(
    ((dv as { linked_user_ids?: string[] | null }).linked_user_ids ?? []) as string[],
  )
  // The links_version the link list above was loaded at (employees.links_version), posted with it so the database can refuse a stale list.
  // Captured ONCE with the editable link state, never re-read from live props: a refresh that advanced it while the form still held the old
  // links would let this stale list overwrite someone else's change. Only this admin's own save moves it (the version that save returns).
  const [linksVersion, setLinksVersion] = useState<string>(() => {
    const v = (dv as { links_version?: number | string | null }).links_version
    return v === undefined || v === null ? '' : String(v)
  })
  useEffect(() => {
    if (typeof state.linksVersion === 'number') setLinksVersion(String(state.linksVersion))
    // A prune that rewrote the links during the save: hold the pruned list with its version, or the next save re-posts the removed login.
    if (state.links) {
      setPrimaryUserId(state.links.userId ?? '')
      setAliasUserIds(state.links.linkedUserIds)
    }
  }, [state])

  // A field-bound save error: open the tab the field is on and put focus on it. After paint, so a hidden tab is visible first.
  useEffect(() => {
    if (!state.field || !state.error) return
    const field = state.field
    setActiveTab(FIELD_TAB[field])
    // A collapsed section hides its fields even on the active tab: open it too, or the message and focus stay out of sight.
    if (FIELD_TAB[field] === 'personal') setPersonalOpen(true)
    else setAssignmentOpen(true)
    setValidationHint(null)
    requestAnimationFrame(() => document.getElementById(FIELD_ID[field])?.focus())
  }, [state])
  const fieldError = (field: EmployeeFormField) => (state.field === field && state.error ? state.error : null)
  // aria-invalid + aria-describedby on the input the server named; the sentence sits under it (see fieldErrorText).
  const errAttrs = (field: EmployeeFormField) =>
    fieldError(field) ? { 'aria-invalid': true as const, 'aria-describedby': FIELD_ID[field] + '-error' } : {}
  const fieldErrorText = (field: EmployeeFormField) => {
    const text = fieldError(field)
    return text ? <p id={FIELD_ID[field] + '-error'} className="mt-1 text-sm text-danger-fg">{text}</p> : null
  }
  // Outside the disabled fieldsets: a disabled fieldset would also disable the Retry button for a read-only admin.
  const pickerLoadAlerts = (
    <>
      {!isEditMode && loadFailures.includes('detachments') && <div className="mb-2"><LoadFailedAlert what="the detachment list" /></div>}
      {loadFailures.includes('accounts') && <div className="mb-2"><LoadFailedAlert what="the account list" /></div>}
    </>
  )

  return (
    <>
    <form action={formAction} onSubmit={handleSubmit} noValidate className="space-y-6">
      <TabNav
        tabs={tabs}
        activeTab={activeTab}
        // Clear the cross-tab validation hint when the admin manually changes
        // tabs (acting on the hint), but NOT when handleSubmit switches tabs
        // programmatically — that path sets the hint via setActiveTab directly.
        onChange={(t) => { setActiveTab(t); setValidationHint(null) }}
      />

      {(uploadError || validationHint || state.error) && (
        // A tab hint is a nudge (warning tokens); an upload or save error is destructive. Alert carries role="alert".
        <Alert variant={!uploadError && validationHint ? 'default' : 'destructive'}
          className={!uploadError && validationHint ? 'border-warning-border bg-warning-surface text-warning-fg-strong' : undefined}>
          <OctagonAlert aria-hidden="true" />
          <AlertDescription className="min-w-0 break-words text-current">{uploadError ?? validationHint ?? state.error}</AlertDescription>
        </Alert>
      )}

      {/* Expired-licence duty block (O8): shown ONLY after the server refused a posting AND said the caller is a Deployment editor. The database
          re-checks the editor and the 1-500 character bound; this is part of the submitted form, so the re-submit carries it. */}
      {state.licenceBlocked?.canOverride && (
        <div className="rounded-md border border-warning-border bg-warning-surface p-4 text-sm">
          <label htmlFor="licence-override-reason" className="block font-medium text-warning-fg-strong">
            Reason for override <span className="text-danger-fg">*</span>
          </label>
          <textarea
            id="licence-override-reason"
            name="licenceOverrideReason"
            rows={2}
            maxLength={LICENCE_REASON_MAX + 100}
            className={cn(TAP_MD, 'mt-1 w-full rounded border border-warning-border bg-card px-2 py-1 text-base md:text-sm')}
          />
          <p className="mt-1 text-xs text-warning-fg">Save again with a reason to post this person despite the expired or missing licence. The reason is recorded.</p>
        </div>
      )}

      {/* ---------- PERSONAL INFORMATION ---------- */}
      <div data-tab-section="personal" id="panel-personal" role="tabpanel" aria-labelledby="tab-personal" className={activeTab !== 'personal' ? 'hidden' : ''}>
        <SectionHeader title="Personal Information" open={personalOpen} onToggle={() => setPersonalOpen(!personalOpen)} />

        {/* Collapse hides via CSS (not unmount) so required fields stay in the
            DOM and are validated even while a section is collapsed. */}
        <div className={`mt-4 max-w-2xl ${personalOpen ? 'flex flex-col gap-4' : 'hidden'}`}>
          {/* `contents` so the wrapper disables every control without altering
              layout — same idiom as SupervisorProfileTab. The Prev/Next nav
              below stays OUTSIDE this fieldset so a read-only admin can still
              browse the other tabs. */}
          <fieldset disabled={!canEdit} className="contents">
            <p className="text-sm italic text-muted-foreground">
              <span className="text-danger-fg">*</span>{' '}
              {isEditMode
                ? 'recommended fields — you can still save partial updates to existing records'
                : 'required fields'}
            </p>

            <FormRow label="Guard Code" htmlFor="employee-guard-code">
              <input id="employee-guard-code" name="guard_code" type="text" value={guardCode}
                onChange={(e) => setGuardCode(e.target.value)}
                placeholder="e.g. G-00123" className={fieldCls} {...errAttrs('guard_code')} />
              {fieldErrorText('guard_code')}
            </FormRow>

            {/* A guard who is RE-ISSUED a code keeps the old one as a searchable
                previous code — external sheets, Glide exports and vendor CSVs
                still carry it, and matching depends on it (invariant #16).
                Archiving is OPT-IN, not automatic: most edits here are typo
                fixes, and recording a typo as a real prior guard code is wrong
                data that nothing downstream can tell apart from a genuine one.
                Ticking this writes the marker EPISODE — previous_guard_codes is
                derived from episodes, so a direct write to the array would just
                be recomputed away. */}
            {guardCodeChanged && (
              <FormRow label="Previous code">
                <label className={cn(TAP_MD, 'flex items-start gap-2 text-sm text-foreground')}>
                  {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
                  <input type="checkbox" name="archive_previous_guard_code"
                    className="h-4 w-4 mt-0.5 rounded border-input accent-primary" />
                  <span>
                    Archive <span className="font-medium">{originalGuardCode}</span> as a previous guard code
                    <span className="block text-xs text-muted-foreground">
                      Tick this for a genuine re-issue — the old code stays searchable and keeps
                      matching imports. Leave it unticked when you are correcting a typo.
                    </span>
                  </span>
                </label>
              </FormRow>
            )}

            <FormRow label="First Name" required htmlFor="employee-first-name">
              <input id="employee-first-name" name="first_name" type="text" required={enforceRequired}
                defaultValue={dv.first_name ?? ''} className={fieldCls} {...errAttrs('first_name')} />
              {fieldErrorText('first_name')}
            </FormRow>

            <FormRow label="Middle Name" htmlFor="employee-middle-name">
              <input id="employee-middle-name" name="middle_name" type="text"
                defaultValue={dv.middle_name ?? ''} className={fieldCls} />
            </FormRow>

            <FormRow label="Last Name" required htmlFor="employee-last-name">
              <input id="employee-last-name" name="last_name" type="text" required={enforceRequired}
                defaultValue={dv.last_name ?? ''} className={fieldCls} {...errAttrs('last_name')} />
              {fieldErrorText('last_name')}
            </FormRow>

            <FormRow label="Suffix" htmlFor="employee-suffix">
              <input id="employee-suffix" name="suffix" type="text" placeholder="Jr., Sr., III"
                defaultValue={dv.suffix ?? ''} className={fieldCls} />
            </FormRow>

            <FormRow label="Gender" required htmlFor="employee-gender">
              <select id="employee-gender" name="gender" required={enforceRequired} defaultValue={(dv.gender as EmployeeGender | null) ?? ''} className={selectCls}>
                <option value="">---------</option>
                {GENDER_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                <PreservedOption value={dv.gender} among={GENDER_VALUES} />
              </select>
            </FormRow>

            <FormRow label="Birth date" required htmlFor="employee-birth-date">
              <input id="employee-birth-date" name="birth_date" type="date" required={enforceRequired}
                defaultValue={dv.birth_date ?? ''} className={fieldCls} />
            </FormRow>

            <FormRow label="Height" required htmlFor="employee-height-feet">
              <div className="flex items-center gap-3">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <input id="employee-height-feet" name="height_feet" type="number" min="0" max="8" required={enforceRequired}
                    aria-label="Height, feet" defaultValue={dv.height_feet ?? 0} className={fieldCls} />
                  <span className="text-sm text-muted-foreground" aria-hidden="true">ft</span>
                </div>
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <input id="employee-height-inches" name="height_inches" type="number" min="0" max="11" required={enforceRequired}
                    aria-label="Height, inches" defaultValue={dv.height_inches ?? 0} className={fieldCls} />
                  <span className="text-sm text-muted-foreground" aria-hidden="true">in</span>
                </div>
              </div>
            </FormRow>

            <FormRow label="Civil status" required htmlFor="employee-civil-status">
              <select id="employee-civil-status" name="civil_status" required={enforceRequired} defaultValue={(dv.civil_status as EmployeeCivilStatus | null) ?? ''} className={selectCls}>
                <option value="">---------</option>
                {CIVIL_STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                <PreservedOption value={dv.civil_status} among={CIVIL_STATUS_VALUES} />
              </select>
            </FormRow>

            <FormRow label="Religion" required htmlFor="employee-religion">
              <OptionListCombobox listKey="religion" id="employee-religion" name="religion" required={enforceRequired} ariaLabel="Religion"
                placeholder="---------" defaultValue={dv.religion ?? ''} options={religionOptions}
                boundRecord={employeeId ? { table: 'employees', id: employeeId } : undefined}
                canAdd={religionPerms.canAdd} canManage={religionPerms.canManage} degraded={religionDegraded}
                onBusyChange={setReligionBusy} />
            </FormRow>

            <FormRow label="Educational attainment" required htmlFor="employee-educational-attainment">
              <select id="employee-educational-attainment" name="educational_attainment" required={enforceRequired} defaultValue={dv.educational_attainment ?? ''} className={selectCls}>
                <option value="">---------</option>
                {EDUCATION_LEVELS.map((level) => (
                  <option key={level} value={level}>{level}</option>
                ))}
                <PreservedOption value={dv.educational_attainment} among={EDUCATION_LEVELS} />
              </select>
            </FormRow>

            <FormRow label="Contact number" required htmlFor="employee-contact-number">
              <input id="employee-contact-number" name="contact_number" type="tel" required={enforceRequired}
                defaultValue={dv.contact_number ?? ''} className={fieldCls} />
            </FormRow>

            <FormRow label="Language" htmlFor="employee-language">
              <input id="employee-language" name="language" type="text"
                defaultValue={(dv as { language?: string | null }).language ?? ''}
                placeholder="e.g. English, Tagalog, Cebuano"
                className={fieldCls} />
            </FormRow>

            <FormRow label="Skills" htmlFor="employee-skills">
              <textarea id="employee-skills" name="skills" rows={2}
                defaultValue={(dv as { skills?: string | null }).skills ?? ''}
                placeholder="e.g. CPR-certified, basic firearms, driver's license"
                className={cn(areaCls, 'resize-none')} />
            </FormRow>

            <FormRow label="Health notes" htmlFor="employee-health">
              <textarea id="employee-health" name="health" rows={2}
                defaultValue={(dv as { health?: string | null }).health ?? ''}
                placeholder="Allergies, conditions HR should know"
                className={cn(areaCls, 'resize-none')} />
            </FormRow>

            <FormRow label="Photo">
              <div>
                <EagerUploader
                  name="photo_url"
                  folder="employees"
                  userId={userId}
                  accept="image/*"
                  capture={undefined}
                  variant="button"
                  onStateChange={setPhotoState}
                />
                {currentPhotoLink && (
                  <p className="text-xs text-muted-foreground mt-1">
                    {/* tap-ok: inline prose link mid-sentence — 44px would break this line */}
                    Current: <a href={currentPhotoLink} target="_blank" rel="noreferrer" className="text-link hover:underline">View</a>
                  </p>
                )}
              </div>
            </FormRow>
          </fieldset>
          </div>

        <div className="flex justify-end mt-6">
          <Button type="button" className={cn(TAP_MD, 'px-5')} onClick={() => setActiveTab('address')}>
            Next
          </Button>
        </div>
      </div>

      {/* ---------- ADDRESS INFORMATION ---------- */}
      <div data-tab-section="address" id="panel-address" role="tabpanel" aria-labelledby="tab-address" className={activeTab !== 'address' ? 'hidden' : ''}>
        <SectionHeader title="Address Information" open={addressOpen} onToggle={() => setAddressOpen(!addressOpen)} />

        <div className={`mt-4 max-w-2xl ${addressOpen ? 'flex flex-col gap-4' : 'hidden'}`}>
          {/* `contents` so the wrapper disables every control without altering
              layout — the Prev/Next nav below stays OUTSIDE this fieldset. */}
          <fieldset disabled={!canEdit} className="contents">
            <FormRow label="House no. / Street" required htmlFor="employee-street">
              <input id="employee-street" name="street" type="text" required={enforceRequired}
                placeholder="e.g. Blk 4 Lot 12, Rizal St., Villa Subd."
                defaultValue={dv.street ?? ''} className={fieldCls} />
            </FormRow>

            <FormRow label="Barangay" htmlFor="employee-barangay">
              <input id="employee-barangay" name="barangay" type="text"
                defaultValue={dv.barangay ?? ''} className={fieldCls} />
            </FormRow>

            <FormRow label="City" required htmlFor="employee-city">
              <OptionListCombobox listKey="city" id="employee-city" name="city" required={enforceRequired} ariaLabel="City"
                placeholder="— Select city —" defaultValue={dv.city ?? ''} options={cityOptions}
                boundRecord={employeeId ? { table: 'employees', id: employeeId } : undefined}
                canAdd={cityPerms.canAdd} canManage={cityPerms.canManage} degraded={cityDegraded}
                onBusyChange={setCityBusy} />
            </FormRow>

            {/* Edit mode only (a create has no saved pin yet). */}
            {defaultValues?.id && (() => {
              const pin = homePinStatus(
                (defaultValues as { latitude?: unknown }).latitude,
                (defaultValues as { geocode_precision?: unknown }).geocode_precision,
              )
              return (
                <FormNote>
                  <p className={cn('flex items-start gap-1.5 text-xs', pin.cls)}>
                    <MapPin aria-hidden className="mt-px size-3.5 shrink-0" />
                    <span>{pin.text}</span>
                  </p>
                </FormNote>
              )
            })()}

            {/* Keep province/postal for data but hidden from main view */}
            <input type="hidden" name="province" defaultValue={dv.province ?? ''} />
            <input type="hidden" name="postal_code" defaultValue={dv.postal_code ?? ''} />

            <FormRow label="Current address" htmlFor="employee-address-is-current">
              <label className={cn(TAP_ICON_MD, 'flex items-center justify-start -mt-1 md:mt-0 md:h-9')}>
                {/* Sentinel: tells updateEmployee this checkbox was rendered, so
                    an unchecked box is a real "false" rather than an absent
                    field to preserve (mirrors linked_user_ids_present). */}
                <input type="hidden" name="address_is_current_present" value="1" />
                {/* tap-ok: native checkbox with no label text — the wrapping <label> above is a 44x44 box that forwards the tap */}
                <input id="employee-address-is-current" type="checkbox" name="address_is_current"
                  defaultChecked={(dv as Record<string, unknown>).address_is_current as boolean ?? false}
                  className="h-4 w-4 rounded border-input accent-primary" />
              </label>
            </FormRow>

            <FormRow label="Mode of transportation">
              <ModeOfTransportationInput
                name="mode_of_transportation"
                label={null}
                defaultValue={(dv as Record<string, unknown>).mode_of_transportation as string ?? ''}
              />
            </FormRow>

            <FormRow label="Travel time">
              <TravelDurationInput
                name="travel_time"
                label={null}
                defaultValue={(dv as Record<string, unknown>).travel_time as string ?? ''}
              />
            </FormRow>

            <FormRow label="Address confirmed" htmlFor="employee-address-is-confirmed">
              <label className={cn(TAP_ICON_MD, 'flex items-center justify-start -mt-1 md:mt-0 md:h-9')}>
                <input type="hidden" name="address_is_confirmed_present" value="1" />
                {/* tap-ok: native checkbox with no label text — the wrapping <label> above is a 44x44 box that forwards the tap */}
                <input id="employee-address-is-confirmed" type="checkbox" name="address_is_confirmed"
                  defaultChecked={(dv as Record<string, unknown>).address_is_confirmed as boolean ?? false}
                  className="h-4 w-4 rounded border-input accent-primary" />
              </label>
            </FormRow>
          </fieldset>
          </div>

        <div className="flex justify-between mt-6">
          <Button type="button" variant="outline" className={cn(TAP_MD, 'px-5')} onClick={() => setActiveTab('personal')}>
            Prev
          </Button>
          <Button type="button" className={cn(TAP_MD, 'px-5')} onClick={() => setActiveTab(afterAddress)}>
            Next
          </Button>
        </div>
      </div>

      {/* ---------- ASSIGNMENT DETAILS ---------- */}
      <div data-tab-section="assignment" id="panel-assignment" role="tabpanel" aria-labelledby="tab-assignment" className={activeTab !== 'assignment' ? 'hidden' : ''}>
        <SectionHeader title="Assignment Details" open={assignmentOpen} onToggle={() => setAssignmentOpen(!assignmentOpen)} />

        <div className={`mt-4 max-w-2xl ${assignmentOpen ? 'flex flex-col gap-4' : 'hidden'}`}>
          {pickerLoadAlerts}
          {/* `contents` so the wrapper disables every control without altering
              layout. The submit button below is disabled individually rather
              than folded into this fieldset — it sits beside the Prev button,
              which must stay clickable so a read-only admin can still browse
              the other tabs. */}
          <fieldset disabled={!canEdit} className="contents">
            <FormRow label="Employment Type" required htmlFor="employee-employment-type">
              <select id="employee-employment-type" name="employment_type" required={enforceRequired} defaultValue={(dv.employment_type as EmploymentType | null) ?? ''} className={selectCls}>
                <option value="">---------</option>
                {EMPLOYMENT_TYPE_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                <PreservedOption value={dv.employment_type} among={EMPLOYMENT_TYPE_VALUES} />
              </select>
            </FormRow>

            {isEditMode ? (
              /* No detachment_id control on edit: updateEmployee keeps the stored detachment when the key is absent (pickPresent)
                 and files no posting. Changing it here used to move the guard with no movement record, so a move goes
                 through a Guard Movement instead. */
              <FormRow label="Current detachment">
                <p className="text-sm text-foreground md:pt-[9px]" data-testid="current-detachment">
                  {currentDetachmentName ?? 'Not assigned'}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  To move this person, {/* tap-ok: an inline prose link mid-sentence */}
                  <Link
                    href={`/dashboard/admin/deployment/guard-movement?new=${employeeId}&type=assignment_order`}
                    className="font-medium text-link hover:underline"
                  >
                    file a Guard Movement
                  </Link>
                  .
                </p>
              </FormRow>
            ) : (
              <FormRow label="Assign to detachment" htmlFor="employee-detachment">
                <input type="hidden" name="detachment_id" value={detachmentId} />
                <SearchableSelect
                  id="employee-detachment"
                  value={detachmentId}
                  onChange={setDetachmentId}
                  options={detachments.map((d) => ({ value: d.id, label: d.name }))}
                  placeholder="— None —"
                  emptyText="No detachments match."
                />
                <p className="mt-1 text-xs text-muted-foreground">Files a New Guard movement for this detachment.</p>
              </FormRow>
            )}

            {/* Position drives employee_type (lib/employees.ts:POSITION_TO_TYPE):
                Security Guard / Reliever → guard, the chain of command
                (Detachment Commander / Assistant DC / Supervisor / Supervisor
                Reliever) → supervisor, the support roles (Safety Marshal /
                CCTV) → guard, Security Assistant → sa, and the office titles
                (Administrator / Department Manager / Super Admin) → office.
                On CREATE the position sets the bucket. On EDIT it never changes
                employee_type (updateEmployee refuses a move between guard /
                supervisor / SA and between office / field): the profile's
                "Change role" does that, keeping history, login access and
                detachment slots in step. */}
            <FormRow label="Position" required htmlFor="employee-position">
              <select
                id="employee-position"
                name="position"
                required={enforceRequired}
                // Create defaults to the common case (Security Guard). On edit,
                // a record with no stored position must NOT be silently
                // fabricated into 'Security Guard' on save — default to the
                // empty option below so an untouched save preserves null.
                defaultValue={(dv.position as string | null) ?? (isEditMode ? '' : 'Security Guard')}
                className={selectCls}
                {...errAttrs('position')}
              >
                {/* Edit-only empty choice for records with no stored position,
                    so the select can represent "unset" instead of posting a
                    fabricated value. Omitted on create (required + defaulted). */}
                {isEditMode && !dv.position && <option value="">— Select position —</option>}
                {/* Rendered from POSITION_OPTION_GROUPS so the dropdown and the
                    canonical list cannot drift — a position offered here but
                    missing from POSITION_TO_TYPE would silently reclassify the
                    person as a guard on save. */}
                {POSITION_OPTION_GROUPS.map((group) => (
                  <optgroup key={group.label} label={group.label}>
                    {group.options.map((opt) => (
                      <option key={opt} value={opt}>{opt}</option>
                    ))}
                  </optgroup>
                ))}
                {/* Preserve any non-canonical existing value so saving an
                    edit doesn't silently drop it (mirrors the city select
                    in DetachmentForm). */}
                <PreservedOption value={dv.position} among={POSITION_OPTIONS} />
              </select>
              {fieldErrorText('position')}
              {isEditMode && (
                <p className="mt-1 text-xs text-muted-foreground">
                  To move someone between Guard, Supervisor and Security Assistant, use{' '}
                  {/* tap-ok: an inline prose link mid-sentence */}
                  <Link
                    href={`/dashboard/admin/human-resources/employees/${employeeId}?changeRole=1`}
                    className="font-medium text-link hover:underline"
                  >
                    Change role on the profile
                  </Link>
                  . Here you can only pick another title in the same group.
                </p>
              )}
            </FormRow>

            {/* Status is initialized to 'new_guard' on create only. On the
                edit form (where dv.status is populated) we omit the hidden
                input so partial edits don't reset the row's real status —
                status changes go through movement reports / guard requests. */}
            {!dv.status && <input type="hidden" name="status" value="new_guard" />}
            {fromApplicationId && <input type="hidden" name="from_application" value={fromApplicationId} />}

            {isEditMode ? (
              <FormRow label="Sign-in accounts">
                <input type="hidden" name="links_version" value={linksVersion} />
                <LinkedAccountsManager
                  primaryUserId={primaryUserId}
                  aliasUserIds={aliasUserIds}
                  onChange={({ primaryUserId, aliasUserIds }) => {
                    setPrimaryUserId(primaryUserId)
                    setAliasUserIds(aliasUserIds)
                  }}
                  linkedMeta={linkedMeta}
                  availableProfiles={profiles}
                  now={now}
                  onAddEmail={(email) =>
                    setEmails((current) => {
                      const e = email.trim().toLowerCase()
                      if (!e) return current
                      if (current.some((x) => x.trim().toLowerCase() === e)) return current
                      const base = current.filter((x) => x.trim())
                      return [...base, email]
                    })
                  }
                  onRemoveEmail={(email) =>
                    setEmails((current) => {
                      const e = email.trim().toLowerCase()
                      const next = current.filter((x) => x.trim().toLowerCase() !== e)
                      return next.length > 0 ? next : ['']
                    })
                  }
                  onAddBlankEmail={() => {
                    setShowBlankEmail(true)
                    setEmails((current) => (current.some((x) => !x.trim()) ? current : [...current, '']))
                  }}
                  waiting={
                    <WaitingEmails
                      emails={emails}
                      linked={linkedLoginEmails(primaryUserId, aliasUserIds, linkedMeta, profiles)}
                      showBlank={showBlankEmail}
                      onChange={(i, value) => setEmails((current) => current.map((x, idx) => (idx === i ? value : x)))}
                      onRemove={(i) => {
                        const next = emails.filter((_, idx) => idx !== i)
                        if (next.length === 0 || next.every((x) => !x.trim())) setShowBlankEmail(false)
                        setEmails(next.length > 0 ? next : [''])
                      }}
                    />
                  }
                />
              </FormRow>
            ) : (
              <FormRow label="Sign-in accounts">
                <div className="space-y-3">
                  <div className="flex flex-col gap-2">
                    {emails.map((value, i) => (
                      <div key={i} className="flex items-center gap-2">
                        <input
                          type="email"
                          name="emails[]"
                          aria-label={i === 0 ? 'Email' : 'Additional email'}
                          value={value}
                          onChange={(e) => {
                            const next = [...emails]
                            next[i] = e.target.value
                            setEmails(next)
                          }}
                          placeholder={i === 0 ? 'e.g. juan@example.com' : 'Additional email'}
                          className={fieldCls}
                        />
                        {emails.length > 1 ? (
                          <button
                            type="button"
                            onClick={() => setEmails(emails.filter((_, idx) => idx !== i))}
                            className={cn(TAP_ICON_MD, 'flex items-center justify-center text-muted-foreground hover:text-danger-fg text-xl px-2')}
                            aria-label="Remove email"
                          >
                            ×
                          </button>
                        ) : (
                          <span className="w-6" />
                        )}
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={() => setEmails([...emails, ''])}
                      className={cn(TAP_MD, 'self-start text-sm text-link hover:underline font-medium')}
                    >
                      + Add email
                    </button>
                    <p className="text-xs text-muted-foreground">
                      Any of these can auto-link the employee to a Google sign-in. The first one is used as the primary on the profile.
                    </p>
                  </div>
                  <div>
                    <input type="hidden" name="user_id" value={linkedUserId} />
                    <div className="flex items-center gap-2">
                      <div className="flex-1">
                        <label className="mb-1 block text-xs font-medium text-muted-foreground">Link existing account</label>
                        <SearchableSelect
                          value={linkedUserId}
                          onChange={setLinkedUserId}
                          options={profiles.map((p) => ({
                            value: p.id,
                            label: p.email,
                            hint: p.full_name ?? undefined,
                          }))}
                          placeholder="— Not linked —"
                          emptyText="No matching unlinked accounts."
                        />
                      </div>
                      {linkedUserId && (
                        <button
                          type="button"
                          onClick={() => {
                            // Also drop the matching email so the auto-linker doesn't
                            // re-establish the same link on save.
                            const linkedEmail = profiles.find((p) => p.id === linkedUserId)?.email?.trim().toLowerCase()
                            if (linkedEmail) {
                              setEmails((current) => {
                                const next = current.filter((e) => e.trim().toLowerCase() !== linkedEmail)
                                return next.length > 0 ? next : ['']
                              })
                            }
                            setLinkedUserId('')
                          }}
                          className={cn(TAP_MD, 'self-end text-xs text-danger-fg hover:underline px-2 py-1.5 whitespace-nowrap')}
                        >
                          × Unlink
                        </button>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground mt-1">
                      Link this employee to a user account so they can submit reports. Only unlinked accounts are shown.
                      {linkedUserId && (
                        <>{' '}<span className="text-warning-fg">Unlinking also removes the matching email so the link doesn&apos;t auto-restore.</span></>
                      )}
                    </p>
                  </div>
                </div>
              </FormRow>
            )}
          </fieldset>
          </div>

        <div className="flex justify-between mt-6 pt-4 border-t">
          <Button type="button" variant="outline" className={cn(TAP_MD, 'px-5')} onClick={() => setActiveTab(beforeAssignment)}>
            Prev
          </Button>
          <Button type="submit" disabled={pending || photoState.pending || religionBusy || cityBusy || !canEdit} className={cn(TAP_MD, 'px-5')}>
            {photoState.pending ? 'Uploading photo…' : pending ? 'Saving…' : submitLabel}
          </Button>
        </div>

        {/* Surfaced only after the server-side dedup check has rejected a save.
            Lets the admin force creation when the dupe match is a different
            real person who happens to share a name. */}
        {canEdit && state.error?.includes('already exists') && (
          <label className={cn(TAP_MD, 'flex items-start gap-2 mt-3 text-xs text-warning-fg bg-warning-surface border border-warning-border rounded-md px-3 py-2')}>
            {/* tap-ok: native checkbox — the wrapping <label> above is the 44px-tall row and forwards the tap */}
            <input type="checkbox" name="force_create" className="mt-0.5" />
            <span>
              Create anyway — this is genuinely a different person from the existing record. (e.g. siblings sharing a surname.)
            </span>
          </label>
        )}
      </div>
    </form>

    {hasPrior && (
      <div id="panel-prior-employment" role="tabpanel" aria-labelledby="tab-prior-employment" className={activeTab !== PRIOR_TAB.id ? 'hidden' : ''}>
        {priorEmploymentPanel}
        <div className="flex justify-between mt-6">
          <Button type="button" variant="outline" className={cn(TAP_MD, 'px-5')} onClick={() => setActiveTab('address')}>
            Prev
          </Button>
          <Button type="button" className={cn(TAP_MD, 'px-5')} onClick={() => setActiveTab('assignment')}>
            Next
          </Button>
        </div>
      </div>
    )}
    </>
  )
}
