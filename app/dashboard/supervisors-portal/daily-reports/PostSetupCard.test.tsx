import { beforeEach, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { createClient } from '@/lib/supabase/server'
import { getLatestRejected, getOpenProposal } from '@/lib/post-proposals/read'
import type { Proposal } from '@/lib/post-proposals/types'
import { PostSetupCard } from './PostSetupCard'

vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn() }))
vi.mock('@/lib/post-proposals/read', () => ({ getLatestRejected: vi.fn(), getOpenProposal: vi.fn() }))

let responses: Record<string, { data?: unknown; count?: number; error?: unknown }>
beforeEach(() => {
  vi.clearAllMocks()
  responses = {
    detachment_posts: { count: 0 },
    detachments: { data: { duty_ds_start: '06:00', duty_ns_start: '18:00', is_dar_enabled: true } },
    detachment_supervisors: { data: [{ employees: { status: 'on_duty', user_id: 'user', linked_user_ids: [] } }] },
    dar_supervisor_coverage: { data: [] },
  }
  vi.mocked(createClient).mockResolvedValue({ from: (table: string) => {
    const query: Record<string, unknown> = { then: (resolve: (v: unknown) => unknown) => Promise.resolve(responses[table]).then(resolve) }
    for (const method of ['select', 'eq', 'single', 'is', 'lte', 'gte']) query[method] = () => query
    return query
  } } as unknown as Awaited<ReturnType<typeof createClient>>)
  vi.mocked(getOpenProposal).mockResolvedValue(null)
  vi.mocked(getLatestRejected).mockResolvedValue(null)
})

it.each([
  [null, false, 'No posts yet — set them up'],
  ['draft', false, 'Draft saved'],
  ['submitted', false, 'Awaiting admin approval'],
  [null, true, 'Rejected — reopen'],
] as const)('shows setup state %s / rejected %s', async (status, rejected, label) => {
  if (status) vi.mocked(getOpenProposal).mockResolvedValue({ status } as Proposal)
  if (rejected) vi.mocked(getLatestRejected).mockResolvedValue({ status: 'rejected' } as Proposal)
  render(await PostSetupCard({ det: 'site', scope: { sup: 'officer' } }))
  expect(screen.getByText(label)).toBeInTheDocument()
  expect(screen.getByRole('link')).toHaveAttribute('href', expect.stringContaining('det=site'))
  expect(screen.getByRole('link')).toHaveAttribute('href', expect.stringContaining('sup=officer'))
})

it('keeps a Ready entry after approval materializes posts and closes the proposal', async () => {
  responses.detachment_posts.count = 3
  render(await PostSetupCard({ det: 'site', scope: {} }))
  expect(screen.getByText('Ready')).toBeInTheDocument()
  expect(getLatestRejected).not.toHaveBeenCalled()
})

it.each([
  ['detachment_supervisors', { data: [] }, 'Nobody can open'],
  ['detachments', { data: { duty_ds_start: null, duty_ns_start: null, is_dar_enabled: true } }, 'No duty times'],
  ['detachments', { data: { duty_ds_start: '06:00', duty_ns_start: '18:00', is_dar_enabled: false } }, 'Posts configured — DAR not enabled'],
] as const)('does not call posts Ready when %s is incomplete', async (table, value, label) => {
  responses.detachment_posts.count = 3
  responses[table] = value
  render(await PostSetupCard({ det: 'site', scope: {} }))
  expect(screen.getByText(label)).toBeInTheDocument()
  expect(screen.queryByText('Ready')).not.toBeInTheDocument()
})

it('fails rather than reporting no posts when the count query fails', async () => {
  responses.detachment_posts = { error: { message: 'unavailable' } }
  await expect(PostSetupCard({ det: 'site', scope: {} })).rejects.toThrow('Could not load post setup status.')
})
