import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import RecipientGroupToggles, { type RecipientGroupData } from '../RecipientGroupToggles'
import { normalizeRecipientPrefs } from '@/lib/reports/incident-recipients'

const data: RecipientGroupData = {
  detachmentEmail: 'det@x.com', clientRecipients: ['c@x.com'], clientCc: [], clientBcc: [],
  saOps: ['sa@x.com'], invalid: [], bounced: [],
}

describe('RecipientGroupToggles — keyboard focus is visible (P3-20)', () => {
  it('every group checkbox is a focusable sr-only peer with a ringed, aria-hidden indicator', () => {
    render(
      <RecipientGroupToggles
        data={data} initialPrefs={normalizeRecipientPrefs(undefined)}
        manualTo="" manualCc="" manualBcc="" fixLinks={{}}
      />,
    )
    const box = screen.getByRole('checkbox', { name: /Reporting SA \+ ops mailbox/ })
    expect(box.className).toContain('sr-only')
    expect(box.className.split(/\s+/)).toContain('peer')
    const indicator = box.nextElementSibling as HTMLElement
    expect(indicator.getAttribute('aria-hidden')).toBe('true')
    for (const cls of ['peer-focus-visible:ring-2', 'peer-focus-visible:ring-blue-500', 'peer-focus-visible:ring-offset-1']) {
      expect(indicator.className).toContain(cls)
    }
    // all rows, not just the first
    for (const cb of screen.getAllByRole('checkbox')) expect(cb.className.split(/\s+/)).toContain('peer')
  })
})
