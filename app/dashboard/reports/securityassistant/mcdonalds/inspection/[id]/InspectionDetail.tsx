'use client'

import PhotoImage from '@/components/PhotoImage'
import { useCallback, useState, useRef, useEffect } from 'react'
import { useActionState } from 'react'
import Link from 'next/link'
import StaticMap from '@/app/dashboard/reports/securityassistant/soundoff/StaticMap'
import PhotoLightbox from '@/components/PhotoLightbox'
import { scoreBand } from '@/lib/soundoff/inspection-links'
import RatingInput from '@/components/reports/RatingInput'
import DetachmentPicker from '@/components/reports/DetachmentPicker'
import GuardPicker from '@/components/reports/GuardPicker'
import DeviationPicker from '@/components/reports/DeviationPicker'
import PhotoInput from '@/components/reports/PhotoInput'
import { createClient as createBrowserClient } from '@/lib/supabase/client'
import { updateSAInspectionSP } from '../actions'
import { Textarea } from '@/components/ui/textarea'
import type { SaInspectionSP, UniformHygieneDeviation } from '@/types/reports'
import VisitSpanFields from '@/components/reports/inspection/VisitSpanFields'
import VisitSpanSummary from '@/components/reports/inspection/VisitSpanSummary'
import InspectionDeleteButton from './InspectionDeleteButton'
import { InspectionShareLinkDialog } from '@/app/dashboard/reports/securityassistant/inspection/InspectionShareLinkDialog'
import { InspectionLiveLinkChip } from '@/app/dashboard/reports/securityassistant/inspection/InspectionLiveLinkChip'
import type { InspectionKind } from '@/lib/inspections/share-kinds'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useFilingReview } from '@/components/reports/ai-grammar/useFilingReview'
import { useFilingFormAction } from '@/components/reports/ai-grammar/useFilingFormAction'
import { formDataSegments, INSPECTION_FILING_FIELDS } from '@/lib/ai-grammar/filing-normalise'
import { INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'

type InspectionRecord = SaInspectionSP & {
  detachments: { name: string } | null
  security_assistants: { full_name: string } | null
}

interface Props {
  record: InspectionRecord
  photoUrl: string | null
  canEdit: boolean
  canDelete?: boolean
  inspectionRef?: string
  detachments: { id: string; name: string; area: string | null }[]
  kind: InspectionKind
  shareLinkLive?: boolean
  /** Admin-tier viewer (isAdminRole, computed on the server): may change a dated visit's span or add dates to a legacy row. */
  isAdmin?: boolean
  /** Server-provided PHT today (YYYY-MM-DD) for the edit form's date limits. */
  todayPht: string
}

const inputCls = `w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white ${TAP_ALWAYS}`

function fmtDate(iso: string) {
  return new Date(iso).toLocaleString('en-PH', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'Asia/Manila' })
}
function fmtTime(iso: string) {
  return new Date(iso).toLocaleString('en-PH', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Manila' })
}
function fmtDateTime(iso: string) {
  return `${fmtDate(iso)} ${fmtTime(iso)}`
}
function fmtMins(mins: number | null): string | null {
  if (mins == null) return null
  if (mins < 60) return `${mins} min`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return m === 0 ? `${h}h` : `${h}h ${m}m`
}

// Score colours derive from the shared `scoreBand` (1–5 scale) so the
// thresholds live in one place (lib/soundoff/inspection-links.ts).
const SCORE_TEXT: Record<ReturnType<typeof scoreBand>, string> = {
  none: 'text-gray-400',
  green: 'text-green-700',
  amber: 'text-amber-600',
  red: 'text-red-600',
}
const SCORE_BG: Record<ReturnType<typeof scoreBand>, string> = {
  none: 'bg-gray-50 border-gray-200',
  green: 'bg-green-50 border-green-200',
  amber: 'bg-amber-50 border-amber-200',
  red: 'bg-red-50 border-red-200',
}
function scoreColor(v: number | null): string {
  return SCORE_TEXT[scoreBand(v)]
}
function scoreBg(v: number | null): string {
  return SCORE_BG[scoreBand(v)]
}
function ratingBarColor(v: number, max: number): string {
  const ratio = v / max
  if (ratio >= 0.7) return 'bg-green-500'
  if (ratio >= 0.4) return 'bg-amber-400'
  return 'bg-red-400'
}

function SectionCard({ title, accent = 'blue', children }: { title: string; accent?: 'blue' | 'green'; children: React.ReactNode }) {
  const border = accent === 'blue' ? 'border-blue-500' : 'border-green-500'
  return (
    <div className="bg-white rounded-xl border border-gray-200 p-5">
      <h3 className={`text-sm font-semibold text-gray-700 border-l-4 ${border} pl-3 mb-4`}>{title}</h3>
      {children}
    </div>
  )
}

function Field({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-0.5">{label}</div>
      <div className="text-sm text-gray-900">{value ?? '—'}</div>
    </div>
  )
}

function RatingBar({ label, value, max = 10 }: { label: string; value: number | null; max?: number }) {
  if (value == null) return (
    <div>
      <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">{label}</div>
      <div className="text-sm text-gray-400">—</div>
    </div>
  )
  const pct = (value / max) * 100
  const color = max === 5 ? scoreColor(value) : scoreColor(value >= 7 ? 4 : value >= 4 ? 3 : 1)
  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <span className="text-xs font-medium text-gray-600">{label}</span>
        <span className={`text-sm font-bold ${color}`}>
          {value}<span className="text-xs font-normal text-gray-400">/{max}</span>
        </span>
      </div>
      <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
        <div className={`h-full rounded-full transition-all ${ratingBarColor(value, max)}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

function CheckItem({ label, checked }: { label: string; checked: boolean }) {
  return (
    <div className={`flex items-center gap-3 px-3 py-2.5 rounded-lg ${checked ? 'bg-green-50' : 'bg-red-50'}`}>
      {checked ? (
        <svg className="w-4 h-4 text-green-600 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
        </svg>
      ) : (
        <svg className="w-4 h-4 text-red-400 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      )}
      <span className={`text-sm font-medium ${checked ? 'text-green-800' : 'text-red-700'}`}>{label}</span>
    </div>
  )
}

function EditCheckRow({ name, label, checked, onChange }: { name: string; label: string; checked: boolean; onChange?: (v: boolean) => void }) {
  return (
    <label className={`flex items-center gap-3 px-4 py-3 rounded-xl cursor-pointer transition-colors border ${
      checked ? 'bg-green-50 border-green-200 text-green-800' : 'bg-gray-50 border-gray-200 text-gray-700'
    }`}>
      <input type="checkbox" name={name} checked={checked}
        onChange={(e) => onChange?.(e.target.checked)} className="sr-only" />
      <span className={`flex-shrink-0 w-5 h-5 rounded border-2 flex items-center justify-center transition-colors ${
        checked ? 'bg-green-500 border-green-500' : 'border-gray-300 bg-white'
      }`}>
        {checked && (
          <svg className="w-3 h-3 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
          </svg>
        )}
      </span>
      <span className="text-sm font-medium">{label}</span>
    </label>
  )
}

function EditPhotoInput({ currentPhotoUrl }: { currentPhotoUrl: string | null }) {
  const [preview, setPreview] = useState<string | null>(currentPhotoUrl)
  const inputRef = useRef<HTMLInputElement>(null)
  return (
    <div>
      <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-2">Photo</div>
      <PhotoInput
        ref={inputRef}
        name="photo"
        className="sr-only"
        onFilesSelected={(files) => {
          if (files[0]) setPreview(URL.createObjectURL(files[0]))
        }}
      />
      {/* tap-ok: already well over 44px — wraps the h-40 placeholder / max-h-64
          photo preview, the whole box is the tap target */}
      <button type="button" onClick={() => inputRef.current?.click()} className="w-full text-left">
        {preview ? (
          <div className="relative">
            <img src={preview} alt="Inspection photo" className="w-full max-h-64 object-cover rounded-xl border border-gray-200" />
            <div className="absolute bottom-2 right-2 bg-black/50 text-white text-xs px-2 py-1 rounded-lg">Tap to replace</div>
          </div>
        ) : (
          <div className="w-full h-40 border-2 border-dashed border-gray-300 rounded-xl bg-gray-50 flex flex-col items-center justify-center gap-2 hover:bg-gray-100 transition-colors">
            <svg className="w-8 h-8 text-gray-300" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
                d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15 13a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
            <span className="text-xs text-gray-400">Tap to add photo</span>
          </div>
        )}
      </button>
    </div>
  )
}

function DeviationsView({ deviations }: { deviations: UniformHygieneDeviation[] }) {
  if (!deviations || deviations.length === 0) {
    return (
      <span className="inline-block text-xs px-2 py-0.5 rounded-full bg-green-50 border border-green-200 text-green-700 font-medium">
        No Deviations
      </span>
    )
  }
  return (
    <div className="space-y-1.5">
      {deviations.map((d) => (
        <div key={d.type} className="text-xs">
          <span className="inline-block px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 font-medium mr-2">
            {d.type === 'haircut' ? 'Haircut / Facial Hair' : 'Uniform'}
          </span>
          <span className="text-gray-700">{d.note || <span className="text-gray-400">no note</span>}</span>
        </div>
      ))}
    </div>
  )
}

export default function InspectionDetail({ record: r, photoUrl, canEdit, canDelete, inspectionRef, detachments, kind, shareLinkLive = false, isAdmin = false, todayPht }: Props) {
  const [isEditing, setIsEditing] = useState(false)
  const [shareOpen, setShareOpen] = useState(false)
  const [timeSpent, setTimeSpent] = useState(String(r.time_spent_mins ?? ''))   // controlled so the visit span can cross-check it
  const boundAction = updateSAInspectionSP.bind(null, r.id)
  const [state, formAction, isPending] = useActionState(boundAction, {})
  // The grammar step runs between "Save Changes" and the action (only while editing). The FormData — photo File
  // included — is built from the form synchronously, so the photo reaches updateSAInspectionSP exactly as before.
  const filing = useFilingReview({ kind: 'inspection', surface: 'inspection-mcdo-edit', enabled: isEditing })
  const { reset: resetFiling } = filing           // a bare method reference: the effect below must not depend on the whole hook object
  const { onSubmit: fileEdit, busy } = useFilingFormAction({
    filing, formAction, pending: isPending,
    buildInput: (fd) => ({
      context: { inspectionId: r.id },
      // owner decision 4: only text that differs from what was loaded is checked
      segments: formDataSegments(fd, INSPECTION_FILING_FIELDS, { rm_mic_concerns: r.rm_mic_concerns, sa_recommendation: r.sa_recommendation }),
    }),
  })

  // The guard picker submits hidden inputs, which the browser never checks. Id OR name: a linked record with no saved name still saves.
  const [guardError, setGuardError] = useState<string | null>(null)
  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    const els = e.currentTarget.elements
    const value = (name: string) => (els.namedItem(name) as HTMLInputElement | null)?.value
    if (!value('guard_id') && !value('guard_name')) {
      e.preventDefault()
      setGuardError('Pick the guard on duty, or type the name.')
      return
    }
    setGuardError(null)
    void fileEdit(e)
  }

  // Edit-mode state — gates.
  const [travelPathSigned, setTravelPathSigned] = useState(r.travel_path_signed)
  const [healthDeclarationRequired, setHealthDeclarationRequired] = useState(r.health_declaration_required)
  const [healthDeclarationDone, setHealthDeclarationDone] = useState(r.health_declaration_done)
  const [openingClosingRequired, setOpeningClosingRequired] = useState(r.opening_closing_required)
  const [openingClosingDone, setOpeningClosingDone] = useState(r.opening_closing_checklist_done)
  const [driveThruPresent, setDriveThruPresent] = useState(r.drive_thru_present)
  const [driveThruChecked, setDriveThruChecked] = useState(r.drive_thru_checked)
  const [rmMicOnDuty, setRmMicOnDuty] = useState(r.rm_mic_on_duty)
  // Logbook checks
  const [lfo, setLfo] = useState(r.lfo_compliant)
  const [tickler, setTickler] = useState(r.tickler_policy_compliant)
  const [bagInspection, setBagInspection] = useState(r.bag_inspection_compliant)
  const [midnightSales, setMidnightSales] = useState(r.midnight_sales_violation)
  const [parkingOverstaying, setParkingOverstaying] = useState(r.parking_overstaying)
  const [breakReceipts, setBreakReceipts] = useState(r.break_receipts_compliant)
  // Audit checks
  const [generatorSet, setGeneratorSet] = useState(r.generator_set_ok)
  const [alarmBackdoor, setAlarmBackdoor] = useState(r.alarm_backdoor_ok)
  const [parkingMonitored, setParkingMonitored] = useState(r.parking_monitored)

  // On save success, exit edit mode. Must be an effect, not a render-phase
  // `if (state.success) { setIsEditing(false); router.refresh() }`: refreshing
  // during render starts a second RSC fetch inside the action's own transition,
  // so `isPending` never settles — the button sticks on "Saving…" and the form
  // stays open long after the action returned. The action already calls
  // revalidatePath, so its response carries the fresh data (the saved, AI-applied text becomes `r`, i.e. both the
  // next edit's initial text and its baseline). A success also ends this filing: the next one gets a new token.
  useEffect(() => {
    if (state.success) { setIsEditing(false); resetFiling() }
  }, [state, resetFiling])

  const saName = r.security_assistants?.full_name ?? '—'
  const storeName = r.detachments?.name ?? '—'
  const hasLocation = r.latitude != null && r.longitude != null
  const deviations = (r.uniform_hygiene_deviations ?? []) as UniformHygieneDeviation[]

  // Nothing on the edit form depends on the picked store; a noop hook for parity with the new form's signature.
  const handleDetachmentChange = useCallback((_id: string) => {
    void _id
  }, [])

  const ALL_CHECKS: { label: string; checked: boolean }[] = [
    { label: 'Travel path signed',          checked: r.travel_path_signed },
    { label: 'Health declaration done',     checked: r.health_declaration_done },
    { label: 'Opening / closing checklist', checked: r.opening_closing_checklist_done },
    { label: 'LFO compliant',               checked: r.lfo_compliant },
    { label: 'Tickler policy compliant',    checked: r.tickler_policy_compliant },
    { label: 'Bag inspection compliant',    checked: r.bag_inspection_compliant },
    { label: 'Midnight sales violation',    checked: r.midnight_sales_violation },
    { label: 'Parking / overstaying',       checked: r.parking_overstaying },
    { label: 'Break receipts compliant',    checked: r.break_receipts_compliant },
    { label: 'Generator Set',               checked: r.generator_set_ok },
    { label: 'Alarm / Backdoor',            checked: r.alarm_backdoor_ok },
    { label: 'Parking Monitored',           checked: r.parking_monitored },
    { label: 'RM / MIC on duty',            checked: r.rm_mic_on_duty },
  ]
  // Drive-Thru only counts when the store has one.
  if (r.drive_thru_present) {
    ALL_CHECKS.push({ label: 'Drive-Thru checked', checked: r.drive_thru_checked })
  }
  const compliantCount = ALL_CHECKS.filter(c => c.checked).length
  const nonCompliant = ALL_CHECKS.filter(c => !c.checked)

  // Travel + time-spent are stored as integer minutes (durations).
  const travelTimeDisplay = r.travel_time_mins != null ? fmtMins(r.travel_time_mins) : null
  const timeSpentDisplay  = r.time_spent_mins  != null ? fmtMins(r.time_spent_mins)  : null

  // ─── VIEW MODE ─────────────────────────────────────────────────────────────
  if (!isEditing) {
    return (
      <div className="p-6 max-w-3xl space-y-5">
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-gray-400">
          {/* tap-ok: breadcrumb link inline with the `›` separator and current-page
              text — growing just this item to 44px would blow out the breadcrumb
              row's alignment with its non-link siblings */}
          <Link href={INSPECTION_LIST_PATH.mcdo} className="hover:text-gray-600 transition-colors">
            SA Inspection — Single Post
          </Link>
          <span>›</span>
          <span className="text-gray-600">{saName}</span>
        </div>

        <div className={`rounded-2xl border p-5 flex flex-wrap items-center gap-x-5 gap-y-3 ${scoreBg(r.overall_score)}`}>
          <div className={`w-20 h-20 rounded-full border-4 flex items-center justify-center flex-shrink-0 ${scoreBg(r.overall_score)} ${
            r.overall_score != null
              ? r.overall_score >= 4 ? 'border-green-400' : r.overall_score >= 3 ? 'border-amber-400' : 'border-red-400'
              : 'border-gray-300'
          }`}>
            <span className={`text-2xl font-bold leading-none ${scoreColor(r.overall_score)}`}>
              {r.overall_score != null ? r.overall_score.toFixed(1) : '—'}
            </span>
          </div>
          <div className="flex-1 min-w-[10rem] break-words">
            <div className="flex items-center gap-2 flex-wrap mb-1">
              <h1 className="text-xl font-bold text-gray-900">SA Inspection</h1>
              {r.inspection_ref && (
                <span className="text-xs font-mono bg-white/70 border border-gray-300 text-gray-600 px-2 py-0.5 rounded-full">
                  {r.inspection_ref}
                </span>
              )}
            </div>
            <p className="text-sm text-gray-600">{saName} · {storeName}</p>
            <p className="text-xs text-gray-500 mt-0.5">{fmtDateTime(r.submitted_at)}</p>
          </div>
          {shareLinkLive && <InspectionLiveLinkChip />}
          {canEdit && (
            <button
              type="button"
              onClick={() => setShareOpen(true)}
              className={`flex-shrink-0 px-3 py-1.5 text-xs font-medium text-gray-600 border border-gray-300 bg-white/70 rounded-lg hover:bg-white transition-colors inline-flex items-center ${TAP_ALWAYS}`}
            >
              🌐 Share with client…
            </button>
          )}
          {canEdit && (
            <button onClick={() => { setTimeSpent(String(r.time_spent_mins ?? '')); setIsEditing(true) }}
              className={`flex-shrink-0 flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-gray-700 border border-gray-300 bg-white/70 rounded-lg hover:bg-white transition-colors ${TAP_ALWAYS}`}>
              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
              </svg>
              Edit
            </button>
          )}
          {canDelete && !isEditing && (
            <InspectionDeleteButton id={r.id} label={inspectionRef} />
          )}
        </div>

        <div className="bg-white rounded-xl border border-gray-200 p-5">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold text-gray-700">Compliance Summary</h3>
            <span className={`text-sm font-bold ${
              compliantCount >= ALL_CHECKS.length - 1 ? 'text-green-700'
              : compliantCount >= ALL_CHECKS.length - 4 ? 'text-amber-600'
              : 'text-red-600'
            }`}>
              {compliantCount} / {ALL_CHECKS.length} items
            </span>
          </div>
          <div className="h-2.5 bg-gray-100 rounded-full overflow-hidden mb-3">
            <div
              className={`h-full rounded-full transition-all ${
                compliantCount >= ALL_CHECKS.length - 1 ? 'bg-green-500'
                : compliantCount >= ALL_CHECKS.length - 4 ? 'bg-amber-400'
                : 'bg-red-400'
              }`}
              style={{ width: `${(compliantCount / ALL_CHECKS.length) * 100}%` }}
            />
          </div>
          {nonCompliant.length > 0 && (
            <div>
              <p className="text-xs font-medium text-red-600 mb-1.5">Non-compliant items:</p>
              <div className="flex flex-wrap gap-1.5">
                {nonCompliant.map(c => (
                  <span key={c.label} className="text-xs bg-red-50 border border-red-200 text-red-700 px-2 py-0.5 rounded-full">
                    {c.label}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        {photoUrl ? (
          <PhotoLightbox src={photoUrl} alt="Inspection photo">
            <div className="relative w-full h-80 rounded-2xl overflow-hidden border border-gray-200 shadow-sm">
              <PhotoImage src={photoUrl} alt="Inspection photo" fill className="object-cover" sizes="(max-width: 640px) 100vw, 672px" loading="lazy" />
            </div>
          </PhotoLightbox>
        ) : (
          <div className="w-full h-40 rounded-2xl border-2 border-dashed border-gray-200 bg-gray-50 flex flex-col items-center justify-center gap-2">
            <svg className="w-8 h-8 text-gray-300" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5}
                d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M15 13a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
            <span className="text-xs text-gray-400">No photo</span>
          </div>
        )}

        <div className={`grid gap-4 ${hasLocation ? 'grid-cols-1 md:grid-cols-2' : 'grid-cols-1'}`}>
          <SectionCard title="Inspection Info" accent="blue">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-4">
              <div>
                <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-0.5">Security Assistant</div>
                {/* tap-ok: single-line inline data-field link in a label/value info
                    grid — its plain-text sibling fields don't grow, so a 44px
                    target here alone would break the grid row's alignment */}
                <Link href={`/dashboard/admin/human-resources/employees/${r.sa_id}`}
                  className="text-sm font-medium text-blue-700 hover:underline">{saName}</Link>
              </div>
              <Field label="Store" value={storeName} />
              <Field label="Submitted" value={fmtDateTime(r.submitted_at)} />
              <Field label="Guard Name" value={r.guard_name} />
              <Field label="Place of Origin" value={r.place_of_origin} />
              <Field label="Estimated Travel Time" value={travelTimeDisplay} />
              <Field label="Estimated Time at Store" value={timeSpentDisplay} />
              {r.visit_date && r.end_date ? (
                <div className="sm:col-span-2"><Field label="Visit" value={<VisitSpanSummary row={r} timeSpentMins={r.time_spent_mins} />} /></div>
              ) : (
                <>
                  <Field label="Start Time" value={r.start_time} />
                  <Field label="End Time" value={r.end_time} />
                  <Field label="Visit Date" value={<span className="text-gray-500">Date not recorded</span>} />
                </>
              )}
              <Field label="Time Since Last Activity" value={fmtMins(r.time_since_last_activity_mins)} />
              {hasLocation && (
                <div className="sm:col-span-2">
                  <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-0.5">GPS</div>
                  <div className="text-sm text-gray-900 font-mono">{r.latitude!.toFixed(7)}, {r.longitude!.toFixed(7)}</div>
                </div>
              )}
            </div>
          </SectionCard>
          {hasLocation && (
            <div className="rounded-xl overflow-hidden border border-gray-200">
              <StaticMap lat={r.latitude!} lng={r.longitude!} />
            </div>
          )}
        </div>

        <SectionCard title="Guard Evaluation" accent="blue">
          <div className="space-y-4">
            <RatingBar label="Bearing / Posture" value={r.bearing_rating} max={5} />
            <RatingBar label="Uniform Appearance" value={r.uniform_appearance_rating} max={5} />
            <RatingBar label="Alertness" value={r.alertness_rating} max={5} />
            <RatingBar label="Politeness / Helpfulness" value={r.politeness_rating} max={5} />
            <RatingBar label="Cellphone Policy Compliance" value={r.cellphone_compliance_rating} max={5} />
          </div>
          <div className="mt-4 pt-4 border-t border-gray-100">
            <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-2">Uniform / Hygiene Deviations</div>
            <DeviationsView deviations={deviations} />
          </div>
        </SectionCard>

        <SectionCard title="Security Rating" accent="blue">
          <div className="space-y-4">
            <RatingBar label="UIR Rating" value={r.uir_rating} max={5} />
            <RatingBar label="Critical Incident Rating" value={r.critical_incident_rating} max={5} />
            <RatingBar label="Attendance Rating" value={r.attendance_rating} max={5} />
          </div>
          <div className="space-y-2 mt-4 pt-4 border-t border-gray-100">
            <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Security Procedures</p>
            <CheckItem label="Travel path signed by manager" checked={r.travel_path_signed} />
            {r.travel_path_signed && r.travel_paths_completed_count != null && (
              <div className="ml-6">
                <Field label="Travel paths completed" value={r.travel_paths_completed_count} />
              </div>
            )}
            <CheckItem label="Health declaration required" checked={r.health_declaration_required} />
            {r.health_declaration_required && (
              <div className="ml-6">
                <CheckItem label="Health declaration completed" checked={r.health_declaration_done} />
              </div>
            )}
            <CheckItem label="Store has opening / closing" checked={r.opening_closing_required} />
            {r.opening_closing_required && (
              <div className="ml-6">
                <CheckItem label="Opening / closing checklist done" checked={r.opening_closing_checklist_done} />
              </div>
            )}
          </div>
        </SectionCard>

        <SectionCard title="Logbook Checking" accent="green">
          <div className="space-y-4">
            <RatingBar label="Logbook Rating" value={r.logbook_rating} max={5} />
          </div>
          <div className="space-y-2 mt-4 pt-4 border-t border-gray-100">
            <CheckItem label="LFO compliant" checked={r.lfo_compliant} />
            <CheckItem label="Tickler policy compliant" checked={r.tickler_policy_compliant} />
            <CheckItem label="Bag inspection compliant" checked={r.bag_inspection_compliant} />
            <CheckItem label="Midnight sales violation observed" checked={r.midnight_sales_violation} />
            <CheckItem label="Parking / overstaying violation observed" checked={r.parking_overstaying} />
            <CheckItem label="Break receipts compliant" checked={r.break_receipts_compliant} />
          </div>
        </SectionCard>

        <SectionCard title="SA Audit" accent="green">
          <div className="space-y-2 mb-4">
            <CheckItem label="Generator Set" checked={r.generator_set_ok} />
            <CheckItem label="Alarm / Backdoor" checked={r.alarm_backdoor_ok} />
            <CheckItem label="Parking Monitored" checked={r.parking_monitored} />
            <CheckItem label="RM / MIC on duty" checked={r.rm_mic_on_duty} />
            {r.rm_mic_on_duty && (
              <div className="ml-6 grid grid-cols-1 sm:grid-cols-2 gap-2">
                <Field label="RM/MIC Name" value={r.rm_mic_name} />
                <Field label="RM/MIC Contact" value={r.rm_mic_contact} />
              </div>
            )}
            <CheckItem label="Store has Drive-Thru" checked={r.drive_thru_present} />
            {r.drive_thru_present && (
              <div className="ml-6">
                <CheckItem label="Drive-Thru checked" checked={r.drive_thru_checked} />
              </div>
            )}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-3 border-t border-gray-100">
            <Field label="CCTV Defective" value={r.cctv_defective_count} />
            <Field label="DVR Defective" value={r.dvr_defective_count} />
            <Field label="Parking Slots" value={r.parking_slots_count} />
            {r.rm_mic_concerns && (
              <div className="sm:col-span-2">
                <Field label="RM/MIC Concerns" value={r.rm_mic_concerns} />
              </div>
            )}
          </div>
        </SectionCard>

        {r.sa_recommendation && (
          <SectionCard title="SA Recommendation" accent="blue">
            <p className="text-sm text-gray-900 whitespace-pre-wrap">{r.sa_recommendation}</p>
          </SectionCard>
        )}

        <InspectionShareLinkDialog
          kind={kind}
          inspectionId={r.id}
          open={shareOpen}
          onOpenChange={setShareOpen}
        />
      </div>
    )
  }

  // ─── EDIT MODE ─────────────────────────────────────────────────────────────
  return (
    <div className="p-6 max-w-3xl">
      <div className="flex items-center gap-2 bg-blue-50 border border-blue-200 rounded-xl px-4 py-3 mb-6">
        <svg className="w-4 h-4 text-blue-600 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
        </svg>
        <span className="text-sm font-medium text-blue-800">Editing inspection</span>
        <span className="text-xs text-blue-600 ml-auto">{saName} · {storeName}</span>
      </div>

      <form onSubmit={onSubmit} className={cn('space-y-6', filing.active && 'hidden')}>
        {/* Locked from the moment Save captures the FormData until the save finishes (kinds read, check, review, action): anything
            typed in that window would be dropped when the edit closes. Cancel and the submit button sit outside it. */}
        <fieldset disabled={busy} className="min-w-0 border-0 p-0 m-0 space-y-6">
        <div className="bg-white rounded-xl border border-blue-200 p-5">
          <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-blue-500 pl-3 mb-4">Store / Branch</h3>
          <DetachmentPicker
            name="detachment_id"
            label="Store / Branch"
            detachments={detachments}
            clientScoped
            defaultId={r.store_id}
            onChange={handleDetachmentChange}
            required
          />
        </div>

        <div className="bg-white rounded-xl border border-blue-200 p-5">
          <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-blue-500 pl-3 mb-4">Photo</h3>
          <EditPhotoInput currentPhotoUrl={photoUrl} />
        </div>

        <div className="bg-white rounded-xl border border-blue-200 p-5">
          <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-blue-500 pl-3 mb-4">Guard Info</h3>
          <GuardPicker
            guardIdName="guard_id"
            guardNameName="guard_name"
            defaultGuardId={r.guard_id}
            defaultGuardName={r.guard_name}
            required
          />
        </div>

        <div className="bg-white rounded-xl border border-blue-200 p-5">
          <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-blue-500 pl-3 mb-4">Inspector Info</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1.5">Place of Origin</label>
              <input type="text" name="place_of_origin" defaultValue={r.place_of_origin ?? ''} className={inputCls} />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1.5">Estimated Travel Time (mins)</label>
              <input type="number" name="travel_time_mins" defaultValue={r.travel_time_mins ?? ''} min="0" className={inputCls} />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1.5">Estimated Time at Store (mins)</label>
              <input type="number" name="time_spent_mins" value={timeSpent} onChange={(e) => setTimeSpent(e.target.value)} min="0" className={inputCls} />
            </div>
            <VisitSpanFields
              mode="edit" todayPht={todayPht} isAdmin={isAdmin} initial={r}
              timeSpentMins={timeSpent === '' ? null : Number(timeSpent)}
              inputCls={inputCls} labelCls="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1.5"
            />
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1.5">Time Since Last Activity (mins)</label>
              <input type="number" name="time_since_last_activity_mins" defaultValue={r.time_since_last_activity_mins ?? ''} min="0" className={inputCls} />
            </div>
          </div>
        </div>

        <div className="bg-white rounded-xl border border-blue-200 p-5 space-y-5">
          <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-blue-500 pl-3">Guard Evaluation</h3>
          <RatingInput name="bearing_rating" maxRating={5} label="Bearing / Posture (1–5)" defaultValue={r.bearing_rating} />
          <RatingInput name="uniform_appearance_rating" maxRating={5} label="Uniform Appearance (1–5)" defaultValue={r.uniform_appearance_rating} />
          <DeviationPicker name="uniform_hygiene_deviations" defaultValue={deviations} required />
          <RatingInput name="alertness_rating" maxRating={5} label="Alertness (1–5)" defaultValue={r.alertness_rating} />
          <RatingInput name="politeness_rating" maxRating={5} label="Politeness / Helpfulness (1–5)" defaultValue={r.politeness_rating} />
          <RatingInput name="cellphone_compliance_rating" maxRating={5} label="Cellphone Policy (1–5)" defaultValue={r.cellphone_compliance_rating} />
        </div>

        <div className="bg-white rounded-xl border border-blue-200 p-5 space-y-5">
          <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-blue-500 pl-3">Security Rating</h3>
          <RatingInput name="uir_rating" maxRating={5} label="UIR Rating (1–5)" defaultValue={r.uir_rating} />
          <RatingInput name="critical_incident_rating" maxRating={5} label="Critical Incident Rating (1–5)" defaultValue={r.critical_incident_rating} />
          <RatingInput name="attendance_rating" maxRating={5} label="Attendance Rating (1–5)" defaultValue={r.attendance_rating} />

          <div className="space-y-2 pt-3 border-t border-gray-100">
            <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Security Procedures</p>
            <EditCheckRow name="travel_path_signed" label="Travel path signed by manager"
              checked={travelPathSigned} onChange={setTravelPathSigned} />
            {travelPathSigned && (
              <div className="pl-4">
                <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1.5"># travel paths completed</label>
                <input type="number" name="travel_paths_completed_count" defaultValue={r.travel_paths_completed_count ?? ''} min="0" required className={inputCls} />
              </div>
            )}
            <EditCheckRow name="health_declaration_required" label="Health declaration form required at this store"
              checked={healthDeclarationRequired} onChange={setHealthDeclarationRequired} />
            {healthDeclarationRequired && (
              <div className="pl-4">
                <EditCheckRow name="health_declaration_done" label="Health declaration completed *"
                  checked={healthDeclarationDone} onChange={setHealthDeclarationDone} />
              </div>
            )}
            <EditCheckRow name="opening_closing_required" label="Store has opening / closing"
              checked={openingClosingRequired} onChange={setOpeningClosingRequired} />
            {openingClosingRequired && (
              <div className="pl-4">
                <EditCheckRow name="opening_closing_checklist_done" label="Opening / closing checklist done *"
                  checked={openingClosingDone} onChange={setOpeningClosingDone} />
              </div>
            )}
          </div>
        </div>

        <div className="bg-white rounded-xl border border-blue-200 p-5 space-y-4">
          <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-green-500 pl-3">Logbook Checking</h3>
          <RatingInput name="logbook_rating" maxRating={5} label="Logbook Rating (1–5)" defaultValue={r.logbook_rating} />
          <div className="space-y-2">
            <EditCheckRow name="lfo_compliant" label="LFO compliant" checked={lfo} onChange={setLfo} />
            <EditCheckRow name="tickler_policy_compliant" label="Tickler policy compliant" checked={tickler} onChange={setTickler} />
            <EditCheckRow name="bag_inspection_compliant" label="Bag inspection compliant" checked={bagInspection} onChange={setBagInspection} />
            <EditCheckRow name="midnight_sales_violation" label="Midnight sales violation observed" checked={midnightSales} onChange={setMidnightSales} />
            <EditCheckRow name="parking_overstaying" label="Parking / overstaying violation observed" checked={parkingOverstaying} onChange={setParkingOverstaying} />
            <EditCheckRow name="break_receipts_compliant" label="Break time / meal receipts compliant" checked={breakReceipts} onChange={setBreakReceipts} />
          </div>
        </div>

        <div className="bg-white rounded-xl border border-blue-200 p-5">
          <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-green-500 pl-3 mb-4">SA Audit</h3>
          <div className="space-y-2 mb-4">
            <EditCheckRow name="generator_set_ok" label="Generator Set" checked={generatorSet} onChange={setGeneratorSet} />
            <EditCheckRow name="alarm_backdoor_ok" label="Alarm / Backdoor" checked={alarmBackdoor} onChange={setAlarmBackdoor} />
            <EditCheckRow name="parking_monitored" label="Parking Monitored" checked={parkingMonitored} onChange={setParkingMonitored} />
            <EditCheckRow name="rm_mic_on_duty" label="RM / MIC on duty" checked={rmMicOnDuty} onChange={setRmMicOnDuty} />
            {rmMicOnDuty && (
              <div className="pl-4 grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1.5">RM/MIC Name</label>
                  <input type="text" name="rm_mic_name" defaultValue={r.rm_mic_name ?? ''} required className={inputCls} />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1.5">RM/MIC Contact #</label>
                  <input type="text" name="rm_mic_contact" defaultValue={r.rm_mic_contact ?? ''} required className={inputCls} />
                </div>
              </div>
            )}
            <EditCheckRow name="drive_thru_present" label="Store has Drive-Thru" checked={driveThruPresent} onChange={setDriveThruPresent} />
            {driveThruPresent && (
              <div className="pl-4">
                <EditCheckRow name="drive_thru_checked" label="Drive-Thru checked / monitored *"
                  checked={driveThruChecked} onChange={setDriveThruChecked} />
              </div>
            )}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-4 pt-3 border-t border-gray-100">
            <div>
              <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1.5">CCTV Defective</label>
              <input type="number" name="cctv_defective_count" defaultValue={r.cctv_defective_count ?? ''} min="0" className={inputCls} />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1.5">DVR Defective</label>
              <input type="number" name="dvr_defective_count" defaultValue={r.dvr_defective_count ?? ''} min="0" className={inputCls} />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1.5">Parking Slots</label>
              <input type="number" name="parking_slots_count" defaultValue={r.parking_slots_count ?? ''} min="0" className={inputCls} />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1.5">RM/MIC Concerns</label>
              <Textarea name="rm_mic_concerns" defaultValue={r.rm_mic_concerns ?? ''} className={inputCls} />
            </div>
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1.5">SA Recommendation</label>
              <Textarea name="sa_recommendation" defaultValue={r.sa_recommendation ?? ''} className={inputCls} />
            </div>
          </div>
        </div>

        </fieldset>

        {(guardError ?? state?.error) && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-4 py-2">{guardError ?? state.error}</p>}

        <div className="flex gap-3 pt-2 border-t border-gray-100">
          <button type="submit" disabled={busy}
            className={`px-5 py-2.5 bg-blue-600 text-white text-sm font-medium rounded-xl hover:bg-blue-700 disabled:opacity-50 transition-colors inline-flex items-center ${TAP_ALWAYS}`}>
            {busy ? 'Saving…' : 'Save Changes'}
          </button>
          <button type="button" onClick={() => { setGuardError(null); filing.cancel(); setIsEditing(false) }}
            className={`px-5 py-2.5 text-sm text-gray-600 hover:text-gray-900 rounded-xl hover:bg-gray-100 transition-colors inline-flex items-center ${TAP_ALWAYS}`}>
            Cancel
          </button>
        </div>
      </form>
      {filing.step}
    </div>
  )
}
