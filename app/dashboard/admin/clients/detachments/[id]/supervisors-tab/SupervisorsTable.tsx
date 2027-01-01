'use client'

// The supervisor rows of "Add Detachment": a draft that posts with the create form. A saved detachment's list is PeopleTable.
import { useEffect, useRef, useState } from 'react'
import { EmployeeCombo } from '../../EmployeeCombo'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import { densityPadY } from '@/lib/ui/density'
import { formatTenure } from '@/lib/tenure'
import { positionRank } from '@/lib/allowance/types'
import EmployeeStatusPill from '@/components/status/EmployeeStatusPill'
import { cn } from '@/lib/utils'
import { requestDetachmentFormDirty } from '@/lib/detachments/form-dirty'
import type { RosterRow } from '../../new/initial-setup'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { COMMON_LABELS, PositionOptions } from '@/components/employees/position-options'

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

interface DraftSupervisor {
  employee_id: string
  position: string | null
  shift: string | null
  promotion_order_label: string | null
  /** "Supervisor since" (supervisor_profiles.start_date). */
  start_date: string | null
}

// Internal row carries a stable client-only uid so React keys survive the
// live position-sort below — without it, index keys would scramble the
// EmployeeCombo's internal state (and focus) when rows reorder.
type Row = DraftSupervisor & { _uid: string; _autoSa?: boolean; _personDate?: boolean }

// Sort by the canonical position order (DC → ADC → Supervisor → Supervisor
// Reliever → Safety Marshal → Security Assistant → unknown). JS sort is
// stable, so rows sharing a position keep their relative order.
function sortByPosition(rs: Row[]): Row[] {
  return [...rs].sort((a, b) => positionRank(a.position) - positionRank(b.position))
}

interface Props {
  /** A picked person must have a position (native validity on the select). */
  requirePosition?: boolean
  /** Told the rows as they change. Pass a stable function. */
  onRowsChange?: (rows: RosterRow[]) => void
  options: SupervisorOption[]
  /** Today in PHT (YYYY-MM-DD) — defaults a new row's Start Date + drives the
   *  tenure badge. Passed from the server so it's stable across SSR/hydration. */
  today: string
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

export default function SupervisorsTable({ options, today, requirePosition = false, onRowsChange }: Props) {
  const uidCounter = useRef(0)
  const mkUid = () => `row-${uidCounter.current++}`
  const [rows, setRows] = useState<Row[]>(() => [{ employee_id: '', position: '', shift: '', promotion_order_label: '', start_date: today, _uid: mkUid() }])
  const { tableDensity } = useDisplayPrefs()
  const padY = densityPadY(tableDensity, 'py-2.5')

  useEffect(() => {
    onRowsChange?.(rows.map((r) => ({
      employee_id: r.employee_id,
      position: r.position,
      employee_type: options.find((o) => o.id === r.employee_id)?.employee_type,
    })))
  }, [rows, options, onRowsChange])

  // Re-sort by position whenever a position changes, so the table always reads
  // in command order. Other edits (shift, label, start date) don't reorder.
  function updateRow(i: number, patch: Partial<DraftSupervisor>) {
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
    const picked = options.find((o) => o.id === id)
    setRows((prev) => {
      const fillSa = picked?.employee_type === 'sa' && !prev[i]?.position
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

  return (
    <section className="bg-white border border-gray-200 rounded-xl overflow-hidden">
      <div className="px-4 py-3 bg-gray-50 border-b border-gray-200 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-gray-800">Supervisors / Security Assistants</h2>
          <p className="text-xs text-gray-500 mt-0.5">Who is assigned to this detachment, and in what role.</p>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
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
              const available = options.filter(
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
                        {/* The date on file for this person as shown, so the save can tell that it changed meanwhile. */}
                        <input type="hidden" name="supervisor_since_expected" value={options.find((o) => o.id === row.employee_id)?.start_date ?? ''} />
                      </>
                    )}
                  </td>

                  {/* Status (live employee status of the selected person) */}
                  <td className={`px-4 ${padY} whitespace-nowrap`}>
                    {(() => {
                      const opt = options.find((o) => o.id === row.employee_id)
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

    </section>
  )
}
