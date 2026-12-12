// @vitest-environment jsdom
// Roster-builder candidate card: "File assignment order" deep-links to the movement form, so it follows Deployment edit.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('@/app/dashboard/admin/human-resources/fit/FitScoreBreakdown', () => ({ FitScoreBreakdown: () => null }))

import { CandidateCard } from '../CandidateCard'
import type { RosterCandidate } from '@/lib/roster/types'

const CANDIDATE = {
  guardId: 'g1', fullName: 'Guard One', guardCode: 'G-1', status: 'reserve', group: 'available',
  distanceKm: null, availabilityDate: null, sourceDetachmentId: null, sourceDetachmentName: null,
  sourceBalance: null, overqualifiedAtSource: false, screening: null,
  fit: { overall: 80, subscores: [] },
} as unknown as RosterCandidate

afterEach(cleanup)

describe('CandidateCard — movement access (Deployment edit)', () => {
  it('offers File assignment order to an editor, deep-linking the guard', () => {
    render(<CandidateCard candidate={CANDIDATE} checked={false} onToggle={() => {}} canEdit />)
    const link = screen.getByRole('link', { name: /File assignment order/ })
    expect(link.getAttribute('href')).toBe('/dashboard/admin/deployment/guard-movement?new=g1&type=assignment_order')
  })

  it('hides File assignment order from a Deployment viewer but keeps the read-only fit link', () => {
    render(<CandidateCard candidate={CANDIDATE} checked={false} onToggle={() => {}} canEdit={false} />)
    expect(screen.queryByRole('link', { name: /File assignment order/ })).toBeNull()
    expect(screen.getByRole('link', { name: /View fit detail/ })).toBeTruthy()
  })
})
