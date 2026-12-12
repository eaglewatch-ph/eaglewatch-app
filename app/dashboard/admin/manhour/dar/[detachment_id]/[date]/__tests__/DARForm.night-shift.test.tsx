import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'

const { snapshot, saveDraft, submitDar, refresh } = vi.hoisted(() => ({ snapshot: vi.fn(), saveDraft: vi.fn(), submitDar: vi.fn(), refresh: vi.fn() }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
vi.mock('../template-snapshot-action', () => ({
  snapshotRosterAsTemplate: (...a: unknown[]) => snapshot(...a),
}))
vi.mock('../actions', () => ({
  saveDARDraft: (...a: unknown[]) => saveDraft(...a),
  submitDAR: (...a: unknown[]) => submitDar(...a),
  requestIdofReview: vi.fn(),
}))
// Heavy children are stubbed; the toolbar, action bar and the confirm dialog are the real thing.
vi.mock('../MatrixLayout', () => ({ MatrixLayout: () => null }))
vi.mock('../GuardViewLayout', () => ({ GuardViewLayout: () => null }))
vi.mock('../HandoverNotesPanel', () => ({ HandoverNotesPanel: () => null }))
vi.mock('../AreaTotals', () => ({ AreaGrandStrip: () => null, AreaGrandFoot: () => null }))
vi.mock('../ManageAreasDrawer', () => ({ ManageAreasDrawer: () => null }))
vi.mock('../UnmannedReasonDialog', () => ({ UnmannedReasonDialog: () => null }))
vi.mock('../ReliefCoverageDialog', () => ({ ReliefCoverageDialog: () => null }))
vi.mock('@/components/dar/DeadlineCountdownBanner', () => ({ DeadlineCountdownBanner: () => null }))
vi.mock('@/components/dar/LateReasonPrompt', () => ({ LateReasonPrompt: () => null }))

import { DARForm } from '../DARForm'

const detachment = {
  id: 'det-1', name: 'Store A', dar_submit_deadline_minutes: 0,
  duty_ds_start: '08:00', duty_ds_end: '20:00', duty_ns_start: '20:00', duty_ns_end: '08:00',
  dc_day_off: null, adc_day_off: null, relief_travel_buffer_minutes: 0, md_bdo_pattern: null,
}

const nsRow = {
  post_id: 'p1', post_code: 'P1', post_name: 'Main gate', shift: 'NS' as const, command_role: null,
  guard_id: 'g1', status_code: 'P', time_in: '20:00', time_out: '08:00', draft_or_submitted: 'draft' as const,
  post_type: 'permanent' as const, is_historical: false, mismatchKind: null, area_id: null, area_name: null,
}
const dsRow = { ...nsRow, post_id: 'p2', shift: 'DS' as const, time_in: '08:00', time_out: '20:00' }

const renderWith = (roster: unknown[]) => render(
  <DARForm
    detachment={detachment}
    workDate="2026-10-06"
    roster={roster as never}
    guards={[]}
    handover={[]}
    mismatches={{ ds: 'ok', ns: 'ok' } as never}
    poolUpdatedAtAtLoad={null}
    canEdit
    areas={[]}
    posts={[]}
    detachmentWindows={{ duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null }}
    assignments={[]}
    nowMs={Date.parse('2026-10-06T00:00:00Z')}
  />,
)

beforeEach(() => { saveDraft.mockResolvedValue({ ok: true }); submitDar.mockResolvedValue({ ok: true }) })
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('DARForm — schedule pre-fill times are saved as a shift pair', () => {
  // MUTATION: anchor each end on its own (normalizeTimeForSave per end) -> red (the NS time_out lands on the work date, BEFORE time_in).
  it('a night-shift pre-fill ends on the next day; a day shift stays on the work date', async () => {
    renderWith([nsRow, dsRow])
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(1))
    const rows = (saveDraft.mock.calls[0][0] as { rows: Array<{ post_id: string; time_in: string | null; time_out: string | null }> }).rows
    expect(rows.find(r => r.post_id === 'p1')).toMatchObject({ time_in: '2026-10-06T20:00:00+08:00', time_out: '2026-10-07T08:00:00+08:00' })
    expect(rows.find(r => r.post_id === 'p2')).toMatchObject({ time_in: '2026-10-06T08:00:00+08:00', time_out: '2026-10-06T20:00:00+08:00' })
  })

  // MUTATION: per-end times in the submit precheck (darSubmitPrecheck input) -> red (refused as "ends before start", submitDAR never called).
  it('Submit DAR sends the same pair (a mixed picked start + pre-filled end rolls only the bare end)', async () => {
    renderWith([{ ...nsRow, time_in: '2026-10-06T20:30:00+08:00' }])
    fireEvent.click(screen.getByRole('button', { name: 'Submit DAR' }))
    await waitFor(() => expect(submitDar).toHaveBeenCalledTimes(1))
    expect((submitDar.mock.calls[0][0] as { rows: unknown[] }).rows[0]).toMatchObject({ time_in: '2026-10-06T20:30:00+08:00', time_out: '2026-10-07T08:00:00+08:00' })
  })

  it('a time the admin already picked (ISO) is sent exactly as set', async () => {
    renderWith([{ ...nsRow, time_in: '2026-10-06T21:15:00+08:00', time_out: '2026-10-07T06:45:00+08:00' }])
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(saveDraft).toHaveBeenCalledTimes(1))
    expect((saveDraft.mock.calls[0][0] as { rows: unknown[] }).rows[0]).toMatchObject({ time_in: '2026-10-06T21:15:00+08:00', time_out: '2026-10-07T06:45:00+08:00' })
  })
})
