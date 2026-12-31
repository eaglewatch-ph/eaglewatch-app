'use client'

// "File for a guard": pick who it is for (the guards assigned here first), then his box opens on the Start.
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { EMPLOYEE_ASSIGNABLE_STATUSES } from '@/lib/employee-statuses'

export function FileForGuardDialog({ storeName, assigned, onPick, onClose }: {
  storeName: string
  assigned: { guardId: string; name: string }[]
  onPick: (guard: { id: string; name: string }) => void
  onClose: () => void
}) {
  // A post with no employee record has nothing to open.
  const linked = assigned.filter((g) => g.guardId)
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>File for a guard</DialogTitle>
          <DialogDescription>{storeName}</DialogDescription>
        </DialogHeader>
        <EmployeePicker
          name="guard"
          inlineResults
          searchOpts={{ statusIn: EMPLOYEE_ASSIGNABLE_STATUSES }}
          suggestions={linked.map((g) => ({ employeeId: g.guardId, name: g.name }))}
          suggestionsLabel="Assigned here"
          onChange={(guard) => { if (guard) onPick({ id: guard.id, name: guard.full_name }) }}
        />
      </DialogContent>
    </Dialog>
  )
}
