import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetUrlParamsOptimistic } from '@/lib/use-url-params'

// The failure caught: "My leads" or a tab link built from the last rendered URL dropped a change that was still loading.
const { push, url } = vi.hoisted(() => ({ push: vi.fn(), url: new URLSearchParams('tab=inquiries') }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn() }),
  usePathname: () => '/dashboard/admin/website-leads',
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
// Stands in for the list shell: its search box commits through the page's own writer, and that navigation never lands.
vi.mock('@/components/admin/queue-page/QueuePageShell', () => ({
  default: ({ onSearchCommit }: { onSearchCommit: (v: string) => void }) => (
    <button type="button" onClick={() => onSearchCommit('sample')}>Pending search</button>
  ),
}))
vi.mock('@/components/admin/queue-page/ExportCsvButton', () => ({ default: () => null }))
vi.mock('./actions', () => ({}))
vi.mock('./configs', () => ({ buildInquiryConfig: () => ({}), buildApplicationConfig: () => ({}) }))
vi.mock('./WebsiteLeadsNewItemsBanner', () => ({ WebsiteLeadsNewItemsBanner: () => null }))
vi.mock('./WebsiteLeadHighlighter', () => ({ default: () => null }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => async () => {} }))

import WebsiteLeadsClient from './WebsiteLeadsClient'

const pushed = () => Object.fromEntries(new URL(push.mock.lastCall![0] as string, 'http://localhost').searchParams)

beforeEach(() => {
  __resetUrlParamsOptimistic()
  push.mockClear()
})

describe('Website leads filter links', () => {
  it('"My leads" keeps a search that is still loading, and a tab link keeps the pending "My leads"', () => {
    render(
      <WebsiteLeadsClient
        tab="inquiries" mine={false} inquirySections={[]} applicationSections={[]} oldestNew={null} admins={[]}
        currentUserId="user-1" canManage={false} canEdit={false} serverNowMs={0}
        newCounts={{ inquiries: 0, applications: 0 }} searchQuery=""
      />,
    )
    fireEvent.click(screen.getByText('Pending search'))

    fireEvent.click(screen.getByText('My leads'))
    expect(pushed()).toEqual({ tab: 'inquiries', q: 'sample', mine: '1' })

    fireEvent.click(screen.getByText('Applications'))
    expect(pushed()).toEqual({ tab: 'applications', mine: '1' })
    expect(push.mock.lastCall![1]).toEqual({ scroll: true })
  })
})
