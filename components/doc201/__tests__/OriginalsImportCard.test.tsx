// @vitest-environment jsdom
// OriginalsImportCard: a run that stops halfway keeps what was saved and re-sends only the rest. Synthetic data only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { resetSafeRefresh, stubPing } from '@/__tests__/helpers/safe-refresh'
import { dialogBtn } from '@/__tests__/helpers/confirm-dialog'

const h = vi.hoisted(() => ({ read: vi.fn(), preview: vi.fn(), record: vi.fn(), finish: vi.fn(), refresh: vi.fn() }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/lib/doc201/originals-actions', () => ({ previewOriginals: h.preview, recordOriginalsChunk: h.record, finishOriginalsImport: h.finish }))
vi.mock('@/lib/doc201/originals-sheet', async (orig) => ({ ...(await orig<typeof import('@/lib/doc201/originals-sheet')>()), readOriginalsWorkbook: h.read }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh, push: vi.fn(), replace: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))

import OriginalsImportCard from '../OriginalsImportCard'

const toMark = Array.from({ length: 250 }, (_, n) => ({
  employeeId: `e${n}`, docKey: 'nbi_clearance' as const, generation: `g${n}`, receivedOn: '2026-03-10', guardCode: `G-${n}`, guardName: `Guard ${n}`,
}))

beforeEach(() => {
  vi.clearAllMocks()
  stubPing()
  h.read.mockResolvedValue({ rows: [], toCheckTabFound: true, guardRows: 0 })
  h.preview.mockResolvedValue({ ok: true, data: { toMark, already: [], skipped: [] } })
  h.finish.mockResolvedValue({ ok: true, data: null })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

const marked = async ({ items }: { items: unknown[] }) => ({ ok: true, data: { outcomes: items.map(() => 'marked') } })
const sent = (call: number) => h.record.mock.calls[call][0].items.map((i: { employeeId: string }) => i.employeeId)

describe('OriginalsImportCard', () => {
  it('a failed second chunk keeps the first one counted, and "Try the rest again" re-sends only the rest', async () => {
    h.record.mockImplementationOnce(marked).mockRejectedValueOnce(new Error('boom: internal detail')).mockImplementation(marked)
    render(<OriginalsImportCard />)
    const file = Object.assign(new File(['x'], 'tracker.xlsx'), { arrayBuffer: async () => new ArrayBuffer(1) })
    fireEvent.change(screen.getByLabelText('Tracker sheet (.xlsx)'), { target: { files: [file] } })
    fireEvent.click(await screen.findByRole('button', { name: 'Mark 250 originals received' }))
    fireEvent.click(await dialogBtn('Mark received'))

    const retry = await screen.findByRole('button', { name: 'Try the rest again' })
    expect(screen.getByText('Saved 200 of 250')).toBeTruthy()
    expect(screen.queryByText(/boom/)).toBeNull()
    // The repaint also runs when the run stops early.
    await waitFor(() => expect(h.finish).toHaveBeenCalledTimes(1))

    fireEvent.click(retry)
    await screen.findByText('Saved 250 of 250')
    expect(h.record).toHaveBeenCalledTimes(3)
    expect(sent(2)).toEqual(toMark.slice(200).map((i) => i.employeeId))
    expect(screen.getByText('Marked received: 250')).toBeTruthy()
  })
})
