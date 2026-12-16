import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { chaseFixtureRows } from '@/lib/doc201/__tests__/chase-selection-fixtures'

// Portal 201 Files tab: the same per-document multi-select as the admin chase page. It hides the excluded columns, drops guards whose only
// gap it was, carries the same ?types= into the chase-list and Bring-originals links, and a hand-picked set lights no preset chip.
const h = vi.hoisted(() => ({ search: '' as string, writes: [] as Array<{ query: string; opts: unknown }> }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(h.search),
}))
vi.mock('@/lib/use-url-params', () => ({
  useUrlParams: () => ({
    readParams: () => new URLSearchParams(h.search),
    writeParams: (mutate: (sp: URLSearchParams) => void, opts?: unknown) => {
      const sp = new URLSearchParams(h.search)
      mutate(sp)
      h.search = sp.toString()
      h.writes.push({ query: sp.toString(), opts })
    },
  }),
}))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))
vi.mock('../actions', () => ({ withdrawDoc201Renewal: vi.fn() }))
vi.mock('@/components/doc201/RenewalSubmitDialog', () => ({ default: () => null }))
vi.mock('@/components/guards/GuardThumbnail', () => ({ default: () => null, GuardThumbnail: () => null }))

import ExpiringFilesView from '../ExpiringFilesView'

const FRESHNESS = { newestImport: null, newestFileDate: null, types: [], lagging: [] }
const NO_DRUG = 'neuro_psych,nbi_clearance,barangay_clearance,police_clearance,medical_cert,chest_xray,training_sbr,lesc'
const headers = () => within(screen.getByRole('table')).getAllByRole('columnheader').map((th) => th.textContent?.trim())

function mount() {
  const { expired } = chaseFixtureRows()
  return render(
    <ExpiringFilesView
      expiredRows={expired} expiringRows={[]} renewedRows={[]} pendingRows={[]} pendingKeys={[]}
      canSubmit={false} freshness={FRESHNESS as never} today="2026-11-09" isAdmin={false} initialTab="expired"
      highlightGuardId={null} showDetachment={false} rosterHref="/x" chaseListDetachmentId="d1"
    />,
  )
}
const href = (name: RegExp) => screen.getByRole('link', { name }).getAttribute('href')

beforeEach(() => { h.search = ''; h.writes.length = 0 })

describe('ExpiringFilesView document selection', () => {
  it('hides the excluded column, drops the guard whose only gap it was, and carries ?types= into both PDFs', () => {
    mount()
    expect(headers()).toContain('Drug Test')
    expect(within(screen.getByRole('table')).getByText('Bravo Guard')).toBeTruthy()
    expect(href(/Print chase list/)).toBe('/dashboard/supervisors-portal/expiring-files/chase-list/pdf?det=d1')
    expect(href(/Download Excel/)).toBe('/dashboard/supervisors-portal/expiring-files/chase-list/xlsx?det=d1')

    fireEvent.click(screen.getByRole('button', { name: /Documents:/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Drug Test' }))

    expect(headers()).not.toContain('Drug Test')
    expect(within(screen.getByRole('table')).queryByText('Bravo Guard')).toBeNull()
    expect(within(screen.getByRole('table')).getByText('Alpha Guard')).toBeTruthy()
    expect(href(/Print chase list/)).toBe(`/dashboard/supervisors-portal/expiring-files/chase-list/pdf?det=d1&types=${NO_DRUG},other`)
    expect(href(/Download Excel/)).toBe(`/dashboard/supervisors-portal/expiring-files/chase-list/xlsx?det=d1&types=${NO_DRUG},other`)
    expect(href(/Hard copies to bring/)).toBe(`/dashboard/supervisors-portal/expiring-files/bring-originals/pdf?det=d1&types=${NO_DRUG},other`)
    const last = h.writes[h.writes.length - 1]
    expect(new URLSearchParams(last.query).get('types')).toBe(`${NO_DRUG},other`)
    expect(last.opts).toEqual({ shallow: true })
    // Hand-picked set: no preset chip is lit.
    expect(screen.queryAllByRole('button', { pressed: true }).filter((b) => /Walk-in|Clinic|licence|Medical|^All/.test(b.textContent ?? ''))).toHaveLength(0)
  })

  it('a preset chip replaces the selection; a pasted link seeds it', () => {
    h.search = `types=${NO_DRUG},other`
    mount()
    expect(headers()).not.toContain('Drug Test')
    fireEvent.click(screen.getByRole('button', { name: /^All/ }))
    expect(headers()).toContain('Drug Test')
    expect(href(/Print chase list/)).toBe('/dashboard/supervisors-portal/expiring-files/chase-list/pdf?det=d1')
  })
})
