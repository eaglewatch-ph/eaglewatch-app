import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import DeviationLoadBanner, { emptyTextFor } from '@/components/deviations/DeviationLoadBanner'
import type { DeviationLoadFailure } from '@/lib/deviations/load-error'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))

const fatalTimeout: DeviationLoadFailure = {
  sources: ['deviations for McDonalds'],
  fatal: true,
  timedOut: true,
  detail: 'canceling statement due to statement timeout',
}

describe('<DeviationLoadBanner>', () => {
  it('announces itself to assistive tech', () => {
    render(<DeviationLoadBanner failure={fatalTimeout} />)
    expect(screen.getByRole('alert')).toBeTruthy()
  })

  it('offers the shorter-period shortcut when the load timed out', () => {
    render(<DeviationLoadBanner failure={fatalTimeout} onShortenPeriod={() => {}} />)
    expect(screen.getByRole('button', { name: /last 7 days/i })).toBeTruthy()
  })

  // A server tree (DutyPatternPanel) mounts this with no callbacks at all —
  // function props don't cross the RSC boundary. It must still render.
  it('renders without callbacks, hiding the shortcut it cannot run', () => {
    render(<DeviationLoadBanner failure={fatalTimeout} />)
    expect(screen.queryByRole('button', { name: /last 7 days/i })).toBeNull()
    expect(screen.getByRole('button', { name: /try again/i })).toBeTruthy()
  })

  it('never offers a shorter period for a non-fatal decoration failure', () => {
    const failure: DeviationLoadFailure = {
      sources: ['guard names'], fatal: false, timedOut: false, detail: 'boom',
    }
    render(<DeviationLoadBanner failure={failure} onShortenPeriod={() => {}} />)
    expect(screen.queryByRole('button', { name: /last 7 days/i })).toBeNull()
  })
})

describe('emptyTextFor', () => {
  // The whole bug in one assertion: a failed load must never reach a reader
  // as "nothing found".
  it('replaces the all-clear copy when the load was fatal', () => {
    expect(emptyTextFor(fatalTimeout, 'No attendance deviations in scope.'))
      .not.toContain('No attendance deviations')
  })

  it('keeps the all-clear copy when nothing failed', () => {
    expect(emptyTextFor(null, 'No attendance deviations in scope.'))
      .toBe('No attendance deviations in scope.')
  })

  // A missing SA name doesn't make a genuine zero any less genuine.
  it('keeps the all-clear copy for a non-fatal failure', () => {
    const failure: DeviationLoadFailure = {
      sources: ['guard names'], fatal: false, timedOut: false, detail: null,
    }
    expect(emptyTextFor(failure, 'No UIR deviations in scope.'))
      .toBe('No UIR deviations in scope.')
  })
})
