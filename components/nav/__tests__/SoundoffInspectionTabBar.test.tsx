import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { INSPECTION_LIST_PATH, SOUNDOFF_PATH } from '@/lib/soundoff/soundoff-inspection-routes'

let pathname = SOUNDOFF_PATH
vi.mock('next/navigation', () => ({ usePathname: () => pathname }))
// useLinkStatus needs a real router context; the spinner is irrelevant here.
vi.mock('../TabPendingIndicator', () => ({ default: () => null }))

import SoundoffInspectionTabBar from '../SoundoffInspectionTabBar'

describe('SoundoffInspectionTabBar', () => {
  beforeEach(() => { pathname = SOUNDOFF_PATH })

  it('renders the four tabs with their hrefs', () => {
    render(<SoundoffInspectionTabBar />)
    const links = screen.getAllByRole('link')
    expect(links.map((l) => l.textContent)).toEqual(['Sound-off', "McDonald's Inspection", 'Planet Sports Inspection', 'Other Detachments Inspection'])
    expect(links.map((l) => l.getAttribute('href'))).toEqual([SOUNDOFF_PATH, INSPECTION_LIST_PATH.mcdo, INSPECTION_LIST_PATH.planet_sports, INSPECTION_LIST_PATH.other_det])
  })

  it('marks exactly the active tab with aria-current', () => {
    pathname = INSPECTION_LIST_PATH.planet_sports_det
    render(<SoundoffInspectionTabBar />)
    const current = screen.getAllByRole('link').filter((l) => l.getAttribute('aria-current') === 'page')
    expect(current.map((l) => l.textContent)).toEqual(['Planet Sports Inspection'])
  })

  it('lights Other Detachments on its list page', () => {
    pathname = INSPECTION_LIST_PATH.other_det
    render(<SoundoffInspectionTabBar />)
    const current = screen.getAllByRole('link').filter((l) => l.getAttribute('aria-current') === 'page')
    expect(current.map((l) => l.textContent)).toEqual(['Other Detachments Inspection'])
  })
})
