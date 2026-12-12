import React from 'react'
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react'

// The portal flavour of the Licences table: downloads carry the roster scope, and each row can open the existing on-behalf renewal dialog
// (the supervisor's own submit action; this table never writes).
const h = vi.hoisted(() => ({ search: '', target: null as any, dialogProps: null as any }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(h.search),
}))
vi.mock('@/lib/use-url-params', () => ({ useUrlParams: () => ({ writeParams: vi.fn(), hrefWith: () => '/x' }) }))
vi.mock('../ChasePackButton', () => ({ default: (p: { label: string; href: string }) => <button type="button" data-href={p.href}>{p.label}</button> }))
vi.mock('@/components/admin/queue-page/PaginationFooter', () => ({ default: () => null }))
vi.mock('@/components/doc201/RenewalSubmitDialog', () => ({
  default: (p: any) => { h.dialogProps = p; return <div data-testid="dialog">{p.target ? `open:${p.target.guardName}:${p.target.docKey}:${p.target.currentExpiry}` : 'closed'}</div> },
}))

vi.mock('./actions', () => ({ notifyLicencesNow: vi.fn(), listedLicenceIds: vi.fn(async () => ({ ok: true, data: [] })) }))
vi.mock('@/app/dashboard/supervisors-portal/expiring-files/licences/actions', () => ({ notifyLicencesNow: vi.fn(), listedLicenceIds: vi.fn(async () => ({ ok: true, data: [] })) }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => vi.fn(), noteServerReached: () => false }))

import LicencesTable from './LicencesTable'
import type { LicenceListParams, LicenceRow } from '@/lib/doc201/licence-list'

const PARAMS: LicenceListParams = { noDate: false, from: null, to: null, expiredOnly: false, includePending: false, detachmentId: null, q: null, sort: 'expiry:asc', page: 1, perPage: 25 }
const row = (over: Partial<LicenceRow> = {}): LicenceRow => ({
  employeeId: 'e1', fullName: 'Ana Reyes', guardCode: 'G-001', status: 'on_duty', detachmentId: 'd1', detachmentName: 'Alpha Mall',
  commanderName: null, licenceExpiryDate: '2026-11-01', renewalInReview: false, submissionMarkerMissing: false, hardCopyState: null, lastNoticeAt: null, ...over,
})
const renderIt = (rows: LicenceRow[], extra: Record<string, unknown> = {}) => render(
  <LicencesTable rows={rows} total={rows.length} today="2026-11-14" params={PARAMS} downloadBase="/p/licences" profileBase="/p/guards" {...extra} />,
)
beforeEach(() => { h.search = ''; h.dialogProps = null })
afterEach(cleanup)

describe('LicencesTable (supervisor portal)', () => {
  it('the admin tab has no renewal column or dialog', () => {
    renderIt([row()])
    expect(screen.queryByText('File renewed licence photo')).toBeNull()
    expect(screen.queryByTestId('dialog')).toBeNull()
  })

  it('carries the portal scope params into both downloads, and nothing else from the URL', () => {
    h.search = 'tab=licences&det=D1&sup=S1&junk=x&window=expired'
    renderIt([row()], { carryParams: ['det', 'dets', 'sup', 'client', 'view'] })
    for (const label of ['Download PDF', 'Download Excel']) {
      const href = screen.getByText(label).getAttribute('data-href')!
      const q = new URLSearchParams(href.split('?')[1])
      expect(q.get('det')).toBe('D1')
      expect(q.get('sup')).toBe('S1')
      expect(q.get('window')).toBe('expired')
      expect(q.has('junk')).toBe(false)
      expect(q.has('tab')).toBe(false)
    }
  })

  it('"File renewed licence photo" opens the existing dialog for that guard, as the security licence (lesc) with its current expiry', () => {
    renderIt([row()], { fileRenewal: true })
    expect(screen.getByTestId('dialog').textContent).toBe('closed')
    fireEvent.click(screen.getByText('File renewed licence photo'))
    expect(screen.getByTestId('dialog').textContent).toBe('open:Ana Reyes:lesc:2026-11-01')
    expect(h.dialogProps.hardCopy).toEqual({ audience: 'supervisor', today: '2026-11-14' })
    // No actions override: the dialog's default is the supervisor-portal on-behalf action.
    expect(h.dialogProps.actions).toBeUndefined()
  })

  it('is disabled while a renewal is already in review (or its marker is missing), and says why', () => {
    renderIt([row({ renewalInReview: true }), row({ employeeId: 'e2', fullName: 'Bo', submissionMarkerMissing: true }), row({ employeeId: 'e3', fullName: 'Cy' })], { fileRenewal: true })
    const rows = screen.getAllByRole('row').slice(1)
    const btn = (i: number) => within(rows[i]).getByText('File renewed licence photo') as HTMLButtonElement
    expect(btn(0).disabled).toBe(true)
    expect(btn(0).title).toContain('already in review')
    expect(btn(1).disabled).toBe(true)
    expect(btn(2).disabled).toBe(false)
  })
})
