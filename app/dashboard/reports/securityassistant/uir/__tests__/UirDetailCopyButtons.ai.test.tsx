import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'

const captured = vi.hoisted(() => ({ getUir: null as null | (() => Promise<Record<string, unknown>>) }))
vi.mock('@/lib/uir/use-uir-copy', () => ({
  useUirCopy: (o: { getUir: () => Promise<Record<string, unknown>> }) => { captured.getUir = o.getUir; return { copyText: vi.fn(), copyEmail: vi.fn(), copyLink: vi.fn(), busy: false } },
}))
const shareProps = vi.hoisted(() => ({ last: null as null | { canEdit?: boolean; aiReviewHint?: boolean; reviewStatus?: string | null } }))
vi.mock('../UirShareLinkDialog', () => ({ UirShareLinkDialog: (p: { canEdit?: boolean; aiReviewHint?: boolean }) => { shareProps.last = p; return null } }))

import UirDetailCopyButtons from '../UirDetailCopyButtons'
import { ReportTextProvider, useReportText } from '@/components/reports/ai-grammar/ReportTextProvider'

const uir = { id: 'u1', uir_ref: 'U-1', guard_name: 'G', guard_code: null, location_name: 'L', sa_name: null, review_status: 'pending', risk_category: null, incident_type: null, incident_date: null, created_at: null, who_text: 'W', what_text: 'old what', when_text: null, where_text: null, why_text: null, how_text: null, actions_taken: null, agency_notified: null, guard_controllable: null, latitude: null, longitude: null, email_recipients: null }
function Push() {
  const t = useReportText()
  return <button type="button" onClick={() => t?.applyServerUpdate({ what_text: 'The guard was seen sleeping.' }, 2)}>push</button>
}

describe('UirDetailCopyButtons — copies what is on screen', () => {
  it('after an AI apply the copy payload carries the NEW narrative (and keeps every other field)', async () => {
    render(<ReportTextProvider initialRev={1} initialValues={{ who_text: 'W', what_text: 'old what' }}><Push /><UirDetailCopyButtons uir={uir as never} canEdit /></ReportTextProvider>)
    expect((await captured.getUir!()).what_text).toBe('old what')
    fireEvent.click(screen.getByText('push'))
    const after = await captured.getUir!()
    expect(after.what_text).toBe('The guard was seen sleeping.')
    expect(after.who_text).toBe('W')
    expect(after.uir_ref).toBe('U-1')
  })
  // MUTATION: stop passing aiReviewHint to the share dialog -> red (the detail page's dialog would never show the line).
  it('threads the review hint to the share dialog; absent means off', () => {
    const { rerender } = render(<UirDetailCopyButtons uir={uir as never} canEdit aiReviewHint />)
    expect(shareProps.last).toMatchObject({ canEdit: true, aiReviewHint: true })
    rerender(<UirDetailCopyButtons uir={uir as never} canEdit />)
    expect(shareProps.last?.aiReviewHint).toBe(false)
  })
  // MUTATION: stop passing reviewStatus to the share dialog -> red (the dialog would never learn the UIR is not pending).
  it('threads the UIR review status to the share dialog (non-pending ⇒ no counts lookup there)', () => {
    const { rerender } = render(<UirDetailCopyButtons uir={uir as never} canEdit aiReviewHint />)
    expect(shareProps.last?.reviewStatus).toBe('pending')
    rerender(<UirDetailCopyButtons uir={{ ...uir, review_status: 'approved' } as never} canEdit aiReviewHint />)
    expect(shareProps.last?.reviewStatus).toBe('approved')
  })
  it('without a provider it copies the props unchanged', async () => {
    render(<UirDetailCopyButtons uir={uir as never} canEdit />)
    expect((await captured.getUir!()).what_text).toBe('old what')
  })
})
