import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('@/lib/ui/tap-target', () => ({ TAP_ALWAYS: '', TAP_SELECT_ALWAYS: '' }))

import RecipientGroupToggles from '@/app/dashboard/reports/securityassistant/critical-incident/RecipientGroupToggles'

const LINE = "Couldn't check for bounced addresses — you can still send."
const prefs = {
  sa_ops: { include: true, channel: 'to' }, client_recipients: { include: true, channel: 'to' },
  client_cc: { include: true, channel: 'cc' }, client_bcc: { include: true, channel: 'bcc' },
  detachment_email: { include: true, channel: 'to' },
}
const base = { detachmentEmail: 'site@x.co', clientRecipients: [], clientCc: [], clientBcc: [], saOps: ['ops@x.co'], invalid: [], bounced: [] }
const mount = (data: Record<string, unknown>) =>
  render(
    <RecipientGroupToggles
      {...({ data, initialPrefs: prefs, manualTo: '', manualCc: '', manualBcc: '', fixLinks: {} } as unknown as React.ComponentProps<typeof RecipientGroupToggles>)}
    />,
  )

describe('compose form — failed bounce check', () => {
  it('says it could not check when the lookup failed (advisory, form stays usable)', () => {
    mount({ ...base, bounceCheckFailed: true })
    expect(screen.getByText(LINE)).toBeInTheDocument()
    expect(screen.getAllByText('ops@x.co', { exact: false }).length).toBeGreaterThan(0)
  })
  it('shows no line when the check succeeded', () => {
    mount({ ...base })
    expect(screen.queryByText(LINE)).toBeNull()
  })
})
