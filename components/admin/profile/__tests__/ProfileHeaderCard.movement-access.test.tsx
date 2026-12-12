import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/admin/human-resources/employees/e1',
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }))
vi.mock('@/components/quick-file/use-quick-file', () => ({ useQuickFile: () => ({ open: vi.fn() }) }))

import ProfileHeaderCard from '../ProfileHeaderCard'

afterEach(cleanup)

const base = {
  id: 'e1', fullName: 'Manorek Reyes', guardCode: 'G1', prevCodes: [], status: 'on_duty',
  photoUrl: null, position: 'Security Assistant', detachmentId: null, detachmentName: '',
  startDate: null, contactNumber: null, fullAddress: '', lastAction: null,
  disciplineCases12mo: 0, nowMs: Date.UTC(2026, 9, 8),
}

describe('ProfileHeaderCard status pill — movement access (Deployment edit)', () => {
  it('an editor gets the clickable pill that opens the movement picker', () => {
    render(<ProfileHeaderCard {...base} canFileMovement />)
    expect(screen.getByRole('button', { name: /file a guard movement/ })).toBeTruthy()
  })

  it('a Deployment viewer gets a plain pill with no movement picker', () => {
    render(<ProfileHeaderCard {...base} canFileMovement={false} />)
    expect(screen.getByText('On Duty')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /file a guard movement/ })).toBeNull()
  })

  it('defaults to the safe viewer behaviour when the flag is omitted', () => {
    render(<ProfileHeaderCard {...base} />)
    expect(screen.queryByRole('button', { name: /file a guard movement/ })).toBeNull()
  })
})
