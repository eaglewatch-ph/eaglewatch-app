import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/admin/human-resources/employees/e1',
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))
vi.mock('@/components/quick-file/use-quick-file', () => ({
  useQuickFile: () => ({ open: vi.fn() }),
}))

import ProfileHeaderCard from '../ProfileHeaderCard'

afterEach(cleanup)

const base = {
  id: 'e1', fullName: 'Manorek Reyes', guardCode: 'G1', prevCodes: [], status: 'on_duty',
  photoUrl: null, position: 'Security Assistant', detachmentId: null, detachmentName: '',
  startDate: null, contactNumber: null, fullAddress: '', lastAction: null,
  disciplineCases12mo: 0, nowMs: Date.UTC(2026, 9, 8),
}

describe('ProfileHeaderCard head-SA chip', () => {
  it('shows "Head SA · Planet Sports" in the header', () => {
    render(<ProfileHeaderCard {...base} headClientNames={['Planet Sports']} />)
    expect(screen.getByText('Head SA · Planet Sports')).toBeTruthy()
  })

  it('shows nothing for a non-head employee', () => {
    render(<ProfileHeaderCard {...base} headClientNames={[]} />)
    expect(screen.queryByText(/Head SA/)).toBeNull()
  })

  it('shows nothing when the prop is omitted', () => {
    render(<ProfileHeaderCard {...base} />)
    expect(screen.queryByText(/Head SA/)).toBeNull()
  })

  it('greys an ineffective grant (not an SA / inactive) with the no-effect title', () => {
    render(<ProfileHeaderCard {...base} headClientNames={['Planet Sports']} headInactive />)
    expect(screen.getByText('Head SA · Planet Sports').getAttribute('title')).toBe('Not active — no effect')
  })
})
