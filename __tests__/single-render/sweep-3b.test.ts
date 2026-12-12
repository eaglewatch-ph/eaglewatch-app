import { beforeEach, describe, expect, it, vi } from 'vitest'
import { analyzeFile } from '@/__tests__/helpers/action-calls'

// Sweep 3b — one render per click. DROP actions' callers repaint on every path
// where the action may have written, so the action must not reach revalidatePath
// (directly or via a same-module helper) and must pass revalidate:false to
// submitMovement / transitionMovement, which revalidate by default. KEEP rows
// have no refreshing caller (or redirect). OPT_IN actions revalidate only when the pushing caller
// passes { revalidate: true }; refreshing callers use the default (off) and keep one render.
type Spec = { file: string; drop: string[]; keep?: string[]; optIn?: string[]; flagged?: Array<[action: string, callee: string]> }
const GM = 'app/dashboard/admin/deployment/guard-movement'
const SPECS: Spec[] = [
  { file: `${GM}/tracker/mark-returned-actions.ts`, drop: ['bulkMarkReturned'], flagged: [['bulkMarkReturned', 'submitMovement']] },
  { file: `${GM}/tracker/backfill-actions.ts`, drop: ['bulkBackfillMovements'], flagged: [['bulkBackfillMovements', 'submitMovement']] },
  { file: `${GM}/import/actions.ts`, drop: ['commitMovementImport'], flagged: [['commitMovementImport', 'submitMovement']] },
  {
    file: `${GM}/actions.ts`,
    drop: ['adminSubmitMovement', 'createAOLikeMovement', 'updateMovementTypedFields', 'updateMovementReport',
      'returnBorrowedMovement', 'extendBorrowedReturn'],
    keep: ['updateReviewerNotes'],
    optIn: ['deleteMovementReport'],
    flagged: [['adminSubmitMovement', 'submitMovement'], ['createAOLikeMovement', 'transitionMovement']],
  },
  {
    file: 'app/dashboard/admin/non-conforming-tags/actions.ts',
    drop: ['resolveNonConformingTag', 'reopenNonConformingTag', 'deleteNonConformingTag', 'resolveNonConformingTagsBulk',
      'deleteNonConformingTagsBulk', 'createLabel', 'updateLabel', 'deleteLabel'],
    keep: ['createNonConformingTag', 'updateNonConformingTag', 'createRehireClearanceTag'],
  },
  {
    file: 'app/dashboard/admin/master-lists/stores/bulk-drift-actions.ts',
    drop: ['undoBulkResolveDrift'],
    // matchIdofHours / saveDutyShift revalidate by default (their other callers don't refresh);
    // the bulk modal refreshes once after the batch, so each per-item call opts out.
    // restoreIdofHours (undo) likewise: doUndoIdof router.refresh()es after the batch.
    flagged: [['bulkResolveDrift', 'matchIdofHours'], ['bulkResolveDrift', 'saveDutyShift'], ['undoMatchIdofHours', 'restoreIdofHours']],
  },
  { file: 'app/dashboard/admin/deployment/demand/actions.ts', drop: ['snapshotNow'] },
  {
    file: 'app/dashboard/admin/deployment/accessibility/travel-actions.ts',
    drop: ['askToReconfirm', 'acceptComputedGrade', 'geocodeTravelRow', 'geocodeUngraded', 'recomputeTravelRoute', 'dismissAddressFix', 'undismissAddressFix'],
  },
  { file: 'app/dashboard/admin/reports/post-inspections/findings/actions.ts', drop: ['setFindingStatus', 'runFindingsBackfill', 'bulkSetFindingStatus', 'undoFindingStatus', 'escalateFindingToIas'] },
  {
    file: 'app/dashboard/reports/securityassistant/critical-incident/actions.ts',
    drop: ['resendIncidentEmailToLastRecipients', 'bulkReopenIncidents', 'reassignIncidents', 'bulkUpdateIncidentStatus', 'updateIncidentStatus'],
    keep: ['updateSACriticalIncident', 'submitSACriticalIncident'],
  },
  { file: 'app/dashboard/reports/securityassistant/critical-incident/assign-actions.ts', drop: ['setIncidentSharedAudience'] },
  { file: 'app/dashboard/admin/manhour/archive/actions.ts', drop: ['voidDocument', 'recordUploadedDocument'] },
  {
    file: 'app/dashboard/admin/deployment/awol-notices/batch/actions.ts',
    drop: ['generateBatchLetters', 'approveBatch'], keep: ['encodeRegistryReceipts'], flagged: [['approveBatch', 'submitMovement']],
  },
  { file: 'app/dashboard/admin/manhour/biometrics/[batch_id]/actions.ts', drop: ['rerunReconciliation'] },
  { file: 'app/dashboard/reports/securityassistant/mcdonalds/exam-summary/actions.ts', drop: ['setClientExamPeriodOpen'], keep: ['saveClientExamCell'] },
]

for (const s of SPECS) {
  describe(s.file, () => {
    const m = analyzeFile(s.file)
    // A typo'd / renamed name would make "never reaches" pass vacuously (reaches() throws on
    // an unknown action, but only inside the test) — assert every listed name is a real export.
    it('every listed action is an exported action of this file', () => {
      const listed = [...s.drop, ...(s.keep ?? []), ...(s.optIn ?? []), ...(s.flagged ?? []).map(([a]) => a)]
      expect(listed.filter((a) => !m.actions.includes(a))).toEqual([])
    })
    for (const a of s.drop) it(`${a} never reaches revalidatePath`, () => expect(m.reaches(a, 'revalidatePath')).toBe(false))
    for (const a of s.keep ?? []) it(`${a} keeps its revalidate`, () => expect(m.reaches(a, 'revalidatePath')).toBe(true))
    for (const a of s.optIn ?? []) it(`${a} reaches revalidatePath only through its opt-in`, () => expect(m.reaches(a, 'revalidatePath')).toBe(true))
    for (const [a, callee] of s.flagged ?? []) {
      it(`${a} passes revalidate:false to every ${callee} call`, () => {
        const calls = m.callsTo(a, callee)
        expect(calls.length).toBeGreaterThan(0)
        expect(calls.every((c) => c.revalidateFalse)).toBe(true)
      })
    }
  })
}

// deleteMovementReport: DeleteMovementButton (redirect) pushes and owes a revalidate on Next 16;
// MovementRowActions and the no-redirect button router.refresh(), so the default stays off.
const dm = vi.hoisted(() => ({ revalidatePath: vi.fn(), deleteError: null as { message: string; code?: string } | null, deleteStatus: 409, zeroRows: false }))
vi.mock('next/cache', () => ({ revalidatePath: dm.revalidatePath }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true })),
  requireSectionEdit: vi.fn(async () => ({ ok: true })),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => ({ isSuperAdmin: true })), canViewSection: vi.fn(), canEditSection: vi.fn(),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/movements/submit', () => ({ submitMovement: vi.fn() }))
vi.mock('@/lib/movements/status-transitions', () => ({ transitionMovement: vi.fn(), statusForMovement: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(async () => undefined), AUDIT_ACTIONS: { movement: { delete: 'x' } } }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    // The delete is the gm_delete_movement rpc (#2900): {status:'deleted'} on success, {status:'not_found'} for 0 rows.
    rpc: async () => ({
      data: dm.deleteError ? null : dm.zeroRows ? { status: 'not_found' } : { status: 'deleted', photo_urls: [] },
      error: dm.deleteError,
      status: dm.deleteStatus,
    }),
    from: () => {
      const q: Record<string, unknown> = {}
      for (const m of ['delete', 'eq', 'select']) q[m] = () => q
      // The pre-read row (the lost-response re-read finds no row: the delete committed).
      q.maybeSingle = async () => ({ data: { photo_urls: [] }, error: null })
      return q
    },
    storage: { from: () => ({ remove: async () => ({}) }) },
  }),
}))

describe('deleteMovementReport revalidate opt-in (behaviour)', () => {
  beforeEach(() => { dm.revalidatePath.mockClear(); dm.deleteError = null; dm.zeroRows = false; dm.deleteStatus = 409 })

  it('default call succeeds and does NOT revalidate (refreshing callers keep one render)', async () => {
    const { deleteMovementReport } = await import('@/app/dashboard/admin/deployment/guard-movement/actions')
    expect(await deleteMovementReport('m1')).toEqual({ ok: true })
    expect(dm.revalidatePath).not.toHaveBeenCalled()
  })

  it('{ revalidate: false } behaves like the default', async () => {
    const { deleteMovementReport } = await import('@/app/dashboard/admin/deployment/guard-movement/actions')
    expect(await deleteMovementReport('m1', { revalidate: false })).toEqual({ ok: true })
    expect(dm.revalidatePath).not.toHaveBeenCalled()
  })

  it('{ revalidate: true } succeeds and revalidates the guard-movement path once', async () => {
    const { deleteMovementReport } = await import('@/app/dashboard/admin/deployment/guard-movement/actions')
    expect(await deleteMovementReport('m1', { revalidate: true })).toEqual({ ok: true })
    expect(dm.revalidatePath).toHaveBeenCalledTimes(1)
    expect(dm.revalidatePath).toHaveBeenCalledWith('/dashboard/admin/deployment/guard-movement')
  })

  it('a failed delete never revalidates, even with the opt-in', async () => {
    const { deleteMovementReport } = await import('@/app/dashboard/admin/deployment/guard-movement/actions')
    dm.deleteError = { message: 'denied', code: '42501' }
    // #2014 R1-F2: the database text never reaches the client; a failed delete returns fixed copy.
    expect(await deleteMovementReport('m1', { revalidate: true })).toEqual({
      ok: false,
      error: 'Could not delete the movement report — nothing was changed. Try again.',
    })
    expect(dm.revalidatePath).not.toHaveBeenCalled()
  })

  it('a lost delete response (status 0, no code) is outcome-unknown, flagged uncertain, and never revalidates (R2-B1)', async () => {
    const { deleteMovementReport } = await import('@/app/dashboard/admin/deployment/guard-movement/actions')
    dm.deleteError = { message: 'TypeError: fetch failed', code: '' }
    dm.deleteStatus = 0
    expect(await deleteMovementReport('m1', { revalidate: true })).toEqual({
      ok: false,
      uncertain: true,
      error: "We couldn't confirm the movement report was deleted. Refresh the page to check before trying again.",
    })
    expect(dm.revalidatePath).not.toHaveBeenCalled()
  })

  it('a delete that hit 0 rows (already gone, or RLS hid it) is not a success and never revalidates', async () => {
    const { deleteMovementReport } = await import('@/app/dashboard/admin/deployment/guard-movement/actions')
    dm.zeroRows = true
    for (const opts of [undefined, { revalidate: true }]) {
      expect(await deleteMovementReport('m1', opts)).toEqual({
        ok: false,
        error: 'That movement report was already deleted or you no longer have access to it. Refresh the page.',
      })
    }
    expect(dm.revalidatePath).not.toHaveBeenCalled()
  })
})

it('dead actions are gone', () => {
  expect(analyzeFile('app/dashboard/admin/deployment/demand/actions.ts').actions).not.toContain('updateDemandRemarks')
  expect(analyzeFile('app/dashboard/admin/deployment/accessibility/travel-actions.ts').actions).not.toContain('askToReconfirmMany')
})
