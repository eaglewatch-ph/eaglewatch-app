import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'

// The failure caught: a direction or page link built from the last rendered URL dropped a search that was still loading.
const { push, url } = vi.hoisted(() => ({ push: vi.fn(), url: new URLSearchParams('view=promotions&page=2') }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/human-resources/supervisors',
  useSearchParams: () => url,
}))
// Stands in for the real Link: onNavigate runs on click, and unless it calls preventDefault the link's own href is followed.
vi.mock('next/link', () => ({
  default: ({ href, onNavigate, children, ...rest }: React.ComponentProps<'a'> & { href: string; onNavigate?: (e: { preventDefault: () => void }) => void }) => (
    <a
      {...rest}
      href={href}
      onClick={(e) => {
        e.preventDefault()
        const preventDefault = vi.fn()
        onNavigate?.({ preventDefault })
        if (!preventDefault.mock.calls.length) push(href)
      }}
    >
      {children}
    </a>
  ),
}))
// Stands in for the search box: the same URL writer, and the navigation it starts never lands.
vi.mock('../PromotionsFilterBar', async () => {
  const { useUrlParams } = await import('@/lib/use-url-params')
  return {
    default: function PendingSearch() {
      const { writeParams } = useUrlParams()
      return <button type="button" onClick={() => writeParams((sp) => { sp.set('q', 'sample'); sp.delete('page') }, { push: true })}>Pending search</button>
    },
  }
})
vi.mock('@/lib/employees/reclassification-history', () => ({
  loadReclassificationHistory: async () => ({ rows: [], total: 120, pageSize: 50 }),
}))
vi.mock('@/components/admin/queue-page/ExportCsvButton', () => ({ default: () => null }))

import PromotionsTab from '../PromotionsTab'

const pushed = () => Object.fromEntries(new URL(push.mock.lastCall![0] as string, 'http://localhost').searchParams)

beforeEach(() => {
  __resetUrlParamsOptimistic()
  push.mockClear()
})

describe('Promotions tab links', () => {
  it('a direction link and the pager keep a search that is still loading', async () => {
    render(await PromotionsTab({ page: 2 }))
    fireEvent.click(screen.getByText('Pending search'))

    fireEvent.click(screen.getByText('Demotions'))
    expect(pushed()).toEqual({ view: 'promotions', q: 'sample', dir: 'demote' })

    fireEvent.click(screen.getByText('3'))
    expect(pushed()).toEqual({ view: 'promotions', q: 'sample', dir: 'demote', page: '3' })
    expect(push.mock.lastCall![1]).toEqual({ scroll: true })
  })
})
