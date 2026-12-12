import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Weekly Batch page's reads: this week's batch, the due letters, the queued re-mails, the notices and re-mail rows of the batch, a
// past-batches strip (three reads) and a back-to-duty side check. The page is a server component, so it is rendered to static markup;
// the client is a probe that always says "Start This Week's Batch", the sentence a failed read must never reach.
const reads = vi.hoisted(() => ({
  batch: vi.fn(), due: vi.fn(), riders: vi.fn(), rbtd: vi.fn(),
  tables: {} as Record<string, { data: unknown[] | null; error: unknown; status?: number }>,
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      // The past-batches rollup reads awol_notices / awol_notice_remails with `.in('…batch_id', ids)`; the current batch's own rows use `.eq`.
      // A read that used `.in` takes its own `<table>:in` result when the test set one.
      let usedIn = false
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'neq', 'not', 'order', 'limit']) q[m] = () => q
      q.in = () => { usedIn = true; return q }
      q.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) =>
        Promise.resolve(usedIn && `${table}:in` in reads.tables ? reads.tables[`${table}:in`] : reads.tables[table]).then(ok, bad)
      return q
    },
  }),
}))
vi.mock('@/lib/awol/batch-queries', () => ({
  getCurrentBatch: (...a: unknown[]) => reads.batch(...a),
  loadDueItems: (...a: unknown[]) => reads.due(...a),
}))
vi.mock('@/lib/awol/returned-queue-server', () => ({ countQueuedRiders: (...a: unknown[]) => reads.riders(...a) }))
vi.mock('@/lib/movements/links', () => ({ getPendingRbtdsForGuards: (...a: unknown[]) => reads.rbtd(...a) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-07' }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => async () => {} }))
vi.mock('../BatchClient', () => ({
  BatchClient: ({ batchId }: { batchId: string | null }) => <div data-testid="client" data-batch={batchId ?? 'none'}>Start This Week&apos;s Batch</div>,
}))
vi.mock('../PastBatchesStrip', () => ({
  PastBatchesStrip: ({ batches }: { batches: unknown[] }) => <div data-testid="strip" data-rows={batches.length}>Returned rate: 0% (0/0)</div>,
}))

import Page from '../page'

const render = async () => renderToStaticMarkup(await Page())
const draft = { id: 'b1', week_of: '2026-10-05', status: 'draft', postage_count: 0, postage_total: 0, transmittal_pdf_path: null }
const ok = (data: unknown[] = []) => ({ data, error: null })
const failed = { data: null, error: { message: 'boom' } }

describe('AWOL Weekly Batch page reads', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    reads.batch.mockReset().mockResolvedValue(draft)
    reads.due.mockReset().mockResolvedValue([])
    reads.riders.mockReset().mockResolvedValue(0)
    reads.rbtd.mockReset().mockResolvedValue(new Map())
    reads.tables = {
      awol_notices: ok(), awol_notice_remails: ok(),
      awol_batches: ok([{ id: 'p1', week_of: '2026-09-28', status: 'approved', postage_count: 2 }]),
    }
  })

  it('a failed batch read says "Couldn\'t load this week\'s batch" with Retry and offers no Start button, never "no batch this week"', async () => {
    // getCurrentBatch used to return null on a read error: the page then offered "Start This Week's Batch" over an approved batch and hid its print pack.
    reads.batch.mockRejectedValue(new Error('boom'))
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load this week&#x27;s batch')
    expect(html).toContain('Retry')
    expect(html).not.toContain('Start This Week')
    expect(html).not.toContain('data-testid="client"')
    expect(console.error).toHaveBeenCalledWith('[awol/batch] this week', expect.anything())
  })

  it('a failed due-letters read is the same failure, not an empty list', async () => {
    reads.due.mockRejectedValue(new Error('boom'))
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load this week&#x27;s batch')
    expect(html).not.toContain('data-testid="client"')
  })

  it('a failed notices read on a draft batch is a failure, not a disabled Approve over an empty list', async () => {
    // With the read error dropped the generated count was 0, so Approve stayed disabled on a batch whose letters were all generated.
    reads.tables.awol_notices = failed
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load this week&#x27;s batch')
    expect(html).not.toContain('data-testid="client"')
  })

  it('a failed re-mail read is the same failure (a riders-only week would block Approve)', async () => {
    reads.tables.awol_notice_remails = failed
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load this week&#x27;s batch')
    expect(html).not.toContain('data-testid="client"')
  })

  it('a failed past-batches read shows a warning in place of the strip, never "0% (0/0)"', async () => {
    reads.tables.awol_batches = failed
    const html = await render()
    expect(html).toContain('data-testid="client"')
    expect(html).toContain('Couldn&#x27;t load past batches')
    expect(html).not.toContain('0% (0/0)')
    expect(html).not.toContain('data-testid="strip"')
  })

  it('a failed past-batch outcome read also drops the strip: every batch would show 0 delivered / 0 returned', async () => {
    reads.tables['awol_notices:in'] = failed
    const html = await render()
    expect(html).toContain('data-testid="client"')
    expect(html).toContain('Couldn&#x27;t load past batches')
    expect(html).not.toContain('0% (0/0)')
    expect(html).not.toContain('data-testid="strip"')
  })

  it('a failed back-to-duty check still shows the batch and names the check that could not run', async () => {
    reads.rbtd.mockRejectedValue(new Error('chunk failed'))
    const html = await render()
    expect(html).toContain('data-testid="client"')
    expect(html).toContain('Couldn&#x27;t check: back-to-duty requests')
  })

  it('with every read healthy the batch and the strip show and no warning is named', async () => {
    const html = await render()
    expect(html).toContain('data-batch="b1"')
    expect(html).toContain('data-testid="strip"')
    expect(html).not.toContain('Couldn&#x27;t')
  })

  it('with no batch yet the client is offered (batchId null) and the heading is the page\'s only h1', async () => {
    reads.batch.mockResolvedValue(null)
    const html = await render()
    expect(html).toContain('data-batch="none"')
    expect(html.match(/<h1/g)?.length).toBe(1)
  })
})
