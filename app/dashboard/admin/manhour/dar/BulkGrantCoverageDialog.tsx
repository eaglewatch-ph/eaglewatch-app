// app/dashboard/admin/manhour/dar/BulkGrantCoverageDialog.tsx
'use client';

import { useState } from 'react';
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { TAP_MD } from '@/lib/ui/tap-target';
import EmployeePicker from '@/components/pickers/EmployeePicker';
import { grantCoverageBulk } from '@/app/dashboard/admin/clients/detachments/[id]/dar-coverage-actions';

export function BulkGrantCoverageDialog({
  open,
  onClose,
  detachmentIds,
  onSuccess,
}: {
  open: boolean;
  onClose: () => void;
  detachmentIds: string[];
  onSuccess: (count: number) => void;
}) {
  const [employeeId, setEmployeeId] = useState('');
  const [from, setFrom] = useState('');
  const [until, setUntil] = useState('');
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const canSubmit = employeeId && from && until && !pending;

  const onSubmit = async () => {
    setErr(null); setPending(true);
    const res = await grantCoverageBulk({
      detachmentIds,
      coveringEmployeeId: employeeId,
      from, until,
      reason: reason || null,
    });
    setPending(false);
    if ('error' in res) setErr(res.error);
    else {
      onSuccess(res.count);
      onClose();
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Grant coverage to {detachmentIds.length} detachment(s)</DialogTitle>
        </DialogHeader>
        <div className="space-y-3 py-2">
          <EmployeePicker
            name="bulk_covering_employee_id"
            recentKey="dar-covering"
            defaultValue={employeeId}
            onChange={(emp) => setEmployeeId(emp?.id ?? '')}
            placeholder="Select covering supervisor…"
          />
          <div className="flex gap-2">
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)}
              className={cn('border rounded px-2 py-1 text-base md:text-sm flex-1', TAP_MD)} />
            <input type="date" value={until} onChange={(e) => setUntil(e.target.value)}
              className={cn('border rounded px-2 py-1 text-base md:text-sm flex-1', TAP_MD)} />
          </div>
          <input type="text" value={reason} onChange={(e) => setReason(e.target.value)}
            placeholder="Reason (optional)"
            className={cn('border rounded px-2 py-1 text-base md:text-sm w-full', TAP_MD)} />
          {err && <p className="text-sm text-rose-700">{err}</p>}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} className={TAP_MD}>Cancel</Button>
          <Button onClick={onSubmit} disabled={!canSubmit} className={TAP_MD}>
            {pending ? 'Granting…' : `Grant to ${detachmentIds.length}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
