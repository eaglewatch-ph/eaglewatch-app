import { describe, expect, it, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'

// A photo that fails local compression shows the fixed, specific sentence — never the thrown text.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ storage: { from: () => ({ upload: vi.fn(), remove: vi.fn() }) } }) }))
vi.mock('@/lib/employees/document-types', () => ({ listDocumentTypes: () => Promise.resolve([]) }))
vi.mock('@/app/dashboard/supervisors-portal/expiring-files/actions', () => ({ submitDoc201Renewal: vi.fn(), loadRenewalAddress: vi.fn() }))
vi.mock('@/lib/compress-image', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/compress-image')>()),
  compressImage: vi.fn().mockRejectedValue(new Error('createImageBitmap: The source image could not be decoded.')),
}))

import RenewalSubmitDialog from '../RenewalSubmitDialog'

afterEach(() => cleanup())

describe('RenewalSubmitDialog photo processing failure', () => {
  it('shows the fixed sentence and not the thrown text', async () => {
    const { container } = render(
      <RenewalSubmitDialog
        target={{ guardId: 'g-1', guardName: 'Juan Dela Cruz', docKey: 'neuro_psych', currentExpiry: null }}
        onClose={() => {}}
      />,
    )
    const photo = new File(['x'], 'scan.heic', { type: 'image/heic' })
    fireEvent.change(container.ownerDocument.querySelectorAll('input[type="file"]')[1], { target: { files: [photo] } })
    expect(await screen.findByText('Could not process this photo. Try retaking it as JPEG.')).toBeInTheDocument()
    expect(screen.queryByText(/could not be decoded/)).toBeNull()
  })
})
