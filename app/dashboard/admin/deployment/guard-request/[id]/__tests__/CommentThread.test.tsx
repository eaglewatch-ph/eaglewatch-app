// app/dashboard/admin/deployment/guard-request/[id]/__tests__/CommentThread.test.tsx
//
// Each comment's relative timestamp must depend only on the `nowMs` prop —
// never on the device clock — or a server/phone clock mismatch fails
// hydration (see formatRelative in CommentThread.tsx).

import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import CommentThread, { type CommentRow } from '../CommentThread'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('../actions', () => ({ postComment: vi.fn() }))

afterEach(cleanup)

const comments: CommentRow[] = [
  {
    id: 'c1',
    author_id: 'u1',
    author_role: 'admin',
    body: 'Approved, pending guard sign-off.',
    created_at: '2026-09-27T09:00:00Z',
    author_name: 'Alex Cruz',
  },
]

describe('<CommentThread>', () => {
  it('renders a stable relative time from nowMs regardless of the device clock', () => {
    const nowMs = Date.parse('2026-09-27T09:05:00Z')
    vi.useFakeTimers()
    try {
      // Render under a device clock months away from nowMs: a clock read in
      // render would print "3mo ago"-style text instead.
      vi.setSystemTime(Date.parse('2027-01-01T00:00:00Z'))
      render(<CommentThread requestId="req-1" comments={comments} canPost={false} nowMs={nowMs} />)
      expect(screen.getByText('5m ago')).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses the passed nowMs — two different nows, two different answers', () => {
    const soon = Date.parse('2026-09-27T09:05:00Z')
    const later = Date.parse('2026-09-27T12:00:00Z')
    const { unmount } = render(<CommentThread requestId="req-1" comments={comments} canPost={false} nowMs={soon} />)
    expect(screen.getByText('5m ago')).toBeInTheDocument()
    unmount()
    render(<CommentThread requestId="req-1" comments={comments} canPost={false} nowMs={later} />)
    expect(screen.getByText('3h ago')).toBeInTheDocument()
  })
})
