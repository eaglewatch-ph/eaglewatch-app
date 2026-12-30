// sa_other_activities.photo_url stores a FULL public URL (getPublicUrl at upload);
// re-signing it as a bare path fails, so the "View photo" link never rendered.
// Same http-or-path handling as the McDonald's inspection and sound-off detail pages.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'

const ACTIVITY = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null,
  createSignedUrl: vi.fn(),
}))

function baseRow(photo_url: string | null) {
  return {
    id: 'a1', category: 'other', activity_date: '2026-05-10', end_date: null,
    time_in: '08:00:00', time_out: '09:00:00', travel_time_mins: null, time_spent_mins: null,
    actual_time_spent_mins: null, description: null, findings: null, latitude: null, longitude: null,
    created_at: '2026-05-10T03:00:00Z', submitted_by: 'u1', photo_url,
    detachments: { name: 'Store 1' }, employees: { full_name: 'Juan Dela Cruz' },
  }
}

vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('notFound') },
  redirect: () => { throw new Error('redirect') },
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => ({ isAdmin: true, roles: [] })) }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'u1' }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'eq']) b[m] = () => b
      b.single = async () => ({ data: { roles: ['super_admin'] } })
      b.maybeSingle = async () => ({ data: table === 'sa_other_activities' ? ACTIVITY.row : null })
      return b
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ storage: { from: () => ({ createSignedUrl: ACTIVITY.createSignedUrl }) } }),
}))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))

import Page from '../[id]/page'

const params = Promise.resolve({ id: 'a1' })

describe('SA other-activity detail page — photo link', () => {
  beforeEach(() => {
    ACTIVITY.createSignedUrl.mockReset()
    ACTIVITY.createSignedUrl.mockResolvedValue({ data: { signedUrl: 'https://signed.example/photo?token=t' } })
  })

  it('links a stored full public URL through the app link, without signing', async () => {
    const url = 'https://project.supabase.co/storage/v1/object/public/photos/sa-other-activities/u1/1.jpg'
    ACTIVITY.row = baseRow(url)
    render(await Page({ params }))
    const link = screen.getByRole('link', { name: /View photo/ })
    expect(link.getAttribute('href')).toBe('/media/photos/sa-other-activities/u1/1.jpg')
    expect(ACTIVITY.createSignedUrl).not.toHaveBeenCalled()
  })

  it('links a bare storage path through the app link, without signing', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://project.supabase.co')
    ACTIVITY.row = baseRow('sa-other-activities/u1/1.jpg')
    render(await Page({ params }))
    expect(screen.getByRole('link', { name: /View photo/ }).getAttribute('href')).toBe('/media/photos/sa-other-activities/u1/1.jpg')
    expect(ACTIVITY.createSignedUrl).not.toHaveBeenCalled()
    vi.unstubAllEnvs()
  })

  it('renders no Photo section when there is no photo', async () => {
    ACTIVITY.row = baseRow(null)
    render(await Page({ params }))
    expect(screen.queryByText('Photo')).toBeNull()
    expect(screen.queryByRole('link', { name: /View photo/ })).toBeNull()
    expect(ACTIVITY.createSignedUrl).not.toHaveBeenCalled()
  })
})
