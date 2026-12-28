import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { resetSafeRefresh, settleProbes, stubPing } from '@/__tests__/helpers/safe-refresh'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'

// "Previous scans": the list reads newest replacement first (an old scan used to sit on top), with the id as a deterministic tiebreak.
const m = vi.hoisted(() => ({ refresh: vi.fn(), purge: vi.fn(), toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() } }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }))
vi.mock('sonner', () => ({ toast: m.toast }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/doc201/copy-actions', () => ({ getScanHistoryUrl: vi.fn(), purgeScanHistory: (...a: unknown[]) => m.purge(...a) }))

import ScanHistoryPanel from '../ScanHistoryPanel'
import type { ScanHistoryEntry } from '@/lib/doc201/copy-view'

const scan = (id: number, forExpiry: string, supersededAt: string): ScanHistoryEntry => ({
  id, docKey: 'nbi_clearance', docLabel: 'NBI', forExpiry, uploadedAt: null, supersededAt,
  uploadedByName: null, supersededByName: null, reason: 'renewal', purgedAt: null, purgePending: false,
})
const order = () => within(screen.getByRole('list', { name: 'Previous scans', hidden: true })).getAllByRole('listitem', { hidden: true }).map((li) => /Expiry (\w+ \d+, \d+)/.exec(li.textContent ?? '')?.[1])

describe('ScanHistoryPanel order', () => {
  it('lists the most recently replaced scan first, whatever order the rows arrive in', () => {
    const oldest = scan(1, '2024-03-01', '2025-03-01T02:00:00Z')
    const middle = scan(2, '2025-03-01', '2026-03-01T02:00:00Z')
    const newest = scan(3, '2026-03-01', '2026-11-06T02:00:00Z')
    render(<ScanHistoryPanel entries={[oldest, newest, middle]} canPurge={false} />)
    expect(order()).toEqual(['March 1, 2026', 'March 1, 2025', 'March 1, 2024'])
  })
  it('breaks a same-instant tie by the higher id first, and does not reorder the caller\'s array', () => {
    const a = scan(5, '2025-01-01', '2026-11-06T02:00:00Z')
    const b = scan(9, '2026-01-01', '2026-11-06T02:00:00Z')
    const input = [a, b]
    render(<ScanHistoryPanel entries={input} canPurge={false} />)
    expect(order()).toEqual(['January 1, 2026', 'January 1, 2025'])
    expect(input).toEqual([a, b])
  })
})

// purgeScanHistory revalidates nothing, so the panel repaints itself; that repaint must go through the probed refresh.
describe('ScanHistoryPanel purge repaint', () => {
  let ping: ReturnType<typeof stubPing>
  afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })
  beforeEach(() => { ping = stubPing(); m.refresh.mockReset(); m.purge.mockReset(); m.toast.error.mockReset() })
  const purgeFirst = async () => {
    render(<ScanHistoryPanel entries={[scan(1, '2024-03-01', '2025-03-01T02:00:00Z')]} canPurge />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove', hidden: true }))
    fireEvent.click(await dialogBtn('Remove'))
    await waitFor(() => expect(m.purge).toHaveBeenCalledWith(1))
  }
  it('a returned purge error repaints once, after the probe', async () => {
    m.purge.mockResolvedValue({ error: 'Could not remove the scan.' })
    await purgeFirst()
    await waitFor(() => expect(m.refresh).toHaveBeenCalledTimes(1))
  })
  it('a purge that worked with the server unreachable: no refresh (a bare one would reload the page), the connection toast shows', async () => {
    ping.setReachable(false)
    m.purge.mockResolvedValue({ ok: true })
    await purgeFirst()
    await waitFor(() => expect(m.toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(m.refresh).not.toHaveBeenCalled()
  })
})
