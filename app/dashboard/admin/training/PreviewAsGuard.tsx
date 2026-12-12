'use client'

import { useState } from 'react'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { Button } from '@/components/ui/button'
import type { EmployeeSearchResult } from '@/lib/employee-search'

// Lets an admin open the guard portal exactly as a chosen guard sees it
// (read-only). Opens /dashboard/training?as=<employeeId> in a new tab — the
// portal server-gates the ?as= param to admins and disables all writes.
export function PreviewAsGuard() {
  const [emp, setEmp] = useState<EmployeeSearchResult | null>(null)
  return (
    <div className="rounded-xl border bg-white p-4 space-y-2">
      <p className="text-sm font-medium text-slate-700">Preview the guard portal</p>
      <p className="text-xs text-slate-500">
        Pick a guard to see the portal exactly as they do — read-only (no progress is changed).
      </p>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
        <div className="flex-1">
          <EmployeePicker name="preview-guard" placeholder="Search a guard by name or code…"
            onChange={setEmp} recentKey="training-preview" />
        </div>
        <Button
          type="button"
          className="min-h-[44px] shrink-0"
          disabled={!emp}
          onClick={() => { if (emp) window.open(`/dashboard/training?as=${emp.id}`, '_blank', 'noopener') }}
        >
          Preview as guard
        </Button>
      </div>
    </div>
  )
}
