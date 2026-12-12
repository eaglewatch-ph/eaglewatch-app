// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'

const submitPayrollForApproval = vi.fn()
vi.mock('@/app/dashboard/reports/securityassistant/payroll/actions', () => ({
  ensureSaPayrollDmc: vi.fn(async () => ({ id: 'dmc-1' })),
  saveCellOverride: vi.fn(async () => ({})),
  submitPayrollForApproval: (...a: unknown[]) => submitPayrollForApproval(...a),
  setCoverupReview: vi.fn(async () => ({})),
}))

// PR 4b: the refusal panel and the grid read the page's RequestStatesProvider. These older tests are about the panel / grid
// themselves, so they mount a provider for a viewer who is not the SA (no request controls): their assertions are unchanged.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/app/dashboard/reports/securityassistant/payroll/correction-request-actions', () => ({
  requestSoundoffCorrection: vi.fn(), cancelCorrectionRequest: vi.fn(), previewMyCorrection: vi.fn(async () => ({ ok: true, cells: [] })),
}))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/correction-actions', () => ({
  previewSoundoffCorrection: vi.fn(), applySoundoffCorrection: vi.fn(), previewWaitingCorrection: vi.fn(), applyWaitingCorrection: vi.fn(),
}))
import { RequestStatesProvider } from '@/components/reports/sa-payroll/RequestCorrection'
import type { ReactNode } from 'react'
const Req = ({ children }: { children: ReactNode }) => (
  <RequestStatesProvider initial={{}} requestsKnown canRequest={false} ownKnown saName="Maria Cruz" nowMs={Date.parse('2026-05-07T00:00:00Z')}>{children}</RequestStatesProvider>
)

import SubmitForApproval from '@/app/dashboard/reports/securityassistant/payroll/SubmitForApproval'
import SubmitRefusalPanel from '@/app/dashboard/reports/securityassistant/payroll/SubmitRefusalPanel'
import PayrollGrid from '@/app/dashboard/reports/securityassistant/payroll/PayrollGrid'
import type { PayrollGrid as GridType } from '@/lib/sa-payroll/grid-builder'
import { openDutyRefusalMessage } from '@/lib/sa-payroll/submit-outcome'

afterEach(cleanup)

describe('SubmitForApproval', () => {
  it('stays ENABLED with open duties (the server refuses and explains)', () => {
    render(<SubmitForApproval openDutyCount={3} opensOn={null} periodStart="2026-05-01" periodEnd="2026-05-15" isPending={false} onConfirm={vi.fn()} />)
    const btn = screen.getByRole('button', { name: 'Submit for approval' })
    expect(btn).not.toBeDisabled()
    expect(screen.getByText(/3 incomplete duties — Submit will be refused/)).toBeInTheDocument()
  })
  it('confirm dialog still guards the submit', async () => {
    const onConfirm = vi.fn()
    render(<SubmitForApproval openDutyCount={0} opensOn={null} periodStart="2026-05-01" periodEnd="2026-05-15" isPending={false} onConfirm={onConfirm} />)
    fireEvent.click(screen.getByRole('button', { name: 'Submit for approval' }))
    fireEvent.click(await dialogBtn('Submit'))
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })
})

const duties = [
  { id: 's9', kind: 'unpaired_start' as const, at: '2026-05-06T00:10:00Z', workDate: '2026-05-06' },
  { id: null, kind: 'orphan_end' as const, at: '2026-05-20T10:00:00Z', workDate: '2026-05-20' },
]

describe('SubmitRefusalPanel', () => {
  it('lists every refused duty with PHT time and the right wording', () => {
    render(<Req><SubmitRefusalPanel duties={duties} gridDates={['2026-05-06']} /></Req>)
    expect(screen.getByText(/Submit refused — 2 incomplete duties/)).toBeInTheDocument()
    expect(screen.getByText(/Start with no End within 24h/)).toBeInTheDocument()
    expect(screen.getByText(/End with no Start/)).toBeInTheDocument()
    expect(screen.getByText(/May 6, 2026, 8:10 AM/)).toBeInTheDocument() // 00:10Z = 8:10 AM PHT
  })
  it('links the sound-off when the id is known, and jumps to the grid day only when that day is on the grid', () => {
    render(<Req><SubmitRefusalPanel duties={duties} gridDates={['2026-05-06']} /></Req>)
    expect(screen.getByRole('link', { name: /Open sound-off/ })).toHaveAttribute('href', '/dashboard/reports/securityassistant/soundoff/s9')
    const jumps = screen.getAllByRole('link', { name: /Show in grid/ })
    expect(jumps).toHaveLength(1)
    expect(jumps[0]).toHaveAttribute('href', '#day-2026-05-06')
  })
})

function gridWithOpenDuty(): GridType {
  const d = '2026-05-06'
  return {
    startDate: d, endDate: d, dates: [d], hours: ['08:00'],
    cells: { [d]: { '08:00': null } }, shading: {},
    dailyLedger: { [d]: { workedMins: 0, mcdo: 0, operation: 0, admin: 0 } },
    ledger: {
      duties: [], dayOffs: [], coverUps: [], activities: [],
      openDuties: [{ id: 's9', at: '2026-05-06T00:10:00Z', kind: 'unpaired_start', workDate: d }],
      totals: {
        workedMins: 0, regularMins: 0, otMins: 0, activeMins: 0, idleMins: 0,
        bucketMins: { mcdo: 0, operation: 0, admin: 0 },
        dayOffCount: 0, coverupCount: 0, coverupMins: 0, openDutyCount: 1, dayOffWorkMins: 0,
      },
    },
  } as unknown as GridType
}

function renderGrid() {
  return render(
    <Req>
      <PayrollGrid
        grid={gridWithOpenDuty()} payrollDmcId="dmc-1" saId="sa-1" payrollPeriodId="p-1"
        locked={false} coverupReviews={{}} canReviewCoverups={false} submitOpensOn={null} periodStart="2026-05-01" periodEnd="2026-05-15"
      />
    </Req>,
  )
}

// The open button is disabled while the previous Submit transition is still
// pending (isPending), and a click on a disabled button is a silent no-op — so
// wait for it to be enabled, and for the confirm dialog to mount.
async function clickSubmit() {
  const open = await screen.findByRole('button', { name: 'Submit for approval' })
  await waitFor(() => expect(open).toBeEnabled())
  fireEvent.click(open)
  fireEvent.click(await screen.findByRole('button', { name: 'Submit' }))
}

describe('PayrollGrid submit refusal', () => {
  beforeEach(() => submitPayrollForApproval.mockReset())

  it('gives the grid day header an anchor id the refusal panel can jump to', () => {
    const { container } = renderGrid()
    expect(container.querySelector('th#day-2026-05-06')).not.toBeNull()
  })

  it('an open-duty refusal shows the panel ONCE, with no duplicate banner of the same text', async () => {
    const message = openDutyRefusalMessage(1)
    submitPayrollForApproval.mockResolvedValue({ error: message, openDuties: duties.slice(0, 1) })
    renderGrid()
    await clickSubmit()
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(screen.getByText(/Submit refused — 1 incomplete duty/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Open sound-off/ })).toHaveAttribute('href', '/dashboard/reports/securityassistant/soundoff/s9')
    expect(screen.getByRole('link', { name: /Show in grid/ })).toHaveAttribute('href', '#day-2026-05-06')
    expect(screen.queryByText(message)).toBeNull()
  })

  it('a non-duty failure shows the grid banner and no panel', async () => {
    submitPayrollForApproval.mockResolvedValue({ error: 'DMC not found.' })
    renderGrid()
    await clickSubmit()
    await waitFor(() => expect(screen.getByText('DMC not found.')).toBeInTheDocument())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a later non-refusal result clears a previous panel', async () => {
    submitPayrollForApproval
      .mockResolvedValueOnce({ error: openDutyRefusalMessage(1), openDuties: duties.slice(0, 1) })
      .mockResolvedValueOnce({ ok: true })
    renderGrid()
    await clickSubmit()
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    await clickSubmit()
    await waitFor(() => expect(screen.getByText('Submitted for approval.')).toBeInTheDocument())
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('on duty now', () => {
  const onDuty = { id: 's7', at: '2026-05-19T23:02:00Z', workDate: '2026-05-20' } // 7:02 AM PHT
  it('SubmitRefusalPanel: only on duty → neutral on-duty wording, not an incomplete-duty fault', () => {
    render(<Req><SubmitRefusalPanel duties={[]} onDutyNow={onDuty} gridDates={['2026-05-20']} /></Req>)
    expect(screen.getByTestId('submit-refusal-on-duty')).toHaveTextContent(
      "You're on duty now (since May 20, 7:02 AM). File End of Duty first, then submit.",
    )
    expect(screen.queryByText(/incomplete/)).toBeNull()
  })
  it('SubmitRefusalPanel: real problems plus on duty → both are shown', () => {
    render(<Req><SubmitRefusalPanel duties={duties} onDutyNow={onDuty} gridDates={[]} /></Req>)
    expect(screen.getByText(/Submit refused — 2 incomplete duties/)).toBeInTheDocument()
    expect(screen.getByTestId('submit-refusal-on-duty')).toHaveTextContent(/on duty now/)
  })
  it('SubmitForApproval shows the pill and no incomplete-duty warning', () => {
    render(<SubmitForApproval openDutyCount={0} opensOn={null} periodStart="2026-05-01" periodEnd="2026-05-15" onDutyNowAt={onDuty.at} isPending={false} onConfirm={vi.fn()} />)
    expect(screen.getByTestId('on-duty-now-pill')).toHaveTextContent('since May 20, 7:02 AM')
    expect(screen.queryByText(/incomplete/)).toBeNull()
  })
})

describe("PayrollGrid on duty now", () => {
  const d = "2026-05-06"
  function onDutyGrid(): GridType {
    const g = gridWithOpenDuty()
    return {
      ...g,
      ledger: {
        ...g.ledger,
        openDuties: [],
        onDutyNow: { id: "s9", at: "2026-05-06T00:10:00Z", kind: "unpaired_start", workDate: d },
        totals: { ...g.ledger.totals, openDutyCount: 0 },
      },
    } as unknown as GridType
  }
  const mount = (grid: GridType) => render(
    <Req><PayrollGrid grid={grid} payrollDmcId="dmc-1" saId="sa-1" payrollPeriodId="p-1" locked={false} coverupReviews={{}} canReviewCoverups={false} submitOpensOn={null} periodStart="2026-05-01" periodEnd="2026-05-15" /></Req>,
  )
  beforeEach(() => submitPayrollForApproval.mockReset())

  it("shows the pill and a green day dot, with no red incomplete-duty flag", () => {
    const { container } = mount(onDutyGrid())
    expect(screen.getByTestId("on-duty-now-pill")).toHaveTextContent("since May 6, 8:10 AM")
    expect(container.querySelector("th#day-2026-05-06 .bg-emerald-400")).not.toBeNull()
    expect(container.querySelector("th#day-2026-05-06 .bg-red-500")).toBeNull()
  })
  it("a real open duty still gets the red day dot", () => {
    const { container } = mount(gridWithOpenDuty())
    expect(container.querySelector("th#day-2026-05-06 .bg-red-500")).not.toBeNull()
    expect(screen.queryByTestId("on-duty-now-pill")).toBeNull()
  })
  it("an on-duty refusal from the server renders the neutral panel, not the red one", async () => {
    submitPayrollForApproval.mockResolvedValue({
      error: "You're on duty now (since May 6, 8:10 AM). File End of Duty first, then submit.",
      onDutyNow: { id: "s9", at: "2026-05-06T00:10:00Z", workDate: d },
    })
    mount(onDutyGrid())
    await clickSubmit()
    await waitFor(() => expect(screen.getByTestId("submit-refusal-on-duty")).toBeInTheDocument())
    expect(screen.getByRole("alert")).toHaveTextContent(/File End of Duty first, then submit/)
    expect(screen.queryByText(/incomplete dut/)).toBeNull()
  })
})

describe('PayrollGrid admin day flags', () => {
  const mount = (dayFlags?: Record<string, string>) => render(
    <Req><PayrollGrid grid={gridWithOpenDuty()} payrollDmcId="dmc-1" saId="sa-1" payrollPeriodId="p-1" locked={false} coverupReviews={{}} canReviewCoverups={false} submitOpensOn={null} periodStart="2026-05-01" periodEnd="2026-05-15" dayFlags={dayFlags} /></Req>,
  )
  it('a flagged day gets the rose dot with the short label (the note is in DayFlagNotes above the grid), on that day only', () => {
    const { container } = mount({ '2026-05-06': 'check the End' })
    expect(screen.getByRole('img', { name: 'Flagged by an admin' })).toBeInTheDocument()
    expect(screen.queryByRole('img', { name: /check the End/ })).toBeNull()
    expect(container.querySelector('th#day-2026-05-06 .bg-rose-500')).not.toBeNull()
    expect(container.querySelectorAll('.bg-rose-500')).toHaveLength(1)
  })
  it('without dayFlags no dot is drawn', () => {
    const { container } = mount()
    expect(container.querySelector('.bg-rose-500')).toBeNull()
  })
})
