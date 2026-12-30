import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor, act, within } from '@testing-library/react'
import { dialogBtn, clickWhenEnabled, confirmBtn } from '@/__tests__/helpers/confirm-dialog'

const submit3rdDayUpdate = vi.fn()
const list3rdDayLogs = vi.fn()
const delete3rdDayLog = vi.fn()
vi.mock('../actions', () => ({
  submit3rdDayUpdate: (...a: unknown[]) => submit3rdDayUpdate(...a),
  list3rdDayLogs: (...a: unknown[]) => list3rdDayLogs(...a),
  delete3rdDayLog: (...a: unknown[]) => delete3rdDayLog(...a),
}))
// The roster shell around the Modal is the real RosterTable; only its heavy children are stubbed.
vi.mock('../RosterSections', () => ({
  arrivalNeedsSoundoff: () => false,
  OnDutySection: () => null,
  OutSection: () => null,
  OnLeaveSection: ({ guards, open3rdDay }: { guards: { id: string; fullName: string }[]; open3rdDay: (g: never) => void }) => (
    <div>{guards.map((g) => (
      <button key={g.id} type="button" onClick={() => open3rdDay(g as never)}>{`3rd day ${g.fullName}`}</button>
    ))}</div>
  ),
}))
vi.mock('../ManpowerSummaryStrip', () => ({ default: () => null }))
vi.mock('../RosterRealtime', () => ({ default: () => null }))
vi.mock('../DetachmentBubblePicker', () => ({ default: () => null }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/forms/RequestBackToDutyForm', () => ({ default: () => null }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('@/components/admin/queue-page/GuardThumbnail', () => ({ default: () => null }))
vi.mock('@/components/admin/CardColumnsControl', () => ({ default: () => null }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open: vi.fn() }) }))
const breadcrumb = vi.fn()
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: (...a: unknown[]) => breadcrumb(...a) }))

import RosterTable from '../RosterTable'

const GUARD = {
  id: 'g1', fullName: 'Leo Leave', guardCode: 'G-1', position: null, roleLabel: null,
  status: 'vacation_leave', effectiveStatus: null, effectiveSourceLeaveType: null, derivedStatus: 'on_leave',
  leaveType: null, leaveStart: null, leaveEnd: null, latest3rdDayStatus: null, latest3rdDayDate: null,
  latestBackToDutyStatus: null, contactNumber: null, contactNumbers: [], city: null, residence: null,
  height: null, age: null, education: null, startDate: null, endDate: null, reason: null, remarks: null,
  remarksUpdatedAt: null, detachmentId: 'd1', detachmentName: 'Det One',
  borrowedOutToName: 'Elsewhere',   // buckets the guard into Out Guards regardless of status sets
}
const LOG_A = { id: 'a', report_date: '2026-10-01', contacted_by: 'Alice Caller', contact_number: '0917', remarks: 'first' }
const LOG_B = { id: 'b', report_date: '2026-10-02', contacted_by: 'Bruno Caller', contact_number: '0918', remarks: 'second' }

function renderRoster() {
  return render(
    <RosterTable userId="u1"
      detachmentId="d1" detachmentName="Det One" relieverRatio="4:1" guards={[GUARD] as never}
      counts={{ roster: 1, onLeave: 1, absent: 0, authorizedToday: 1 }} onDutyCounts={{ onDuty: 0, incoming: 0 }} effectiveIsAdmin={false}
      matrix={{} as never} reportDate="2026-10-07"
    />,
  )
}
const openModal = async () => {
  renderRoster()
  fireEvent.click(await screen.findByRole('button', { name: '3rd day Leo Leave' }))
  await screen.findByText('Bruno Caller')
}
const modalHeading = () => screen.queryByText('3rd-Day Leave Update')
const backdrop = () => document.querySelector('.fixed.inset-0') as HTMLElement
const deleteBtnFor = (contactedBy: string) =>
  within(screen.getByText(contactedBy).closest('tr') as HTMLElement).getByRole('button', { name: 'Delete' })
const typeIntoCall = (value = 'Carla') => {
  const input = document.querySelector('input[name="contactedBy"]') as HTMLInputElement
  fireEvent.input(input, { target: { value } })
  return input
}


beforeEach(() => {
  list3rdDayLogs.mockResolvedValue({ ok: true, logs: [LOG_A, LOG_B] })
  window.alert = vi.fn()
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.clearAllMocks() })

// flash() shows a page-local message for 3 s. Faking every timer would hang Testing Library's async helpers, so
// this is a tiny manual clock for ONLY the 3000 ms timers (the flash timer); everything else stays real.
type Pending = { fn: () => void; due: number }
let pending: Map<number, Pending>
let now: number
beforeEach(() => {
  pending = new Map()
  now = 0
  let seq = 0
  const realSet = globalThis.setTimeout
  const realClear = globalThis.clearTimeout
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== 3000) return realSet(fn, ms, ...rest)
    const id = ++seq
    pending.set(id, { fn, due: now + 3000 })
    return id as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout)
  vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((id?: number) => {
    if (typeof id === 'number' && pending.has(id)) pending.delete(id)
    else realClear(id as never)
  }) as typeof clearTimeout)
})
const advance = (ms: number) => act(async () => {
  now += ms
  for (const [id, t] of [...pending].sort((a, b) => a[1].due - b[1].due)) {
    if (t.due <= now) { pending.delete(id); t.fn() }
  }
})
const deleteLog = async (name: string) => {
  await clickWhenEnabled(() => deleteBtnFor(name))
  await clickWhenEnabled(confirmBtn('Delete'))
}

describe('RosterTable flash() timer', () => {
  it('cancels its pending 3 s timer on unmount, so nothing fires after teardown', async () => {
    delete3rdDayLog.mockResolvedValue({ ok: true })
    await openModal()
    await deleteLog('Bruno Caller')
    expect(await screen.findByText('Call log deleted')).toBeInTheDocument()
    expect(pending.size).toBe(1)
    cleanup()
    // The timer is cancelled with the component. A leaked one would fire setMessage on an unmounted tree
    // (in CI: after the jsdom window was torn down -> "window is not defined").
    expect(pending.size).toBe(0)
  })

  it('a second flash is not cut short by the first flash timer', async () => {
    delete3rdDayLog.mockResolvedValueOnce({ ok: false, error: 'Log not found.' }).mockResolvedValueOnce({ ok: true })
    await openModal()
    await deleteLog('Bruno Caller')               // first flash at t = 0
    expect(await screen.findByText('Log not found.')).toBeInTheDocument()
    await advance(2000)                                    // t = 2000
    await deleteLog('Bruno Caller')               // second flash at t = 2000
    expect(await screen.findByText('Call log deleted')).toBeInTheDocument()
    await advance(1500)                                    // t = 3500: the first timer deadline (3000) has passed
    expect(screen.getByText('Call log deleted')).toBeInTheDocument()
    await advance(1600)                                    // t = 5100: the second message own 3 s are up
    expect(screen.queryByText('Call log deleted')).toBeNull()
  })
})
