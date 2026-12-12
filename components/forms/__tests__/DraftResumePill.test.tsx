import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { render, screen, act, cleanup } from '@testing-library/react'
import DraftResumePill from '@/components/forms/DraftResumePill'
import { writeDraft, removeDraft, draftKey } from '@/lib/forms/draft-storage'

afterEach(cleanup)

describe('DraftResumePill', () => {
  beforeEach(() => localStorage.clear())

  it('renders nothing when there is no draft', () => {
    render(<DraftResumePill formId="guard-uir" userId="u1" resumeHref="/new" />)
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('renders a resume link when a draft exists for this form+user', () => {
    writeDraft(draftKey('guard-uir', 'u1'), { what: 'something' }, Date.now())
    render(<DraftResumePill formId="guard-uir" userId="u1" resumeHref="/uir/new" />)
    const link = screen.getByRole('link')
    expect(link).toHaveAttribute('href', '/uir/new')
    expect(link.textContent).toContain('unsaved draft')
  })

  it('does not render for a different user', () => {
    writeDraft(draftKey('guard-uir', 'u1'), { what: 'x' }, Date.now())
    render(<DraftResumePill formId="guard-uir" userId="u2" resumeHref="/new" />)
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('hides itself when the draft is cleared on the same page (ew:draft-change)', async () => {
    writeDraft(draftKey('guard-uir', 'u1'), { what: 'x' }, Date.now())
    render(<DraftResumePill formId="guard-uir" userId="u1" resumeHref="/new" />)
    expect(screen.getByRole('link')).toBeInTheDocument()
    await act(async () => { removeDraft(draftKey('guard-uir', 'u1')) })
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('uses a custom label when provided', () => {
    writeDraft(draftKey('sa-soundoff', 'u1'), { otherCity: 'x' }, Date.now())
    render(<DraftResumePill formId="sa-soundoff" userId="u1" resumeHref="/new" label="Unfinished sound-off" />)
    expect(screen.getByRole('link').textContent).toContain('Unfinished sound-off')
  })
})
