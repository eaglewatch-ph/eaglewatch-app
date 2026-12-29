import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { requireSupervisorCoverageOrAdmin } from '@/lib/dar-scope'
import { readLatestRejected, readOpenProposal, loadEditorContext } from '@/lib/post-proposals/read'
import { ProposalEditor } from '@/components/post-proposals/ProposalEditor'
import PostSetupPage from './page'

vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdminPage: vi.fn() }))
vi.mock('@/lib/dar-scope', () => ({ requireSupervisorCoverageOrAdmin: vi.fn() }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-09-16' }))
vi.mock('@/lib/post-proposals/read', () => ({
  readLatestRejected: vi.fn(), readOpenProposal: vi.fn(), loadEditorContext: vi.fn(),
}))
vi.mock('@/components/post-proposals/ProposalEditor', () => ({ ProposalEditor: vi.fn(() => <div>Editor</div>) }))
vi.mock('next/navigation', () => ({ redirect: (href: string) => { throw new Error(`redirect:${href}`) } }))

const sites = [{ id: 'site-a', name: 'Site A', clientName: 'Client A' }, { id: 'site-b', name: 'Site B', clientName: null }]
function setAccess(detachments = sites, isAdmin = false) {
  vi.mocked(requireSupervisorOrAdminPage).mockResolvedValue({
    detachmentIds: detachments.map(d => d.id), detachments, isAdmin,
  } as Awaited<ReturnType<typeof requireSupervisorOrAdminPage>>)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(ProposalEditor).mockImplementation(() => <div>Editor</div>)
  setAccess()
  vi.mocked(requireSupervisorCoverageOrAdmin).mockResolvedValue({ userId: 'user', employeeId: 'employee', role: 'supervisor' })
  vi.mocked(loadEditorContext).mockResolvedValue({
    live: [], idofs: [], areas: [], detachmentName: 'Site A', darOn: false,
    dutyWindows: { duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null },
  })
  vi.mocked(readOpenProposal).mockResolvedValue({ proposal: null, failed: false })
  vi.mocked(readLatestRejected).mockResolvedValue({ proposal: null, failed: false })
})

describe('supervisor post setup route', () => {
  it('resets unsaved editor state when the selected detachment changes without an open proposal', async () => {
    // Model the editor's local unsaved rows. Both sites have proposal=null,
    // so only the route's detachment identity can force this state to reset.
    vi.mocked(ProposalEditor).mockImplementation(function StatefulEditor() {
      const [row, setRow] = useState('')
      return <input aria-label="Unsaved post" value={row} onChange={event => setRow(event.target.value)} />
    })
    const view = render(await PostSetupPage({ searchParams: Promise.resolve({ det: 'site-a' }) }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Unsaved post' }), { target: { value: 'Site A gate' } })
    expect(screen.getByRole('textbox')).toHaveValue('Site A gate')

    view.rerender(await PostSetupPage({ searchParams: Promise.resolve({ det: 'site-b' }) }))
    expect(screen.getByRole('textbox')).toHaveValue('')
    expect(vi.mocked(ProposalEditor).mock.calls.at(-1)?.[0]).toMatchObject({ detachmentId: 'site-b', proposal: null })
  })

  it('shows an informative empty state without reading proposal data', async () => {
    setAccess([])
    render(await PostSetupPage({ searchParams: Promise.resolve({}) }))
    expect(screen.getByText('No detachments')).toBeInTheDocument()
    expect(loadEditorContext).not.toHaveBeenCalled()
  })

  it('redirects a single site and retains header scope', async () => {
    setAccess([sites[0]])
    await expect(PostSetupPage({ searchParams: Promise.resolve({ sup: 'officer' }) }))
      .rejects.toThrow(/redirect:.*post-setup\?.*det=site-a/)
    expect(loadEditorContext).not.toHaveBeenCalled()
  })

  it('offers only accessible sites when there are several', async () => {
    render(await PostSetupPage({ searchParams: Promise.resolve({ sup: 'officer' }) }))
    const links = screen.getAllByRole('link')
    expect(links).toHaveLength(2)
    expect(links[0]).toHaveAttribute('href', expect.stringContaining('det=site-a'))
    expect(links[0]).toHaveAttribute('href', expect.stringContaining('sup=officer'))
    expect(links[1]).toHaveTextContent('Site B')
    expect(loadEditorContext).not.toHaveBeenCalled()
  })

  it.each(['supervisor', 'covering_supervisor', 'admin'] as const)('mounts supervisor mode after the %s coverage gate', async role => {
    setAccess(role === 'supervisor' ? sites : [], role === 'admin')
    vi.mocked(requireSupervisorCoverageOrAdmin).mockResolvedValue({ userId: 'user', employeeId: null, role })
    render(await PostSetupPage({ searchParams: Promise.resolve({ det: 'site-a' }) }))
    expect(requireSupervisorCoverageOrAdmin).toHaveBeenCalledWith('site-a', '2026-09-16')
    expect(screen.getByRole('heading', { name: 'Set up posts — Site A' })).toBeInTheDocument()
    expect(vi.mocked(ProposalEditor).mock.calls[0][0]).toMatchObject({ mode: 'supervisor', detachmentId: 'site-a', proposal: null })
    expect(readLatestRejected).toHaveBeenCalledWith('site-a')
  })

  it('does not read proposal data when the role gate denies access', async () => {
    vi.mocked(requireSupervisorOrAdminPage).mockRejectedValueOnce(new Error('role denied'))
    await expect(PostSetupPage({ searchParams: Promise.resolve({ det: 'site-a' }) })).rejects.toThrow('role denied')
    expect(requireSupervisorCoverageOrAdmin).not.toHaveBeenCalled()
    expect(loadEditorContext).not.toHaveBeenCalled()
  })

  it('does not read proposal data when current coverage is denied', async () => {
    vi.mocked(requireSupervisorCoverageOrAdmin).mockRejectedValueOnce(new Error('coverage denied'))
    await expect(PostSetupPage({ searchParams: Promise.resolve({ det: 'site-a' }) })).rejects.toThrow('coverage denied')
    expect(loadEditorContext).not.toHaveBeenCalled()
    expect(readOpenProposal).not.toHaveBeenCalled()
    expect(readLatestRejected).not.toHaveBeenCalled()
  })
})
