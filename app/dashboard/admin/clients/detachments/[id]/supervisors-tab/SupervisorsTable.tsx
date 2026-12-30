'use client'

import { useEffect, useRef, useState } from 'react'
import { EmployeeCombo } from '../../EmployeeCombo'
import PromoteGuardModal from './PromoteGuardModal'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import { densityPadY } from '@/lib/ui/density'
import { formatTenure } from '@/lib/tenure'
import { positionRank } from '@/lib/allowance/types'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import { Printer } from 'lucide-react'
import { cn } from '@/lib/utils'
import { requestDetachmentFormDirty } from '@/lib/detachments/form-dirty'
import type { RosterRow } from '../../new/initial-setup'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

interface SupervisorOption {
  id: string
  full_name: string | null
  employee_type: 'supervisor' | 'sa' | 'guard'
  guard_code?: string | null
  position?: string | null
  /** Existing per-person Start Date (supervisor_profiles.start_date), used to
   *  prefill the Start Date column when this person is picked. */
  start_date?: string | null
  status?: string | null
  awol_notice_sequence?: number | null
}

interface AssignedSupervisor {
  employee_id: string
  position: string | null
  shift: string | null
  promotion_order_label: string | null
  /** Per-person Start Date (promotion date) from supervisor_profiles. */
  start_date: string | null
  status?: string | null
  awol_notice_sequence?: number | null
}

// Internal row carries a stable client-only uid so React keys survive the
// live position-sort below — without it, index keys would scramble the
// EmployeeCombo's internal state (and focus) when rows reorder.
type Row = AssignedSupervisor & { _uid: string; _autoSa?: boolean; _personDate?: boolean }

// Sort by the canonical position order (DC → ADC → Supervisor → Supervisor
// Reliever → Safety Marshal → Security Assistant → unknown). JS sort is
// stable, so rows sharing a position keep their relative order.
function sortByPosition(rs: Row[]): Row[] {
  return [...rs].sort((a, b) => positionRank(a.position) - positionRank(b.position))
}

interface Props {
  /** Absent on "Add Detachment": no print link and no "Promote a guard" (both need a saved detachment), and picking a
   *  Security Assistant fills the position. */
  detachmentId?: string
  /** A picked person must have a position (native validity on the select). */
  requirePosition?: boolean
  /** Told the rows as they change. Pass a stable function. */
  onRowsChange?: (rows: RosterRow[]) => void
  options: SupervisorOption[]
  defaultAssigned: AssignedSupervisor[]
  postedUnassigned?: SupervisorOption[]
  /** Today in PHT (YYYY-MM-DD) — defaults a new row's Start Date + drives the
   *  tenure badge. Passed from the server so it's stable across SSR/hydration. */
  today: string
}

// Grouped so the dropdown reads as the three distinct kinds of assignment:
// the chain of command, fixed-post support roles (custom allowance, never on
// DAR — see SUPPORT_POSITIONS), and the office-side SA.
const POSITION_GROUPS = [
  {
    label: 'Supervisory',
    options: [
      { value: 'Detachment Commander',           label: 'DETACHMENT COMMANDER' },
      { value: 'Assistant Detachment Commander', label: 'ASSISTANT DETACHMENT COMMANDER' },
      { value: 'Supervisor',                     label: 'SUPERVISOR' },
      { value: 'Supervisor Reliever',            label: 'SUPERVISOR RELIEVER' },
    ],
  },
  {
    label: 'Support',
    options: [
      { value: 'Safety Marshal',                 label: 'SAFETY MARSHAL' },
      { value: 'CCTV',                           label: 'CCTV' },
    ],
  },
  {
    label: 'Office',
    options: [
      { value: 'Security Assistant',             label: 'SECURITY ASSISTANT' },
    ],
  },
]

function PositionOptions() {
  return (
    <>
      {POSITION_GROUPS.map((g) => (
        <optgroup key={g.label} label={g.label}>
          {g.options.map((p) => (
            <option key={p.value} value={p.value}>{p.label}</option>
          ))}
        </optgroup>
      ))}
    </>
  )
}

function positionPill(position: string | null) {
  switch (position) {
    case 'Detachment Commander':
      return <span className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-blue-100 text-blue-800">{position?.toUpperCase()}</span>
    case 'Assistant Detachment Commander':
      return <span className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-purple-100 text-purple-800">{position?.toUpperCase()}</span>
    case 'Supervisor':
      return <span className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-teal-100 text-teal-800">{position?.toUpperCase()}</span>
    case 'Supervisor Reliever':
      return <span className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-amber-100 text-amber-800">{position?.toUpperCase()}</span>
    case 'Safety Marshal':
      return <span className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-orange-100 text-orange-800">{position?.toUpperCase()}</span>
    case 'CCTV':
      return <span className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-sky-100 text-sky-800">{position?.toUpperCase()}</span>
    case 'Security Assistant':
      return <span className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-green-100 text-green-800">{position?.toUpperCase()}</span>
    default:
      return <span className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-gray-100 text-gray-700">{position || '—'}</span>
  }
}

function shiftCell(shift: string | null, position: string | null) {
  if (position === 'Security Assistant') {
    return <span className="text-xs text-gray-400 italic">roving</span>
  }
  if (!shift) return <span className="text-xs text-gray-400">—</span>
  return <span className="inline-block text-xs font-semibold px-2 py-0.5 rounded bg-gray-100 text-gray-700">{shift}</span>
}

const COMMON_LABELS = [
  'DC',
  'ADC', 'ADC/T2', 'ADC/Retail',
  'T1 - DS', 'T2 - DS', 'Retail - DS',
  'T1 - NS', 'T2 - NS', 'Retail - NS',
  'SIC Reliever',
  'SM',
  'CCTV', 'CCTV Reliever',
]

export default function SupervisorsTable({ detachmentId, options, defaultAssigned, postedUnassigned = [], today, requirePosition = false, onRowsChange }: Props) {
  const uidCounter = useRef(0)
  const mkUid = () => `row-${uidCounter.current++}`
  const [rows, setRows] = useState<Row[]>(() => {
    const base = defaultAssigned.length > 0
      ? defaultAssigned
      : [{ employee_id: '', position: '', shift: '', promotion_order_label: '', start_date: today }]
    return sortByPosition(base.map((r) => ({ ...r, _personDate: !!(r.employee_id && r.start_date), _uid: mkUid() })))
  })
  const [showPromote, setShowPromote] = useState(false)
  const [extraOptions, setExtraOptions] = useState<SupervisorOption[]>([])
  const { tableDensity } = useDisplayPrefs()
  const padY = densityPadY(tableDensity, 'py-2.5')

  const allOptions = [...options, ...extraOptions]

  useEffect(() => {
    onRowsChange?.(rows.map((r) => ({
      employee_id: r.employee_id,
      position: r.position,
      employee_type: [...options, ...extraOptions].find((o) => o.id === r.employee_id)?.employee_type,
    })))
  }, [rows, options, extraOptions, onRowsChange])

  // A save reloads the saved data without remounting the table: a date now on file for its row's person is theirs.
  // Returns the same rows when nothing changes, so a caller passing a new array on every render cannot loop.
  useEffect(() => {
    setRows((prev) => {
      const next = prev.map((row) => (
        !row._personDate && row.start_date && defaultAssigned.some((s) => s.employee_id === row.employee_id && s.start_date === row.start_date)
          ? { ...row, _personDate: true }
          : row
      ))
      return next.some((row, i) => row !== prev[i]) ? next : prev
    })
  }, [defaultAssigned])

  // Re-sort by position whenever a position changes, so the table always reads
  // in command order. Other edits (shift, label, start date) don't reorder.
  function updateRow(i: number, patch: Partial<AssignedSupervisor>) {
    setRows((prev) => {
      // A position chosen by hand is the user's own, no longer the Security Assistant auto-fill.
      // Likewise a typed Start Date no longer belongs to the person it was prefilled from.
      const next = prev.map((row, idx) => (idx !== i ? row : {
        ...row, ...patch,
        ...('position' in patch ? { _autoSa: false } : {}),
        ...('start_date' in patch ? { _personDate: false } : {}),
      }))
      return 'position' in patch ? sortByPosition(next) : next
    })
  }

  // Picking a person prefills their existing Start Date (per-person value on
  // their Supervisor Profile). If they have none on file yet, a date prefilled
  // from the previous person goes back to today (else saving would write it to
  // this one's profile); a typed date, or a new row's today, stays.
  function selectPerson(i: number, id: string) {
    const picked = allOptions.find((o) => o.id === id)
    setRows((prev) => {
      const fillSa = !detachmentId && picked?.employee_type === 'sa' && !prev[i]?.position
      // An auto-filled position leaves with the Security Assistant it came from.
      const clearSa = !!prev[i]?._autoSa && picked?.employee_type !== 'sa'
      const next = prev.map((row, idx) => (idx !== i ? row : {
        ...row, employee_id: id,
        start_date: picked?.start_date ?? (row._personDate ? today : row.start_date),
        _personDate: !!picked?.start_date,
        ...(fillSa ? { position: 'Security Assistant', _autoSa: true } : {}),
        ...(clearSa ? { position: '', _autoSa: false } : {}),
      }))
      return fillSa || clearSa ? sortByPosition(next) : next
    })
    requestDetachmentFormDirty()
  }

  function add() {
    setRows((prev) => [...prev, { employee_id: '', position: '', shift: '', promotion_order_label: '', start_date: today, _uid: mkUid() }])
    requestDetachmentFormDirty()
  }

  function remove(i: number) {
    setRows((prev) => prev.filter((_, idx) => idx !== i))
    requestDetachmentFormDirty()
  }

  // One-click assign for someone already posted here: prefill a row rather
  // than writing directly, because these rows are submitted by the page's
  // DetachmentForm — there is no standalone assign action to call.
  function assignPosted(p: SupervisorOption) {
    setRows((prev) => {
      if (prev.some((r) => r.employee_id === p.id)) return prev
      // Reuse a pristine blank row if the table is showing one, so a fresh
      // detachment doesn't end up with an empty row stranded above the new one.
      const blankIdx = prev.findIndex((r) => !r.employee_id)
      const next: Row = {
        employee_id: p.id,
        position: p.position ?? (p.employee_type === 'sa' ? 'Security Assistant' : 'Supervisor'),
        shift: '',
        promotion_order_label: '',
        start_date: p.start_date ?? today,
        _personDate: !!p.start_date,
        _uid: blankIdx >= 0 ? prev[blankIdx]._uid : mkUid(),
      }
      const merged = blankIdx >= 0
        ? prev.map((r, i) => (i === blankIdx ? next : r))
        : [...prev, next]
      return sortByPosition(merged)
    })
    setExtraOptions((prev) => (prev.some((o) => o.id === p.id) || options.some((o) => o.id === p.id) ? prev : [...prev, p]))
    requestDetachmentFormDirty()
  }

  const stillUnassigned = postedUnassigned.filter((p) => !rows.some((r) => r.employee_id === p.id))

  return (
    <section className="bg-white border border-gray-200 rounded-xl overflow-hidden">
      {/* #3487: tells updateDetachment the roster was loaded and is posted (even when empty); without it the save leaves the roster alone. */}
      <input type="hidden" name="supervisors_loaded" value="1" />
      {stillUnassigned.length > 0 && (
        <div className="border-b border-amber-200 bg-amber-50 px-4 py-3">
          <p className="text-sm font-semibold text-amber-900">
            {stillUnassigned.length} {stillUnassigned.length === 1 ? 'person is' : 'people are'} posted
            here but not assigned
          </p>
          <p className="mt-0.5 text-xs text-amber-800">
            Being posted to a site (their employee record) is not the same as being
            assigned to it. Until they have a row in this table they cannot see this
            site in their portal — no DAR, no inspections, no roster.
          </p>
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {stillUnassigned.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  onClick={() => assignPosted(p)}
                  className={cn(
                    TAP_MD,
                    'inline-flex items-center gap-1.5 rounded-full border border-amber-300 bg-white px-2.5 py-1 text-xs text-amber-900 hover:bg-amber-100',
                  )}
                >
                  <span className="font-medium">{p.full_name ?? '—'}</span>
                  <span className="text-amber-700">Assign</span>
                </button>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[11px] text-amber-700">
            Assign adds them to the table below — the change is saved when you hit
            Save on this page.
          </p>
        </div>
      )}
      <div className="px-4 py-3 bg-gray-50 border-b border-gray-200 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-gray-800">Supervisors / Security Assistants</h2>
          <p className="text-xs text-gray-500 mt-0.5">Who is assigned to this detachment, and in what role.</p>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {/* The order lists SAVED assignments, so with none saved it would only open an empty sheet. */}
          {detachmentId && defaultAssigned.length > 0 && (
            <a
              href={`/dashboard/admin/clients/detachments/${detachmentId}/promotion-order?print=1`}
              target="_blank"
              rel="noreferrer"
              title="Opens the printable Promotion Order for this detachment (reflects saved assignments — save any pending edits first)."
              className={cn(TAP_MD, 'inline-flex items-center gap-1 text-sm font-medium text-slate-600 hover:text-slate-800')}
            >
              <Printer className="h-4 w-4" />
              Print Promotion Order
            </a>
          )}
          {detachmentId && (
            <button
              type="button"
              onClick={() => setShowPromote(true)}
              className={cn(TAP_MD, 'text-sm font-medium text-emerald-700 hover:text-emerald-800')}
            >
              + Promote a guard
            </button>
          )}
          <button
            type="button"
            onClick={add}
            className={cn(TAP_MD, 'text-sm font-medium text-blue-600 hover:text-blue-700')}
          >
            + Add Supervisor
          </button>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="min-w-full text-sm">
          <thead className="bg-gray-50 text-xs uppercase text-gray-500">
            <tr>
              <th className={`text-left font-semibold px-4 ${padY} sticky left-0 z-10 bg-gray-50 border-r border-gray-100`}>Person</th>
              <th className={`text-left font-semibold px-4 ${padY}`}>Status</th>
              <th className={`text-left font-semibold px-4 ${padY}`}>Position</th>
              <th className={`text-left font-semibold px-4 ${padY}`}>Shift</th>
              <th className={`text-left font-semibold px-4 ${padY}`}>Promotion Order Label</th>
              <th className={`text-left font-semibold px-4 ${padY}`}>Start Date</th>
              <th className="w-10"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {rows.map((row, i) => {
              const othersSelected = rows.filter((r, idx) => idx !== i && r.employee_id).map((r) => r.employee_id)
              const available = allOptions.filter(
                (o) => o.id === row.employee_id || !othersSelected.includes(o.id)
              )
              const isSA = row.position === 'Security Assistant'
              return (
                <tr key={row._uid}>
                  {/* Person */}
                  <td className={`px-4 ${padY} min-w-[168px] sm:min-w-[200px] sticky left-0 z-10 bg-white border-r border-gray-100`}>
                    <EmployeeCombo
                      options={available}
                      value={row.employee_id}
                      onChange={(id) => selectPerson(i, id)}
                    />
                    {/* Hidden inputs for form round-trip — must live in a <td> for valid HTML */}
                    {row.employee_id && (
                      <>
                        <input type="hidden" name="supervisor_ids"         value={row.employee_id} />
                        <input type="hidden" name="supervisor_positions"   value={row.position ?? ''} />
                        <input type="hidden" name="supervisor_shifts"      value={row.shift ?? ''} />
                        <input type="hidden" name="supervisor_labels"      value={row.promotion_order_label ?? ''} />
                        <input type="hidden" name="supervisor_start_dates" value={row.start_date ?? ''} />
                      </>
                    )}
                  </td>

                  {/* Status (live employee status of the selected person) */}
                  <td className={`px-4 ${padY} whitespace-nowrap`}>
                    {(() => {
                      const opt = allOptions.find((o) => o.id === row.employee_id)
                      if (!row.employee_id || !opt?.status) {
                        return <span className="text-xs text-gray-300">—</span>
                      }
                      return (
                        <EmployeeStatusPill
                          status={opt.status}
                          noticeSequence={opt.awol_notice_sequence ?? undefined}
                        />
                      )
                    })()}
                  </td>

                  {/* Position */}
                  <td className={`px-4 ${padY}`}>
                    {row.position ? (
                      <div className="flex flex-col gap-1">
                        {positionPill(row.position)}
                        <select
                          value={row.position ?? ''}
                          onChange={(e) => updateRow(i, { position: e.target.value })}
                          className={cn(TAP_SELECT_MD, 'mt-1 text-base md:text-xs border border-gray-200 rounded px-1 focus:outline-none focus:ring-1 focus:ring-blue-400 bg-white')}
                        >
                          <option value="">— Select —</option>
                          <PositionOptions />
                        </select>
                      </div>
                    ) : (
                      <select
                        value={row.position ?? ''}
                        onChange={(e) => updateRow(i, { position: e.target.value })}
                        required={requirePosition && !!row.employee_id}
                        aria-label="Position"
                        className={cn(TAP_SELECT_MD, 'border border-gray-300 rounded-md px-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500')}
                      >
                        <option value="">— Select Position —</option>
                        <PositionOptions />
                      </select>
                    )}
                  </td>

                  {/* Shift */}
                  <td className={`px-4 ${padY}`}>
                    {isSA ? (
                      shiftCell(null, 'Security Assistant')
                    ) : (
                      <select
                        value={row.shift ?? ''}
                        onChange={(e) => updateRow(i, { shift: e.target.value || null })}
                        className={cn(TAP_SELECT_MD, 'border border-gray-200 rounded px-2 text-base md:text-sm focus:outline-none focus:ring-1 focus:ring-blue-400')}
                      >
                        <option value="">—</option>
                        <option value="DS">DS</option>
                        <option value="NS">NS</option>
                      </select>
                    )}
                    {/* Hidden shift input for SA (roving = null/empty) */}
                    {isSA && <input type="hidden" value="" readOnly />}
                  </td>

                  {/* Promotion Order Label */}
                  <td className={`px-4 ${padY}`}>
                    <input
                      type="text"
                      list={`po-labels-${i}`}
                      value={row.promotion_order_label ?? ''}
                      onChange={(e) => updateRow(i, { promotion_order_label: e.target.value })}
                      placeholder={isSA ? '—' : 'e.g. T1 - DS'}
                      disabled={isSA}
                      className={cn(TAP_MD, `w-full border rounded px-2 py-1 text-base md:text-xs focus:outline-none focus:ring-1 focus:ring-blue-400 ${isSA ? 'bg-gray-50 border-gray-200 text-gray-400' : 'border-gray-300'}`)}
                    />
                    <datalist id={`po-labels-${i}`}>
                      {COMMON_LABELS.map((l) => <option key={l} value={l} />)}
                    </datalist>
                  </td>

                  {/* Start Date (per-person promotion/start date) + tenure */}
                  <td className={`px-4 ${padY}`}>
                    <input
                      type="date"
                      value={row.start_date ?? ''}
                      onChange={(e) => updateRow(i, { start_date: e.target.value || null })}
                      className={cn(TAP_MD, 'border border-gray-300 rounded px-2 py-1 text-base md:text-xs focus:outline-none focus:ring-1 focus:ring-blue-400')}
                    />
                    {(() => {
                      const t = formatTenure(row.start_date, today)
                      return t ? <div className="mt-0.5 text-[11px] text-gray-400">{t}</div> : null
                    })()}
                  </td>

                  {/* Remove button */}
                  <td className={`px-2 ${padY} text-right`}>
                    <button
                      type="button"
                      onClick={() => remove(i)}
                      className={cn(TAP_ICON_MD, 'inline-flex items-center justify-center text-gray-400 hover:text-red-500 text-xl px-1')}
                      aria-label="Remove"
                    >
                      ×
                    </button>
                  </td>
                </tr>
              )
            })}
            {rows.length === 0 && (
              <tr>
                <td colSpan={7} className="px-4 py-6 text-center text-sm text-gray-400">
                  No supervisors assigned. Click &ldquo;+ Add Supervisor&rdquo; to add one.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {showPromote && detachmentId && (
        <PromoteGuardModal
          detachmentId={detachmentId}
          onClose={() => setShowPromote(false)}
          onPromoted={(emp) => {
            setExtraOptions((prev) =>
              prev.some((o) => o.id === emp.id) || options.some((o) => o.id === emp.id)
                ? prev
                : [...prev, { id: emp.id, full_name: emp.full_name, employee_type: emp.targetType, guard_code: emp.guard_code ?? null, position: null, start_date: null, status: emp.status ?? null, awol_notice_sequence: null }]
            )
            // The promotion deleted every slot the guard held, this detachment's included (the saved roster re-adds it with the new title),
            // so a row already listed for them is replaced, never doubled.
            setRows((prev) => sortByPosition([
              ...prev.filter((r) => r.employee_id !== emp.id),
              {
                employee_id: emp.id,
                position: emp.targetType === 'sa' ? 'Security Assistant' : 'Supervisor Reliever',
                shift: '',
                promotion_order_label: '',
                start_date: today,
                _uid: mkUid(),
              },
            ]))
            requestDetachmentFormDirty()
          }}
        />
      )}
    </section>
  )
}
