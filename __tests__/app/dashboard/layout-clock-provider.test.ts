// __tests__/app/dashboard/layout-clock-provider.test.ts
//
// Codex F9: <TodayProvider> must wrap the WHOLE body of <main id="main-
// content"> in app/dashboard/layout.tsx — banners included, not just
// `children` — so <ClockSkewBanner> (which reads useConfirmedClockSkewMs())
// can be mounted as a banner alongside <OfflineBanner />, right after it.
//
// A source-text assertion, not a render: app/dashboard/layout.tsx is an async
// Server Component with real Supabase/header reads, the same reason
// SiteDataBlockedBanner.inline.test.tsx asserts its placements against the
// page source rather than rendering the real layout tree. Crude, but it is
// the one thing that reds when someone deletes the provider wrap or the
// banner line.
//
// verify-quick: always
// ^ the opt-in marker of scripts/lib/quick-unit-scan-tests.mjs: this test reads the layout source as text instead of importing it, so
// `vitest related` never ties it to a change of app/dashboard/layout.tsx (a #1990 layout edit reached CI red because quick verify skipped it).
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const SOURCE = readFileSync(resolve(__dirname, '../../../app/dashboard/layout.tsx'), 'utf8')

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

describe('app/dashboard/layout.tsx — <TodayProvider> placement', () => {
  it('mounts <TodayProvider>, </TodayProvider>, <OfflineBanner and <ClockSkewBanner exactly once each', () => {
    expect(countOccurrences(SOURCE, '<TodayProvider')).toBe(1)
    expect(countOccurrences(SOURCE, '</TodayProvider>')).toBe(1)
    expect(countOccurrences(SOURCE, '<OfflineBanner')).toBe(1)
    expect(countOccurrences(SOURCE, '<ClockSkewBanner')).toBe(1)
  })

  it('wraps <OfflineBanner /> inside <TodayProvider>', () => {
    const providerOpen = SOURCE.indexOf('<TodayProvider')
    const providerClose = SOURCE.indexOf('</TodayProvider>')
    const offlineBanner = SOURCE.indexOf('<OfflineBanner')
    expect(providerOpen).toBeGreaterThan(-1)
    expect(providerClose).toBeGreaterThan(providerOpen)
    expect(offlineBanner).toBeGreaterThan(providerOpen)
    expect(offlineBanner).toBeLessThan(providerClose)
  })

  it('wraps <ClockSkewBanner /> inside <TodayProvider>, placed right after <OfflineBanner />', () => {
    const providerOpen = SOURCE.indexOf('<TodayProvider')
    const providerClose = SOURCE.indexOf('</TodayProvider>')
    const offlineBanner = SOURCE.indexOf('<OfflineBanner')
    const clockBanner = SOURCE.indexOf('<ClockSkewBanner')
    expect(clockBanner).toBeGreaterThan(providerOpen)
    expect(clockBanner).toBeLessThan(providerClose)
    // "Right after" OfflineBanner: nothing BUT JSX comments and the banner's
    // own error boundary sit between the two.
    expect(clockBanner).toBeGreaterThan(offlineBanner)
    const between = SOURCE.slice(SOURCE.indexOf('/>', offlineBanner) + 2, clockBanner)
    expect(
      between
        .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '')
        .replace(/\s/g, ''),
    ).toBe('<RootWidgetBoundarylabel="ClockSkewBanner">')
  })

  it('wraps <ClockSkewBanner /> in its own RootWidgetBoundary so a banner crash cannot take the page down', () => {
    expect(SOURCE).toMatch(
      /<RootWidgetBoundary label="ClockSkewBanner">\s*<ClockSkewBanner \/>\s*<\/RootWidgetBoundary>/,
    )
  })

  it('imports ClockSkewBanner', () => {
    expect(SOURCE).toMatch(/import\s+\{?\s*ClockSkewBanner\s*\}?\s+from\s+['"]@\/components\/ClockSkewBanner['"]/)
  })
})
