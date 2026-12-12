// app/dashboard/admin/manhour/dar/DarBulkActionsBar.tsx
'use client';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { TAP_MD } from '@/lib/ui/tap-target';

export function DarBulkActionsBar({
  selectedCount,
  onClear,
  onSendDcReminder,
  onRequestIdofReview,
  onExportCsv,
  onBulkEnroll,
  onBulkGrantCoverage,
  canEdit = false,
  canEditClients = false,
}: {
  selectedCount: number;
  onClear: () => void;
  onSendDcReminder: () => void;
  onRequestIdofReview: () => void;
  onExportCsv: () => void;
  onBulkEnroll: () => void;
  onBulkGrantCoverage: () => void;
  /** Manhour-section edit right — gates Send DC reminder + Request IDOF review
   *  (bulkSendDcReminder / bulkRequestIdofReview carry
   *  requireSectionEdit('manhour')). Defaults false so a missing prop fails
   *  closed. */
  canEdit?: boolean;
  /** Clients-section edit right — gates Bulk enroll + Grant coverage, whose
   *  actions live under clients/detachments and carry
   *  requireSectionEdit('clients'). Defaults false. */
  canEditClients?: boolean;
}) {
  if (selectedCount === 0) return null;
  // Export CSV is client-side only, so the bar stays useful (and selection
  // stays meaningful) even when both edit flags are false.
  return (
    <section className="sticky bottom-4 z-10 rounded-lg bg-zinc-900 text-white px-4 py-3 flex flex-wrap items-center gap-3 shadow-lg">
      <span className="font-medium">{selectedCount} selected</span>
      {canEdit && (
        <>
          <Button type="button" variant="secondary" size="sm" onClick={onSendDcReminder} className={TAP_MD}>
            Send DC reminder
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={onRequestIdofReview} className={TAP_MD}>
            Request IDOF review
          </Button>
        </>
      )}
      {canEditClients && (
        <>
          <Button type="button" variant="secondary" size="sm" onClick={onBulkEnroll} className={TAP_MD}>
            Bulk enroll
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={onBulkGrantCoverage} className={TAP_MD}>
            Grant coverage…
          </Button>
        </>
      )}
      <Button type="button" variant="secondary" size="sm" onClick={onExportCsv} className={TAP_MD}>
        Export CSV
      </Button>
      {!canEdit && !canEditClients && (
        <span className="text-xs text-zinc-300 italic">Read-only — export only</span>
      )}
      <Button type="button" variant="ghost" size="sm" onClick={onClear} className={cn('text-white hover:bg-zinc-700 ml-auto', TAP_MD)}>
        Clear
      </Button>
    </section>
  );
}
