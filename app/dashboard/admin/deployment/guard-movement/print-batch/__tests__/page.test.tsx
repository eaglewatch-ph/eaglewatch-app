// @vitest-environment jsdom
// The print-batch ROUTE (server component): gate, link validation, resolution through resolveGmRows(…, 'print')
// and the over-cap / skipped reporting. BatchPrintView is stubbed to a plain-data probe so the boundary is visible.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

const m = vi.hoisted(() => ({
  gate: vi.fn(),
  resolve: vi.fn(),
  batch: vi.fn(),
  sigs: vi.fn(),
  createClient: vi.fn(async () => ({ tag: 'supabase' })),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: m.gate }))
vi.mock('@/lib/supabase/server', () => ({ createClient: m.createClient }))
vi.mock('@/lib/movements/resolve-selection', async (orig) => ({
  ...(await orig<typeof import('@/lib/movements/resolve-selection')>()),
  resolveGmRows: m.resolve,
}))
vi.mock('../../[id]/print/load-print-data', () => ({ loadAoPrintBatch: m.batch, resolveAoSignatureImages: m.sigs }))
vi.mock('../BatchPrintView', () => ({
  default: (p: Record<string, unknown>) => <pre data-testid="view">{JSON.stringify(p)}</pre>,
}))

import PrintBatchPage from '../page'
import { PRINT_BATCH_URL_ID_CAP } from '@/lib/movements/print-batch-url'

async function show(sp: Record<string, string | string[] | undefined>) {
  render(await PrintBatchPage({ searchParams: Promise.resolve(sp) }))
}
const view = () => JSON.parse(screen.getByTestId('view').textContent!)

beforeEach(() => {
  m.gate.mockReset().mockResolvedValue({ ok: true, access: {} })
  m.resolve.mockReset().mockResolvedValue({ ok: true, matched: 0, eligible: [], skipped: [] })
  m.batch.mockReset().mockResolvedValue({ docs: [], failed: [] })
  m.sigs.mockReset().mockResolvedValue({})
  m.createClient.mockClear()
})

describe('print-batch page', () => {
  it('is gated like the bulk actions: a denied admin sees the gate message and nothing is read', async () => {
    m.gate.mockResolvedValue({ ok: false, error: 'Read-only access for your classification' })
    await show({ ids: 'a' })
    expect(m.gate).toHaveBeenCalledWith('deployment', expect.any(String))
    expect(screen.getByText('Read-only access for your classification')).toBeTruthy()
    expect(m.resolve).not.toHaveBeenCalled()
    expect(m.batch).not.toHaveBeenCalled()
  })

  it.each([
    ['nothing', {}],
    ['bad JSON', { filter: '{nope' }],
    ['ids AND filter', { ids: 'a', filter: '{}' }],
    [`more than ${PRINT_BATCH_URL_ID_CAP} ids`, { ids: Array.from({ length: PRINT_BATCH_URL_ID_CAP + 1 }, (_, i) => `i${i}`).join(',') }],
  ])('an invalid link (%s) says so and reads nothing', async (_n, sp) => {
    await show(sp)
    expect(screen.getByText('This print link is invalid.')).toBeTruthy()
    expect(m.resolve).not.toHaveBeenCalled()
  })

  it('resolves through the print resolver, loads the eligible rows in order and passes plain data + skipped rows', async () => {
    m.resolve.mockResolvedValue({
      ok: true, matched: 3,
      eligible: [{ id: 'a', label: 'AL' }, { id: 'b' }],
      skipped: [{ id: 'r', reason: 'Not a printable order.', status: 'pending', label: 'RITA' }],
    })
    m.batch.mockResolvedValue({
      docs: [{ id: 'a', props: { x: 1 } }],
      failed: [{ id: 'b', reason: 'Order not found.' }],
    })
    m.sigs.mockResolvedValue({ 'ao-approver|sig:ao-approver/x.png': 'data:image/jpeg;base64,AAAA' })
    await show({ ids: 'a,b,r' })
    expect(m.resolve).toHaveBeenCalledWith({ tag: 'supabase' }, { mode: 'ids', ids: ['a', 'b', 'r'] }, 'print')
    expect(m.batch).toHaveBeenCalledWith({ tag: 'supabase' }, [{ id: 'a', label: 'AL' }, { id: 'b', label: undefined }])
    // The signature images are resolved ONCE for the whole batch (private bucket), from the loaded docs only.
    expect(m.sigs).toHaveBeenCalledTimes(1)
    expect(m.sigs).toHaveBeenCalledWith([{ x: 1 }])
    expect(view()).toEqual({
      docs: [{ id: 'a', props: { x: 1 } }],
      signatureImages: { 'ao-approver|sig:ao-approver/x.png': 'data:image/jpeg;base64,AAAA' },
      skipped: [{ id: 'r', reason: 'Not a printable order.', label: 'RITA' }, { id: 'b', reason: 'Order not found.' }],
      skippedTotal: 2,
    })
  })

  it('sends only the first 50 skipped rows across the boundary, plus the full total', async () => {
    m.resolve.mockResolvedValue({
      ok: true, matched: 130, eligible: [],
      skipped: Array.from({ length: 130 }, (_, i) => ({ id: `s${i}`, reason: 'Not a printable order.', status: 'pending', label: `G${i}` })),
    })
    await show({ filter: '{}' })
    const v = view()
    expect(v.skipped).toHaveLength(50)
    expect(v.skipped[0]).toEqual({ id: 's0', reason: 'Not a printable order.', label: 'G0' })
    expect(v.skipped[49].id).toBe('s49')
    expect(v.skippedTotal).toBe(130)
  })

  it('ids mode: a ticked id with no row (the resolver\'s skipped "No longer found" rows) is listed as skipped, once each', async () => {
    m.resolve.mockResolvedValue({
      ok: true, matched: 2,
      eligible: [{ id: 'a', label: 'AL' }],
      skipped: [
        { id: 'r', reason: 'Not a printable order.', status: 'pending', label: 'RITA' },
        { id: 'gone1', reason: 'No longer found', status: null },
        { id: 'gone2', reason: 'No longer found', status: null },
      ],
    })
    m.batch.mockResolvedValue({ docs: [{ id: 'a', props: {} }], failed: [] })
    await show({ ids: 'a,gone1,r,gone2' })
    expect(view().skipped).toEqual([
      { id: 'r', reason: 'Not a printable order.', label: 'RITA' },
      { id: 'gone1', reason: 'No longer found' },
      { id: 'gone2', reason: 'No longer found' },
    ])
    expect(view().skippedTotal).toBe(3)
  })

  it('filter mode never invents "No longer found" rows', async () => {
    m.resolve.mockResolvedValue({ ok: true, matched: 1, eligible: [{ id: 'a' }], skipped: [] })
    m.batch.mockResolvedValue({ docs: [{ id: 'a', props: {} }], failed: [] })
    await show({ filter: '{}', excluded: 'x1' })
    expect(view().skipped).toEqual([])
    expect(view().skippedTotal).toBe(0)
  })

  it('filter mode passes the filter and the exclusions to the resolver', async () => {
    const filter = { type: 'all', det: null, q: '' }
    await show({ filter: JSON.stringify(filter), excluded: 'x1,x2' })
    expect(m.resolve).toHaveBeenCalledWith({ tag: 'supabase' }, { mode: 'filter', filter, excludedIds: ['x1', 'x2'] }, 'print')
  })

  it('over the 200 printable-row cap → the "Narrow the filter" view with the resolver message, nothing loaded', async () => {
    m.resolve.mockResolvedValue({ ok: false, error: 'Too many rows (201). Refine the filter to ≤ 200.' })
    await show({ filter: '{}' })
    expect(view()).toEqual({ overCap: true, message: 'Too many rows (201). Refine the filter to ≤ 200.' })
    expect(m.batch).not.toHaveBeenCalled()
  })

  it('the 5,000 read ceiling is also a "Narrow the filter" refusal', async () => {
    m.resolve.mockResolvedValue({ ok: false, error: 'Too many movements match (more than 5,000). Refine the filter.' })
    await show({ filter: '{}' })
    expect(view().overCap).toBe(true)
  })

  it('a malformed filter (hand-edited link) is "invalid link", never the resolver text', async () => {
    m.resolve.mockResolvedValue({ ok: false, error: 'Invalid filter' })
    await show({ filter: '{"bogus":1}' })
    expect(screen.getByText('This print link is invalid.')).toBeTruthy()
    expect(screen.queryByText('Invalid filter')).toBeNull()
  })

  it('a failed read shows its fixed message, not the "Narrow the filter" view', async () => {
    m.resolve.mockResolvedValue({ ok: false, error: 'Could not read the movements. Try again.' })
    await show({ ids: 'a' })
    expect(screen.getByText('Could not read the movements. Try again.')).toBeTruthy()
    expect(screen.queryByTestId('view')).toBeNull()
  })
})
