import { describe, expect, it } from 'vitest'
import { analyzeFile } from '@/__tests__/helpers/action-calls'

// Sweep 3c (light pages) — one render per click. DROP actions' callers repaint on
// every path where the action may have written, so the action must never reach
// revalidatePath (directly or through a same-module helper). KEEP rows have no
// refreshing caller (optimistic local state) or redirect.
type Spec = { file: string; drop: string[]; keep?: string[] }

const SPECS: Spec[] = [
  { file: 'app/dashboard/admin/anomalies/closed-store-active-guards/actions.ts', drop: ['bulkReassignClosedStoreGuards', 'undoBulkReassignClosedStore'] },
  { file: 'app/dashboard/admin/anomalies/duplicate-stores/actions.ts', drop: ['dismissDuplicatePair', 'undismissDuplicatePair'] },
  { file: 'app/dashboard/admin/anomalies/guards-terminated-detachment/actions.ts', drop: ['bulkReassignTerminatedGuards', 'undoBulkReassignTerminated'] },
  { file: 'app/dashboard/admin/anomalies/misfiled-guards/actions.ts', drop: ['reassignMisfiledGuards', 'undoReassignMisfiled'] },
  { file: 'app/dashboard/admin/anomalies/permanent-out-supervisor/actions.ts', drop: ['clearPermanentOutAssignments'] },
  { file: 'app/dashboard/admin/audit-log/purge-actions.ts', drop: ['purgeAuditLogOlderThan'] },
  { file: 'app/dashboard/admin/settings/allowance-tiers/actions.ts', drop: ['saveTierVersion', 'saveSupportRates'] },
  {
    file: 'app/dashboard/admin/reports/post-inspections/actions.ts',
    drop: ['updateInspectionConfig', 'replaceRoundWindows', 'createQuadrant', 'renameQuadrant', 'moveQuadrant', 'deleteQuadrant',
      'addPostToQuadrant', 'removePostFromQuadrant', 'createAssignment', 'updateAssignment', 'deleteAssignment'],
    keep: ['createInspectionConfig'],
  },
  { file: 'app/dashboard/supervisors-portal/expiring-files/actions.ts', drop: ['submitDoc201Renewal', 'withdrawDoc201Renewal'] },
  { file: 'app/dashboard/supervisors-portal/notifications/actions.ts', drop: ['markNotificationRead', 'markNotificationDismissed'] },
  { file: 'app/dashboard/documents/actions.ts', drop: ['submitMyDoc201Renewal', 'withdrawMyDoc201Renewal'] },
  { file: 'app/dashboard/training/exam/actions.ts', drop: [], keep: ['submitExamAttempt'] },
  { file: 'app/dashboard/admin/human-resources/experience/awards/actions.ts', drop: ['markPrepared', 'markAwarded', 'markSkipped', 'revertMilestoneAwards', 'revertMilestoneAward'] },
  { file: 'app/dashboard/admin/human-resources/experience/drain-calibration/actions.ts', drop: ['setDrainOverride', 'clearDrainOverride'] },
  { file: 'app/dashboard/admin/clients/detachments/maintenance/idof-import/actions.ts', drop: ['commitIdofImport', 'revertIdofImport'] },
  {
    file: 'app/dashboard/admin/clients/detachments/maintenance/data-completeness/actions.ts',
    drop: ['importDetachmentFields'], keep: ['bulkPatchDetachmentFields', 'confirmDtrFilingStart'],
  },
  { file: 'app/dashboard/admin/clients/detachments/maintenance/data-completeness/store-actions.ts', drop: [], keep: ['patchStoreFields', 'bulkPatchStoreFields'] },
  { file: 'app/dashboard/admin/deployment/awol-notices/addresses/actions.ts', drop: ['commitAddressImport'] },
  { file: 'app/dashboard/admin/deployment/awol-notices/backfill/actions.ts', drop: ['commitAwolBackfill'] },
  { file: 'app/dashboard/admin/reports/ci-email-coverage/actions.ts', drop: ['updateClientCiEmails'] },
]

for (const s of SPECS) {
  describe(s.file, () => {
    const m = analyzeFile(s.file)
    for (const a of s.drop) it(`${a} never reaches revalidatePath`, () => expect(m.reaches(a, 'revalidatePath')).toBe(false))
    for (const a of s.keep ?? []) it(`${a} keeps its revalidate`, () => expect(m.reaches(a, 'revalidatePath')).toBe(true))
  })
}
