import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProposalEditor } from './ProposalEditor'
import { CloneFromDetachmentDialog } from './CloneFromDetachmentDialog'
import { TemplateMenu } from './TemplateMenu'
import type { Proposal } from '@/lib/post-proposals/types'

const actions = vi.hoisted(() => ({ getCloneOptions: vi.fn(), previewProposalClone: vi.fn(), cloneIntoDraft: vi.fn(), applyTemplate: vi.fn(), saveAsTemplate: vi.fn(), saveProposalDraft: vi.fn(), submitProposal: vi.fn(), withdrawProposal: vi.fn(), reopenFromRejected: vi.fn() }))
vi.mock('@/lib/post-proposals/actions', () => actions)
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/dashboard/admin/clients/detachments/target/posts',
}))
vi.mock('sonner', () => ({ toast: { success: vi.fn() } }))
vi.mock('./ReconciliationCounter', () => ({ ReconciliationCounter: () => null }))
vi.mock('./ProposalRow', () => ({ ProposalRow: () => null }))
vi.mock('./ProposalCard', () => ({ ProposalCard: () => null }))
vi.mock('./SeedFromIdofDialog', () => ({ SeedFromIdofDialog: () => null }))
vi.mock('./PasteDialog', () => ({ PasteDialog: () => null }))
const proposal = { id: 'draft', status: 'draft', updated_at: 'v1', items: [], idof_entry_id: null } as unknown as Proposal
beforeEach(() => {
  vi.clearAllMocks()
  actions.getCloneOptions.mockResolvedValue({ detachments: [{ id: 'source', name: 'Source' }], templates: [{ id: 'template', name: 'Saved', detachmentId: null }], templateScope: 'organization' })
  actions.saveProposalDraft.mockResolvedValue({ ok: true, data: { proposalId: 'draft', updatedAt: 'v2' } })
})
afterEach(cleanup)

describe.each(['admin', 'supervisor'] as const)('shared editor %s', mode => {
  it('requires explicit save of dirty edits before clone/template controls become available', async () => {
    render(<ProposalEditor live={[]} idofs={[]} areas={[]} dutyWindows={{ duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null }} proposal={proposal} mode={mode} todayStr="2026-09-16" detachmentId="target" detachmentName="Target" latestRejected={null} />)
    expect(screen.getByRole('button', { name: 'Clone from detachment' })).not.toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '+ Add row' }))
    expect(screen.getByRole('button', { name: 'Clone from detachment' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Apply template' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Save as template' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Clone from detachment' })).not.toBeDisabled())
    expect(actions.saveProposalDraft).toHaveBeenCalledWith(expect.objectContaining({ proposalId: 'draft', expectedUpdatedAt: 'v1', items: [expect.objectContaining({ op: 'create' })] }))
  })
})
it('previews renamed codes before append and carries the caller version', async () => {
  const added = [{ clientKey: 'clone:P-2', post_code: 'P-2', post_name: 'Gate', shift_filter: 'DS', days_active: ['monday'], area_name: 'Entrance', command_role: null }]
  actions.previewProposalClone.mockResolvedValue({ ok: true, data: { added, changes: ['P → P-2 (code already in use)'] } })
  actions.cloneIntoDraft.mockResolvedValue({ ok: false, error: 'This proposal changed. Reload.' })
  const saved = vi.fn()
  render(<CloneFromDetachmentDialog open onOpenChange={vi.fn()} detachmentId="target" version={{ proposalId: 'draft', expectedUpdatedAt: 'v1' }} onSaved={saved} />)
  await screen.findByRole('option', { name: 'Source' })
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'source' } })
  fireEvent.click(screen.getByRole('button', { name: 'Preview posts' }))
  await screen.findByText('P → P-2 (code already in use)')
  expect(actions.cloneIntoDraft).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Append 1 posts' }))
  await screen.findByRole('alert')
  expect(actions.cloneIntoDraft).toHaveBeenCalledWith('target', 'source', { proposalId: 'draft', expectedUpdatedAt: 'v1' })
  expect(saved).not.toHaveBeenCalled()
})
it('labels admin template scope from the server even within the supervisor portal', async () => {
  render(<TemplateMenu proposalId="draft" updatedAt="v1" disabled={false} detachmentId="target" onApply={vi.fn()} onOpenChange={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Save as template' }))
  await screen.findByText(/Available organization-wide/)
})
