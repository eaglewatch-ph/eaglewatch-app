import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import SLAMetricStrip from '@/components/admin/queue-page/SLAMetricStrip'

describe('SLAMetricStrip - an unavailable figure', () => {
  it('shows "—" with a screen-reader "couldn\'t load", never the value', () => {
    const { container } = render(
      <SLAMetricStrip metrics={[{ label: 'Pending review', value: '—', unavailable: true, tone: 'neutral' }]} />,
    )
    expect(container.textContent).toContain('—')
    const sr = container.querySelector('.sr-only')
    expect(sr?.textContent).toBe("couldn't load")
  })
  it('a real zero stays a zero with no sr-only note', () => {
    const { container } = render(
      <SLAMetricStrip metrics={[{ label: 'Drafts', value: 0, tone: 'neutral' }]} />,
    )
    expect(screen.getByText('0')).toBeTruthy()
    expect(container.querySelector('.sr-only')).toBeNull()
  })
  it('a trend delta is suppressed on an unavailable figure but kept on a real one', () => {
    const delta = { dir: 'up' as const, text: '+3' }
    const { container } = render(
      <SLAMetricStrip metrics={[
        { label: 'A', value: '—', unavailable: true, tone: 'neutral', delta },
        { label: 'B', value: 5, tone: 'neutral', delta },
      ]} />,
    )
    expect(container.textContent!.match(/\+3/g)).toHaveLength(1)
  })
})
