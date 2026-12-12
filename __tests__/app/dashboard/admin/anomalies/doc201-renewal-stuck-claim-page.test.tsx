// @vitest-environment jsdom
// Drill page for the "201 renewals stuck mid-approval" card: the real page, with the gates, the rule and the list component stubbed
// (the rule is covered in its own tests; the list in AnomalyListPage's). The list names guards, documents and detachments, so it sits
// behind the same Deployment section view gate as the Renewals queue.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import type { ReactNode } from 'react'

vi.mock('next/navigation', () => ({
  redirect: (u: string) => { throw new Error(`NEXT_REDIRECT:${u}`) },
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({ tag: 'supabase' })) }))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-12-10T04:00:00Z'),
  getRequestTodayPHT: () => '2026-12-10',
}))
const requireAdmin = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth', () => ({ requireAdmin }))
const sectionGate = vi.hoisted(() => vi.fn())
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: sectionGate }))
const compute = vi.hoisted(() => vi.fn())
vi.mock('@/lib/dashboard/anomalies/rules/doc201-renewal-stuck-claim', () => ({ doc201RenewalStuckClaimRule: { compute } }))
vi.mock('@/components/dashboard/anomalies/AnomalyListPage', () => ({
  AnomalyListPage: (p: { title: string; items: { name: string }[] }) => (
    <div data-testid="list"><h1>{p.title}</h1><ul>{p.items.map((i) => <li key={i.name}>{i.name}</li>)}</ul></div>
  ),
}))

import Page from '@/app/dashboard/admin/anomalies/doc201-renewal-stuck-claim/page'

const show = async () => render((await Page({ searchParams: Promise.resolve({}) })) as ReactNode as never)

beforeEach(() => {
  requireAdmin.mockResolvedValue({ id: 'admin-1' })
  sectionGate.mockResolvedValue({ userId: 'admin-1' })
  compute.mockResolvedValue({ label: '201 renewals stuck mid-approval', items: [{ name: 'Sample Guard' }], unavailable: false })
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

describe('201 renewals stuck mid-approval drill page', () => {
  // Catches: an admin denied read access to Deployment opening the drill URL directly and seeing (or exporting) guard names,
  // document types and detachments.
  it('deny: an admin without Deployment view is stopped by the section gate and the rule is never read', async () => {
    sectionGate.mockImplementation(async () => { throw new Error('NEXT_REDIRECT:/dashboard') })
    await expect(Page({ searchParams: Promise.resolve({}) })).rejects.toThrow('NEXT_REDIRECT:/dashboard')
    expect(sectionGate).toHaveBeenCalledWith('deployment')
    expect(compute).not.toHaveBeenCalled()
  })

  // Catches: the new gate also locking out the admins who may view Deployment (an empty or redirected page).
  it('allow: an admin with Deployment view gets the list', async () => {
    await show()
    expect(sectionGate).toHaveBeenCalledWith('deployment')
    expect(compute).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Sample Guard')).toBeTruthy()
  })
})
