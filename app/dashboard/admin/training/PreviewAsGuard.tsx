'use client'

import { useState } from 'react'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import type { EmployeeSearchResult } from '@/lib/employee-search'

// Lets an admin open the guard portal exactly as a chosen guard sees it
// (read-only). Opens /dashboard/training?as=<employeeId> in a new tab — the
// portal server-gates the ?as= param to admins and disables all writes.
export function PreviewAsGuard() {
  const [emp, setEmp] = useState<EmployeeSearchResult | null>(null)
  return (
    <Panel title="Preview the guard portal">
      <p className="text-sm text-muted-foreground">
        Pick a guard to see the portal exactly as they do — read-only (no progress is changed).
      </p>
      <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-start">
        <div className="min-w-0 flex-1">
          <EmployeePicker name="preview-guard" placeholder="Search a guard by name or code…"
            onChange={setEmp} recentKey="training-preview" />
        </div>
        <Button
          type="button"
          variant="outline"
          className={cn(TAP_MD, 'shrink-0')}
          disabled={!emp}
          onClick={() => { if (emp) window.open(`/dashboard/training?as=${emp.id}`, '_blank', 'noopener') }}
        >
          Preview as guard
        </Button>
      </div>
    </Panel>
  )
}
