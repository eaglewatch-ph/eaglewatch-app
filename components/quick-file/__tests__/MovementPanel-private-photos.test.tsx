// Part A (PR #1533): the quick-file panel's free-form photos go to the PRIVATE movement-documents bucket. The folder carries the slot
// (guard-movements/photo): the uploader appends <uid>/<file>, giving the 3 folders the bucket's INSERT policy checks.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }))
vi.mock('@/lib/monitoring/sentry-lazy', () => ({ addBreadcrumbLazy: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/app/dashboard/admin/deployment/guard-movement/actions', () => ({ adminSubmitMovement: vi.fn(), createAOLikeMovement: vi.fn() }))
vi.mock('@/app/dashboard/supervisors-portal/roster/movement-actions', () => ({ submitGuardMovement: vi.fn() }))
vi.mock('@/lib/supabase/client', () => {
  const q: Record<string, unknown> = {}
  for (const m of ['from', 'select', 'in', 'order']) q[m] = () => q
  q.then = (cb: (r: { data: unknown[] }) => void) => cb({ data: [] })
  return { createClient: () => q }
})
vi.mock('@/lib/datetime/today-context', () => ({ useToday: () => '2026-10-05' }))
const uploaderProps = vi.hoisted(() => [] as Record<string, unknown>[])
vi.mock('@/components/reports/EagerUploader', () => ({ default: (p: Record<string, unknown>) => { uploaderProps.push(p); return null } }))
vi.mock('@/lib/movements/DuplicateMovementWarning', () => ({ default: () => null }))
vi.mock('@/components/training/TrainingEligibilityWarning', () => ({ default: () => null }))
vi.mock('@/components/pickers/DetachmentPicker', () => ({ default: () => null }))
vi.mock('@/components/deployment/FileForGuardModal', () => ({ default: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }))

import MovementPanel from '../MovementPanel'

afterEach(() => { cleanup(); uploaderProps.length = 0 })

describe('MovementPanel photos uploader', () => {
  it('writes to movement-documents under guard-movements/photo', () => {
    render(
      <MovementPanel
        guard={{ id: 'g1', full_name: 'Dela Cruz, Juan', guard_code: 'G-1', guard_position: 'SG', detachment_id: 'd1', photo_url: null } as never}
        audience="admin" viewerIsAdmin detachments={[{ id: 'd1', name: 'Alpha' }]} initialType="resigned"
        onClose={vi.fn()} onSubmitted={vi.fn()} toggle={null} userId="u-1"
      />,
    )
    const photos = uploaderProps.find((p) => p.name === 'photo_urls')
    expect(photos).toBeDefined()
    expect(photos).toMatchObject({ bucket: 'movement-documents', folder: 'guard-movements/photo', userId: 'u-1', multiple: true })
  })
})
