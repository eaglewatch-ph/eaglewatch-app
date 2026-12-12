import { describe, expect, it, vi, beforeEach } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import type { ReactElement, ReactNode } from 'react'

// The gate, the list reader and the own-record lookup are the seams. correctionControlsVisible, canEditSection and the client
// components are REAL, so the Revert / Retry / Cancel visibility asserted here is the shipped rule.
const order: string[] = []
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => router, redirect: vi.fn() }))
vi.mock('next/link', () => ({ default: ({ href, children, ...p }: { href: string; children: ReactNode }) => <a href={href} {...p}>{children}</a> }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/auth', () => ({}))
vi.mock('@/lib/supabase/server', () => ({}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-05-10T00:00:00Z') }))
vi.mock('../../correction-actions', () => ({ previewRevertCorrection: vi.fn(), revertSoundoffCorrection: vi.fn(), cancelWaitingCorrection: vi.fn(), previewWaitingCorrection: vi.fn(), refreshCorrectionsLists: vi.fn() }))
vi.mock('../../correction-review-actions', () => ({ approveCorrectionRequest: vi.fn(), rejectCorrectionRequest: vi.fn() }))
vi.mock('@/components/reports/sa-payroll/SoundoffFixDialog', () => ({ default: () => null }))

let adminAvailable = true
const ADMIN_CLIENT = { tag: 'service-role' }
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: vi.fn(() => adminAvailable), createAdminClient: vi.fn(() => ADMIN_CLIENT) }))

type Access = {
  userId: string; roles: string[]; isSuperAdmin: boolean; isDepartmentManager: boolean; isAdmin: boolean
  classifications: string[]; managerClassifications: string[]; restrictions: Set<string>
}
let access: Access | null
const gate = vi.fn(async () => { order.push('gate'); return access })
vi.mock('@/lib/sa-payroll/admin-page-gate', () => ({ gateSaPayrollAdminPage: () => gate() }))

let listResult: unknown
const loadCorrectionsList = vi.fn(async (..._a: unknown[]) => { order.push('list'); return listResult })
let previewMap: Record<string, unknown> = {}
const loadRequestPreviews = vi.fn(async (..._a: unknown[]) => { order.push('previews'); return previewMap })
vi.mock('@/lib/sa-payroll/corrections/history', () => ({
  loadCorrectionsList: (...a: unknown[]) => loadCorrectionsList(...a),
  loadRequestPreviews: (...a: unknown[]) => loadRequestPreviews(...a),
}))

let pendingResult: unknown
const loadPendingRequests = vi.fn(async (..._a: unknown[]) => { order.push('pending'); return pendingResult })
vi.mock('@/lib/sa-payroll/corrections/pending', () => ({ loadPendingRequests: (...a: unknown[]) => loadPendingRequests(...a) }))

let own: { ok: true; ids: Set<string> } | { ok: false }
const loadOwnEmployeeIds = vi.fn(async (..._a: unknown[]) => { order.push('own'); return own })
vi.mock('@/lib/sa-payroll/own-employees', async (orig) => ({
  ...(await orig<typeof import('@/lib/sa-payroll/own-employees')>()),
  loadOwnEmployeeIds: (...a: unknown[]) => loadOwnEmployeeIds(...a),
}))

import Page from '../page'
import CorrectionHistory from '@/components/reports/sa-payroll/CorrectionHistory'
import CorrectionsWaiting from '../CorrectionsWaiting'
import CorrectionRequests from '../CorrectionRequests'
import CorrectionsLive from '../CorrectionsLive'
import type { CorrectionListItem } from '@/lib/sa-payroll/corrections/history'

const SA = 'a0000000-0000-4000-8000-0000000000aa'
const SO = 'a0000000-0000-4000-8000-0000000000bb'
const CID = 'a0000000-0000-4000-8000-0000000000cc'
const mk = (o: Partial<Access>): Access => ({
  userId: 'user-1', roles: [], isSuperAdmin: false, isDepartmentManager: false, isAdmin: false,
  classifications: [], managerClassifications: [], restrictions: new Set(), ...o,
})
// an ordinary admin-classification user (NOT a super admin) who can edit reports-admin
const CORRECTOR = mk({ roles: ['admin'], isAdmin: true, classifications: ['sa'] })
// a classification with a write restriction on reports-admin: the page opens (view) but nothing may be changed
const VIEW_ONLY = mk({ roles: ['admin'], isAdmin: true, classifications: ['accounting'], restrictions: new Set(['accounting:reports-admin:write']) })

const item = (o: Partial<CorrectionListItem> = {}): CorrectionListItem => ({
  id: CID, saId: SA, saName: 'Maria Cruz', soundoffId: SO, kind: 'trash', status: 'applied', reason: 'duplicate start',
  requestedAt: '2026-05-07T01:00:00.000Z', proposedAt: null, decisionNote: null, reviewerProposedAt: null, targetSnapshot: null, decidedAt: '2026-05-07T01:00:00.000Z', decidedByName: 'Ana Admin',
  revertedAt: null, revertedByName: null, revertReason: null, fromAt: null, toAt: null, createdInTrash: false, ownLoginUnknown: false,
  targetInTrash: true, isLatestForRows: true, blockedByCorrectionId: null, requestedByOwnLogin: false, targetAt: '2026-05-05T00:00:00.000Z', targetType: 'start', ...o,
})
const waiting = (o: Partial<CorrectionListItem> = {}) => item({ id: 'w1', status: 'requested', kind: 'add_end', targetInTrash: false, decidedAt: null, decidedByName: null, toAt: '2026-05-05T11:00:00.000Z', ...o })

const req = (o: Partial<CorrectionListItem> = {}) => waiting({ id: 'q1', soundoffId: 'so-q1', requestedByOwnLogin: true, proposedAt: '2026-05-05T11:00:00.000Z', ...o })
const okPreview = (id = 'q1') => ({ ok: true, preview: { fingerprint: `fp-${id}`, saId: SA, saName: 'Maria Cruz', kind: 'add_end', proposedAt: '2026-05-05T11:00:00.000Z', target: { id: 't', submittedAt: '2026-05-05T00:00:00.000Z', type: 'start', shift: 'DS' }, cells: [{ periodStart: '2026-05-01', periodEnd: '2026-05-15', periodCode: '0926', openBefore: 2, openAfter: 0, workedMinsBefore: 0, workedMinsAfter: 690 }] } })
const renderPage = async (sp: Record<string, string | string[] | undefined> = {}) => render(await Page({ searchParams: Promise.resolve(sp) }))
const revertButtons = () => screen.queryAllByRole('button', { name: 'Revert' })

beforeEach(() => {
  order.length = 0
  access = CORRECTOR
  adminAvailable = true
  own = { ok: true, ids: new Set(['someone-else']) }
  listResult = { ok: true, items: [item()] }
  previewMap = { q1: okPreview() }
  pendingResult = { ok: true, items: [] }
  for (const f of [gate, loadCorrectionsList, loadOwnEmployeeIds, loadRequestPreviews, loadPendingRequests]) f.mockClear()
})

describe('corrections page', () => {
  it('the gate runs FIRST; a denied admin gets the "Not authorised." card and NO reader call', async () => {
    access = null
    await renderPage()
    expect(screen.getByText('Not authorised.')).toBeInTheDocument()
    expect(order).toEqual(['gate'])
    expect(loadCorrectionsList).not.toHaveBeenCalled()
    expect(loadOwnEmployeeIds).not.toHaveBeenCalled()
  })

  it('reads through the service role AFTER the gate', async () => {
    await renderPage()
    expect(order.slice(0, 3)).toEqual(['gate', 'pending', 'list'])
    expect(loadCorrectionsList.mock.calls[0][0]).toBe(ADMIN_CLIENT)
  })

  // R1-B2: CorrectionsLive's baseline (initialIds) must never contain a request the rendered cards lack, or polling would not see the difference
  // and the reviewer would never get the 'new request' refresh. So the pending ids are read (and resolved) BEFORE the list read starts.
  it('reads the pending ids BEFORE the list and finishes that read before the list read starts', async () => {
    let pendingDone = false
    loadPendingRequests.mockImplementationOnce(async () => { order.push('pending'); await Promise.resolve(); await new Promise((r) => setTimeout(r, 5)); pendingDone = true; return pendingResult })
    loadCorrectionsList.mockImplementationOnce(async () => { order.push('list'); expect(pendingDone, 'list read started before the pending read resolved').toBe(true); return listResult })
    await renderPage()
    expect(order.slice(0, 3)).toEqual(['gate', 'pending', 'list'])
  })

  it('a request filed between the two reads is NOT in the baseline unless it is also in the rendered list (it shows as new, one harmless refresh)', async () => {
    const db = [req({ id: 'q1' })]
    let inserted = false
    const arrive = () => { if (!inserted) { inserted = true; db.push(req({ id: 'q2', soundoffId: 'so-q2' })) } }   // lands right after whichever read runs first
    loadPendingRequests.mockImplementationOnce(async () => { order.push('pending'); const r = { ok: true, items: db.map((i) => ({ id: i.id })) }; arrive(); return r })
    loadCorrectionsList.mockImplementationOnce(async () => { order.push('list'); const r = { ok: true, items: [...db] }; arrive(); return r })
    previewMap = { q1: okPreview('q1'), q2: okPreview('q2') }
    const tree = await Page({ searchParams: Promise.resolve({}) })
    let baseline: string[] | null | undefined
    const walk = (n: ReactNode) => {
      if (Array.isArray(n)) return n.forEach(walk)
      if (!n || typeof n !== 'object' || !('props' in n)) return
      const el = n as ReactElement<Record<string, unknown>>
      if (el.type === CorrectionsLive) baseline = el.props.initialIds as string[] | null
      walk(el.props.children as ReactNode)
    }
    walk(tree)
    const rendered = new Set(((await loadCorrectionsList.mock.results[0].value) as { items: { id: string }[] }).items.map((i) => i.id))
    expect(baseline, 'CorrectionsLive got no baseline').toBeTruthy()
    for (const id of baseline ?? []) expect(rendered.has(id), `baseline id ${id} is not in the rendered list`).toBe(true)
  })

  it('a NON-super-admin corrector sees Revert on an applied Trash correction whose target is in Trash', async () => {
    await renderPage()
    expect(CORRECTOR.isSuperAdmin).toBe(false)
    expect(screen.getByText('In Trash')).toBeInTheDocument()
    expect(revertButtons()).toHaveLength(1)
  })

  it('the SA\'s own record shows the rows but no controls', async () => {
    own = { ok: true, ids: new Set([SA]) }
    await renderPage()
    expect(screen.getByTestId('correction-line')).toBeInTheDocument()
    expect(revertButtons()).toEqual([])
  })

  it('an own-record lookup failure fails closed: no controls', async () => {
    own = { ok: false }
    await renderPage()
    expect(screen.getByTestId('correction-line')).toBeInTheDocument()
    expect(revertButtons()).toEqual([])
  })

  it('a view-only admin (reports-admin write restricted) sees the rows, no buttons, and no own-record read', async () => {
    access = VIEW_ONLY
    listResult = { ok: true, items: [item(), waiting(), req()] }
    await renderPage()
    expect(screen.getByTestId('correction-line')).toBeInTheDocument()
    expect(screen.getByTestId('waiting-line')).toBeInTheDocument()
    expect(screen.getByTestId('request-line')).toBeInTheDocument()
    expect(screen.getByText('0926: 2 → 0 open duties, worked +11.5 h')).toBeInTheDocument()   // the preview is still shown
    expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull()
    expect(screen.queryByRole('button', { name: /Reject/ })).toBeNull()
    expect(revertButtons()).toEqual([])
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Cancel request' })).toBeNull()
    expect(loadOwnEmployeeIds).not.toHaveBeenCalled()
  })

  it('a later correction on the same rows hides Revert (isLatestForRows false)', async () => {
    listResult = { ok: true, items: [item({ isLatestForRows: false })] }
    await renderPage()
    expect(revertButtons()).toEqual([])
  })

  it('a failed list read shows the retry line (role=alert), never the empty state', async () => {
    listResult = { ok: false }
    await renderPage()
    expect(screen.getByRole('alert').textContent).toBe("Couldn't load corrections — reload to retry.")
    expect(screen.queryByText('None')).toBeNull()
    expect(loadOwnEmployeeIds).not.toHaveBeenCalled()
    expect(loadRequestPreviews).not.toHaveBeenCalled()
  })

  it('an empty list is the honest empty state', async () => {
    listResult = { ok: true, items: [] }
    await renderPage()
    expect(screen.getAllByText('None')).toHaveLength(4)
    expect(screen.queryByText(/Withdrawn or cancelled/)).toBeNull()
  })

  it('Retry and Cancel show only when controls are visible AND the SA did not file it; an SA-filed request gets Approve / Reject instead', async () => {
    listResult = { ok: true, items: [waiting(), waiting({ id: 'w2', soundoffId: 'so-2', requestedByOwnLogin: true, proposedAt: '2026-05-05T11:00:00.000Z' })] }
    previewMap = { w2: okPreview('w2') }
    await renderPage()
    const rows = screen.getAllByTestId('waiting-line').map((l) => l.closest('li') as HTMLElement)
    expect(rows).toHaveLength(1)
    expect(within(rows[0]).getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(within(rows[0]).getByRole('button', { name: 'Cancel request' })).toBeInTheDocument()
    const card = screen.getByTestId('request-line').closest('li') as HTMLElement
    expect(within(card).queryByRole('button', { name: /Retry/ })).toBeNull()
    expect(within(card).queryByRole('button', { name: /Cancel/ })).toBeNull()
    expect(within(card).getByRole('button', { name: /^Approve/ })).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: /^Reject/ })).toBeInTheDocument()
  })

  it('no service-role client: an unavailable alert and no reader call', async () => {
    adminAvailable = false
    await renderPage()
    expect(screen.getByRole('alert').textContent).toMatch(/unavailable/)
    expect(loadCorrectionsList).not.toHaveBeenCalled()
  })

  describe('URL contract (correctionsHref)', () => {
    it('passes ?sa= and ?soundoff= to the reader (uuids only; anything else is ignored)', async () => {
      await renderPage({ sa: SA, soundoff: SO })
      expect(loadCorrectionsList).toHaveBeenLastCalledWith(ADMIN_CLIENT, { saId: SA, soundoffId: SO })
      await renderPage({ sa: 'not-a-uuid', soundoff: [SO, SO] })
      expect(loadCorrectionsList).toHaveBeenLastCalledWith(ADMIN_CLIENT, { saId: undefined, soundoffId: undefined })
    })
    it('highlights the ?correction= row (id + ring) and shows a way back to the full list', async () => {
      await renderPage({ sa: SA, correction: CID })
      const row = document.getElementById(`correction-${CID}`)
      expect(row?.className).toMatch(/ring-2/)
      expect(screen.getByRole('link', { name: 'Show all' }).getAttribute('href')).toBe('/dashboard/reports/admin/sa-payroll/corrections')
    })
    it('the Corrections tab is the active one', async () => {
      await renderPage()
      expect(screen.getByRole('navigation', { name: 'SA payroll views' }).querySelector('[aria-current="page"]')?.textContent).toBe('Corrections')
    })
  })

  it('only PLAIN DATA crosses into the client components (no function props)', async () => {
    listResult = { ok: true, items: [item(), waiting(), req()] }
    const tree = await Page({ searchParams: Promise.resolve({}) })
    const seen: string[] = []
    const walk = (n: ReactNode) => {
      if (Array.isArray(n)) return n.forEach(walk)
      if (!n || typeof n !== 'object' || !('props' in n)) return
      const el = n as ReactElement<Record<string, unknown>>
      if (el.type === CorrectionHistory || el.type === CorrectionsWaiting || el.type === CorrectionRequests) {
        seen.push((el.type as { name: string }).name)
        for (const [k, v] of Object.entries(el.props)) {
          expect(typeof v, `prop ${k}`).not.toBe('function')
          expect(v instanceof Map || v instanceof Set, `prop ${k}`).toBe(false)
        }
      }
      walk(el.props.children as ReactNode)
    }
    walk(tree)
    expect([...new Set(seen)].sort()).toEqual(['CorrectionHistory', 'CorrectionRequests', 'CorrectionsWaiting'])
  })

  describe('Requested / Applied / Rejected / Reverted (4b)', () => {
    const headings = () => screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)
    const all = () => [
      item({ id: 'a1' }), req(), item({ id: 'r1', status: 'rejected', decisionNote: 'no', targetInTrash: false }),
      item({ id: 'v1', status: 'reverted', revertedAt: '2026-05-08T00:00:00.000Z', revertReason: 'oops' }),
      item({ id: 'x1', status: 'cancelled', decisionNote: null, targetInTrash: false }),
    ]

    it('sections in order Requested, Applied, Rejected, Reverted, then a collapsed "Withdrawn or cancelled" details for cancelled', async () => {
      listResult = { ok: true, items: all() }
      await renderPage()
      expect(headings()).toEqual(['Requested', 'Applied', 'Rejected', 'Reverted'])
      const details = screen.getByText(/Withdrawn or cancelled \(1\)/).closest('details') as HTMLDetailsElement
      expect(details.open).toBe(false)
      expect(within(details).getByTestId('withdrawn-line')).toBeInTheDocument()
      // the cancelled row is NOT in any of the four sections
      expect(screen.getAllByTestId('withdrawn-line')).toHaveLength(1)
    })

    it('each empty section is a calm "None" line; no Withdrawn details when nothing was withdrawn', async () => {
      listResult = { ok: true, items: [item({ id: 'a1' })] }
      await renderPage()
      expect(screen.getAllByText('None')).toHaveLength(3)
    })

    it('?status=requested shows only the Requested section; a junk status is ignored', async () => {
      listResult = { ok: true, items: all() }
      await renderPage({ status: 'requested' })
      expect(headings()).toEqual(['Requested'])
      expect(screen.queryByText(/Withdrawn or cancelled/)).toBeNull()
      cleanup()
      await renderPage({ status: 'nonsense' })
      expect(headings()).toEqual(['Requested', 'Applied', 'Rejected', 'Reverted'])
    })

    it('?correction=<uuid> highlights the request card (anchor id + ring); a non-uuid is ignored', async () => {
      listResult = { ok: true, items: [req({ id: CID })] }
      previewMap = { [CID]: okPreview(CID) }
      await renderPage({ correction: CID })
      expect(document.getElementById(`correction-${CID}`)?.className).toMatch(/ring-2/)
      cleanup()
      await renderPage({ correction: 'nope' })
      expect(document.getElementById(`correction-${CID}`)?.className).not.toMatch(/ring-2/)
    })

    it('an admin on their OWN SA record sees the card with no controls', async () => {
      own = { ok: true, ids: new Set([SA]) }
      listResult = { ok: true, items: [req()] }
      await renderPage()
      expect(screen.getByTestId('request-line')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Approve|Reject/ })).toBeNull()
    })

    it('an own-record lookup failure fails closed: no Approve / Reject', async () => {
      own = { ok: false }
      listResult = { ok: true, items: [req()] }
      await renderPage()
      expect(screen.getByTestId('request-line')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Approve|Reject/ })).toBeNull()
    })

    it('a failed requester lookup (nothing flagged SA-filed, all unknown) shows no Approve anywhere', async () => {
      listResult = { ok: true, items: [waiting({ id: 'u1', ownLoginUnknown: true, requestedByOwnLogin: false })] }
      await renderPage()
      expect(screen.queryByRole('button', { name: /Approve/ })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    })

    it('an ordinary corrector sees Approve and Reject on an SA-filed card', async () => {
      listResult = { ok: true, items: [req()] }
      await renderPage()
      expect(screen.getByRole('button', { name: /^Approve — Maria Cruz/ })).toBeEnabled()
      expect(screen.getByRole('button', { name: /^Reject — Maria Cruz/ })).toBeEnabled()
    })

    it('the tab bar has Corrections active, with the waiting count badge when the pending read succeeded', async () => {
      pendingResult = { ok: true, items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }
      await renderPage()
      const nav = screen.getByRole('navigation', { name: 'SA payroll views' })
      expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe('Corrections (3)')
    })

    it('NO badge when the pending read failed (unknown is not zero) and none when zero are waiting', async () => {
      pendingResult = { ok: false }
      await renderPage()
      expect(screen.getByRole('navigation', { name: 'SA payroll views' }).querySelector('[aria-current="page"]')?.textContent).toBe('Corrections')
      cleanup()
      pendingResult = { ok: true, items: [] }
      await renderPage()
      expect(screen.getByRole('navigation', { name: 'SA payroll views' }).querySelector('[aria-current="page"]')?.textContent).toBe('Corrections')
    })

    it('previews are loaded after the list, with the service role and the request clock', async () => {
      listResult = { ok: true, items: [req()] }
      await renderPage()
      expect(order.slice(0, 3)).toEqual(['gate', 'pending', 'list'])
      expect(order.indexOf('previews')).toBeGreaterThan(order.indexOf('list'))
      expect(loadRequestPreviews).toHaveBeenCalledTimes(1)
      expect(loadRequestPreviews.mock.calls[0][0]).toBe(ADMIN_CLIENT)
      expect(loadRequestPreviews.mock.calls[0][2]).toBe(Date.parse('2026-05-10T00:00:00Z'))
      expect(loadPendingRequests.mock.calls[0][0]).toBe(ADMIN_CLIENT)
    })
  })

  describe('final-wave page states', () => {
    it('the closed disclosure is labelled "Withdrawn or cancelled" (it also holds admin-cancelled rows)', async () => {
      listResult = { ok: true, items: [item({ id: 'x1', status: 'cancelled' })] }
      await renderPage()
      expect(screen.getByText('Withdrawn or cancelled (1)')).toBeInTheDocument()
    })

    it('a ?status= that hides Requested does not run the (expensive) request previews', async () => {
      listResult = { ok: true, items: [req()] }
      await renderPage({ status: 'applied' })
      expect(loadRequestPreviews).not.toHaveBeenCalled()
      await renderPage({ status: 'requested' })
      expect(loadRequestPreviews).toHaveBeenCalledTimes(1)
    })

    it('requests whose filer could not be read get a page-level "Couldn\'t tell who filed" alert, not a silent "started by an admin"', async () => {
      listResult = { ok: true, items: [waiting({ ownLoginUnknown: true })] }
      await renderPage()
      expect(screen.getByRole('alert').textContent).toMatch(/Couldn.t tell who filed some requests — reload to retry/)
    })

    it('no alert when every filer is known', async () => {
      listResult = { ok: true, items: [waiting(), req()] }
      await renderPage()
      expect(screen.queryByRole('alert')).toBeNull()
    })
  })
})
