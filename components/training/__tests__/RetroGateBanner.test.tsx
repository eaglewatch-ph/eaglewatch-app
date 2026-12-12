import { describe, it, expect, vi, afterEach } from 'vitest'
import { renderToString } from 'react-dom/server'
import { RetroGateBanner } from '../RetroGateBanner'

// The banner is rendered on the server AND hydrated on the guard's phone. Its
// output must depend only on props — never on the device clock — or a skewed
// phone clock fails hydration (see retroDaysLeft).
describe('RetroGateBanner', () => {
  afterEach(() => vi.useRealTimers())

  it('renders the same markup whatever the device clock says', () => {
    const props = { reason: 'incomplete' as const, curriculumName: 'GADC Client Track', daysLeft: 3 }
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse('2026-09-27T10:00:00Z'))
    const a = renderToString(<RetroGateBanner {...props} />)
    vi.setSystemTime(Date.parse('2027-01-01T00:00:00Z'))
    const b = renderToString(<RetroGateBanner {...props} />)
    expect(b).toBe(a)
    expect(a).toContain('Access will be restricted in 3 days.')
  })

  it('singular day, and no restriction line once the grace window is spent', () => {
    expect(renderToString(<RetroGateBanner reason="overdue" curriculumName={null} daysLeft={1} />))
      .toContain('restricted in 1 day.')
    const spent = renderToString(<RetroGateBanner reason="overdue" curriculumName={null} daysLeft={0} />)
    expect(spent).not.toContain('restricted')
    expect(spent).toContain('border-amber-300')
  })

  it('no grace date → no restriction line', () => {
    expect(renderToString(<RetroGateBanner reason="incomplete" curriculumName={null} daysLeft={null} />))
      .not.toContain('restricted')
  })
})
