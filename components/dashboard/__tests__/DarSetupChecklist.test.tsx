import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/clients/detachments/det-1',
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}))

import { DarSetupChecklist, type DarSetupChecklistProps } from '../DarSetupChecklist'

const READY: DarSetupChecklistProps = {
  detachmentId: 'det-1',
  readiness: {
    activePosts: 3, assigned: 2, canOpen: 1, coverageCanOpen: 0,
    state: 'ready', missingDutyWindows: false, hasSubmittedProposal: false,
  },
  dsStart: '07:00:00', dsEnd: '19:00:00', nsStart: '19:00:00', nsEnd: '07:00:00',
  darEnabled: true, darEnabledAt: '2026-09-01T04:00:00Z', hoursLabel: 'Since Sep 1, 2026',
}
const statuses = (container: HTMLElement) =>
  [...container.querySelectorAll('li[data-step] span')].map((s) => s.textContent)

afterEach(cleanup)

describe('DarSetupChecklist', () => {
  it('marks only the missing steps as not done, and stays open', () => {
    const { container } = render(
      <DarSetupChecklist {...READY} nsStart={null} nsEnd={null} readiness={{ ...READY.readiness, canOpen: 0 }} />,
    )
    expect(statuses(container)).toEqual(['Done', 'To do', 'To do', 'Done'])
    expect(screen.getByText('Day 07:00 – 19:00. Not set: night shift.')).toBeInTheDocument()
    expect(screen.getByText('2 supervisors, 0 can sign in.')).toBeInTheDocument()
    expect(container.querySelector('details')).toBeNull()
  })

  it('folds to "all done" only when every step is done', () => {
    const { container } = render(<DarSetupChecklist {...READY} />)
    expect(container.querySelector('details')).not.toHaveAttribute('open')
    expect(screen.getByText('DAR setup: all done')).toBeInTheDocument()
  })
})
