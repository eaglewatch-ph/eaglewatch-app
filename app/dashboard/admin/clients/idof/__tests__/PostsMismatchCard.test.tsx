// app/dashboard/admin/clients/idof/__tests__/PostsMismatchCard.test.tsx
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { loadPostsVsIdof } from '@/lib/post-proposals/posts-vs-idof'
import type { SiteRow } from '@/lib/post-proposals/posts-vs-idof'
import { PostsMismatchCard } from '../PostsMismatchCard'

vi.mock('@/lib/post-proposals/posts-vs-idof', () => ({ loadPostsVsIdof: vi.fn() }))

const emptyCmp: SiteRow['cmp'] = { cells: [], mismatch: false, summary: { DS: '✓', NS: '✓' } }

function siteRow(bucket: SiteRow['bucket']): SiteRow {
  return {
    id: 'site', name: 'Site', client: null, darEnabled: false, bucket, cmp: emptyCmp,
    openProposal: null, temporaryPosts: 0, idofInForce: false, hasInactivePostsOnly: false,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('PostsMismatchCard', () => {
  it('shows the mismatch-bucket count', async () => {
    vi.mocked(loadPostsVsIdof).mockResolvedValue([siteRow('mismatch'), siteRow('mismatch'), siteRow('matches'), siteRow('no_idof')])
    render(await PostsMismatchCard())
    expect(screen.getByText('Posts ≠ IDOF')).toBeInTheDocument()
    expect(screen.getByText('2')).toBeInTheDocument()
  })

  it('warn severity when the mismatch count is > 0', async () => {
    vi.mocked(loadPostsVsIdof).mockResolvedValue([siteRow('mismatch')])
    const { container } = render(await PostsMismatchCard())
    expect(container.querySelector('.border-amber-300')).not.toBeNull()
  })

  it('ok severity (no amber border) when there are zero mismatches', async () => {
    vi.mocked(loadPostsVsIdof).mockResolvedValue([siteRow('matches'), siteRow('not_set_up')])
    const { container } = render(await PostsMismatchCard())
    expect(screen.getByText('0')).toBeInTheDocument()
    expect(container.querySelector('.border-amber-300')).toBeNull()
  })

  it('links "View →" to the Posts vs IDOF tab', async () => {
    vi.mocked(loadPostsVsIdof).mockResolvedValue([siteRow('mismatch')])
    render(await PostsMismatchCard())
    const link = screen.getByRole('link', { name: 'View →' })
    expect(link).toHaveAttribute('href', '/dashboard/admin/clients/idof/posts-vs-idof')
  })

  it('degrades to a "—" card and logs a prefixed error on a failed read, rather than throwing', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      vi.mocked(loadPostsVsIdof).mockRejectedValue(new Error('boom'))
      render(await PostsMismatchCard())
      expect(screen.getByText('—')).toBeInTheDocument()
      expect(consoleErrorSpy).toHaveBeenCalledWith('[PostsMismatchCard] failed to load posts-vs-idof', expect.any(Error))
    } finally {
      consoleErrorSpy.mockRestore()
    }
  })
})
