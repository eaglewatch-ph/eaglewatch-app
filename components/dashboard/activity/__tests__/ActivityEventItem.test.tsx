// components/dashboard/activity/__tests__/ActivityEventItem.test.tsx
//
// ActivityEventItem is rendered from server-supplied lists (ActivityTabs on
// the dashboard card, ActivityFeed on the full page) as well as post-mount
// (ActivityDrawer). Its relative-time text must depend only on the `nowSec`
// prop — never on the device clock — or a server/phone clock mismatch fails
// hydration (see formatPhtRelative).

import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderToString } from 'react-dom/server'
import { ActivityEventItem } from '../ActivityEventItem'
import type { ActivityEvent } from '@/lib/dashboard/activity/types'

const event: ActivityEvent = {
  id: 'evt-1',
  type: 'movement_filed',
  occurredAt: '2026-09-27T09:00:00Z',
  actorName: 'Juan Dela Cruz',
  title: 'Filed a leave request',
  href: '/dashboard/admin/deployment/guard-movement/abc',
  classification: 'deployment',
}

describe('<ActivityEventItem>', () => {
  afterEach(() => vi.useRealTimers())

  it('renders the same markup whatever the device clock says, given a fixed nowSec', () => {
    const nowSec = Date.parse('2026-09-27T09:05:00Z') / 1000
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-09-27T09:05:00Z'))
    const a = renderToString(<ActivityEventItem event={event} variant="card" nowSec={nowSec} />)
    vi.setSystemTime(Date.parse('2027-01-01T00:00:00Z'))
    const b = renderToString(<ActivityEventItem event={event} variant="card" nowSec={nowSec} />)
    expect(b).toBe(a)
    expect(a).toContain('5m ago')
  })

  it('uses the passed nowSec, not the device clock — two different nows, two different answers', () => {
    const soon = Date.parse('2026-09-27T09:05:00Z') / 1000
    const later = Date.parse('2026-09-27T11:00:00Z') / 1000
    const a = renderToString(<ActivityEventItem event={event} variant="page" nowSec={soon} />)
    const b = renderToString(<ActivityEventItem event={event} variant="page" nowSec={later} />)
    expect(a).not.toBe(b)
  })
})
