import { describe, expect, it } from 'vitest'
import { Suspense } from 'react'
import { act, render } from '@testing-library/react'
import { NavBadge } from '../NavBadge'
import { NavBadgeProvider } from '../NavBadgeContext'
import type { NavBadgeCounts } from '@/lib/nav/nav-badges'

async function pill(over: Partial<NavBadgeCounts>, withCap = true) {
  const promise = Promise.resolve({ shiftChangesToReview: 0, shiftChangesToReviewCapped: 0, pendingIdofHubCapped: 0, ...over } as NavBadgeCounts)
  let utils!: ReturnType<typeof render>
  await act(async () => {
    utils = render(
      <NavBadgeProvider promise={promise}>
        <Suspense fallback={null}>
          <NavBadge source="shiftChangesToReview" cappedSource={withCap ? 'shiftChangesToReviewCapped' : undefined} noun="to review" />
        </Suspense>
      </NavBadgeProvider>,
    )
    await promise
  })
  return utils.container.firstElementChild as HTMLElement | null
}

describe('NavBadge cappedSource', () => {
  it('a plain count reads "N"', async () => {
    const el = await pill({ shiftChangesToReview: 4 })
    expect(el?.textContent).toBe('4')
    expect(el?.getAttribute('aria-label')).toBe('4 to review')
  })

  it('a capped scan reads "N+" (a lower bound)', async () => {
    const el = await pill({ shiftChangesToReview: 12, shiftChangesToReviewCapped: 1 })
    expect(el?.textContent).toBe('12+')
    expect(el?.getAttribute('aria-label')).toBe('at least 12 to review')
  })

  it('a capped empty count shows no pill - never "0+"', async () => {
    expect(await pill({ shiftChangesToReview: 0, shiftChangesToReviewCapped: 1 })).toBeNull()
  })

  it('the cap flag is ignored by a badge that does not name a cappedSource', async () => {
    const el = await pill({ shiftChangesToReview: 12, shiftChangesToReviewCapped: 1 }, false)
    expect(el?.textContent).toBe('12')
  })

  it('past the 99 display cap it still reads "99+"', async () => {
    const el = await pill({ shiftChangesToReview: 250, shiftChangesToReviewCapped: 1 })
    expect(el?.textContent).toBe('99+')
  })
})
