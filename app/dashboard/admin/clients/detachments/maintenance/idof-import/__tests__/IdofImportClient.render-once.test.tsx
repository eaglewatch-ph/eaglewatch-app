import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh, settleProbes } from '@/__tests__/helpers/safe-refresh'
import { OFFLINE_TOAST_TEXT, SAFE_REFRESH_TOAST_ID } from '@/lib/ui/safe-refresh'
import { toast } from '@/__tests__/helpers/sonner-mock'

// commitIdofImport no longer revalidatePath: onCommit is the one repaint. The commit inserts in
// 100-row batches and enriches in 25-row batches, stopping at the first error, so a returned
// { error } (partial apply, run marked failed) is W: refresh x1 so the Import-runs panel shows
// it. { error, planChanged } wrote nothing but still repaints x1 (stale-conflict ruling) and
// re-seeds the preview. A rejection can follow any amount of commit: refresh x1.
const { commit, parse, refresh, breadcrumb } = vi.hoisted(() => ({
  commit: vi.fn(),
  parse: vi.fn(),
  refresh: vi.fn(),
  breadcrumb: vi.fn(),
}))

vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh, push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: breadcrumb }))
vi.mock('../actions', () => ({
  commitIdofImport: commit,
  parseIdofImport: parse,
  resolveIdofSite: vi.fn(),
  createTerminatedSiteStub: vi.fn(),
}))
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))
// UnmatchedSites reads the server-computed PHT day for the stub form's date cap.
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-07' }))
vi.mock('../BucketSection', () => ({ default: () => null }))

import IdofImportClient from '../IdofImportClient'
import type { IdofImportPlan } from '@/lib/idof-import/types'

const MSG = 'Import failed — check your connection and try again. Some rows may already be applied.'

// 2 backfill + 1 incomplete = 3 creates; 1 enrich with fields + 1 already complete = 1 enrichment.
// Distinct counts so a swapped creates/enrichments pair in the commit args is caught.
const bf = (n: number) => ({
  item: { rowRef: `r${n}`, line: n, requestType: 'increase', postType: 'permanent', shift: 'day', counts: {} },
  detachmentName: 'Site', startDate: '2026-01-01', endDate: '2026-02-01', syntheticEndDate: false, flagReason: null,
})
const en = (n: number, fields: string[]) => ({
  item: { rowRef: `e${n}`, line: n }, detachmentId: 'd', entryId: 'entry-0000', detachmentName: 'Site', fields,
})
const plan = (csvRows: number): IdofImportPlan => ({
  backfill: [bf(1), bf(2)] as never,
  incomplete: [bf(3)] as never,
  enrich: [en(4, ['remarks']), en(5, [])] as never,
  disagree: [], unmatched: [], skipped: [],
  totals: { csvRows, lineItems: csvRows },
})

let ping: ReturnType<typeof stubPing>
beforeEach(() => {
  vi.clearAllMocks()
  ping = stubPing() // the rejection repaint probes /api/public/ping first: the server answers unless a test flips it
  parse.mockResolvedValue({ ok: true, runId: 'run-1', plan: plan(3), warnings: [] })
})

afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

async function toPreview() {
  const { container } = render(<IdofImportClient cityOptions={[]} cityPerms={{ canAdd: false, canManage: false }} cityDegraded={false} />)
  fireEvent.submit(container.querySelector('form')!)
  await screen.findByText(/Preview — nothing written yet/)
  expect(screen.getByText(/3 sheet rows/)).toBeTruthy()
}
const commitBtn = () => screen.getByRole('button', { name: /^Commit 4 writes$/ })
async function clickCommit() {
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(commitBtn())
  await waitFor(() => expect(commit).toHaveBeenCalledTimes(1))
  expect(commit).toHaveBeenCalledWith({ runId: 'run-1', expected: { creates: 3, enrichments: 1 } })
}
const notCommitting = () => waitFor(() => expect(screen.queryByText('Committing…')).toBeNull())

describe('IdofImportClient onCommit — one render per click', () => {
  it('success: done panel, refresh x1', async () => {
    commit.mockResolvedValue({ ok: true, created: 4, enriched: 2 })
    await toPreview()
    await clickCommit()
    await screen.findByText('Import committed')
    expect(screen.getByText(/Created 4 historical entries and enriched 2 existing entries/)).toBeTruthy()
    await notCommitting()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned { error } without planChanged (partial apply, W): error shown, stays in preview, refresh x1', async () => {
    commit.mockResolvedValue({ error: 'Partly applied', planChanged: false })
    await toPreview()
    await clickCommit()
    await screen.findByText('Partly applied')
    await notCommitting()
    expect(screen.getByText(/Preview — nothing written yet/)).toBeTruthy()
    expect(screen.queryByText('Import committed')).toBeNull()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('returned { error } with no planChanged key at all: refresh x1', async () => {
    commit.mockResolvedValue({ error: 'Run already failed' })
    await toPreview()
    await clickCommit()
    await screen.findByText('Run already failed')
    await notCommitting()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('planChanged: error shown, preview re-seeded from the fresh plan, confirm reset, refresh x1', async () => {
    commit.mockResolvedValue({ error: 'The plan changed since preview', planChanged: true, plan: plan(7) })
    await toPreview()
    await clickCommit()
    await screen.findByText('The plan changed since preview')
    await screen.findByText(/7 sheet rows/)
    await notCommitting()
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
    expect(commitBtn()).toBeDisabled()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('rejects: PR B message (no raw text), breadcrumb, stays in preview, refresh x1, control re-enabled', async () => {
    commit.mockRejectedValue(new Error('socket hang up'))
    await toPreview()
    await clickCommit()
    await screen.findByText(MSG)
    expect(screen.queryByText(/socket hang up/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'idof-import:commit')
    await notCommitting()
    expect(commitBtn()).toBeEnabled()
    expect(screen.getByText(/Preview — nothing written yet/)).toBeTruthy()
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  })

  it('rejects with the server unreachable: no refresh, the connection toast is shown, the fixed sentence stays, control re-enabled', async () => {
    ping.setReachable(false)
    commit.mockRejectedValue(new Error('socket hang up'))
    await toPreview()
    await clickCommit()
    await screen.findByText(MSG)
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await notCommitting()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
    expect(screen.getByText(MSG)).toBeTruthy()
    expect(commitBtn()).toBeEnabled()
  })
})

describe('IdofImportClient onCommit: an ok result repaints through the reachability probe', () => {
  it('success with the server unreachable: the done panel shows, no refresh, the connection toast is shown', async () => {
    ping.setReachable(false)
    commit.mockResolvedValue({ ok: true, created: 4, enriched: 2 })
    await toPreview()
    await clickCommit()
    await screen.findByText('Import committed')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(OFFLINE_TOAST_TEXT, expect.objectContaining({ id: SAFE_REFRESH_TOAST_ID })))
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})

describe('IdofImportClient onUpload: a rejected parse is a read failure', () => {
  it('shows the load-failure wording (never the exception), leaves a breadcrumb, stays on the upload step and refreshes nothing', async () => {
    parse.mockRejectedValue(new Error('boom: internal detail'))
    const { container } = render(<IdofImportClient cityOptions={[]} cityPerms={{ canAdd: false, canManage: false }} cityDegraded={false} />)
    fireEvent.submit(container.querySelector('form')!)
    expect(await screen.findByText("Couldn't load the preview — reload and try again.")).toBeTruthy()
    expect(screen.queryByText(/boom/)).toBeNull()
    expect(breadcrumb).toHaveBeenCalledWith('action.rejected', 'idof-import:parse')
    // The error paints from the catch (an urgent update) while the transition is still pending, so for one commit
    // the button still reads "Parsing…" (disabled): wait for the label to come back instead of reading it at once.
    expect(await screen.findByRole('button', { name: 'Parse & preview' })).toBeEnabled()
    await settleProbes()
    expect(refresh).not.toHaveBeenCalled()
  })
})
