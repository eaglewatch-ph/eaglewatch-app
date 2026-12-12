import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

// FixEntry with the REAL Fix dialog: only the router, the Sentry breadcrumb and the server actions are faked.
const m = vi.hoisted(() => ({ preview: vi.fn(), apply: vi.fn() }))
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/app/dashboard/reports/admin/sa-payroll/correction-actions', () => ({
  previewSoundoffCorrection: m.preview, applySoundoffCorrection: m.apply, previewWaitingCorrection: vi.fn(), applyWaitingCorrection: vi.fn(),
}))
// jsdom has no layout: offsetParent is always null, which useFocusTrap reads as "not visible"
Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get() { return this.parentNode } })

import FixEntry, { FIX_UNAVAILABLE_NOTE } from '../[id]/FixEntry'
import type { FixTarget } from '@/components/reports/sa-payroll/SoundoffFixDialog'

const H = 3_600_000
const AT = '2026-10-04T00:00:00.000Z'
const NOW = Date.parse(AT) + 5 * H
const TARGET: FixTarget = { soundoffId: 'so-1', saName: 'Maria Cruz', kind: 'unpaired_start', at: AT, onDutyNow: false }
const cell = { periodStart: '2026-09-26', periodEnd: '2026-10-10', periodCode: '0926', openBefore: 1, openAfter: 0, workedMinsBefore: 0, workedMinsAfter: 600 }
const PREVIEW = (kind: string) => ({ fingerprint: 'fp-1', saId: 'sa-9', saName: 'Maria Cruz', kind, target: { id: 'so-1', submittedAt: AT, type: 'start', shift: 'DS' }, proposedAt: null, cells: [cell] })
const radios = () => screen.getAllByRole('radio').map((r) => (r.closest('label') as HTMLElement).textContent ?? '')

beforeEach(() => { for (const f of [m.preview, m.apply, router.refresh, router.push]) f.mockReset() })

describe('FixEntry', () => {
  it('an open duty shows a Fix button that opens the dialog', () => {
    render(<FixEntry check={{ state: 'open', target: TARGET }} nowMs={NOW} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Fix' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('an UNAVAILABLE classification is a muted note, never a silent hide and never a Fix button', () => {
    render(<FixEntry check={{ state: 'unavailable' }} nowMs={NOW} />)
    expect(screen.getByRole('status').textContent).toBe(FIX_UNAVAILABLE_NOTE)
    expect(FIX_UNAVAILABLE_NOTE).toBe("Couldn't check whether this is an open duty — reload to retry.")
    expect(screen.queryByRole('button', { name: 'Fix' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('onDutyNow: true opens the dialog WITHOUT the Add End option', () => {
    const { unmount } = render(<FixEntry check={{ state: 'open', target: TARGET }} nowMs={NOW} />)
    fireEvent.click(screen.getByRole('button', { name: 'Fix' }))
    expect(radios().some((t) => /End/.test(t))).toBe(true)
    unmount()
    render(<FixEntry check={{ state: 'open', target: { ...TARGET, onDutyNow: true } }} nowMs={NOW} />)
    fireEvent.click(screen.getByRole('button', { name: 'Fix' }))
    expect(radios().some((t) => /End/.test(t))).toBe(false)
  })

  async function applyKind(kind: 'trash' | 'mark_day_off', label: RegExp) {
    m.preview.mockResolvedValue({ preview: PREVIEW(kind) })
    m.apply.mockResolvedValue({ ok: true, windows: [{ start: '2026-09-26', end: '2026-10-10' }] })
    render(<FixEntry check={{ state: 'open', target: TARGET }} nowMs={NOW} />)
    fireEvent.click(screen.getByRole('button', { name: 'Fix' }))
    fireEvent.click(screen.getByRole('radio', { name: label }))
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: 'duplicate start' } })
    fireEvent.click(screen.getByRole('button', { name: /Preview effect/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Apply fix/ }))
    await vi.waitFor(() => expect(m.apply).toHaveBeenCalled())
  }

  it('a TRASH fix navigates to the Corrections page (filtered to this SA + sound-off) with router.push and NO router.refresh', async () => {
    await applyKind('trash', /trash/i)
    await vi.waitFor(() => expect(router.push).toHaveBeenCalledTimes(1))
    expect(router.push).toHaveBeenCalledWith('/dashboard/reports/admin/sa-payroll/corrections?sa=sa-9&soundoff=so-1')
    expect(router.refresh).not.toHaveBeenCalled()
  })

  it('any other fix stays on the page (no navigation, no refresh: the action revalidated this route)', async () => {
    await applyKind('mark_day_off', /day.?off/i)
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(router.push).not.toHaveBeenCalled()
    expect(router.refresh).not.toHaveBeenCalled()
  })
})
