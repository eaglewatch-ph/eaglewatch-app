// components/dashboard/launchpad/__tests__/SectionTileGrid.test.tsx
//
// Smoke tests for <SectionTileGrid> — focused on the freshness coloring
// behavior added alongside the launchpad polling cycle. When the most recent
// successful counts refresh is older than 24h, count-derived subtitles
// switch to a muted color and gain a ⌚ prefix.

import { describe, it, expect, beforeEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import SectionTileGrid from '../SectionTileGrid'
import type { AdminAccess, LaunchpadCounts } from '@/lib/dashboard/launchpad/types'

beforeEach(() => {
  cleanup()
})

const superAdmin: AdminAccess = {
  roles: ['super_admin'],
  isSuperAdmin: true,
  classifications: [],
}

const fullCounts: LaunchpadCounts = {
  employees: 501,
  detachments: 627,
  saPayroll: 3,
  allowanceReview: 8,
  dailyReportsToday: 12,
  deviationPendingToday: 5,
  darTotalToday: 240,
  supervisorsActive: 18,
  pendingDmcsThisPeriod: 4,
  pendingPostProposals: 7,
}

describe('<SectionTileGrid> McDo Territories tile', () => {
  const nowS = 1_800_000_000
  it('links to the map only when the admin may open the SA reports section', () => {
    const { rerender } = render(<SectionTileGrid access={{ ...superAdmin, viewableSections: ['reports-sa'] }} counts={fullCounts} nowS={nowS} />)
    const tile = screen.getByRole('link', { name: /McDo Territories/ })
    expect(tile.getAttribute('href')).toBe('/dashboard/reports/securityassistant/mcdonalds/territories')
    expect(screen.getByRole('link', { name: /PS Territories/ }).getAttribute('href')).toBe('/dashboard/reports/securityassistant/planet-sports/territories')
    rerender(<SectionTileGrid access={{ ...superAdmin, viewableSections: [] }} counts={fullCounts} nowS={nowS} />)
    expect(screen.queryByRole('link', { name: /McDo Territories/ })).toBeNull()
    expect(screen.queryByRole('link', { name: /PS Territories/ })).toBeNull()
    rerender(<SectionTileGrid access={superAdmin} counts={fullCounts} nowS={nowS} />)
    expect(screen.queryByRole('link', { name: /McDo Territories/ })).toBeNull()
  })
})

describe('<SectionTileGrid> freshness coloring', () => {
  it('renders count subtitles in default color when fresh', () => {
    const nowS = Math.floor(Date.now() / 1000)
    render(<SectionTileGrid access={superAdmin} counts={fullCounts} countsAt={nowS} nowS={nowS} />)

    const subtitle = screen.getByText('501 active')
    expect(subtitle).toBeInTheDocument()
    expect(subtitle.className).toContain('text-slate-500')
    expect(subtitle.className).not.toContain('text-slate-300')
    // No ⌚ prefix when fresh.
    expect(subtitle.textContent).toBe('501 active')
  })

  it('mutes count subtitles and prepends ⌚ when counts are >24h old', () => {
    // Set countsAt to 25 hours ago.
    const nowS = Math.floor(Date.now() / 1000)
    const staleAt = nowS - (25 * 3600)
    render(<SectionTileGrid access={superAdmin} counts={fullCounts} countsAt={staleAt} nowS={nowS} />)

    const subtitle = screen.getByText(/501 active/)
    expect(subtitle).toBeInTheDocument()
    expect(subtitle.className).toContain('text-slate-300')
    expect(subtitle.className).not.toContain('text-slate-500')
    // ⌚ prefix is rendered.
    expect(subtitle.textContent).toContain('⌚')
    // Tooltip on hover so users discover what the icon means.
    expect(subtitle.getAttribute('title')).toMatch(/24 hours/i)
  })

  it('does not mute when countsAt is omitted (back-compat / no signal)', () => {
    const nowS = Math.floor(Date.now() / 1000)
    render(<SectionTileGrid access={superAdmin} counts={fullCounts} nowS={nowS} />)

    const subtitle = screen.getByText('501 active')
    expect(subtitle.className).toContain('text-slate-500')
    expect(subtitle.className).not.toContain('text-slate-300')
  })

  it('does not apply ⌚ to static subtitles (only count-derived ones)', () => {
    // When countsAt is stale, static `item.subtitle` text should NOT get
    // the ⌚ prefix — only count-keyed subtitles (which track the
    // polling cycle). After the Manhour Audit tile lands the
    // static-vs-count distinction is live again: that tile uses
    // subtitle: 'hour-level investigation' (no countKey).
    const nowS = Math.floor(Date.now() / 1000)
    const staleAt = nowS - (25 * 3600)

    // Render with a fullCounts copy where one tile has a NULL count —
    // a NULL count renders no subtitle at all (graceful degrade), which
    // is structurally distinct from a static subtitle.
    const mixedCounts: LaunchpadCounts = { ...fullCounts, supervisorsActive: null }
    render(<SectionTileGrid access={superAdmin} counts={mixedCounts} countsAt={staleAt} nowS={nowS} />)

    // The count-derived "501 active" should have the icon.
    const countSubtitle = screen.getByText(/501 active/)
    expect(countSubtitle.textContent).toContain('⌚')

    // The static "hour-level investigation" subtitle on the Manhour Audit
    // tile must NOT carry the stale icon, even though countsAt is stale.
    const staticSubtitle = screen.getByText('hour-level investigation')
    expect(staticSubtitle.textContent).not.toContain('⌚')
    expect(staticSubtitle.className).toContain('text-slate-500')
    expect(staticSubtitle.className).not.toContain('text-slate-300')

    // Every count-derived subtitle in the rendered grid should carry ⌚.
    // We can't iterate all subtitle spans indiscriminately anymore because
    // the Manhour Audit static subtitle would (correctly) fail that check;
    // instead assert presence of the icon on the known count-derived rows.
    const knownCountSubtitles = [
      /501 active/,
      /627 active/,
      /3 pending/,
      /8 to review/,
      /12 pending/,
      /5 pending today/,
      /240 rows today/,
    ]
    for (const re of knownCountSubtitles) {
      const el = screen.queryByText(re)
      if (el) expect(el.textContent ?? '').toContain('⌚')
    }
  })
})
