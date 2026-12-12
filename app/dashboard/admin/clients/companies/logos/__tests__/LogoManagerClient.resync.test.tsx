import { describe, it, expect, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'

vi.mock('../actions', () => ({ setClientLogoPublic: vi.fn(), setClientPartnerSince: vi.fn() }))
// The tile: shows the logo it was handed; the button reports a local removal like a real remove does.
vi.mock('@/components/clients/ClientLogoUpload', () => ({
  default: ({ logoUrl, onChanged }: { logoUrl: string | null; onChanged?: (u: string | null) => void }) => (
    <button data-testid="tile" onClick={() => onChanged?.(null)}>{logoUrl ?? 'monogram'}</button>
  ),
}))

import LogoManagerClient, { type LogoClient } from '../LogoManagerClient'

const URL1 = 'https://x.supabase.co/storage/v1/object/public/client-logos/c1/1.png'
const row = (logo_url: string | null): LogoClient => ({ id: 'c1', name: 'Acme', logo_url, logo_public: false, partner_since: null })
afterEach(cleanup)

describe('LogoManagerClient — rows follow the server (R2)', () => {
  it('a re-render with new rows (what router.refresh() delivers) replaces the stale logo', () => {
    const { rerender } = render(<LogoManagerClient initial={[row(URL1)]} />)
    expect(screen.getByTestId('tile')).toHaveTextContent(URL1)
    expect(screen.getByText('Logo uploaded')).toBeInTheDocument()
    rerender(<LogoManagerClient initial={[row(null)]} />)
    expect(screen.getByTestId('tile')).toHaveTextContent('monogram')
    expect(screen.getByText('Monogram fallback')).toBeInTheDocument()
    expect(screen.getByText(/of 1 clients have logos/)).toHaveTextContent('0 of 1 clients have logos')
  })
  it('a re-render with the SAME initial reference keeps a local logo change (no clobber)', () => {
    const initial = [row(URL1)]
    const { rerender } = render(<LogoManagerClient initial={initial} />)
    fireEvent.click(screen.getByTestId('tile'))                         // onChanged(null) → patch
    expect(screen.getByText('Monogram fallback')).toBeInTheDocument()
    rerender(<LogoManagerClient initial={initial} />)
    expect(screen.getByText('Monogram fallback')).toBeInTheDocument()
  })
})
