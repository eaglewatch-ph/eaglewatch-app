import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'

const saveDARDraft = vi.hoisted(() => vi.fn())
const submitDAR = vi.hoisted(() => vi.fn())
const fetchFilingCheck = vi.hoisted(() => vi.fn())
const fetchFilingKinds = vi.hoisted(() => vi.fn())
const isOnline = vi.hoisted(() => vi.fn(() => true))
const refresh = vi.hoisted(() => vi.fn())
vi.mock('../actions', () => ({ saveDARDraft, submitDAR, requestIdofReview: vi.fn() }))
vi.mock('../template-snapshot-action', () => ({ snapshotRosterAsTemplate: vi.fn() }))
vi.mock('@/components/reports/ai-grammar/filing-fetch', () => ({ fetchFilingCheck, fetchFilingKinds, cachedFilingKindOff: () => false }))   // no cached Off: every attempt reads the (mocked) kinds
vi.mock('@/lib/offline/use-online-status', () => ({ isOnline }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }), useSearchParams: () => new URLSearchParams() }))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn() }) }))
// Heavy children are not under test; the handover panel is a minimal controlled textarea per shift.
// The matrix is reduced to one reason box per row, wired to the real updateRow.
vi.mock('../MatrixLayout', () => ({
  MatrixLayout: ({ rows, onChange }: { rows: { post_code: string; unmanned_reason?: string | null }[]; onChange: (i: number, p: object) => void }) => (
    <div>{rows.map((r, i) => (
      <textarea key={r.post_code} aria-label={`${r.post_code} reason`} value={r.unmanned_reason ?? ''} onChange={(e) => onChange(i, { unmanned_reason: e.target.value })} />
    ))}</div>
  ),
}))
vi.mock('../GuardViewLayout', () => ({ GuardViewLayout: () => null }))
vi.mock('../AreaTotals', () => ({ AreaGrandStrip: () => null, AreaGrandFoot: () => null }))
vi.mock('../ManageAreasDrawer', () => ({ ManageAreasDrawer: () => null }))
vi.mock('../UnmannedReasonDialog', () => ({ UnmannedReasonDialog: () => null }))
vi.mock('../ReliefCoverageDialog', () => ({ ReliefCoverageDialog: () => null }))
vi.mock('@/components/dar/DeadlineCountdownBanner', () => ({ DeadlineCountdownBanner: () => null }))
vi.mock('@/components/dar/LateReasonPrompt', () => ({ LateReasonPrompt: () => null }))
vi.mock('../HandoverNotesPanel', () => ({
  HandoverNotesPanel: ({ handover, onChange }: { handover: { shift: string; notes: string }[]; onChange: (h: unknown[]) => void }) => (
    <div>{handover.map((h) => (
      <textarea key={h.shift} aria-label={`${h.shift} notes`} value={h.notes} onChange={(e) => onChange(handover.map((x) => (x.shift === h.shift ? { ...x, notes: e.target.value } : x)))} />
    ))}</div>
  ),
}))

import { DARForm } from '../DARForm'

const P1 = '11111111-1111-4111-8111-111111111111'
const K1 = '55555555-5555-4555-8555-555555555555'
const roster = (over: Record<string, unknown> = {}) => [{
  post_id: P1, post_code: 'P1', post_name: 'Main Lobby', shift: 'DS', command_role: null, guard_id: null, status_code: 'absent',
  time_in: null, time_out: null, draft_or_submitted: 'draft', unmanned_reason: 'walang pumasok na guard', photo_urls: [], post_type: 'permanent',
  is_historical: false, mismatchKind: null, area_id: null, area_name: null, area_sort: null, area_color: null, ...over,
}] as never
function renderForm(over: Record<string, unknown> = {}) {
  return render(<DARForm
    detachment={{ id: 'det-1', name: 'D', dar_submit_deadline_minutes: 0, duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null, dc_day_off: null, adc_day_off: null, relief_travel_buffer_minutes: 0, md_bdo_pattern: null }}
    workDate="2026-10-01" roster={roster()} guards={[]} handover={[{ shift: 'DS', notes: 'maayos ang shift', supervisor_id: null, created_at: '' }]}
    mismatches={{ ds: 'ok', ns: 'ok' } as never} poolUpdatedAtAtLoad={null} canEdit areas={[]} posts={[]}
    detachmentWindows={{ duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null }} assignments={[]} nowMs={0} {...over}
  />)
}
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve() })
const submit = () => fireEvent.click(screen.getByRole('button', { name: /^submit dar$/i }))
const READY = { status: 'ready', items: [
  { checkId: K1, field: 'unmanned_reason', rowKey: `${P1}:DS`, original: 'walang pumasok na guard', suggested: 'No guard reported for duty.', categories: ['taglish_translation'], drift: [] },
] }

beforeEach(() => {
  vi.clearAllMocks()
  isOnline.mockReturnValue(true)
  fetchFilingKinds.mockResolvedValue(new Set(['dar']))
  submitDAR.mockResolvedValue({ ok: true })
  saveDARDraft.mockResolvedValue({ ok: true })
})

describe('DARForm — filing step', () => {
  it('F6: rows the server will certainly refuse spend NO check — unmanned row without a reason, present row without a time-in, time-out before time-in', async () => {
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
    for (const bad of [
      roster({ unmanned_reason: '   ' }),
      roster({ guard_id: 'g-1', status_code: 'present', unmanned_reason: null, time_in: null, time_out: null }),
      roster({ guard_id: 'g-1', status_code: 'present', unmanned_reason: null, time_in: '2026-10-01T10:00:00+08:00', time_out: '2026-10-01T09:00:00+08:00' }),
    ]) {
      const { unmount } = renderForm({ roster: bad })
      submit(); await flush()
      expect(fetchFilingCheck).not.toHaveBeenCalled()
      expect(submitDAR).not.toHaveBeenCalled()
      expect(screen.getByText(/requires a reason|no time in|time out at or before/i)).toBeTruthy()
      unmount()
    }
  })
  it('a draft save NEVER runs the step', async () => {
    renderForm()
    fireEvent.click(screen.getByRole('button', { name: /^save draft$/i })); await flush()
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    expect(saveDARDraft).toHaveBeenCalledTimes(1)
    expect(saveDARDraft.mock.calls[0]).toHaveLength(1)
  })
  it('submit checks the unmanned reason and the handover note, for this detachment and date', async () => {
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
    renderForm()
    submit()
    await waitFor(() => expect(submitDAR).toHaveBeenCalledTimes(1))
    const sent = fetchFilingCheck.mock.calls[0][0]
    expect(sent).toMatchObject({ kind: 'dar', surface: 'dar-admin', context: { detachmentId: 'det-1', date: '2026-10-01' } })
    expect(sent.segments).toEqual([
      { field: 'unmanned_reason', rowKey: `${P1}:DS`, text: 'walang pumasok na guard' },
      { field: 'handover_notes', rowKey: 'DS', text: 'maayos ang shift' },
    ])
    expect(submitDAR.mock.calls[0]).toHaveLength(1)      // nothing to review ⇒ the original single-argument call
  })
  it('Use ⇒ submitDAR gets the applied reason in the rows AND the grammar parameter; local state keeps the applied text for the next submit', async () => {
    fetchFilingCheck.mockResolvedValue(READY)
    renderForm()
    submit()
    fireEvent.click(await screen.findByRole('button', { name: /use suggestion/i }))
    fireEvent.click(await screen.findByRole('button', { name: /^continue$/i }))
    await waitFor(() => expect(submitDAR).toHaveBeenCalledTimes(1))
    const [payload, grammar] = submitDAR.mock.calls[0]
    expect(payload.rows[0].unmanned_reason).toBe('No guard reported for duty.')
    expect(grammar).toEqual({ token: expect.any(String), decisions: [{ checkId: K1, finalText: 'No guard reported for duty.' }] })
    // the form stays mounted after success: a SECOND submit must not resend the stale typed reason
    await waitFor(() => expect((screen.getByRole('button', { name: /^submit dar$/i }) as HTMLButtonElement).disabled).toBe(false))
    fetchFilingCheck.mockResolvedValue({ status: 'ready', items: [] })
    submit()
    await waitFor(() => expect(submitDAR).toHaveBeenCalledTimes(2))
    expect(submitDAR.mock.calls[1][0].rows[0].unmanned_reason).toBe('No guard reported for duty.')
    expect(submitDAR.mock.calls[1]).toHaveLength(1)
  })
  // MUTATION: restore `setRows(saveRows); setHandover(saveHandover)` (click-time snapshots) → both in-flight edits are reverted.
  it('text typed while the submit is in flight is NOT reverted by the success handler (functional updates on current state)', async () => {
    const two = [...(roster() as unknown as object[]), ...(roster({ post_id: '22222222-2222-4222-8222-222222222222', post_code: 'P2', post_name: 'Back Door', unmanned_reason: 'wala ring guard dito' }) as unknown as object[])]
    fetchFilingCheck.mockResolvedValue(READY)                                   // a suggestion for P1's reason only
    let finish!: (v: unknown) => void
    submitDAR.mockImplementationOnce(() => new Promise((r) => { finish = r }))
    renderForm({ roster: two })
    submit()
    fireEvent.click(await screen.findByRole('button', { name: /use suggestion/i }))
    fireEvent.click(await screen.findByRole('button', { name: /^continue$/i }))
    await waitFor(() => expect(submitDAR).toHaveBeenCalledTimes(1))
    expect(submitDAR.mock.calls[0][0].rows[0].unmanned_reason).toBe('No guard reported for duty.')
    // while the submit is in flight the writer keeps typing: another row, a handover note
    fireEvent.change(screen.getByLabelText('P2 reason'), { target: { value: 'wala ring guard dito, sarado ang pinto' } })
    fireEvent.change(screen.getByLabelText('DS notes'), { target: { value: 'maayos ang shift, may bisita' } })
    await act(async () => { finish({ ok: true }) })
    await flush()
    expect((screen.getByLabelText('P1 reason') as HTMLTextAreaElement).value).toBe('No guard reported for duty.')   // the applied text
    expect((screen.getByLabelText('P2 reason') as HTMLTextAreaElement).value).toBe('wala ring guard dito, sarado ang pinto')
    expect((screen.getByLabelText('DS notes') as HTMLTextAreaElement).value).toBe('maayos ang shift, may bisita')
  })
  // MUTATION: drop the "still shows what was submitted" check (apply to every row of prev) → the in-flight edit of P1 is overwritten.
  it("an in-flight edit of the very field the suggestion changed is the writer's newer text and stays", async () => {
    fetchFilingCheck.mockResolvedValue(READY)
    let finish!: (v: unknown) => void
    submitDAR.mockImplementationOnce(() => new Promise((r) => { finish = r }))
    renderForm()
    submit()
    fireEvent.click(await screen.findByRole('button', { name: /use suggestion/i }))
    fireEvent.click(await screen.findByRole('button', { name: /^continue$/i }))
    await waitFor(() => expect(submitDAR).toHaveBeenCalledTimes(1))
    fireEvent.change(screen.getByLabelText('P1 reason'), { target: { value: 'walang pumasok, tumawag na sa agency' } })
    await act(async () => { finish({ ok: true }) })
    await flush()
    expect((screen.getByLabelText('P1 reason') as HTMLTextAreaElement).value).toBe('walang pumasok, tumawag na sa agency')
  })
  it('Back returns to the form with the typed text; nothing is submitted', async () => {
    fetchFilingCheck.mockResolvedValue(READY)
    renderForm()
    submit()
    const btn = () => screen.getByRole('button', { name: /^submit dar$|^submitting/i }) as HTMLButtonElement
    await screen.findByRole('button', { name: /back to my report/i })
    expect(btn().disabled).toBe(true)       // the host stays busy through the whole async phase
    fireEvent.click(await screen.findByRole('button', { name: /back to my report/i })); await flush()
    expect(submitDAR).not.toHaveBeenCalled()
    expect((screen.getByLabelText('DS notes') as HTMLTextAreaElement).value).toBe('maayos ang shift')
    expect((screen.getByRole('button', { name: /^submit dar$/i }) as HTMLButtonElement).disabled).toBe(false)
  })
  it('an auto-skip (offline) submits straight away with no grammar parameter', async () => {
    isOnline.mockReturnValue(false)
    renderForm()
    submit()
    await waitFor(() => expect(submitDAR).toHaveBeenCalledTimes(1))
    expect(fetchFilingCheck).not.toHaveBeenCalled()
    expect(submitDAR.mock.calls[0]).toHaveLength(1)
  })
  it('a failed submit keeps the decision: retrying the same text does not check again', async () => {
    fetchFilingCheck.mockResolvedValue(READY)
    submitDAR.mockResolvedValueOnce({ error: 'Payroll period is closed for this date.' })
    renderForm()
    submit()
    fireEvent.click(await screen.findByRole('button', { name: /use suggestion/i }))
    fireEvent.click(await screen.findByRole('button', { name: /^continue$/i }))
    expect(await screen.findByText(/payroll period is closed/i)).toBeTruthy()
    await waitFor(() => expect((screen.getByRole('button', { name: /^submit dar$/i }) as HTMLButtonElement).disabled).toBe(false))
    submit()
    await waitFor(() => expect(submitDAR).toHaveBeenCalledTimes(2))
    expect(fetchFilingCheck).toHaveBeenCalledTimes(1)
    expect(submitDAR.mock.calls[1][1]).toEqual(submitDAR.mock.calls[0][1])   // same token, same decisions
  })
  it('a begin that THROWS never blocks the save (no grammar, plain call)', async () => {
    renderForm()
    isOnline.mockImplementationOnce(() => { throw new Error('boom') })   // thrown inside the hook's run(): begin() rejects (only that call: the post-save refresh probe also reads isOnline)
    submit()
    await waitFor(() => expect(submitDAR).toHaveBeenCalledTimes(1))
    expect(submitDAR.mock.calls[0]).toHaveLength(1)
  })
})
