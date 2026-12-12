import { beforeEach, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import RecertExpiryView from './RecertExpiryView'
import { loadRefresherDueRows, type RefresherDueRow } from '@/lib/training/recert-admin'

vi.mock('@/lib/training/recert-admin', () => ({ loadRefresherDueRows: vi.fn() }))
vi.mock('@/app/dashboard/admin/training/refreshers/refresher-lens-config', () => ({ StatePill: ({ state }: { state: string }) => <span>{state}</span> }))

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(loadRefresherDueRows).mockResolvedValue([])
})

it('loads office certificates, labels positions, and carries the audience to refreshers', async () => {
  const row: RefresherDueRow = {
    completionId: 'cert', employeeId: 'employee', fullName: 'Office Person', guardCode: null,
    employeeStatus: 'office_staff', position: 'Department Manager', detachmentId: null, detachmentName: null,
    clientId: null, clientName: null, moduleId: 'module', moduleTitle: 'Safety', curriculumId: 'curriculum', curriculumName: 'Safety',
    cycle: 1, completedAt: '2026-01-01T00:00:00Z', dueAt: '2026-07-01T00:00:00Z', recertState: 'overdue',
    cadenceSource: 'module', retroEnforced: false, wouldLock: false, enforcement: '',
  }
  vi.mocked(loadRefresherDueRows).mockResolvedValue([row, { ...row, completionId: 'current', moduleTitle: 'Current module', recertState: 'up_to_date' }])
  render(await RecertExpiryView({ audience: 'office' }))
  expect(loadRefresherDueRows).toHaveBeenCalledWith({ detachmentId: null, audience: 'office' })
  expect(screen.getByRole('columnheader', { name: 'Position' })).toBeInTheDocument()
  expect(screen.getByText('Department Manager')).toBeInTheDocument()
  expect(screen.queryByText('Current module')).not.toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Full refreshers lens →' })).toHaveAttribute('href', '/dashboard/admin/training/refreshers?audience=office')
  expect(screen.getByRole('link', { name: 'Office staff' })).toHaveAttribute('aria-current', 'page')
})

it('defaults to guards and lets the user switch to office without carrying guard filters', async () => {
  render(await RecertExpiryView({ detachmentId: 'site', employeeId: 'guard' }))
  expect(loadRefresherDueRows).toHaveBeenCalledWith({ detachmentId: 'site', audience: 'guards' })
  expect(screen.getByRole('link', { name: 'Office staff' })).toHaveAttribute('href', '/dashboard/admin/deployment/expiring-files?tab=training&audience=office')
  expect(screen.getByRole('link', { name: 'Full refreshers lens →' })).toHaveAttribute('href', '/dashboard/admin/training/refreshers?det=site')
})
