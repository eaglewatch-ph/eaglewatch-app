// @vitest-environment jsdom
// The Refreshers list: a dropped nudge, a junk address, a pick made while the detachment loads, and a view-only admin.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, cleanup, fireEvent, screen } from '@testing-library/react'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'
import { TodayProvider } from '@/lib/datetime/today-context'

const nav = vi.hoisted(() => ({ search: '', push: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: nav.push, replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/training/refreshers',
  useSearchParams: () => new URLSearchParams(nav.search),
}))
vi.mock('../dashboard/nudge-actions', () => ({ nudgeTrainingSupervisor: vi.fn(), bulkNudgeTrainingSupervisors: vi.fn() }))
vi.mock('./refresher-export-actions', () => ({ exportRefresherRows: vi.fn(async () => []) }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: () => null }))
vi.mock('@/components/training/CertificateLink', () => ({ CertificateLink: () => null }))
vi.mock('@/components/ui/BackToTop', () => ({ BackToTop: () => null }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({
  default: (p: { onChange: (d: { id: string }) => void }) => <button type="button" onClick={() => p.onChange({ id: 'det-2' })}>Pick Det Two</button>,
}))

import RefresherLensClient from './RefresherLensClient'
import { nudgeTrainingSupervisor } from '../dashboard/nudge-actions'
import type { RefresherDueRow } from '@/lib/training/recert-admin'

function row(id: string, fullName: string, recertState: RefresherDueRow['recertState'], dueAt: string, curriculumId = 'c1'): RefresherDueRow {
  return {
    completionId: `cert-${id}`, employeeId: id, fullName, guardCode: `G-${id}`, position: 'Security Guard', employeeStatus: 'on_duty',
    detachmentId: 'det-1', detachmentName: 'Det One', clientId: 'cl-1', clientName: 'Client One',
    moduleId: `m-${curriculumId}`, moduleTitle: `Module ${curriculumId}`, curriculumId, curriculumName: `Track ${curriculumId}`,
    cycle: 1, completedAt: '2026-01-01T00:00:00Z', dueAt, recertState, cadenceSource: 'module',
    retroEnforced: false, wouldLock: false, enforcement: '',
  }
}
const ROWS = [
  row('e1', 'Olivia Overdue', 'overdue', '2026-09-27T00:00:00Z'),
  row('e2', 'Dora DueSoon', 'due_soon', '2026-10-12T00:00:00Z', 'c2'),
]

function mount(over: { canEdit?: boolean } = {}) {
  return render(
    <TodayProvider today="2026-10-07" nowMs={Date.parse('2026-10-07T00:00:00Z')}>
      <RefresherLensClient
        rows={ROWS}
        initialDetachment={null}
        exportParams={{ detachmentId: null, audience: 'guards' }}
        today="2026-10-07"
        audience="guards"
        dueSoonDays={14}
        canEdit={over.canEdit ?? true}
        links={{ employees: true, detachments: true }}
      />
    </TodayProvider>,
  )
}

afterEach(cleanup)
beforeEach(() => {
  vi.clearAllMocks()
  nav.search = ''
  __resetUrlParamsOptimistic()
  window.history.replaceState(null, '', '/dashboard/admin/training/refreshers')
  // jsdom has no matchMedia.
  window.matchMedia = ((q: string) => ({
    matches: false, media: q, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
})

describe('Refreshers list', () => {
  // Catches a dropped call leaving the row's button locked for good.
  it('a rejected Nudge leaves a usable Retry', async () => {
    vi.mocked(nudgeTrainingSupervisor).mockRejectedValue(new TypeError('Failed to fetch'))
    mount()
    fireEvent.click(screen.getAllByRole('button', { name: 'Nudge' })[0])
    const retry = (await screen.findAllByRole('button', { name: 'Retry' }))[0]
    expect(retry).toBeEnabled()
  })

  // Catches an unknown ?age= value silently filtering as "90+ days".
  it('an unknown overdue age filters nothing', () => {
    nav.search = 'age=junk'
    window.history.replaceState(null, '', '/dashboard/admin/training/refreshers?age=junk')
    mount()
    expect(screen.getAllByText('Olivia Overdue').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Dora DueSoon').length).toBeGreaterThan(0)
  })

  // Catches a pick made while the detachment is still loading dropping the detachment (or itself).
  it('a track picked while the detachment navigation is pending keeps both', () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Pick Det Two' }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter by track' }), { target: { value: 'c2' } })
    const last = new URL(String(nav.push.mock.calls.at(-1)?.[0]), 'https://example.test')
    expect(last.searchParams.get('det')).toBe('det-2')
    expect(last.searchParams.get('track')).toBe('c2')
  })

  // Catches controls the server refuses being offered to an admin who may only look.
  it('a view-only admin sees no Nudge', () => {
    mount({ canEdit: false })
    expect(screen.getAllByText('Olivia Overdue').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /nudge/i })).toBeNull()
  })
})
