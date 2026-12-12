import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import HeadlineTile, { HeadlineTileSkeleton } from './HeadlineTile'
import { detachmentsTile, expiredTile, expiringTile, hardCopiesTile } from './headline-tiles'
import type { ExpiredHistoryData } from '@/lib/doc201/expired-history'
import { DOC201_GRID_KEYS, DOC201_LESC_KEY } from '@/lib/doc201/expiry'

// The pack button fetches; here it only has to be the button the tile hands its href to.
vi.mock('../ChasePackButton', () => ({
  default: (p: { href: string; label: string }) => <button type="button" data-href={p.href}>{p.label}</button>,
}))

// The hard-copy tile's link reads the page's current params; a test sets them here.
const nav = vi.hoisted(() => ({ search: '' }))
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(nav.search) }))

afterEach(() => { cleanup(); nav.search = '' })

const EXPIRED_HREF = `?tab=records&window=expired&docs=${DOC201_GRID_KEYS.filter((k) => k !== DOC201_LESC_KEY).join(',')}&pending=0`
// R2-B1: the 30-day list is the record documents only (no pending=0: the strip keeps renewals in review).
const EXPIRING_30_HREF = `?tab=records&window=30&docs=${DOC201_GRID_KEYS.filter((k) => k !== DOC201_LESC_KEY).join(',')}`

const HISTORY: ExpiredHistoryData = { months: ['2026-10', '2026-11'], rows: [], totals: [4200, 4212], frozenMonths: {}, detailMonths: {} }

describe('HeadlineTile', () => {
  it('shows the figure, its unit, the change and the target, and links the whole tile', () => {
    render(<HeadlineTile tile={expiredTile(HISTORY, { kind: 'backlog', value: 5000, month: '2026-12' })} />)
    const tile = screen.getByTestId('headline-tile-expired')
    expect(within(tile).getByText('4,212')).toBeTruthy()
    expect(within(tile).getByText('documents')).toBeTruthy()
    expect(within(tile).getByText('+12 since Oct 31')).toBeTruthy()
    expect(within(tile).getByText('Target 5,000 by Dec 2026')).toBeTruthy()
    expect(within(tile).getByRole('link').getAttribute('href')).toBe(EXPIRED_HREF)
    expect(within(tile).queryByText('unavailable')).toBeNull()
  })

  it('R1-B2: the expired tile says how many records its link opens when licences are in the figure', () => {
    const withLicences = { months: ['2026-10', '2026-11'], totals: [10, 12], frozenMonths: {}, detailMonths: {}, rows: [
      { docKey: 'nbi_clearance', counts: [6, 9] }, { docKey: DOC201_LESC_KEY, counts: [4, 3] },
    ] } as unknown as ExpiredHistoryData
    render(<HeadlineTile tile={expiredTile(withLicences, null)} />)
    const [link] = within(screen.getByTestId('headline-tile-expired')).getAllByRole('link')
    expect(link.textContent).toContain('12')
    expect(link.textContent).toContain('opens 9 (documents only)')
    expect(link.textContent).not.toContain('no licence')
  })

  it('the licence count is its own "Licence: N →" link BESIDE the tile link (never nested in it) to the Licences list', () => {
    const withLicences = { months: ['2026-10', '2026-11'], totals: [10, 12], frozenMonths: {}, detailMonths: {}, rows: [
      { docKey: 'nbi_clearance', counts: [6, 9] }, { docKey: DOC201_LESC_KEY, counts: [4, 3] },
    ] } as unknown as ExpiredHistoryData
    render(<HeadlineTile tile={expiredTile(withLicences, null)} />)
    const tile = screen.getByTestId('headline-tile-expired')
    const licence = within(tile).getByRole('link', { name: 'Licence: 3 guards with an expired licence, open the Licences list' })
    expect(licence.textContent).toBe('Licence: 3 →')
    expect(licence.getAttribute('href')).toBe('?tab=licences&window=expired&pending=0')
    expect(licence.closest('a:not([aria-label])')).toBeNull()
    expect(within(tile).getAllByRole('link')).toHaveLength(2)
  })

  it('a tile with no licences has just the one link', () => {
    render(<HeadlineTile tile={expiredTile(HISTORY, null)} />)
    expect(within(screen.getByTestId('headline-tile-expired')).getAllByRole('link')).toHaveLength(1)
  })

  it('R1-F2: the hard-copy tile link keeps every other current URL param and only sets copyview + the anchor (the card\'s param set by link, not replaced)', () => {
    nav.search = 'tab=overview&detachment=abc&sel=s1&dpage=2&copysort=overdue&copyview=supervisors'
    render(<HeadlineTile tile={hardCopiesTile([{ detachmentId: 'a', detachmentName: 'A', hardMissing: 9, promised: 0, overdue: 4, withSupervisor: 0 }], 4)} />)
    const href = screen.getByRole('link').getAttribute('href')!
    const url = new URL(href, 'http://x')
    expect(url.pathname).toBe('/dashboard/admin/deployment/expiring-files')
    expect(url.hash).toBe('#hard-copies')
    expect(Object.fromEntries(url.searchParams)).toEqual({ tab: 'overview', detachment: 'abc', sel: 's1', dpage: '2', copysort: 'overdue', copyview: 'overdue' })
  })

  it('R2-F2: switching from the Outstanding view drops that view\'s page / filter / detachment / sort (the card clears them itself on a click)', () => {
    nav.search = 'tab=overview&detachment=abc&copyview=outstanding&copyfilter=promised&copydet=d1&copypage=3&copyosort=guard:asc&copyper=25'
    render(<HeadlineTile tile={hardCopiesTile([{ detachmentId: 'a', detachmentName: 'A', hardMissing: 9, promised: 0, overdue: 4, withSupervisor: 0 }], 4)} />)
    const url = new URL(screen.getByRole('link').getAttribute('href')!, 'http://x')
    expect(Object.fromEntries(url.searchParams)).toEqual({ tab: 'overview', detachment: 'abc', copyview: 'overdue', copyper: '25' })
    expect(url.hash).toBe('#hard-copies')
  })

  it('R3-F1: already on the Past due date view, the link keeps the card\'s page (the card stays on it, so the URL must too)', () => {
    nav.search = 'tab=overview&copyview=overdue&copypage=3&copyper=25'
    render(<HeadlineTile tile={hardCopiesTile([{ detachmentId: 'a', detachmentName: 'A', hardMissing: 9, promised: 0, overdue: 4, withSupervisor: 0 }], 4)} />)
    const url = new URL(screen.getByRole('link').getAttribute('href')!, 'http://x')
    expect(Object.fromEntries(url.searchParams)).toEqual({ tab: 'overview', copyview: 'overdue', copypage: '3', copyper: '25' })
  })

  it('a failed read says "unavailable" in place of the figure, keeps the link and never shows a 0', () => {
    render(<HeadlineTile tile={expiredTile(null, { kind: 'backlog', value: 5000, month: '2026-12' })} />)
    const tile = screen.getByTestId('headline-tile-expired')
    expect(within(tile).getByText('unavailable')).toBeTruthy()
    expect(tile.textContent).not.toMatch(/\b0\b/)
    expect(tile.textContent).not.toMatch(/Target/)
    expect(within(tile).getByRole('link').getAttribute('href')).toBe(EXPIRED_HREF)
  })

  it('the detachments tile links to the table and offers the pack beside the link, not inside it', () => {
    render(<HeadlineTile tile={detachmentsTile({ ok: true, rows: [{ detachmentId: 'a', detachmentName: 'Alpha', expiredDocs: 7, guardsAffected: 3, worstDaysOverdue: 9, perType: {} }] })} />)
    const tile = screen.getByTestId('headline-tile-detachments')
    const link = within(tile).getByRole('link')
    expect(link.getAttribute('href')).toBe('#by-detachment')
    expect(link.textContent).toContain('Worst: Alpha (7 documents)')
    const pack = within(tile).getByRole('button', { name: 'Print pack' })
    expect(pack.getAttribute('data-href')).toBe('/dashboard/admin/deployment/expiring-files/print-pack/pdf')
    expect(link.contains(pack)).toBe(false)
  })

  it('the detachments tile says "unavailable" (no pack) when the ranking read failed', () => {
    render(<HeadlineTile tile={detachmentsTile({ ok: false })} />)
    const tile = screen.getByTestId('headline-tile-detachments')
    expect(within(tile).getByText('unavailable')).toBeTruthy()
    expect(within(tile).queryByRole('button')).toBeNull()
  })

  it('the expiring and hard-copy tiles link to their lists, with the past-due line on the latter', () => {
    const strip = { 7: { total: 1, byType: {} }, 14: { total: 2, byType: {} }, 30: { total: 55, byType: {} } }
    const { unmount } = render(<HeadlineTile tile={expiringTile(strip)} />)
    expect(screen.getByRole('link').getAttribute('href')).toBe(EXPIRING_30_HREF)
    expect(screen.getByText('55')).toBeTruthy()
    unmount()
    render(<HeadlineTile tile={hardCopiesTile([{ detachmentId: 'a', detachmentName: 'A', hardMissing: 9, promised: 0, overdue: 4, withSupervisor: 0 }], 4)} />)
    expect(screen.getByRole('link').getAttribute('href')).toBe('/dashboard/admin/deployment/expiring-files?tab=overview&copyview=overdue#hard-copies')
    expect(screen.getByText('4 past due date')).toBeTruthy()
  })

  it('the skeleton is a labelled busy placeholder', () => {
    render(<HeadlineTileSkeleton label="Loading expired documents" />)
    expect(screen.getByRole('status', { name: 'Loading expired documents' }).getAttribute('aria-busy')).toBe('true')
  })
})
