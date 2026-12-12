import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { countOpenDifferences, loadLastChecks } from '@/lib/master-sheet/read'
import { SheetMismatchCard } from '../SheetMismatchCard'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({})) }))
vi.mock('@/lib/master-sheet/read', () => ({ countOpenDifferences: vi.fn(), loadLastChecks: vi.fn() }))

const check = (outcome: 'ok' | 'failed') => ({ id: 'c', started_at: '2026-11-27T22:00:00Z', check_outcome: outcome, published_at: null, error: null, error_kind: null })

beforeEach(() => vi.clearAllMocks())

describe('SheetMismatchCard', () => {
  it('shows the open count across both destinations, warns when > 0, and links each destination with its own count', async () => {
    vi.mocked(countOpenDifferences).mockResolvedValue({ tools: 2, idof: 3 })
    vi.mocked(loadLastChecks).mockResolvedValue({ latest: check('ok'), lastOk: check('ok') })
    const { container } = render(await SheetMismatchCard())
    expect(screen.getByText('5')).toBeInTheDocument()
    expect(container.querySelector('.border-amber-300')).not.toBeNull()
    expect(screen.getByRole('link', { name: 'Specs (2) →' })).toHaveAttribute('href', '/dashboard/admin/clients/detachments/maintenance/master-sheet?tab=differences')
    expect(screen.getByRole('link', { name: 'Headcount (3) →' })).toHaveAttribute('href', '/dashboard/admin/clients/idof/sheet-vs-idof')
  })

  it('dates the last check by its Manila day: a 22:00 UTC start is the next morning in Manila', async () => {
    vi.mocked(countOpenDifferences).mockResolvedValue({ tools: 0, idof: 0 })
    vi.mocked(loadLastChecks).mockResolvedValue({ latest: check('ok'), lastOk: check('ok') })
    const { container } = render(await SheetMismatchCard())
    expect(container.querySelector('time')).toHaveAttribute('datetime', '2026-11-28')
  })

  it('says the last check failed when it did', async () => {
    vi.mocked(countOpenDifferences).mockResolvedValue({ tools: 0, idof: 0 })
    vi.mocked(loadLastChecks).mockResolvedValue({ latest: check('failed'), lastOk: check('ok') })
    render(await SheetMismatchCard())
    expect(screen.getByText('Last check failed')).toBeInTheDocument()
  })

  it('degrades to a "—" card and never throws when the read fails (it must not 500 the ledger page)', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(countOpenDifferences).mockRejectedValue(new Error('boom'))
    render(await SheetMismatchCard())
    expect(screen.getByText('—')).toBeInTheDocument()
    spy.mockRestore()
  })
})
