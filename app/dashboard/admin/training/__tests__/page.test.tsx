import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import { stubPing, resetSafeRefresh } from '@/__tests__/helpers/safe-refresh'
import type { TrainingCurriculum } from '@/types/training'

const h = vi.hoisted(() => ({
  getAllCurricula: vi.fn(), getModulesWithDetail: vi.fn(), getCurriculumAssignments: vi.fn(), getAllClients: vi.fn(),
  previewCadenceImpact: vi.fn(),
}))

vi.mock('../loader', () => ({
  getAllCurricula: h.getAllCurricula, getModulesWithDetail: h.getModulesWithDetail,
  getCurriculumAssignments: h.getCurriculumAssignments, getAllClients: h.getAllClients,
}))
vi.mock('../actions', () => ({ previewCadenceImpact: h.previewCadenceImpact, setAssignmentCadence: vi.fn() }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))
vi.mock('sonner', async () => (await import('@/__tests__/helpers/sonner-mock')).sonnerMock)
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))
vi.mock('@/components/pickers/EmployeePicker', () => ({ default: () => null }))

import TrainingAdminPage from '../page'

const track = (id: string, name: string, isDefault = false): TrainingCurriculum => ({
  id, key: id, name, description: null, applies_to: 'client', is_default: isDefault, show_to_all: false, active: true,
  created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z',
})
const curricula = [track('def', 'Default track', true), track('a', 'Track A'), track('b', 'Track B')]
const view = {
  clients: [{ id: 'cl1', name: 'Acme', cadence: { mode: 'interval', value: 6, unit: 'months' }, moduleOverrides: [] }],
  detachments: [], positions: [], modules: [], reachCount: 5, hasPublishedRequiredModule: true,
}

const page = async (curriculum?: string) => TrainingAdminPage({ searchParams: Promise.resolve({ curriculum }) })
const lost = () => Promise.reject(new Error('down'))

beforeEach(() => {
  vi.clearAllMocks()
  stubPing()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.getAllCurricula.mockResolvedValue(curricula)
  h.getModulesWithDetail.mockResolvedValue([])
  h.getCurriculumAssignments.mockResolvedValue(view)
  h.getAllClients.mockResolvedValue([])
  h.previewCadenceImpact.mockResolvedValue({ ok: true, data: { affectedGuards: 2, dueNow: 0, overdueNow: 0 } })
})
afterEach(() => { cleanup(); resetSafeRefresh(); vi.unstubAllGlobals() })

describe('Curricula page reads that do not load', () => {
  it('curricula lost → says so, never "No curriculum"', async () => {
    h.getAllCurricula.mockImplementation(lost)
    render(await page())
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn\'t load the curricula')
    expect(screen.queryByText(/No curriculum/)).toBeNull()
  })

  it('modules lost → says so, no "No modules yet", Add module is there but off', async () => {
    h.getModulesWithDetail.mockImplementation(lost)
    render(await page())
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn\'t load the modules')
    expect(screen.queryByText(/No modules yet/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Add module' })).toBeDisabled()
  })

  it('assignments lost → says so, no "No targets yet"', async () => {
    h.getCurriculumAssignments.mockImplementation(lost)
    render(await page('a'))
    expect(screen.getByRole('alert')).toHaveTextContent('Couldn\'t load who this curriculum is assigned to')
    expect(screen.queryByText(/No targets yet/)).toBeNull()
  })
})

describe('Curricula page picked curriculum', () => {
  it('an unknown ?curriculum= says it was not found and which one is shown', async () => {
    render(await page('gone'))
    expect(screen.getByText('That curriculum was not found. Showing Default track instead.')).toBeInTheDocument()
  })

  // The waiting confirm writes to the curriculum it was opened for.
  it('switching curriculum drops a waiting confirm', async () => {
    const { rerender } = render(await page('a'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply every 6 months' })).toBeInTheDocument())
    rerender(await page('b'))
    expect(screen.queryByRole('button', { name: 'Apply every 6 months' })).toBeNull()
  })
})
