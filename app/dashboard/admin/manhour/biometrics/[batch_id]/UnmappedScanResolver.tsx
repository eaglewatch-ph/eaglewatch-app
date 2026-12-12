// app/dashboard/admin/manhour/biometrics/[batch_id]/UnmappedScanResolver.tsx
'use client'

import { useTransition } from 'react'
import { toast } from 'sonner'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { mapUnmappedScan } from './actions'
import { cn } from '@/lib/utils'
import { DOCUMENT_PAGE } from '@/lib/ui/page-width'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type Row = {
  id: string
  guard_code: string
  scanned_at: string
  scan_type: 'IN' | 'OUT'
  resolution_reason: 'no_employee_match' | 'ambiguous_shift' | 'employee_inactive'
}

export default function UnmappedScanResolver({
  batchId: _batchId,
  unmapped,
  canEdit = false,
}: {
  batchId: string
  unmapped: Row[]
  /** Manhour-section edit right (classification axis), computed once in the
   *  page via canEditSection. Defaults to false so a missing prop fails closed
   *  — the mapping controls drop out and the page stays a read-only list of
   *  what is still unmapped. */
  canEdit?: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()

  function onMap(rowId: string, employeeId: string | null, shift: 'DS' | 'NS' | null, action: 'map' | 'ignore') {
    // Fail closed — both entry points are hidden when !canEdit; this backstops
    // any path that isn't, and mirrors mapUnmappedScan's own denial.
    if (!canEdit) return
    startTransition(async () => {
      try {
        const res = await mapUnmappedScan(rowId, { employeeId, shift, action })
        // The server answered; mapUnmappedScan revalidates nothing: ok refreshes below, a returned error runs a refresh owed by an earlier rejected call.
        const refreshOwed = noteServerReached()
        if (res.ok) await safeRefresh({ startTransition })
        else {
          alert(res.error)
          if (refreshOwed) await safeRefresh()
        }
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'biometrics-unmapped:map')
        // The mapping may have landed with only the response lost: fixed sentence (one toast even for "Ignore all"), then re-read once.
        toast.error(actionFailureText(e, maybeDoneText('Mapping', 'saved')), { id: 'unmapped-scan-rejected' })
        if (!isSignedOutRejection(e)) await safeRefresh()
      }
    })
  }

  // Group rows by guard_code so the picker selects once per code, not once per row.
  const grouped = new Map<string, Row[]>()
  for (const r of unmapped) {
    const arr = grouped.get(r.guard_code) ?? []
    arr.push(r)
    grouped.set(r.guard_code, arr)
  }

  return (
    <div className={cn(DOCUMENT_PAGE, 'py-6')}>
      <h1 className="text-2xl font-bold mb-4">Unmapped scans</h1>
      <p className="text-stone-600 text-sm mb-6">
        {canEdit
          ? 'Match each User ID to an employee. Once mapped, the scans are reprocessed into events + violations.'
          : 'Read-only access for your classification — you can see which User IDs are still unmapped but not map them.'}
      </p>
      {[...grouped.entries()].map(([code, rows]) => (
        <div key={code} className="border border-stone-200 rounded mb-3 p-3">
          <div className="flex items-center justify-between mb-2">
            <div>
              <span className="font-mono font-medium">{code}</span>
              <span className="ml-2 text-xs text-stone-500">{rows.length} scans · {rows[0].resolution_reason}</span>
            </div>
            {canEdit && (
              <button
                onClick={() => rows.forEach(r => onMap(r.id, null, null, 'ignore'))}
                disabled={pending}
                className={cn('text-xs px-2 py-1 bg-stone-100 text-stone-700 rounded hover:bg-stone-200', TAP_MD)}
              >
                Ignore all
              </button>
            )}
          </div>
          {canEdit && (
            <EmployeePicker
              name={`emp_${code}`}
              recentKey="biometric-map"
              onChange={(emp) => emp && rows.forEach(r => onMap(r.id, emp.id, null, 'map'))}
              searchOpts={{ activeOnly: false }}
            />
          )}
        </div>
      ))}
      {grouped.size === 0 && <p className="text-stone-500">All scans are mapped.</p>}
    </div>
  )
}
