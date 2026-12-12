'use client'
import { useId, useMemo, useState } from 'react'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { EMPLOYEE_ACTIVE_WORKFORCE_STATUSES, EMPLOYEE_ASSIGNABLE_STATUSES } from '@/lib/employee-statuses'
import type { EmployeeSearchResult } from '@/lib/employee-search'
import type { ModalGuard } from '@/lib/movements/modal-guard'
import type { QuickFileScope, QuickFileKind, PreloadedGuard } from './types'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

// The supervisor roster's employee types (app/dashboard/supervisors-portal/roster/page.tsx), the same set a supervisor may file movements for.
const SUPERVISOR_ROSTER_EMPLOYEE_TYPES = ['guard', 'supervisor', 'sa'] as const

function toModalGuard(emp: EmployeeSearchResult): ModalGuard {
  return {
    id: emp.id,
    full_name: emp.full_name,
    guard_code: emp.guard_code ?? '',
    guard_position: emp.position ?? '',
    detachment_id: emp.detachment_id ?? '',
    photo_url: emp.photo_url ?? null,
  }
}
function preloadedToModalGuard(g: PreloadedGuard): ModalGuard {
  return {
    id: g.id, full_name: g.full_name, guard_code: g.guard_code,
    guard_position: g.guard_position, detachment_id: g.detachment_id, photo_url: g.photo_url ?? null,
  }
}

export default function QuickFileGuardPicker({
  scope, kind, audience, onPick,
}: { scope: QuickFileScope; kind: QuickFileKind; audience: 'admin' | 'supervisor'; onPick: (g: ModalGuard) => void }) {
  // statusIn gates only the EmployeePicker (network) branch. The preloaded
  // branch trusts the caller's already-scoped list — a guard's status could
  // drift between roster load and modal open, but the caller owns that list.
  const statusIn = kind === 'request' ? EMPLOYEE_ASSIGNABLE_STATUSES : EMPLOYEE_ACTIVE_WORKFORCE_STATUSES

  // Scoped + preloaded → in-memory searchable list (no network).
  const preloaded = scope.mode === 'scoped' ? scope.guards : undefined
  const searchId = useId()
  const [q, setQ] = useState('')
  const filtered = useMemo(() => {
    if (!preloaded) return []
    const needle = q.trim().toLowerCase()
    const list = needle
      ? preloaded.filter((g) =>
          g.full_name.toLowerCase().includes(needle) || (g.guard_code ?? '').toLowerCase().includes(needle))
      : preloaded
    return list.slice(0, 50)
  }, [preloaded, q])

  if (preloaded) {
    return (
      <div>
        <label htmlFor={searchId} className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
          Guard <span className="text-red-500">*</span>
        </label>
        <input
          id={searchId}
          autoFocus value={q} onChange={(e) => setQ(e.target.value)}
          placeholder="Search by name or guard code…"
          className={`w-full rounded border-gray-300 text-base md:text-sm mb-2 ${TAP_ALWAYS}`}
        />
        <div className="max-h-72 overflow-y-auto rounded border border-gray-200 divide-y divide-gray-100">
          {filtered.length === 0 && <p className="px-3 py-3 text-sm text-gray-400">No guards match.</p>}
          {filtered.map((g) => (
            <button
              key={g.id} type="button" onClick={() => onPick(preloadedToModalGuard(g))}
              className={`w-full text-left px-3 py-2 text-sm hover:bg-blue-50 flex items-center justify-between gap-2 ${TAP_ALWAYS}`}
            >
              <span className="truncate"><strong>{g.full_name}</strong>{g.guard_code ? ` · ${g.guard_code}` : ''}</span>
              <span className="text-xs text-gray-400 shrink-0">{g.detachment_name ?? ''}</span>
            </button>
          ))}
        </div>
        <p className="text-xs text-gray-400 mt-2">Showing guards in your scope. Pick one to continue.</p>
      </div>
    )
  }

  // Admin universe, or scoped-by-detachment (drawer): EmployeePicker search.
  // An empty detachmentIds[] yields undefined → safe degradation to an
  // unscoped (admin-universe) search rather than a crash.
  const detachmentId = scope.mode === 'scoped' ? scope.detachmentIds[0] : undefined
  // A supervisor's movement filing is refused for anyone the roster does not list (submitMovement + "gmv: supervisor insert on roster"), so
  // do not offer office staff etc. to them; admins keep the whole universe.
  const employeeTypes = audience === 'supervisor' && kind === 'movement' ? [...SUPERVISOR_ROSTER_EMPLOYEE_TYPES] : undefined
  return (
    <div>
      <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
        Guard <span className="text-red-500">*</span>
      </label>
      <EmployeePicker
        name="quickfile_guard"
        placeholder="Search by name or guard code…"
        searchOpts={{ statusIn, ...(detachmentId ? { detachmentId } : {}), ...(employeeTypes ? { employeeTypes } : {}) }}
        inlineResults autoFocus
        recentKey={kind === 'request' ? 'request' : 'movement'}
        // Both kinds: a movement pick can lead straight into an Assignment
        // Order (the quick-file AO branch), so surfacing the training gap at
        // guard selection — one step before the form's inline warning — is
        // decision-relevant there too. Advisory only, same as everywhere.
        showTrainingBadge
        onChange={(emp) => { if (emp) onPick(toModalGuard(emp)) }}
      />
      <p className="text-xs text-gray-400 mt-2">Pick the guard. You&apos;ll set the type and details next.</p>
    </div>
  )
}
