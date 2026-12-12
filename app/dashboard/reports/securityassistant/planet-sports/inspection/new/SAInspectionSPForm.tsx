'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { submitWithOfflineFallback } from '@/lib/offline/submit-with-offline-fallback'
import { offlineSaveErrorMessage } from '@/lib/offline/offline-save-error'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { snapshotKeyOf, stableSubmissionId, type SubmissionMemo } from '@/lib/offline/stable-submission-id'
import type { UploadItem } from '@/lib/storage/use-eager-uploads'
import type { QueueItem } from '@/lib/offline/queue'
import VisitSpanFields from '@/components/reports/inspection/VisitSpanFields'
import type { VisitLockData } from '@/lib/sa-payroll/visit-lock'
import { readVisitFormValues, validateVisitFormValues } from '@/lib/sa-inspections/visit-form'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'
import { draftKey } from '@/lib/forms/draft-storage'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import LocationCapture from '@/components/reports/LocationCapture'
import RatingInput from '@/components/reports/RatingInput'
import DetachmentPicker from '@/components/reports/DetachmentPicker'
import GuardPicker, { type GuardOption } from '@/components/reports/GuardPicker'
import DeviationPicker from '@/components/reports/DeviationPicker'
import MiniIncidentTable from '@/components/reports/MiniIncidentTable'
import EagerUploader from '@/components/reports/EagerUploader'
import { Textarea } from '@/components/ui/textarea'
import { useIsSuperAdmin } from '@/lib/use-is-super-admin'
import { useOnlineStatus, isOnline } from '@/lib/offline/use-online-status'
import { useSubmitTelemetry } from '@/lib/monitoring/use-submit-telemetry'
import { createClient as createBrowserClient } from '@/lib/supabase/client'
import {
  submitSAInspectionSP,
  getGuardSoundoffNoncompliance,
  getGuardIncorrectSoundoffs,
  type GuardMissedSoundoffRow,
  type GuardIncorrectSoundoffRow,
} from '../actions'
import { AccountNotLinkedNotice } from '@/components/reports/AccountNotLinkedNotice'
import { isAccountNotLinkedError } from '@/lib/reports/account-not-linked'
import { PS_SP_LABEL_OVERRIDES as PS } from '@/lib/inspections/sp-check-labels'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useFilingReview, fileWithReview } from '@/components/reports/ai-grammar/useFilingReview'
import { formDataSegments, PS_INSPECTION_FILING_FIELDS } from '@/lib/ai-grammar/filing-normalise'
import { INSPECTION_LIST_PATH } from '@/lib/soundoff/soundoff-inspection-routes'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

const inputCls = `w-full border border-gray-300 rounded-lg px-3 py-2.5 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white ${TAP_ALWAYS}`
const labelCls = 'block text-sm font-medium text-gray-700 mb-1.5'

const STEPS = ['Location', 'Evaluation', 'Security', 'Audit']

const LOGBOOK_CHECKS = [
  { name: 'lfo_compliant',            label: PS.lfo_compliant },
  { name: 'tickler_policy_compliant', label: 'Tickler policy compliant' },
  { name: 'bag_inspection_compliant', label: 'Bag inspection compliant' },
  { name: 'midnight_sales_violation', label: PS.midnight_sales_violation },
  { name: 'parking_overstaying',      label: PS.parking_overstaying },
  { name: 'break_receipts_compliant', label: PS.break_receipts_compliant },
]

const AUDIT_CHECKS = [
  { name: 'generator_set_ok',  label: PS.generator_set_ok },
  { name: 'alarm_backdoor_ok', label: PS.alarm_backdoor_ok },
  { name: 'parking_monitored', label: PS.parking_monitored },
]

// Ratings on the 1–5 scale only — used for the projected score widget. Logbook
// rating uses a different scale (1–10) so it isn't averaged in here.
const RATING_FIELDS = [
  'bearing_rating', 'uniform_appearance_rating',
  'alertness_rating', 'politeness_rating', 'cellphone_compliance_rating',
  'uir_rating', 'critical_incident_rating', 'attendance_rating',
]

function R() { return <span className="text-red-500 ml-0.5">*</span> }

function CheckRow({ name, label }: { name: string; label: string }) {
  const [checked, setChecked] = useState(false)
  return (
    <label className={`flex items-center gap-3 px-4 py-3 rounded-xl cursor-pointer transition-colors border ${
      checked ? 'bg-green-50 border-green-200 text-green-800' : 'bg-gray-50 border-gray-200 text-gray-700'
    }`}>
      <input type="checkbox" name={name} checked={checked}
        onChange={(e) => setChecked(e.target.checked)} className="sr-only" />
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

/** Controlled checkbox row — used for booleans whose state gates other UI. */
function ControlledCheckRow({
  name,
  label,
  checked,
  onChange,
}: {
  name: string
  label: string
  checked: boolean
  onChange: (v: boolean) => void
}) {
  return (
    <label className={`flex items-center gap-3 px-4 py-3 rounded-xl cursor-pointer transition-colors border ${
      checked ? 'bg-green-50 border-green-200 text-green-800' : 'bg-gray-50 border-gray-200 text-gray-700'
    }`}>
      <input type="checkbox" name={name} checked={checked}
        onChange={(e) => onChange(e.target.checked)} className="sr-only" />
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


function scoreColor(score: number) {
  // 1–5 scale: 1–2 red, 3 amber, 4–5 green.
  if (score >= 4) return 'text-green-700 bg-green-50 border-green-200'
  if (score >= 3) return 'text-amber-700 bg-amber-50 border-amber-200'
  return 'text-red-700 bg-red-50 border-red-200'
}

function ProgressBar({ step }: { step: number }) {
  return (
    <div className="mb-8">
      <div className="flex items-center">
        {STEPS.map((label, i) => (
          <div key={label} className="flex items-center flex-1 last:flex-none">
            <div className="flex flex-col items-center">
              <div className={`w-8 h-8 rounded-full flex items-center justify-center text-xs font-bold border-2 transition-all ${
                i < step  ? 'bg-blue-600 border-blue-600 text-white'
                : i === step ? 'bg-white border-blue-600 text-blue-600'
                : 'bg-white border-gray-300 text-gray-400'
              }`}>
                {i < step ? (
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                  </svg>
                ) : i + 1}
              </div>
              <span className={`text-xs mt-1 font-medium whitespace-nowrap ${
                i <= step ? 'text-blue-600' : 'text-gray-400'
              }`}>{label}</span>
            </div>
            {i < STEPS.length - 1 && (
              <div className={`flex-1 h-0.5 mx-1 mb-4 transition-all ${i < step ? 'bg-blue-600' : 'bg-gray-200'}`} />
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

function fmtMins(mins: number | null): string {
  if (mins == null) return '—'
  if (mins < 60) return `${mins} min`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return m === 0 ? `${h}h` : `${h}h ${m}m`
}

function fmtIncidentType(t: string): string {
  return t.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
}

interface Detachment { id: string; name: string; area: string | null }

interface Step1Props {
  detachments: Detachment[]
  hidden: boolean
  guards: GuardOption[]
  lastInspectionAt: string | null
  minsSinceLast: number | null
  todayPht: string
  selectedDetachmentId: string
  placeOfOrigin: string
  setPlaceOfOrigin: (v: string) => void
  timeSpent: string
  setTimeSpent: (v: string) => void
  onDetachmentChange: (id: string) => void
  onGuardPick: (g: { id: string | null; name: string }) => void
  isAdmin: boolean
  visitLock: VisitLockData | null
}

// Brand chip is auto-derived from the detachment name. The Planet Sports
// client umbrella covers several brands (Planet Sports, Foot Locker,
// Converse, etc.); the brand is encoded in the detachment-name prefix.
function deriveBrand(name: string | undefined): string | null {
  if (!name) return null
  const lower = name.toLowerCase()
  if (lower.includes('foot locker') || lower.includes('footlocker')) return 'Foot Locker'
  if (lower.startsWith('ps ') || lower.includes('planet sport'))     return 'Planet Sports'
  if (lower.includes('sports warehouse'))                            return 'Sports Warehouse'
  if (lower.includes('sports direct'))                               return 'Sports Direct'
  if (lower.includes('skechers'))                                    return 'Skechers'
  if (lower.includes('converse'))                                    return 'Converse'
  if (lower.includes('new balance'))                                 return 'New Balance'
  if (lower.includes('footwear express'))                            return 'Footwear Express'
  return null
}

function Step1({ detachments, hidden, guards, lastInspectionAt, minsSinceLast, todayPht, selectedDetachmentId, placeOfOrigin, setPlaceOfOrigin, timeSpent, setTimeSpent, onDetachmentChange, onGuardPick, isAdmin, visitLock }: Step1Props) {
  const brand = deriveBrand(detachments.find((d) => d.id === selectedDetachmentId)?.name)
  return (
    <div className={hidden ? 'hidden' : 'space-y-6'}>
      <DetachmentPicker
        name="detachment_id"
        label="Store / Branch"
        detachments={detachments}
        clientScoped
        onChange={onDetachmentChange}
        required
      />

      {brand && (
        <div className="inline-flex items-center gap-2 text-xs px-2.5 py-1 rounded-full bg-purple-50 border border-purple-200 text-purple-800">
          <span className="font-medium">Brand:</span> {brand}
        </div>
      )}

      {lastInspectionAt && (
        <div className="rounded-lg bg-blue-50 border border-blue-200 px-3 py-2 text-xs text-blue-800">
          <span className="font-medium">Last inspection at this store:</span>{' '}
          <PhtDateTime value={new Date(lastInspectionAt)} preset="medium" />
        </div>
      )}

      <GuardPicker
        guardIdName="guard_id"
        guardNameName="guard_name"
        guards={guards}
        onPick={onGuardPick}
        required
      />

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div className="sm:col-span-2">
          <label className={labelCls}>Place of Origin <R /></label>
          <input type="text" name="place_of_origin" required className={inputCls} value={placeOfOrigin} onChange={(e) => setPlaceOfOrigin(e.target.value)} />
        </div>
        <div>
          <label className={labelCls}>Estimated Travel Time (minutes) <R /></label>
          <input type="number" name="travel_time_mins" min="0" required inputMode="numeric" className={inputCls} />
        </div>
        <div>
          <label className={labelCls}>Estimated Time Spent at Store (minutes) <R /></label>
          <input type="number" name="time_spent_mins" min="0" required inputMode="numeric" className={inputCls} value={timeSpent} onChange={(e) => setTimeSpent(e.target.value)} />
        </div>
        <VisitSpanFields mode="new" todayPht={todayPht} isAdmin={isAdmin} inputCls={inputCls} labelCls={labelCls} timeSpentMins={timeSpent === '' ? null : Number(timeSpent)} visitLock={visitLock} />
        <div className="sm:col-span-2">
          <label className={labelCls}>Time Since Your Last Activity</label>
          <div className="text-sm text-gray-700 bg-gray-50 border border-gray-200 rounded-lg px-3 py-2.5">
            {fmtMins(minsSinceLast)}
          </div>
          <input type="hidden" name="time_since_last_activity_mins" value={minsSinceLast ?? ''} />
        </div>
      </div>
    </div>
  )
}

function Step1Photo({ hidden, userId, photoState, setPhotoState, onItemsChange }: { hidden: boolean; userId: string; photoState: { pending: boolean; hasError: boolean; hasUnsendableError: boolean; urls: string[] }; setPhotoState: (s: { pending: boolean; hasError: boolean; hasUnsendableError: boolean; urls: string[] }) => void; onItemsChange: (items: UploadItem[]) => void }) {
  return (
    <div className={hidden ? 'hidden' : 'space-y-4 mt-6'}>
      <div data-photo-section>
        <EagerUploader
          name="photo_url"
          folder="sa-inspections-planet-sports-sp"
          userId={userId}
          label="Site Photo"
          required
          draftKey={draftKey('sa-inspection-sp-ps', userId) + ':photos'}
          onStateChange={setPhotoState}
          onItemsChange={onItemsChange}
        />
      </div>
      <div data-gps-section>
        <LocationCapture required />
      </div>
    </div>
  )
}

interface Step2Props {
  hidden: boolean
  onRatingChange: (name: string, value: number | null) => void
}

function Step2({ hidden, onRatingChange }: Step2Props) {
  return (
    <div className={hidden ? 'hidden' : 'space-y-6'}>
      <div className="space-y-5">
        <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-blue-500 pl-3">Guard Appearance</h3>
        <div data-rating="bearing_rating">
          <RatingInput name="bearing_rating" maxRating={5} label="Bearing / Posture (1–5) *"
            onChange={(v) => onRatingChange('bearing_rating', v)} />
        </div>
        <div data-rating="uniform_appearance_rating">
          <RatingInput name="uniform_appearance_rating" maxRating={5} label="Uniform Appearance (1–5) *"
            onChange={(v) => onRatingChange('uniform_appearance_rating', v)} />
        </div>
        <DeviationPicker name="uniform_hygiene_deviations" required />
      </div>

      <div className="space-y-5">
        <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-blue-500 pl-3">Attitude</h3>
        <div data-rating="alertness_rating">
          <RatingInput name="alertness_rating" maxRating={5} label="Alertness (1–5) *"
            onChange={(v) => onRatingChange('alertness_rating', v)} />
        </div>
        <div data-rating="politeness_rating">
          <RatingInput name="politeness_rating" maxRating={5} label="Politeness / Helpfulness (1–5) *"
            onChange={(v) => onRatingChange('politeness_rating', v)} />
        </div>
        <div data-rating="cellphone_compliance_rating">
          <RatingInput name="cellphone_compliance_rating" maxRating={5} label="Cellphone Policy Compliance (1–5) *"
            onChange={(v) => onRatingChange('cellphone_compliance_rating', v)} />
        </div>
      </div>
    </div>
  )
}

interface Step3Props {
  hidden: boolean
  onRatingChange: (name: string, value: number | null) => void
  missedRows: GuardMissedSoundoffRow[]
  incorrectRows: GuardIncorrectSoundoffRow[]
  noncomplianceLoading: boolean
  travelPathSigned: boolean
  setTravelPathSigned: (v: boolean) => void
  healthDeclarationRequired: boolean
  setHealthDeclarationRequired: (v: boolean) => void
  openingClosingRequired: boolean
  setOpeningClosingRequired: (v: boolean) => void
}

function Step3({
  hidden,
  onRatingChange,
  missedRows,
  incorrectRows,
  noncomplianceLoading,
  travelPathSigned,
  setTravelPathSigned,
  healthDeclarationRequired,
  setHealthDeclarationRequired,
  openingClosingRequired,
  setOpeningClosingRequired,
}: Step3Props) {
  const missedColumns = useMemo(
    () => [
      { key: 'date',  label: 'Date', render: (r: GuardMissedSoundoffRow) => r.incident_date, className: 'whitespace-nowrap' },
      { key: 'type',  label: 'Issue', render: (r: GuardMissedSoundoffRow) => fmtIncidentType(r.incident_type) },
    ],
    [],
  )
  const incorrectColumns = useMemo(
    () => [
      { key: 'date', label: 'Date', render: (r: GuardIncorrectSoundoffRow) => r.work_date, className: 'whitespace-nowrap' },
      { key: 'shift', label: 'Shift', render: (r: GuardIncorrectSoundoffRow) => r.shift ?? '—' },
      { key: 'detail', label: 'Detail', render: (r: GuardIncorrectSoundoffRow) => r.edit_reason_detail ?? '—' },
    ],
    [],
  )

  return (
    <div className={hidden ? 'hidden' : 'space-y-6'}>
      <div className="space-y-5">
        <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-blue-500 pl-3">Security Rating</h3>

        <div data-rating="uir_rating">
          <RatingInput name="uir_rating" maxRating={5} label="UIR Rating (1–5) *"
            onChange={(v) => onRatingChange('uir_rating', v)} />
          <MiniIncidentTable
            caption={noncomplianceLoading ? 'Loading missed sound-offs…' : 'Missed sound-offs (last 30 days)'}
            rows={missedRows}
            columns={missedColumns}
            emptyMessage="No missed sound-offs in the last 30 days."
          />
        </div>

        <div data-rating="critical_incident_rating">
          <RatingInput name="critical_incident_rating" maxRating={5} label="Critical Incident Rating (1–5) *"
            onChange={(v) => onRatingChange('critical_incident_rating', v)} />
        </div>

        <div data-rating="attendance_rating">
          <RatingInput name="attendance_rating" maxRating={5} label="Attendance Rating (1–5) *"
            onChange={(v) => onRatingChange('attendance_rating', v)} />
          <MiniIncidentTable
            caption={noncomplianceLoading ? 'Loading incorrect sound-offs…' : 'Incorrect sound-offs (last 30 days)'}
            rows={incorrectRows}
            columns={incorrectColumns}
            emptyMessage="No incorrect sound-offs in the last 30 days."
          />
        </div>
      </div>

      <div className="space-y-5">
        <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-blue-500 pl-3">Security Procedures</h3>

        <div className="space-y-2">
          <ControlledCheckRow
            name="travel_path_signed"
            label="Travel path signed by manager"
            checked={travelPathSigned}
            onChange={setTravelPathSigned}
          />
          {travelPathSigned && (
            <div className="pl-4">
              <label className={labelCls}># of travel paths completed <R /></label>
              <input type="number" name="travel_paths_completed_count" min="0" required className={inputCls} />
            </div>
          )}

          <ControlledCheckRow
            name="health_declaration_required"
            label="Health declaration form required at this store"
            checked={healthDeclarationRequired}
            onChange={setHealthDeclarationRequired}
          />
          {healthDeclarationRequired && (
            <div className="pl-4">
              <CheckRow name="health_declaration_done" label="Health declaration form completed *" />
            </div>
          )}

          <ControlledCheckRow
            name="opening_closing_required"
            label="Store has opening / closing procedures"
            checked={openingClosingRequired}
            onChange={setOpeningClosingRequired}
          />
          {openingClosingRequired && (
            <div className="pl-4">
              <CheckRow name="opening_closing_checklist_done" label="Opening / closing checklist done *" />
            </div>
          )}
        </div>
      </div>

      <div className="space-y-5">
        <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-green-500 pl-3">Logbook Checking</h3>
        <div data-rating="logbook_rating">
          <RatingInput name="logbook_rating" maxRating={5} label="Logbook Rating (1–5) *"
            onChange={(v) => onRatingChange('logbook_rating', v)} />
        </div>
        <div className="space-y-2">
          {LOGBOOK_CHECKS.map(({ name, label }) => (
            <CheckRow key={name} name={name} label={label} />
          ))}
        </div>
      </div>
    </div>
  )
}

interface Step4Props {
  hidden: boolean
  ratings: Record<string, number | null>
  driveThruPresent: boolean
  setDriveThruPresent: (v: boolean) => void
  rmMicOnDuty: boolean
  setRmMicOnDuty: (v: boolean) => void
  rmMicName: string
  setRmMicName: (v: string) => void
  rmMicContact: string
  setRmMicContact: (v: string) => void
  rmMicConcerns: string
  setRmMicConcerns: (v: string) => void
  saRecommendation: string
  setSaRecommendation: (v: string) => void
}

function Step4({ hidden, ratings, driveThruPresent, setDriveThruPresent, rmMicOnDuty, setRmMicOnDuty, rmMicName, setRmMicName, rmMicContact, setRmMicContact, rmMicConcerns, setRmMicConcerns, saRecommendation, setSaRecommendation }: Step4Props) {
  const liveScore = useMemo(() => {
    const vals = RATING_FIELDS.map(f => ratings[f]).filter((v): v is number => v != null)
    if (vals.length === 0) return null
    return Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10
  }, [ratings])

  return (
    <div className={hidden ? 'hidden' : 'space-y-6'}>
      {liveScore !== null && (
        <div className={`rounded-xl border p-4 flex items-center gap-4 ${scoreColor(liveScore)}`}>
          <div className={`w-14 h-14 rounded-full border-2 flex items-center justify-center font-bold text-xl flex-shrink-0 ${scoreColor(liveScore)}`}>
            {liveScore.toFixed(1)}
          </div>
          <div>
            <p className="text-sm font-semibold">Projected Score (1–5)</p>
            <p className="text-xs opacity-75">Based on {RATING_FIELDS.filter(f => ratings[f] != null).length} of {RATING_FIELDS.length} ratings entered</p>
          </div>
        </div>
      )}

      <div className="space-y-5">
        <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-green-500 pl-3">SA Audit</h3>
        <div className="space-y-2">
          {AUDIT_CHECKS.map(({ name, label }) => (
            <CheckRow key={name} name={name} label={label} />
          ))}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label className={labelCls}>CCTV defective <R /></label>
            <input type="number" name="cctv_defective_count" min="0" required className={inputCls} />
          </div>
          <div>
            <label className={labelCls}>DVR defective <R /></label>
            <input type="number" name="dvr_defective_count" min="0" required className={inputCls} />
          </div>
        </div>

        <div className="space-y-2">
          <ControlledCheckRow
            name="drive_thru_present"
            label={PS.drive_thru_present}
            checked={driveThruPresent}
            onChange={setDriveThruPresent}
          />
          {driveThruPresent && (
            <div className="pl-4">
              <CheckRow name="drive_thru_checked" label={`${PS.drive_thru_checked} *`} />
            </div>
          )}

          <ControlledCheckRow
            name="rm_mic_on_duty"
            label={PS.rm_mic_on_duty}
            checked={rmMicOnDuty}
            onChange={setRmMicOnDuty}
          />
          {rmMicOnDuty && (
            <div className="pl-4 grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>{PS.rm_mic_name} <R /></label>
                <input type="text" name="rm_mic_name" required className={inputCls} value={rmMicName} onChange={(e) => setRmMicName(e.target.value)} />
              </div>
              <div>
                <label className={labelCls}>{PS.rm_mic_contact} <R /></label>
                <input type="text" name="rm_mic_contact" required className={inputCls} placeholder="e.g. 09171234567" value={rmMicContact} onChange={(e) => setRmMicContact(e.target.value)} />
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label className={labelCls}>{PS.parking_slots_count} <R /></label>
          <input type="number" name="parking_slots_count" min="0" required className={inputCls} />
        </div>
        <div className="sm:col-span-2">
          <label className={labelCls}>{PS.rm_mic_concerns} <R /></label>
          <Textarea name="rm_mic_concerns" required className={inputCls} value={rmMicConcerns} onChange={(e) => setRmMicConcerns(e.target.value)} />
        </div>
        <div className="sm:col-span-2">
          <label className={labelCls}>SA Recommendation <R /></label>
          <Textarea name="sa_recommendation" required className={inputCls} value={saRecommendation} onChange={(e) => setSaRecommendation(e.target.value)} />
        </div>
      </div>
    </div>
  )
}

interface Props {
  detachments: Detachment[]
  guards: GuardOption[]
  minsSinceLast: number | null
  /** Server-provided PHT today (YYYY-MM-DD) — the Visit Date default and window; never read the clock in client render. */
  todayPht: string
  /** Admin-tier viewer: may back-date a visit past the 7-day window (never into the future). */
  isAdmin?: boolean
  /** The SA's locked payroll periods (or unknown) for the advance notice under Visit Date; null for an admin or a user with no SA record. */
  visitLock?: VisitLockData | null
  /** Authenticated user's id — used to scope the storage path of the
   *  browser-direct photo upload (mirrors the server-side path scheme). */
  userId: string
}

type BuiltItem = Omit<QueueItem, 'v' | 'status' | 'attempts' | 'savedAt' | 'id' | 'clientSubmissionId'>

export default function SAInspectionSPForm({ detachments, guards, minsSinceLast, todayPht, isAdmin = false, visitLock = null, userId }: Props) {
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  // Set once the server accepted the filing and we are navigating away; never reset (router.push is a soft navigation, so this wizard
  // stays mounted and re-submittable until the next page loads; every extra tap used to mint a new client_submission_id, #2327).
  const [submitted, setSubmitted] = useState(false)
  const submittedRef = useRef(false)
  const submissionRef = useRef<SubmissionMemo | null>(null)
  const [queued, setQueued] = useState(false)
  const [currentStep, setCurrentStep] = useState(0)
  const [validationError, setValidationError] = useState<string | null>(null)
  const [photoState, setPhotoState] = useState<{ pending: boolean; hasError: boolean; hasUnsendableError: boolean; urls: string[] }>({ pending: false, hasError: false, hasUnsendableError: false, urls: [] })
  const [items, setItems] = useState<UploadItem[]>([])
  const [ratings, setRatings] = useState<Record<string, number | null>>(
    Object.fromEntries([...RATING_FIELDS, 'logbook_rating'].map(f => [f, null]))
  )
  const formRef = useRef<HTMLFormElement>(null)
  const isSuperAdmin = useIsSuperAdmin()
  const online = useOnlineStatus()
  const startSubmitTelemetry = useSubmitTelemetry('sa-inspection-sp-ps')
  const filing = useFilingReview({ kind: 'inspection', surface: 'inspection-ps-submit' })

  // Detachment-driven state — guards are passed in (cross-client pool); only
  // the last-inspection lookup and the brand chip use the picked detachment.
  const [selectedDetachmentId, setSelectedDetachmentId] = useState<string>('')
  const [lastInspectionAt, setLastInspectionAt] = useState<string | null>(null)

  // Guard-driven state
  const [missedRows, setMissedRows] = useState<GuardMissedSoundoffRow[]>([])
  const [incorrectRows, setIncorrectRows] = useState<GuardIncorrectSoundoffRow[]>([])
  const [noncomplianceLoading, setNoncomplianceLoading] = useState(false)

  // Conditional gate state
  const [travelPathSigned, setTravelPathSigned] = useState(false)
  const [healthDeclarationRequired, setHealthDeclarationRequired] = useState(false)
  const [openingClosingRequired, setOpeningClosingRequired] = useState(false)
  const [driveThruPresent, setDriveThruPresent] = useState(false)
  const [rmMicOnDuty, setRmMicOnDuty] = useState(false)

  // Controlled draftable text fields
  const [placeOfOrigin, setPlaceOfOrigin] = useState('')
  // Not drafted; held in state only so the visit span can cross-check it (non-blocking hint).
  const [timeSpent, setTimeSpent] = useState('')
  const [rmMicName, setRmMicName] = useState('')
  const [rmMicContact, setRmMicContact] = useState('')
  const [rmMicConcerns, setRmMicConcerns] = useState('')
  const [saRecommendation, setSaRecommendation] = useState('')
  const [draftDismissed, setDraftDismissed] = useState(false)

  // Draft auto-save (PWA PR4b) — controlled path. The 5 free-text fields plus
  // the rmMicOnDuty gate (needed to re-show the conditional RM/MIC name+contact
  // section on restore) are snapshotted. Draft cleared by FlashToast on
  // ?flash=sa_insp_sp_ps_submitted landing.
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    {
      place_of_origin: placeOfOrigin,
      rm_mic_name: rmMicName,
      rm_mic_contact: rmMicContact,
      rm_mic_concerns: rmMicConcerns,
      sa_recommendation: saRecommendation,
      rm_mic_on_duty: rmMicOnDuty,
    },
    { storageKey: draftKey('sa-inspection-sp-ps', userId) },
  )
  useEffect(() => {
    if (!restored) return
    if (typeof restored.place_of_origin === 'string') setPlaceOfOrigin(restored.place_of_origin)
    if (typeof restored.rm_mic_name === 'string') setRmMicName(restored.rm_mic_name)
    if (typeof restored.rm_mic_contact === 'string') setRmMicContact(restored.rm_mic_contact)
    if (typeof restored.rm_mic_concerns === 'string') setRmMicConcerns(restored.rm_mic_concerns)
    if (typeof restored.sa_recommendation === 'string') setSaRecommendation(restored.sa_recommendation)
    if (typeof restored.rm_mic_on_duty === 'boolean') setRmMicOnDuty(restored.rm_mic_on_duty)
  }, [restored])
  function discardDraft() {
    clearDraft()
    setPlaceOfOrigin('')
    setRmMicName('')
    setRmMicContact('')
    setRmMicConcerns('')
    setSaRecommendation('')
    setDraftDismissed(true)
  }

  function handleRatingChange(name: string, value: number | null) {
    setRatings(prev => ({ ...prev, [name]: value }))
  }

  const handleDetachmentChange = useCallback(async (id: string) => {
    setSelectedDetachmentId(id)
    setLastInspectionAt(null)
    if (!id) return

    const supabase = createBrowserClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (supabase as any).rpc('last_inspection_at_planet_sports_detachment', { p_detachment_id: id })
    const lastRow = (data ?? [])[0] as { last_inspection_at: string | null } | undefined
    setLastInspectionAt(lastRow?.last_inspection_at ?? null)
  }, [])

  const handleGuardPick = useCallback(async (g: { id: string | null; name: string }) => {
    if (!g.id) {
      setMissedRows([])
      setIncorrectRows([])
      return
    }
    setNoncomplianceLoading(true)
    const [missed, incorrect] = await Promise.all([
      getGuardSoundoffNoncompliance(g.id),
      getGuardIncorrectSoundoffs(g.id),
    ])
    setMissedRows(missed.ok ? (missed.data ?? []) : [])
    setIncorrectRows(incorrect.ok ? (incorrect.data ?? []) : [])
    setNoncomplianceLoading(false)
  }, [])

  function validateStep(step: number): string | null {
    const form = formRef.current
    if (!form) return null
    const els = form.elements

    if (step === 0) {
      const required = ['detachment_id', 'guard_name', 'place_of_origin', 'travel_time_mins', 'time_spent_mins', 'visit_date', 'end_date', 'start_time', 'end_time']
      for (const name of required) {
        const el = els.namedItem(name) as HTMLInputElement | null
        if (!el?.value) return 'Please fill in all required fields in this step.'
      }
      // Dates + times: valid span (<= 12 h), within the 7-day window, and a ticked confirmation above 6 h.
      const visitErr = validateVisitFormValues(readVisitFormValues(els), { todayPht, enforceWindow: !isAdmin })
      if (visitErr) return visitErr
      const lat = (els.namedItem('latitude') as HTMLInputElement)?.value
      if (!lat && !isSuperAdmin) return 'GPS location is required. Please allow location access.'
      if (photoState.pending) return 'Photo is still uploading — please wait.'
      // An errored photo still holds its Blob: offline it rides the queue with the report (pendingPhotos), so only an online guard needs a finished upload (#2080).
      if (photoState.urls.length === 0 && !(photoState.hasError && !photoState.hasUnsendableError && !online)) return 'A photo is required. Please take a photo of the store.'
    }

    if (step === 1) {
      const stepRatings = ['bearing_rating', 'uniform_appearance_rating', 'alertness_rating', 'politeness_rating', 'cellphone_compliance_rating']
      for (const name of stepRatings) {
        if (!ratings[name]) return 'All rating fields are required. Please select a value (1–5).'
      }
      const dev = (els.namedItem('uniform_hygiene_deviations') as HTMLInputElement)?.value
      if (!dev) return 'Pick "No Deviations", or select the deviation type(s) and add a note for each.'
    }

    if (step === 2) {
      const stepRatings = ['uir_rating', 'critical_incident_rating', 'attendance_rating']
      for (const name of stepRatings) {
        if (!ratings[name]) return 'All rating fields are required. Please select a value (1–5).'
      }
      if (!ratings.logbook_rating) return 'Logbook rating is required (1–5).'
      if (travelPathSigned) {
        const el = els.namedItem('travel_paths_completed_count') as HTMLInputElement | null
        if (!el?.value) return 'Enter the number of travel paths completed.'
      }
      if (healthDeclarationRequired) {
        const el = els.namedItem('health_declaration_done') as HTMLInputElement | null
        if (!el?.checked) return 'Confirm the health declaration form was completed.'
      }
      if (openingClosingRequired) {
        const el = els.namedItem('opening_closing_checklist_done') as HTMLInputElement | null
        if (!el?.checked) return 'Confirm the opening / closing checklist was done.'
      }
    }

    if (step === 3) {
      if (driveThruPresent) {
        const el = els.namedItem('drive_thru_checked') as HTMLInputElement | null
        if (!el?.checked) return 'Confirm the drive-thru was checked.'
      }
      if (rmMicOnDuty) {
        const nameEl = els.namedItem('rm_mic_name') as HTMLInputElement | null
        const contactEl = els.namedItem('rm_mic_contact') as HTMLInputElement | null
        if (!nameEl?.value)    return 'Enter the RM/MIC name.'
        if (!contactEl?.value) return 'Enter the RM/MIC contact number.'
      }
      const required = ['cctv_defective_count', 'dvr_defective_count', 'parking_slots_count', 'rm_mic_concerns', 'sa_recommendation']
      for (const name of required) {
        const el = els.namedItem(name) as HTMLInputElement | null
        if (el?.value === undefined || el?.value === '') return 'Please fill in all required fields.'
      }
    }

    return null
  }

  function handleNext() {
    const err = validateStep(currentStep)
    if (err) { setValidationError(err); return }
    setValidationError(null)
    setCurrentStep(s => s + 1)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  function handleBack() {
    setValidationError(null)
    setCurrentStep(s => s - 1)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  function buildQueueItem(fd: FormData): BuiltItem {
    const done = items.filter((i) => i.status === 'done' && i.url).map((i) => i.url as string)
    const pending = items.filter((i) => i.status !== 'done' && i.file)
    const entries: Array<[string, string]> = []
    for (const [k, v] of fd.entries()) {
      if (k === 'photo_url') continue
      if (typeof v === 'string') entries.push([k, v])
    }
    return {
      formId: 'sa-inspection-sp-ps', userId, kind: 'formdata', payload: entries,
      doneUrls: done.length ? [{ field: 'photo_url', multiple: false, urls: done }] : [],
      pendingPhotos: pending.map((i) => ({
        field: 'photo_url', multiple: false, bucket: 'photos' as const,
        folder: 'sa-inspections-planet-sports-sp', name: (i.file as File).name, blob: i.file as File,
      })),
      label: 'SP inspection (PS)',
    }
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (photoState.pending) return      // an errored photo is the helper's call below: offline it queues, online it answers `blocked` (#2080)
    const err = validateStep(3)
    if (err) { setValidationError(err); return }
    setValidationError(null)
    if (busy || filing.active || submittedRef.current) return
    // Online with a failed photo the helper below would answer `blocked` anyway, but only AFTER the AI wording review spent a check and held the guard: answer first. Offline the Blob rides the queue (#2080).
    if (isOnline() && photoState.hasError) { setValidationError('Finish or remove the photo first, then submit.'); return }
    const fd = new FormData(e.currentTarget)
    setBusy(true)
    // AI wording review (3b). Runs only here, AFTER the photo guard and validateStep(3) above (a form that fails its
    // own validation never spends a check) and BEFORE telemetry (so timing measures only the save). Every auto-skip
    // (offline, Off, timeout, error …) returns 'proceed' with no grammar fields on `fd`; the fields it does add land
    // on the SAME `fd` the online call and the queue item read.
    const filed = await fileWithReview(filing, { fd, context: {}, segments: () => formDataSegments(fd, PS_INSPECTION_FILING_FIELDS) })
    if (filed === 'busy') return                       // a duplicate tap: the first attempt still owns `busy`
    if (filed === 'cancelled') { setBusy(false); return }
    // The id is bound to the payload the server receives, i.e. AFTER the wording review wrote its changes into `fd`: an unchanged retry
    // (double tap, token churn) reuses it; an edit or rewritten final text mints a new one, the AI token and decisions do not (lib/offline/stable-submission-id.ts).
    const pendingPhotos = items.filter((i) => i.status !== 'done' && i.file).map((i) => ({ name: (i.file as File).name, size: (i.file as File).size, lastModified: (i.file as File).lastModified }))
    const clientSubmissionId = stableSubmissionId(submissionRef, `${draftKey('sa-inspection-sp-ps', userId)}:submission`, snapshotKeyOf(fd, pendingPhotos), Date.now())
    fd.set('client_submission_id', clientSubmissionId)
    const submit = startSubmitTelemetry()
    let serverError = false
    try {
      const res = await submitWithOfflineFallback({
        formId: 'sa-inspection-sp-ps', userId, clientSubmissionId,
        hasPendingUpload: photoState.pending, hasUploadError: photoState.hasError,
        hasUnsendablePhoto: photoState.hasUnsendableError,
        online: async () => {
          const r = await submitSAInspectionSP({ error: undefined }, fd)
          if (r?.error) { serverError = true; setValidationError(r.error) }
        },
        buildQueueItem: () => buildQueueItem(fd),
      })
      if (res.blocked) { submit.set('blocked'); setValidationError('Finish or remove the photo first, then submit.'); return }
      if (res.queued) { filing.reset(); submit.set('queued'); setQueued(true); return }
      if (serverError) submit.set('error')
    } catch (err2) {
      if (isNextRedirect(err2)) { submittedRef.current = true; setSubmitted(true); router.push(`${INSPECTION_LIST_PATH.planet_sports}?flash=sa_insp_sp_ps_submitted`); return }
      submit.set('error')
      setValidationError(offlineSaveErrorMessage(err2))
    } finally {
      setBusy(false)
      submit.flush()
    }
  }

  // Once we know minsSinceLast on first render we don't need to do anything more —
  // it's emitted as a hidden input in Step1.
  useEffect(() => {}, [minsSinceLast])

  if (queued) {
    return (
      <div className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">
        <p className="font-medium">✓ Saved on this phone.</p>
        <p className="mt-1">It&apos;ll send automatically when you&apos;re back online — you can close this page.</p>
      </div>
    )
  }

  return (
    <>
    <form ref={formRef} onSubmit={handleSubmit}
      className={cn('space-y-0 max-w-2xl pb-24 md:pb-0', filing.active && 'hidden')}>

      {/* Hidden while busy: Discard sits outside the locked fieldset and would wipe the draft mid-save. */}
      {restoredAt !== null && !draftDismissed && !busy && <RestoredDraftBanner savedAt={restoredAt} onDiscard={discardDraft} />}

      <ProgressBar step={currentStep} />

      {/* All four steps (hidden ones too) are locked from Submit until the save finishes (kinds read, check, review, action): the
          payload is the snapshot taken at Submit, so anything typed afterwards would be dropped. `contents` adds no box, and the
          submit bar sits outside, so native validation still runs at click time; a failed save unlocks it. */}
      <fieldset disabled={busy} className="contents">
      <Step1
        detachments={detachments}
        hidden={currentStep !== 0}
        guards={guards}
        lastInspectionAt={lastInspectionAt}
        minsSinceLast={online ? minsSinceLast : null}
        todayPht={todayPht}
        isAdmin={isAdmin}
        visitLock={visitLock}
        selectedDetachmentId={selectedDetachmentId}
        placeOfOrigin={placeOfOrigin}
        setPlaceOfOrigin={setPlaceOfOrigin}
        timeSpent={timeSpent}
        setTimeSpent={setTimeSpent}
        onDetachmentChange={handleDetachmentChange}
        onGuardPick={handleGuardPick}
      />
      <Step1Photo hidden={currentStep !== 0} userId={userId} photoState={photoState} setPhotoState={setPhotoState} onItemsChange={setItems} />

      <Step2 hidden={currentStep !== 1} onRatingChange={handleRatingChange} />

      <Step3
        hidden={currentStep !== 2}
        onRatingChange={handleRatingChange}
        missedRows={missedRows}
        incorrectRows={incorrectRows}
        noncomplianceLoading={noncomplianceLoading}
        travelPathSigned={travelPathSigned}
        setTravelPathSigned={setTravelPathSigned}
        healthDeclarationRequired={healthDeclarationRequired}
        setHealthDeclarationRequired={setHealthDeclarationRequired}
        openingClosingRequired={openingClosingRequired}
        setOpeningClosingRequired={setOpeningClosingRequired}
      />

      <Step4
        hidden={currentStep !== 3}
        ratings={ratings}
        driveThruPresent={driveThruPresent}
        setDriveThruPresent={setDriveThruPresent}
        rmMicOnDuty={rmMicOnDuty}
        setRmMicOnDuty={setRmMicOnDuty}
        rmMicName={rmMicName}
        setRmMicName={setRmMicName}
        rmMicContact={rmMicContact}
        setRmMicContact={setRmMicContact}
        rmMicConcerns={rmMicConcerns}
        setRmMicConcerns={setRmMicConcerns}
        saRecommendation={saRecommendation}
        setSaRecommendation={setSaRecommendation}
      />
      </fieldset>

      {validationError && (
        isAccountNotLinkedError(validationError)
          ? <AccountNotLinkedNotice message={validationError} />
          : <p className="text-sm text-red-600 font-medium bg-red-50 border border-red-200 rounded-lg px-4 py-3 mt-4">
              {validationError}
            </p>
      )}

      <div className="sticky bottom-0 z-30 -mx-6 mt-6 border-t border-gray-200 bg-white/90 px-6 py-3 backdrop-blur supports-[backdrop-filter]:bg-white/75 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:static md:mx-0 md:border-0 md:bg-transparent md:p-0 md:pb-0 md:backdrop-blur-none md:mt-6 md:pt-6 md:border-t md:border-gray-100">
        <div className="flex gap-3">
          {currentStep > 0 && (
            <button type="button" onClick={handleBack}
              className={`inline-flex items-center px-5 py-2.5 text-sm text-gray-600 border border-gray-300 rounded-xl hover:bg-gray-50 transition-colors ${TAP_ALWAYS}`}>
              ← Back
            </button>
          )}

          {currentStep < STEPS.length - 1 ? (
            <button type="button" onClick={handleNext}
              className={`inline-flex items-center px-5 py-2.5 bg-blue-600 text-white text-sm font-medium rounded-xl hover:bg-blue-700 transition-colors ${TAP_ALWAYS}`}>
              Next →
            </button>
          ) : (
            <button type="submit" disabled={busy || submitted || photoState.pending || photoState.hasUnsendableError}
              className={`inline-flex items-center px-5 py-2.5 bg-blue-600 text-white text-sm font-medium rounded-xl hover:bg-blue-700 disabled:opacity-50 transition-colors ${TAP_ALWAYS}`}>
              {photoState.pending ? 'Uploading photo…' : busy || submitted ? 'Submitting…' : 'Submit Inspection'}
            </button>
          )}

          {currentStep === 0 && (
            <Link href={INSPECTION_LIST_PATH.planet_sports}
              className={`inline-flex items-center px-5 py-2.5 text-sm text-gray-600 hover:text-gray-900 rounded-xl hover:bg-gray-100 transition-colors ${TAP_ALWAYS}`}>
              Cancel
            </Link>
          )}
        </div>
      </div>
    </form>
    {filing.step && <div className="max-w-2xl">{filing.step}</div>}
    </>
  )
}
