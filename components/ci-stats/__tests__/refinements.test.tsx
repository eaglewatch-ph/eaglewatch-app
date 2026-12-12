/**
 * The "refinements" tier of the 2026-09-14 design review: small claims a card makes
 * that are not quite true. Each case here is one of them.
 */
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { AGE_BUCKET_LABEL, FILING_LAG_LABEL, TTR_BUCKET_LABEL } from '@/lib/ci-stats/format'
import { liveList } from '../CiDetailPanel'
import { AgeBuckets } from '../AgeBuckets'
import { TypesPareto } from '../TypesPareto'
import type { CiStatsNow } from '@/lib/ci-stats/types'

const noop = () => {}
const card = { showTable: false, onToggleTable: noop }

describe('bucket labels have ONE owner and say which end is open', () => {
  // The two families genuinely disagree in SQL: ttr/age are `>= a and < b`, filing lag is
  // `> a and <= b`. "1–3 d" meant two different things on two cards of one dashboard.
  it('TTR and age are half-open on the RIGHT', () => {
    expect(TTR_BUCKET_LABEL.d1_3).toBe('1–<3 d')
    expect(AGE_BUCKET_LABEL.d7_14).toBe('7–<14 days')
    expect(AGE_BUCKET_LABEL.gt30).toBe('≥ 30 days')
  })
  it('filing lag is half-open on the LEFT, and says so differently', () => {
    expect(FILING_LAG_LABEL.d1_3).toBe('>1–3 d')
    // [2, 24] is closed at both ends in the SQL, so it is the one plain range.
    expect(FILING_LAG_LABEL.h2_24).toBe('2–24 h')
  })

  it('the drawer uses the SAME words as the chart it opened from', () => {
    const buckets: CiStatsNow['age_buckets'] = { lt7: 4, d7_14: 3, d14_30: 2, gt30: 1 }
    render(<AgeBuckets buckets={buckets} {...card} />)
    // Both lists are driven by the shared map, so this cannot drift back to
    // "< 7 days" on the bar and "Under 7 days" in the drawer.
    for (const label of Object.values(AGE_BUCKET_LABEL)) expect(screen.getByText(label)).toBeTruthy()
    const list = liveList('ages', { age_buckets: buckets } as never)
    expect(list?.rows.map((r) => r.label)).toEqual(Object.values(AGE_BUCKET_LABEL))
  })
})

describe('AgeBuckets — bars you can actually see', () => {
  // WCAG 2.1 SC 1.4.11 wants 3:1 for a graphical object against what is adjacent to it.
  // Pinned as a TEST rather than left to a review, because a palette edit is exactly the
  // kind of change that looks harmless in a diff.
  const HEX: Record<string, string> = {
    'bg-gray-100': '#f3f4f6', 'bg-gray-500': '#6b7280', 'bg-gray-700': '#374151',
    'bg-amber-700': '#b45309', 'bg-amber-900': '#78350f',
  }
  const lum = (h: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const ratio = (a: string, b: string) => {
    const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p)
    return (x + 0.05) / (y + 0.05)
  }

  it('every bar clears 3:1 against the track it sits on', () => {
    const { container } = render(<AgeBuckets buckets={{ lt7: 4, d7_14: 3, d14_30: 2, gt30: 1 }} {...card} />)
    const tracks = Array.from(container.querySelectorAll('span.bg-gray-100'))
    expect(tracks.length).toBe(4)
    for (const track of tracks) {
      const bar = track.firstElementChild as HTMLElement
      const cls = Array.from(bar.classList).find((c) => c.startsWith('bg-'))!
      expect(HEX[cls], `no reference hex for ${cls} — add it here rather than dropping the assertion`).toBeTruthy()
      expect(ratio(HEX[cls], HEX['bg-gray-100']), `${cls} against its track`).toBeGreaterThanOrEqual(3)
    }
  })

  it('the old ramp is what this is guarding against', () => {
    // Every one of the four failed, the lightest at 1.34:1 — a light grey bar on a
    // light grey track. Kept as an arithmetic control so the helper above is known to
    // be able to FAIL.
    for (const old of ['#d1d5db', '#9ca3af', '#fbbf24', '#d97706']) {
      expect(ratio(old, '#f3f4f6')).toBeLessThan(3)
    }
  })
})

describe('TypesPareto — the crossing type may not be on the chart', () => {
  const types = (n: number) => Array.from({ length: n }, (_, i) => ({ type: `Type ${i + 1}`, n: 100 - i, risk: 'red' as const }))

  it('names the crossing type when it is one of the fifteen drawn', () => {
    render(<TypesPareto types={types(15)} {...card} />)
    expect(screen.getByText(/the line crosses at/)).toBeTruthy()
  })

  it('does NOT name it when it falls past them, and says where to look instead', () => {
    // 40 near-equal types: 80 % is not reached until well past the 15 on screen, so the
    // old sentence invited the reader to find a bar that was never drawn.
    render(<TypesPareto types={Array.from({ length: 40 }, (_, i) => ({ type: `Type ${i + 1}`, n: 10, risk: 'red' as const }))} {...card} />)
    expect(screen.queryByText(/the line crosses at/)).toBeNull()
    expect(screen.getByText(/past the 15 drawn here/)).toBeTruthy()
  })
})
