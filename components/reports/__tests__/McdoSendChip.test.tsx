// @vitest-environment jsdom
// Chip and detail-panel wording (plan Task 11). Synthetic data only.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

vi.mock('@/app/dashboard/reports/securityassistant/uir/mcdo/actions', () => ({
  loadMcdoPanel: vi.fn(), sendAnyway: vi.fn(), retrySend: vi.fn(), resolveUncertain: vi.fn(), clearDuplicate: vi.fn(), sendWithoutTidy: vi.fn(),
}))
const toastError = vi.hoisted(() => vi.fn())
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn(), dismiss: vi.fn(), info: vi.fn(), warning: vi.fn() } }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))

import McdoSendChip, { mcdoChipLabel } from '../McdoSendChip'
import McdoSendPanel, { McdoPanelView, attemptLabel, TEST_SEND_LABEL, type McdoPanelData } from '../McdoSendPanel'
import { loadMcdoPanel, resolveUncertain } from '@/app/dashboard/reports/securityassistant/uir/mcdo/actions'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { SEND_STATES, HOLD_REASONS } from '@/lib/mcdo-form/types'

describe('McdoSendChip', () => {
  it.each([
    ['sent', [], 'Sent to McDo'],
    ['queued', [], 'Queued'],
    ['awaiting_ai', [], 'Waiting for AI tidy-up'],
    ['held', ['ai_failed'], "Held: AI couldn't tidy"],
    ['held', ['incident_time_suspect'], 'Held: incident time looks wrong'],
    ['held', ['store_closed'], 'Held: store closed'],
    ['held', ['no_roving_pick'], 'Held: store not picked'],
    ['skipped_repeat', [], 'Repeat — not sent'],
    ['skipped_duplicate', [], "Duplicate — already in McDo's form"],
    ['uncertain', [], 'Uncertain — check'],
    ['failed', [], 'Failed'],
    ['not_eligible', [], 'Not eligible'],
    ['skipped_franchise', [], 'Franchise store: not sent'],
  ] as const)('%s %j reads "%s"', (state, holdReasons, label) => {
    render(<McdoSendChip data={{ state, holdReasons: [...holdReasons] }} />)
    expect(screen.getByText(label)).toBeTruthy()
  })

  it('every state has a label and every hold reason has wording', () => {
    for (const s of SEND_STATES) expect(mcdoChipLabel({ state: s, holdReasons: [] }).label.length).toBeGreaterThan(0)
    for (const r of HOLD_REASONS) expect(mcdoChipLabel({ state: 'held', holdReasons: [r] }).label).toMatch(/^Held: \S/)
  })

  it('only the sent state ever reads "Sent to McDo"', () => {
    for (const s of SEND_STATES) {
      const text = mcdoChipLabel({ state: s, holdReasons: [] }).label
      expect(text === 'Sent to McDo').toBe(s === 'sent')
    }
  })

  it('shows the edited-after-sending note', () => {
    render(<McdoSendChip data={{ state: 'sent', holdReasons: [], editedAfterSend: true }} />)
    expect(screen.getByText(/edited after sending/)).toBeTruthy()
  })
})

const base: McdoPanelData = {
  state: 'queued', holdReasons: [], editedAfterSend: false, ineligibleAfterSend: false, lane: 'backlog', mappingVersion: 4,
  sentAt: null, responseId: null, isRepeat: false, receipt: null, sentPayload: null, attempts: [], events: [],
}

describe('McdoPanelView', () => {
  it('a test attempt that "succeeded" is labelled as a test send and never as Sent to McDo', () => {
    expect(attemptLabel({ target: 'test', phase: 'replied', outcome: 'sent' })).toBe(TEST_SEND_LABEL)
    render(
      <McdoPanelView
        data={{ ...base, attempts: [{ id: 'a1', target: 'test', phase: 'replied', outcome: 'sent', httpStatus: 200, startedAt: '2026-11-12T01:00:00Z', responseId: '5' }] }}
      />,
    )
    expect(screen.getByText(/Test send — not in McDo's form/)).toBeTruthy()
    expect(screen.queryByText(/Sent to McDo/)).toBeNull()
  })

  it('shows receipt, sent payload, mapping version and the edited / no-longer-approved notes', () => {
    render(
      <McdoPanelView
        data={{
          ...base,
          state: 'sent', editedAfterSend: true, ineligibleAfterSend: true, sentAt: '2026-11-12T02:00:00Z',
          receipt: { responseId: '321', source: 'sent', createdAt: '2026-11-12T02:00:01Z' },
          sentPayload: [{ question: 'STATUS OF INCIDENT', answer: 'CASE CLOSED' }],
          attempts: [{ id: 'a2', target: 'mcdo', phase: 'replied', outcome: 'sent', httpStatus: 200, startedAt: '2026-11-12T02:00:00Z', responseId: '321' }],
        }}
      />,
    )
    expect(screen.getByText(/McDo response 321/)).toBeTruthy()
    expect(screen.getByText('CASE CLOSED')).toBeTruthy()
    expect(screen.getByText('Version 4')).toBeTruthy()
    expect(screen.getAllByText(/edited after sending/).length).toBeGreaterThan(0)
    expect(screen.getByText('no longer approved after sending')).toBeTruthy()
  })
})

// #2656: the detail sheet's "Not sent — requeue" must be bound to the latest real attempt the admin saw, like the bulk bar and the
// Uncertain list's row button. Without it the RPC skips its compare and a stale sheet requeues an attempt nobody checked.
describe('McdoSendPanel "Not sent — requeue"', () => {
  beforeEach(() => { vi.clearAllMocks() })
  const attempt = (id: string, target: 'mcdo' | 'test', startedAt: string) =>
    ({ id, target, phase: 'replied', outcome: 'uncertain', httpStatus: 200, startedAt, responseId: null }) as const

  async function confirmNotSent(attempts: McdoPanelData['attempts']) {
    vi.mocked(loadMcdoPanel).mockResolvedValue({ ok: true, data: { ...base, state: 'uncertain', attempts } })
    render(<McdoSendPanel uirId="u1" isAdmin canEdit />)
    fireEvent.click(await screen.findByRole('button', { name: 'Not sent — requeue' }))
    fireEvent.click(await dialogBtn('Not sent — requeue'))
  }

  it('passes the id of the latest REAL attempt shown (a newer test send is skipped)', async () => {
    vi.mocked(resolveUncertain).mockResolvedValue({ ok: true, data: { uirId: 'u1' } } as never)
    // the panel lists attempts newest first
    await confirmNotSent([attempt('t9', 'test', '2026-11-12T03:00:00Z'), attempt('m2', 'mcdo', '2026-11-12T02:00:00Z'), attempt('m1', 'mcdo', '2026-11-12T01:00:00Z')])
    await waitFor(() => expect(resolveUncertain).toHaveBeenCalledWith('u1', { kind: 'not_sent', attemptId: 'm2' }))
  })

  it('passes null when the admin saw no real attempt, so a later attempt makes the requeue stale', async () => {
    vi.mocked(resolveUncertain).mockResolvedValue({ error: 'This report changed while you were deciding. Reload and try again.' } as never)
    await confirmNotSent([])
    await waitFor(() => expect(resolveUncertain).toHaveBeenCalledWith('u1', { kind: 'not_sent', attemptId: null }))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('This report changed while you were deciding. Reload and try again.'))
  })
})
