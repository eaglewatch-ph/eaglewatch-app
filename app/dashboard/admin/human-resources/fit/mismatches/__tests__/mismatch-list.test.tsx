import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import type { MismatchRow } from '@/lib/fit/data'
import { MismatchesClient } from '../MismatchesClient'

// The failure caught: a view-only admin is offered "Find a better site", which leads to a page that only says they
// may not use it.
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))

const row: MismatchRow = {
  guardId: 'g1', guardName: 'Demo Guard', guardCode: 'D-1', status: 'on_duty', detachmentId: 'd1', detachmentName: 'Demo Site', clientName: 'Demo Client',
  kind: 'misfit', failures: [{ key: 'height', required: null, actual: null }], eduMargin: 0,
  signals: { iasCaseCount: 0, iasPenaltyTotal: 0, violationCount: 0, experienceMonths: null, training: { enrolled: false, requiredComplete: null, overallPct: null } },
}
const fitLinks = () => screen.queryAllByRole('link').filter((a) => a.getAttribute('href')?.includes('/fit?employeeId='))

afterEach(cleanup)

describe('Guards who do not fit their site', () => {
  it('links an editor to the better-site search', () => {
    render(<MismatchesClient rows={[row]} canEdit />)
    expect(fitLinks().length).toBeGreaterThan(0)
  })

  it('offers a view-only admin no better-site link', () => {
    render(<MismatchesClient rows={[row]} canEdit={false} />)
    expect(screen.getAllByText('Demo Guard').length).toBeGreaterThan(0)
    expect(fitLinks()).toEqual([])
  })
})
