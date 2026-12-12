'use client'

import Image from 'next/image'
import PhotoLightbox from '@/components/PhotoLightbox'
import ClientLogo from '@/components/clients/ClientLogo'
import { scoreBand, type ScoreBand } from '@/lib/soundoff/inspection-links'
import {
  publicInspectionPhotoUrl,
  type PublicInspectionSp,
  type PublicInspectionDet,
} from '@/lib/inspections/public-share'
import VisitSpanSummary from '@/components/reports/inspection/VisitSpanSummary'
import { spCheckLabel, type SpInspectionBrand } from '@/lib/inspections/sp-check-labels'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

// ─── Local helpers ──────────────────────────────────────────────────────────

function fmtDate(iso: string): string {
  return new Date(iso).toLocaleString('en-PH', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'Asia/Manila',
  })
}

function fmtTime(iso: string): string {
  return new Date(iso).toLocaleString('en-PH', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Manila',
  })
}

function fmtDateTime(iso: string | null): string | null {
  if (!iso) return null
  return formatPhtDateTime(new Date(iso), 'medium')
}

function fmtMins(mins: number | null): string | null {
  if (mins == null) return null
  if (mins < 60) return `${mins} min`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return m === 0 ? `${h}h` : `${h}h ${m}m`
}

// ─── Score colour helpers (mirrors InspectionDetail) ────────────────────────

const SCORE_TEXT: Record<ScoreBand, string> = {
  none: 'text-gray-400',
  green: 'text-green-700',
  amber: 'text-amber-600',
  red: 'text-red-600',
}
const SCORE_BG: Record<ScoreBand, string> = {
  none: 'bg-gray-50 border-gray-200',
  green: 'bg-green-50 border-green-200',
  amber: 'bg-amber-50 border-amber-200',
  red: 'bg-red-50 border-red-200',
}
function scoreColor(v: number | null): string {
  return SCORE_TEXT[scoreBand(v)]
}
function scoreBgClass(v: number | null): string {
  return SCORE_BG[scoreBand(v)]
}
function ratingBarColor(v: number, max: number): string {
  const ratio = v / max
  if (ratio >= 0.7) return 'bg-green-500'
  if (ratio >= 0.4) return 'bg-amber-400'
  return 'bg-red-400'
}

// ─── Shared sub-components ───────────────────────────────────────────────────

function Field({ label, value }: { label: string; value: React.ReactNode }) {
  if (value == null || value === '') return null
  return (
    <div>
      <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-0.5">{label}</div>
      <div className="text-sm text-gray-900">{value}</div>
    </div>
  )
}

function SectionCard({
  title,
  accent = 'blue',
  children,
}: {
  title: string
  accent?: 'blue' | 'green'
  children: React.ReactNode
}) {
  const border = accent === 'blue' ? 'border-blue-500' : 'border-green-500'
  return (
    <div className="bg-white rounded-xl border border-gray-200 p-5">
      <h3 className={`text-sm font-semibold text-gray-700 border-l-4 ${border} pl-3 mb-4`}>{title}</h3>
      {children}
    </div>
  )
}

function RatingBar({ label, value, max = 5 }: { label: string; value: number | null; max?: number }) {
  if (value == null) {
    return (
      <div>
        <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">{label}</div>
        <div className="text-sm text-gray-400">—</div>
      </div>
    )
  }
  const pct = (value / max) * 100
  const color = max === 5 ? scoreColor(value) : scoreColor(value >= 7 ? 4 : value >= 4 ? 3 : 1)
  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <span className="text-xs font-medium text-gray-600">{label}</span>
        <span className={`text-sm font-bold ${color}`}>
          {value}
          <span className="text-xs font-normal text-gray-400">/{max}</span>
        </span>
      </div>
      <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
        <div
          className={`h-full rounded-full transition-all ${ratingBarColor(value, max)}`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  )
}

function CheckItem({ label, checked }: { label: string; checked: boolean | null }) {
  const isYes = checked === true
  return (
    <div className={`flex items-center gap-3 px-3 py-2.5 rounded-lg ${isYes ? 'bg-green-50' : 'bg-red-50'}`}>
      {isYes ? (
        <svg
          className="w-4 h-4 text-green-600 flex-shrink-0"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2.5}
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
        </svg>
      ) : (
        <svg
          className="w-4 h-4 text-red-400 flex-shrink-0"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2.5}
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      )}
      <span className={`text-sm font-medium ${isYes ? 'text-green-800' : 'text-red-700'}`}>{label}</span>
    </div>
  )
}

// DET-specific bool row (badge style from InspectionDetDetail)
function BoolRow({ label, value }: { label: string; value: boolean | null }) {
  if (value == null) return null
  return (
    <div className="flex items-center justify-between py-1.5 border-b border-gray-100">
      <span className="text-sm text-gray-700">{label}</span>
      <span
        className={`text-xs font-medium px-2 py-0.5 rounded-full ${
          value ? 'bg-green-100 text-green-800' : 'bg-red-50 text-red-600'
        }`}
      >
        {value ? 'Yes' : 'No'}
      </span>
    </div>
  )
}

// ─── Shared chrome: EW banner + co-brand ────────────────────────────────────

function SharedHeader({
  reportLabel,
  refCode,
  clientName,
  clientLogoUrl,
}: {
  reportLabel: string
  refCode?: string | null
  clientName: string | null
  clientLogoUrl: string | null
}) {
  return (
    <header className="flex items-center gap-3 border-b border-zinc-200 pb-4">
      <Image src="/logo.png" alt="Eagle Watch" width={44} height={44} />
      <div>
        <p className="text-sm font-bold text-zinc-900">Eagle Watch Security Services</p>
        <p className="text-xs text-zinc-500">
          {reportLabel}
          {refCode ? ` · ${refCode}` : ''}
        </p>
      </div>
      {clientLogoUrl && clientName && (
        <>
          <span className="select-none text-xs text-zinc-300">·</span>
          <div className="flex flex-col items-center gap-0.5">
            <ClientLogo name={clientName} logoUrl={clientLogoUrl} size={44} />
            <p className="text-center text-[10px] leading-tight text-zinc-400">
              Prepared for {clientName}
            </p>
          </div>
        </>
      )}
    </header>
  )
}

// ─── SP body ────────────────────────────────────────────────────────────────

type UniformHygieneDeviation = { type: string; note: string }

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
          <span className="text-gray-700">
            {d.note || <span className="text-gray-400">no note</span>}
          </span>
        </div>
      ))}
    </div>
  )
}

function SpBody({ data, supabaseUrl, brand }: { data: PublicInspectionSp; supabaseUrl: string; brand: SpInspectionBrand }) {
  const hasLocation = data.latitude != null && data.longitude != null
  const mapHref = hasLocation
    ? `https://www.google.com/maps?q=${data.latitude},${data.longitude}`
    : null

  const photoUrl = data.photo_path ? publicInspectionPhotoUrl(data.photo_path, supabaseUrl) : null

  const deviations = (data.uniform_hygiene_deviations ?? []) as UniformHygieneDeviation[]

  // Compliance summary — same logic as InspectionDetail view mode. Labels are
  // brand-aware (McDonald's food-service vs Planet Sports retail wording).
  const ALL_CHECKS: { label: string; checked: boolean | null }[] = [
    { label: 'Travel path signed',                                     checked: data.travel_path_signed },
    { label: 'Health declaration done',                                checked: data.health_declaration_done },
    { label: 'Opening / closing checklist',                            checked: data.opening_closing_checklist_done },
    { label: spCheckLabel('lfo_compliant', brand, 'LFO compliant'),    checked: data.lfo_compliant },
    { label: 'Tickler policy compliant',                               checked: data.tickler_policy_compliant },
    { label: 'Bag inspection compliant',                               checked: data.bag_inspection_compliant },
    { label: spCheckLabel('midnight_sales_violation', brand, 'Midnight sales violation'), checked: data.midnight_sales_violation },
    { label: spCheckLabel('parking_overstaying', brand, 'Parking / overstaying'), checked: data.parking_overstaying },
    { label: spCheckLabel('break_receipts_compliant', brand, 'Break receipts compliant'), checked: data.break_receipts_compliant },
    { label: spCheckLabel('generator_set_ok', brand, 'Generator Set'), checked: data.generator_set_ok },
    { label: spCheckLabel('alarm_backdoor_ok', brand, 'Alarm / Backdoor'), checked: data.alarm_backdoor_ok },
    { label: spCheckLabel('parking_monitored', brand, 'Parking Monitored'), checked: data.parking_monitored },
    { label: spCheckLabel('rm_mic_on_duty', brand, 'RM / MIC on duty'), checked: data.rm_mic_on_duty },
  ]
  if (data.drive_thru_present) {
    ALL_CHECKS.push({ label: spCheckLabel('drive_thru_checked', brand, 'Drive-Thru checked'), checked: data.drive_thru_checked })
  }
  const definedChecks = ALL_CHECKS.filter((c) => c.checked != null)
  const compliantCount = definedChecks.filter((c) => c.checked).length
  const total = definedChecks.length
  const nonCompliant = definedChecks.filter((c) => !c.checked)

  return (
    <div className="space-y-5">
      {/* Overall score header */}
      <div
        className={`rounded-2xl border p-5 flex items-center gap-5 ${scoreBgClass(data.overall_score)}`}
      >
        <div
          className={`w-20 h-20 rounded-full border-4 flex items-center justify-center flex-shrink-0 ${scoreBgClass(
            data.overall_score
          )} ${
            data.overall_score != null
              ? data.overall_score >= 4
                ? 'border-green-400'
                : data.overall_score >= 3
                  ? 'border-amber-400'
                  : 'border-red-400'
              : 'border-gray-300'
          }`}
        >
          <span className={`text-2xl font-bold leading-none ${scoreColor(data.overall_score)}`}>
            {data.overall_score != null ? data.overall_score.toFixed(1) : '—'}
          </span>
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap mb-1">
            <h1 className="text-xl font-bold text-gray-900">SA Inspection</h1>
            {data.inspection_ref && (
              <span className="text-xs font-mono bg-white/70 border border-gray-300 text-gray-600 px-2 py-0.5 rounded-full">
                {data.inspection_ref}
              </span>
            )}
          </div>
          <p className="text-sm text-gray-600">
            {data.sa_name ?? '—'} · {data.location_name ?? '—'}
          </p>
          {data.submitted_at && (
            <p className="text-xs text-gray-500 mt-0.5">
              {fmtDate(data.submitted_at)} {fmtTime(data.submitted_at)}
            </p>
          )}
        </div>
      </div>

      {/* Compliance Summary */}
      {total > 0 && (
        <div className="bg-white rounded-xl border border-gray-200 p-5">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold text-gray-700">Compliance Summary</h3>
            <span
              className={`text-sm font-bold ${
                compliantCount >= total - 1
                  ? 'text-green-700'
                  : compliantCount >= total - 4
                    ? 'text-amber-600'
                    : 'text-red-600'
              }`}
            >
              {compliantCount} / {total} items
            </span>
          </div>
          <div className="h-2.5 bg-gray-100 rounded-full overflow-hidden mb-3">
            <div
              className={`h-full rounded-full transition-all ${
                compliantCount >= total - 1
                  ? 'bg-green-500'
                  : compliantCount >= total - 4
                    ? 'bg-amber-400'
                    : 'bg-red-400'
              }`}
              style={{ width: `${total > 0 ? (compliantCount / total) * 100 : 0}%` }}
            />
          </div>
          {nonCompliant.length > 0 && (
            <div>
              <p className="text-xs font-medium text-red-600 mb-1.5">Non-compliant items:</p>
              <div className="flex flex-wrap gap-1.5">
                {nonCompliant.map((c) => (
                  <span
                    key={c.label}
                    className="text-xs bg-red-50 border border-red-200 text-red-700 px-2 py-0.5 rounded-full"
                  >
                    {c.label}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Photo */}
      {photoUrl ? (
        <PhotoLightbox src={photoUrl} alt="Inspection photo">
          <div className="relative w-full h-80 rounded-2xl overflow-hidden border border-gray-200 shadow-sm">
            <Image
              src={photoUrl}
              alt="Inspection photo"
              fill
              className="object-cover"
              sizes="(max-width: 640px) 100vw, 672px"
              loading="lazy"
              unoptimized
            />
          </div>
        </PhotoLightbox>
      ) : (
        <div className="w-full h-40 rounded-2xl border-2 border-dashed border-gray-200 bg-gray-50 flex flex-col items-center justify-center gap-2">
          <svg
            className="w-8 h-8 text-gray-300"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M3 9a2 2 0 012-2h.93a2 2 0 001.664-.89l.812-1.22A2 2 0 0110.07 4h3.86a2 2 0 011.664.89l.812 1.22A2 2 0 0018.07 7H19a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V9z"
            />
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              d="M15 13a3 3 0 11-6 0 3 3 0 016 0z"
            />
          </svg>
          <span className="text-xs text-gray-400">No photo</span>
        </div>
      )}

      {/* Inspection Info */}
      <SectionCard title="Inspection Info" accent="blue">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-4">
          {data.sa_name && (
            <div>
              <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-0.5">
                Security Assistant
              </div>
              <div className="text-sm text-gray-900">{data.sa_name}</div>
            </div>
          )}
          <Field label="Location" value={data.location_name} />
          <Field label="Submitted" value={fmtDateTime(data.submitted_at)} />
          <Field label="Guard Name" value={data.guard_name} />
          <Field label="Estimated Travel Time" value={fmtMins(data.travel_time_mins)} />
          <Field label="Estimated Time at Store" value={fmtMins(data.time_spent_mins)} />
          {data.visit_date && data.end_date ? (
            <div className="sm:col-span-2"><Field label="Visit" value={<VisitSpanSummary row={data} />} /></div>
          ) : (
            <>
              <Field label="Start Time" value={data.start_time} />
              <Field label="End Time" value={data.end_time} />
            </>
          )}
          <Field
            label="Time Since Last Activity"
            value={fmtMins(data.time_since_last_activity_mins)}
          />
          {hasLocation && (
            <div className="col-span-2">
              <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-0.5">GPS</div>
              <div className="text-sm text-gray-900 font-mono">
                {data.latitude!.toFixed(7)}, {data.longitude!.toFixed(7)}
              </div>
            </div>
          )}
        </div>
        {mapHref && (
          <div className="mt-4 pt-4 border-t border-gray-100">
            <a
              href={mapHref}
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm text-blue-600 underline"
            >
              View on Google Maps ({data.latitude}, {data.longitude})
            </a>
          </div>
        )}
      </SectionCard>

      {/* Guard Evaluation */}
      <SectionCard title="Guard Evaluation" accent="blue">
        <div className="space-y-4">
          <RatingBar label="Bearing / Posture" value={data.bearing_rating} max={5} />
          <RatingBar label="Uniform Appearance" value={data.uniform_appearance_rating} max={5} />
          <RatingBar label="Alertness" value={data.alertness_rating} max={5} />
          <RatingBar label="Politeness / Helpfulness" value={data.politeness_rating} max={5} />
          <RatingBar
            label="Cellphone Policy Compliance"
            value={data.cellphone_compliance_rating}
            max={5}
          />
        </div>
        <div className="mt-4 pt-4 border-t border-gray-100">
          <div className="text-xs font-medium text-gray-500 uppercase tracking-wide mb-2">
            Uniform / Hygiene Deviations
          </div>
          <DeviationsView deviations={deviations} />
        </div>
      </SectionCard>

      {/* Security Rating */}
      <SectionCard title="Security Rating" accent="blue">
        <div className="space-y-4">
          <RatingBar label="UIR Rating" value={data.uir_rating} max={5} />
          <RatingBar label="Critical Incident Rating" value={data.critical_incident_rating} max={5} />
          <RatingBar label="Attendance Rating" value={data.attendance_rating} max={5} />
        </div>
        <div className="space-y-2 mt-4 pt-4 border-t border-gray-100">
          <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">
            Security Procedures
          </p>
          <CheckItem label="Travel path signed by manager" checked={data.travel_path_signed} />
          {data.travel_path_signed && data.travel_paths_completed_count != null && (
            <div className="ml-6">
              <Field label="Travel paths completed" value={data.travel_paths_completed_count} />
            </div>
          )}
          <CheckItem label="Health declaration required" checked={data.health_declaration_required} />
          {data.health_declaration_required && (
            <div className="ml-6">
              <CheckItem
                label="Health declaration completed"
                checked={data.health_declaration_done}
              />
            </div>
          )}
          <CheckItem label="Store has opening / closing" checked={data.opening_closing_required} />
          {data.opening_closing_required && (
            <div className="ml-6">
              <CheckItem
                label="Opening / closing checklist done"
                checked={data.opening_closing_checklist_done}
              />
            </div>
          )}
        </div>
      </SectionCard>

      {/* Logbook Checking */}
      <SectionCard title="Logbook Checking" accent="green">
        <div className="space-y-4">
          <RatingBar label="Logbook Rating" value={data.logbook_rating} max={5} />
        </div>
        <div className="space-y-2 mt-4 pt-4 border-t border-gray-100">
          <CheckItem label={spCheckLabel('lfo_compliant', brand, 'LFO compliant')} checked={data.lfo_compliant} />
          <CheckItem label="Tickler policy compliant" checked={data.tickler_policy_compliant} />
          <CheckItem label="Bag inspection compliant" checked={data.bag_inspection_compliant} />
          <CheckItem
            label={spCheckLabel('midnight_sales_violation', brand, 'Midnight sales violation observed')}
            checked={data.midnight_sales_violation}
          />
          <CheckItem
            label={spCheckLabel('parking_overstaying', brand, 'Parking / overstaying violation observed')}
            checked={data.parking_overstaying}
          />
          <CheckItem label={spCheckLabel('break_receipts_compliant', brand, 'Break receipts compliant')} checked={data.break_receipts_compliant} />
        </div>
      </SectionCard>

      {/* SA Audit */}
      <SectionCard title="SA Audit" accent="green">
        <div className="space-y-2 mb-4">
          <CheckItem label={spCheckLabel('generator_set_ok', brand, 'Generator Set')} checked={data.generator_set_ok} />
          <CheckItem label={spCheckLabel('alarm_backdoor_ok', brand, 'Alarm / Backdoor')} checked={data.alarm_backdoor_ok} />
          <CheckItem label={spCheckLabel('parking_monitored', brand, 'Parking Monitored')} checked={data.parking_monitored} />
          <CheckItem label={spCheckLabel('rm_mic_on_duty', brand, 'RM / MIC on duty')} checked={data.rm_mic_on_duty} />
          {data.rm_mic_on_duty && data.rm_mic_name && (
            <div className="ml-6">
              <Field label={spCheckLabel('rm_mic_name', brand, 'RM/MIC Name')} value={data.rm_mic_name} />
            </div>
          )}
          <CheckItem label={spCheckLabel('drive_thru_present', brand, 'Store has Drive-Thru')} checked={data.drive_thru_present} />
          {data.drive_thru_present && (
            <div className="ml-6">
              <CheckItem label={spCheckLabel('drive_thru_checked', brand, 'Drive-Thru checked')} checked={data.drive_thru_checked} />
            </div>
          )}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-3 border-t border-gray-100">
          <Field label="CCTV Defective" value={data.cctv_defective_count} />
          <Field label="DVR Defective" value={data.dvr_defective_count} />
          <Field label={spCheckLabel('parking_slots_count', brand, 'Parking Slots')} value={data.parking_slots_count} />
          {data.rm_mic_concerns && (
            <div className="col-span-2">
              <Field label={spCheckLabel('rm_mic_concerns', brand, 'RM/MIC Concerns')} value={data.rm_mic_concerns} />
            </div>
          )}
        </div>
      </SectionCard>

      {/* SA Recommendation */}
      {data.sa_recommendation && (
        <SectionCard title="SA Recommendation" accent="blue">
          <p className="text-sm text-gray-900 whitespace-pre-wrap">{data.sa_recommendation}</p>
        </SectionCard>
      )}
    </div>
  )
}

// ─── DET body ────────────────────────────────────────────────────────────────

const DET_CHECKS: { key: keyof PublicInspectionDet & string; label: string }[] = [
  { key: 'cellphone_policy_ok',    label: 'Cellphone Policy' },
  { key: 'firearms_policy_ok',     label: 'Firearms Policy' },
  { key: 'uniform_haircut_ok',     label: 'Uniform / Haircut' },
  { key: 'biometrics_ok',          label: 'Biometrics' },
  { key: 'logbook_recording_ok',   label: 'Logbook Recording' },
  { key: 'ddo_license_ok',         label: 'DDO / License' },
  { key: 'guard_post_jd_ok',       label: 'Guard Post JD' },
  { key: 'key_handling_ok',        label: 'Key Handling' },
  { key: 'frisking_policy_ok',     label: 'Frisking Policy' },
  { key: 'guard_mounting_ok',      label: 'Guard Mounting' },
  { key: 'forecast_schedule_ok',   label: 'Forecast Schedule' },
  { key: 'accessibility_form_ok',  label: 'Accessibility Form' },
  { key: 'manpower_tracker_ok',    label: 'Manpower Tracker' },
  { key: 'guard_list_ok',          label: 'Guard List' },
  { key: 'post_rotation_ok',       label: 'Post Rotation' },
  { key: 'shift_rotation_ok',      label: 'Shift Rotation' },
  { key: 'mdbdo_ratio_ok',         label: 'MDBDO Ratio' },
  { key: 'vehicle_stat_report_ok', label: 'Vehicle Statistic Report' },
  { key: 'viber_text_formats_ok',  label: 'Viber Text Formats' },
  { key: 'client_reports_ok',      label: 'Client Reports' },
  { key: 'egts_chips_ok',          label: 'EGTS Chips' },
  { key: 'motorcycle_standard_ok', label: 'Motorcycle / Vehicle Standard' },
  { key: 'agency_equipment_ok',    label: 'Agency Equipment' },
  { key: 'client_equipment_ok',    label: 'Client Equipment' },
  { key: 'guard_appraisal_done',   label: 'Guard Appraisal Done' },
]

function DetBody({ data, supabaseUrl }: { data: PublicInspectionDet; supabaseUrl: string }) {
  const hasLocation = data.latitude != null && data.longitude != null
  const mapHref = hasLocation
    ? `https://www.google.com/maps?q=${data.latitude},${data.longitude}`
    : null

  const photoUrl = data.photo_path ? publicInspectionPhotoUrl(data.photo_path, supabaseUrl) : null

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="bg-white rounded-xl border border-gray-200 p-5">
        <h1 className="text-xl font-bold text-gray-900 mb-1">SA Inspection — Detachment</h1>
        <p className="text-sm text-gray-500">
          {data.submitted_at
            ? formatPhtDateTime(new Date(data.submitted_at), 'medium')
            : '—'}
          {data.sa_name ? ` · ${data.sa_name}` : ''}
          {data.location_name ? ` · ${data.location_name}` : ''}
        </p>
      </div>

      {/* Time Info */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        {data.visit_date && data.end_date ? (
          <div className="col-span-2 sm:col-span-4 bg-white rounded-xl border border-gray-200 p-4">
            <p className="text-xs text-gray-500 mb-0.5">Visit</p>
            <p className="text-sm font-semibold text-gray-900" data-testid="shared-visit-span">
              <VisitSpanSummary row={{ visit_date: data.visit_date, end_date: data.end_date, start_time: data.time_in, end_time: data.time_out }} />
            </p>
          </div>
        ) : null}
        {!(data.visit_date && data.end_date) && data.time_in && (
          <div className="bg-white rounded-xl border border-gray-200 p-4">
            <p className="text-xs text-gray-500 mb-0.5">Time In</p>
            <p className="text-sm font-semibold text-gray-900">{data.time_in}</p>
          </div>
        )}
        {!(data.visit_date && data.end_date) && data.time_out && (
          <div className="bg-white rounded-xl border border-gray-200 p-4">
            <p className="text-xs text-gray-500 mb-0.5">Time Out</p>
            <p className="text-sm font-semibold text-gray-900">{data.time_out}</p>
          </div>
        )}
        {data.travel_time_mins != null && (
          <div className="bg-white rounded-xl border border-gray-200 p-4">
            <p className="text-xs text-gray-500 mb-0.5">Travel Time</p>
            <p className="text-sm font-semibold text-gray-900">
              {fmtMins(data.travel_time_mins)}
            </p>
          </div>
        )}
        {data.time_spent_mins != null && (
          <div className="bg-white rounded-xl border border-gray-200 p-4">
            <p className="text-xs text-gray-500 mb-0.5">Time Spent</p>
            <p className="text-sm font-semibold text-gray-900">
              {fmtMins(data.time_spent_mins)}
            </p>
          </div>
        )}
      </div>

      {/* 25 Checks */}
      <div className="bg-white rounded-xl border border-gray-200 p-5">
        <h3 className="text-sm font-semibold text-gray-700 border-l-4 border-blue-500 pl-3 mb-4">
          Compliance Checks
        </h3>
        <div className="space-y-0.5">
          {DET_CHECKS.map(({ key, label }) => (
            <BoolRow
              key={key}
              label={label}
              value={data[key] as boolean | null}
            />
          ))}
        </div>
      </div>

      {/* Security Hazards */}
      {data.security_hazards_notes && (
        <div className="bg-white rounded-xl border border-gray-200 p-5">
          <p className="text-xs text-gray-500 mb-1">Security Hazards</p>
          <p className="text-sm text-gray-900 whitespace-pre-line">
            {data.security_hazards_notes}
          </p>
        </div>
      )}

      {/* Total Violations */}
      {data.total_violations != null && (
        <div className="bg-white rounded-xl border border-gray-200 p-4">
          <p className="text-xs text-gray-500">Total Violations</p>
          <p className="text-2xl font-bold text-gray-900">{data.total_violations}</p>
        </div>
      )}

      {/* Remarks */}
      {data.remarks && (
        <div className="bg-white rounded-xl border border-gray-200 p-5">
          <p className="text-xs text-gray-500 mb-1">Remarks</p>
          <p className="text-sm text-gray-900 whitespace-pre-line">{data.remarks}</p>
        </div>
      )}

      {/* Photo */}
      {photoUrl && (
        <div className="bg-white rounded-xl border border-gray-200 p-5">
          <p className="text-xs text-gray-500 mb-2">Photo</p>
          <PhotoLightbox src={photoUrl} alt="Inspection photo">
            <div className="relative w-full h-64 rounded-xl overflow-hidden border border-gray-200">
              <Image
                src={photoUrl}
                alt="Inspection photo"
                fill
                className="object-cover"
                sizes="(max-width: 640px) 100vw, 672px"
                loading="lazy"
                unoptimized
              />
            </div>
          </PhotoLightbox>
        </div>
      )}

      {/* GPS */}
      {mapHref && (
        <div className="bg-white rounded-xl border border-gray-200 p-5">
          <p className="text-xs text-gray-500 mb-1">Location (GPS)</p>
          <a
            href={mapHref}
            target="_blank"
            rel="noopener noreferrer"
            className="text-sm text-blue-600 underline"
          >
            View on Google Maps ({data.latitude}, {data.longitude})
          </a>
        </div>
      )}
    </div>
  )
}

// ─── Root component ──────────────────────────────────────────────────────────

type Props = {
  shape: 'sp' | 'det'
  data: PublicInspectionSp | PublicInspectionDet
  supabaseUrl: string
  /** Client brand — drives the SP check labels. Defaults to McDonald's. */
  brand?: SpInspectionBrand
}

export function SharedInspectionView({ shape, data, supabaseUrl, brand = 'mcdonalds' }: Props) {
  if (shape === 'sp') {
    const spData = data as PublicInspectionSp
    return (
      <main className="mx-auto max-w-2xl p-5 sm:p-8">
        <SharedHeader
          reportLabel="Inspection Report — Single Post"
          refCode={spData.inspection_ref}
          clientName={spData.client_name ?? null}
          clientLogoUrl={spData.client_logo_url ?? null}
        />
        <div className="mt-5">
          <SpBody data={spData} supabaseUrl={supabaseUrl} brand={brand} />
        </div>
        <footer className="mt-8 border-t border-zinc-200 pt-4 text-center text-xs text-zinc-400">
          Shared securely by Eagle Watch Security Services. This is a read-only summary.
        </footer>
      </main>
    )
  }

  const detData = data as PublicInspectionDet
  return (
    <main className="mx-auto max-w-2xl p-5 sm:p-8">
      <SharedHeader
        reportLabel="Inspection Report — Detachment"
        clientName={detData.client_name ?? null}
        clientLogoUrl={detData.client_logo_url ?? null}
      />
      <div className="mt-5">
        <DetBody data={detData} supabaseUrl={supabaseUrl} />
      </div>
      <footer className="mt-8 border-t border-zinc-200 pt-4 text-center text-xs text-zinc-400">
        Shared securely by Eagle Watch Security Services. This is a read-only summary.
      </footer>
    </main>
  )
}
