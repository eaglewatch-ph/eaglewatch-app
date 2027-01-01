import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react'
import { deferred } from '@/__tests__/helpers/confirm-dialog'

const { loadGuardUirMonth, createGuardSoundoffAsSA } = vi.hoisted(() => ({ loadGuardUirMonth: vi.fn(), createGuardSoundoffAsSA: vi.fn() }))

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/datetime/today-context', async (original) => ({ ...(await original<object>()), useToday: () => '2026-12-30' }))
vi.mock('@/lib/dmc/guard-uir-month-action', () => ({ loadGuardUirMonth }))
vi.mock('@/lib/dtr-actions', () => ({ confirmDtrEntry: vi.fn(), unconfirmDtrEntry: vi.fn(), deleteDtrEntry: vi.fn() }))
vi.mock('@/app/dashboard/reports/guard/soundoff/actions', () => ({
  createGuardSoundoffAsSA, editGuardSoundoffWithReason: vi.fn(), deleteGuardSoundoffSilent: vi.fn(),
}))

import GuardBox, { type GuardBoxProps } from '../GuardBox'
import type { GuardUirDay } from '@/app/dashboard/reports/securityassistant/_shared/soundoff-board-types'

const START = {
  id: 's-start', type: 'start' as const, shift: 'NS' as const, hoursRendered: null, photoUrl: null, photoSource: null,
  latitude: null, longitude: null, submittedAt: '2026-12-29T10:58:00Z', updatedAt: null,
  submittedById: 'u1', submittedByName: 'Guard One', lastEditedById: null, lastEditedByName: null,
  editReasonCode: null, editReasonDetail: null, prior: null, extensionDetail: null, undertimeDetail: null,
}
const onClose = vi.fn()
const props: GuardBoxProps = {
  target: {
    guardId: 'g1', detachmentId: 'd1', guardName: 'Alpha Demoverde', workDate: '2026-12-29', detachmentName: 'Branch A', flagType: null,
    startSoundoff: START, endSoundoff: null, dayOffSoundoff: null,
  },
  storeId: 'd1', storeName: 'Branch A', shiftLabel: 'Night shift 7PM-7AM', uir: { date: '2026-12-29', count: 0, needed: 2, owed: true },
  client: 'mcdonalds', canSeeUir: true, phone: null, layout: 'phone', revalidatePath: '/x', onClose,
}
const box = (over: Partial<GuardBoxProps> = {}) => render(<GuardBox {...props} {...over} />)
const day = (date: string, over: Partial<GuardUirDay>): GuardUirDay => ({ date, count: 2, kind: 'duty', owed: true, short: false, ...over })
const month = (days: GuardUirDay[], m = '2026-12') => ({ ok: true, data: { month: m, days, lastUir: null } })

beforeEach(() => { loadGuardUirMonth.mockResolvedValue(month([])); createGuardSoundoffAsSA.mockResolvedValue({ ok: true }) })
afterEach(() => { cleanup(); vi.clearAllMocks() })

async function fileEnd() {
  fireEvent.click(screen.getByRole('button', { name: /Create End of Duty/ }))
  fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '12' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create End of Duty' }))
  await waitFor(() => expect(createGuardSoundoffAsSA).toHaveBeenCalled())
}

describe('GuardBox File End', () => {
  // FAILS IF the id is dropped (the End lands at noon, or on another Start) or a night duty is filed as a day one.
  it('names the Start it closes and sends its id with its shift', async () => {
    box({ closesStartId: 's-start', dutySide: 'end' })
    expect(screen.getByText('This End will close the Start filed Dec 29, 2026, 6:58 PM.')).toBeInTheDocument()
    await fileEnd()
    expect(createGuardSoundoffAsSA.mock.calls[0][0]).toMatchObject({ type: 'end', shift: 'NS', closesStartId: 's-start' })
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true))
  })

  // FAILS IF the box closes (backdrop, Escape, close button) while the write is in flight, so the page never re-reads.
  it('stays open while the End is being saved, and shows a refusal as it is', async () => {
    const answer = deferred<{ error: string }>()
    createGuardSoundoffAsSA.mockReturnValue(answer.promise)
    box({ closesStartId: 's-start', dutySide: 'end' })
    await fileEnd()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()
    await act(async () => { answer.resolve({ error: 'That Start is no longer open.' }) })
    expect(await screen.findByText('That Start is no longer open.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledWith(false)
  })
})

describe('GuardBox Create', () => {
  // FAILS IF a box opened from a guard's name offers a Create the save refuses (a closed period, say).
  it('offers none when the board says the viewer may not file', () => {
    box({ canFile: false, dutySide: 'end' })
    expect(screen.getByText(/End of Duty not yet submitted/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Create End of Duty/ })).toBeNull()
  })
})

describe('GuardBox File for a guard', () => {
  // FAILS IF the form ignores the board's shift, so a Start filed from a night cell is saved as a day one.
  it('starts the form on the shift the board passed', async () => {
    box({ target: { ...props.target, startSoundoff: null } as GuardBoxProps['target'], formShift: 'NS', dutySide: 'start' })
    fireEvent.click(screen.getByRole('button', { name: /Create Start of Duty/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Create Start of Duty' }))
    await waitFor(() => expect(createGuardSoundoffAsSA).toHaveBeenCalled())
    expect(createGuardSoundoffAsSA.mock.calls[0][0]).toMatchObject({ type: 'start', shift: 'NS' })
    await waitFor(() => expect(onClose).toHaveBeenCalledWith(true))
  })
})

describe('GuardBox File End with no answer', () => {
  // FAILS IF a lost answer takes the page to its error screen, shows exception text, or leaves a saved End unread.
  it('says so in the box and re-reads the page on close', async () => {
    createGuardSoundoffAsSA.mockRejectedValue(new Error('boom'))
    box({ closesStartId: 's-start', dutySide: 'end' })
    await fileEnd()
    expect(await screen.findByText(/check/i, { selector: 'div.text-red-700' })).not.toHaveTextContent('boom')
    // The box ignores Close until the save's transition settles.
    await waitFor(() => { fireEvent.click(screen.getByRole('button', { name: 'Close' })); expect(onClose).toHaveBeenCalledWith(true) })
  })
})

describe('GuardBox UIR tab', () => {
  // FAILS IF a supervisor-only viewer gets the tab, or the box reads UIRs for them.
  it('is not there when the viewer may not see UIRs', () => {
    box({ canSeeUir: false, initialTab: 'uir' })
    expect(screen.queryByRole('tab', { name: 'UIR' })).toBeNull()
    expect(loadGuardUirMonth).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Alpha Demoverde')
  })

  // FAILS IF a filed day off, or a day with nothing on record, is counted as a day without reports.
  it('counts only duty days as short', async () => {
    loadGuardUirMonth.mockResolvedValue(month([
      day('2026-12-28', { kind: 'off', count: 0 }),
      day('2026-12-29', { count: 0, short: true }),
      day('2026-12-30', { kind: 'none', count: null, owed: false }),
      day('2026-12-31', { kind: 'none', count: null, owed: false }),
    ]))
    box({ initialTab: 'uir' })
    expect(await screen.findByText('1 short day: 1 with none, 0 with one')).toBeInTheDocument()
    expect(screen.getByText('1 day off, no UIR needed')).toBeInTheDocument()
    expect(screen.getByLabelText('28 Dec: day off, no UIR needed')).toHaveTextContent('Off')
    expect(screen.getByLabelText('30 Dec: nothing on record at your stores')).toHaveTextContent('–')
    expect(screen.getByText(/No UIR for/)).toBeInTheDocument()
    expect(screen.queryByLabelText(/^31 Dec/)).toBeNull() // still to come
  })

  // FAILS IF the board's "No UIR" opens a tab with no warning because the month read still takes the duty as open.
  it('keeps the board\'s short verdict on the opened date', async () => {
    loadGuardUirMonth.mockResolvedValue(month([day('2026-12-29', { count: 0, short: false })]))
    box({ initialTab: 'uir', uirShort: true })
    expect(await screen.findByText(/No UIR for/)).toBeInTheDocument()
    expect(screen.getByText('1 short day: 1 with none, 0 with one')).toBeInTheDocument()
  })

  // FAILS IF a store that owes no reports is warned about.
  it('shows counts and no warning where none are owed', async () => {
    loadGuardUirMonth.mockResolvedValue(month([day('2026-12-29', { count: 0, owed: false })]))
    box({ initialTab: 'uir', client: 'planet-sports', uir: { date: '2026-12-29', count: 0, needed: 2, owed: false } })
    expect(await screen.findByLabelText('29 Dec: 0 UIRs, not required')).toBeInTheDocument()
    expect(screen.queryByText(/No UIR for|short day/)).toBeNull()
  })

  // FAILS IF a failed read draws as zeros or as "no UIR", or Retry does not read again.
  it('says a failed month read failed, and reads again on Retry', async () => {
    loadGuardUirMonth.mockRejectedValueOnce(new Error('boom')).mockResolvedValue(month([day('2026-12-29', {})]))
    box({ initialTab: 'uir' })
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the UIR month")
    expect(screen.queryByText(/short day|No UIR|boom/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByLabelText('29 Dec: 2+ UIRs')).toBeInTheDocument()
  })

  // FAILS IF a slow answer for the month just left is drawn under the month now shown.
  it('never shows an older month than the one picked', async () => {
    const slow = deferred<ReturnType<typeof month>>()
    loadGuardUirMonth.mockResolvedValueOnce(month([])).mockReturnValueOnce(slow.promise).mockResolvedValue(month([day('2026-10-05', { count: 1, short: true })], '2026-10'))
    box({ initialTab: 'uir' })
    await screen.findByText('No UIR you can open yet.')
    fireEvent.click(screen.getByRole('button', { name: 'Previous month' }))
    fireEvent.click(screen.getByRole('button', { name: 'Previous month' }))
    await screen.findByLabelText('5 Oct: 1 UIR')
    await act(async () => { slow.resolve(month([day('2026-11-05', {})], '2026-11')) })
    expect(screen.queryByLabelText('5 Nov: 2+ UIRs')).toBeNull()
    expect(screen.getByLabelText('5 Oct: 1 UIR')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Full history' })).toHaveAttribute('href', '/dashboard/reports/securityassistant/uir/guards/g1/history?section=mcdonalds&month=2026-10')
  })
})
