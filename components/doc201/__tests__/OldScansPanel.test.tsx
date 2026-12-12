import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

const m = vi.hoisted(() => ({ rpc: vi.fn(), edit: vi.fn(), hr: true }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/doc201/scan-retention-actions', () => ({ removePastRetentionScans: vi.fn() }))
vi.mock('@/lib/admin-rbac/document-edit', () => ({ requireDocumentEdit: () => m.edit() }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({ marker: 'access' }),
  canViewSection: (_a: unknown, key: string) => key === 'human-resources' && m.hr,
}))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: (...a: unknown[]) => m.rpc(...a) }) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-12' }))

import OldScansPanel from '../OldScansPanel'

const candidate = { history_id: 7, guard_name: 'Synthetic Guard', guard_code: 'G7', doc_label: 'NBI Clearance', for_expiry: '2020-12-31', file_size: 2048, superseded_at: '2021-01-01T00:00:00Z', total_count: 1 }

beforeEach(() => { m.rpc.mockReset(); m.edit.mockReset(); m.hr = true })

describe('OldScansPanel', () => {
  it('loads the past-retention list through the retention RPC and offers Remove to an editor', async () => {
    m.edit.mockResolvedValue({ ok: true })
    m.rpc.mockResolvedValue({ data: [candidate], error: null })
    render(await OldScansPanel({}))
    expect(m.rpc).toHaveBeenCalledWith('doc201_scan_retention_candidates', expect.objectContaining({ p_today: '2026-11-12', p_offset: 0 }))
    expect(screen.getByText(/Synthetic Guard/)).toBeTruthy()
    expect(screen.getByLabelText('Select all')).toBeTruthy()
  })

  it('hides Remove when the viewer lacks 201 edit rights', async () => {
    m.edit.mockResolvedValue({ ok: false })
    m.rpc.mockResolvedValue({ data: [candidate], error: null })
    render(await OldScansPanel({}))
    expect(screen.getByText(/Synthetic Guard/)).toBeTruthy()
    expect(screen.queryByLabelText('Select all')).toBeNull()
  })

  it('shows a retry line when the loader fails', async () => {
    m.edit.mockResolvedValue({ ok: true })
    m.rpc.mockResolvedValue({ data: null, error: { message: 'boom' } })
    render(await OldScansPanel({}))
    expect(screen.getByText('Could not load the list — try again.')).toBeTruthy()
  })

  it('renders the heading at the requested level (h2 by default, h1 on the HR page)', async () => {
    m.edit.mockResolvedValue({ ok: true })
    m.rpc.mockResolvedValue({ data: [], error: null })
    const { unmount } = render(await OldScansPanel({}))
    expect(screen.getByRole('heading', { level: 2, name: 'Old Scans' })).toBeTruthy()
    unmount()
    render(await OldScansPanel({ headingLevel: 'h1' }))
    expect(screen.getByRole('heading', { level: 1, name: 'Old Scans' })).toBeTruthy()
  })

  it('without Human Resources view: no loader call, no list, only a no-access line', async () => {
    m.hr = false
    m.edit.mockResolvedValue({ ok: true })
    m.rpc.mockResolvedValue({ data: [candidate], error: null })
    render(await OldScansPanel({}))
    expect(m.rpc).not.toHaveBeenCalled()
    expect(m.edit).not.toHaveBeenCalled()
    expect(screen.queryByText(/Synthetic Guard/)).toBeNull()
    expect(screen.getByText('You do not have access to the old scans list.')).toBeTruthy()
  })
})
