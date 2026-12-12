/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { renderToString } from 'react-dom/server'
import {
  formatModChord, isApplePlatform, NARROW_VIEWPORT_QUERY, TOUCH_HIDDEN, useFavouriteShortcutLabel, useIsApplePlatform, useIsNarrowViewport, usePlatformModKey,
} from './platform'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('isApplePlatform', () => {
  it.each([
    ['userAgentData Mac', { userAgentData: { platform: 'macOS' } }, true],
    ['userAgentData Windows', { userAgentData: { platform: 'Windows' }, platform: 'MacIntel' }, false],
    ['navigator.platform Mac', { platform: 'MacIntel' }, true],
    ['iPhone', { platform: 'iPhone' }, true],
    ['iPad', { platform: 'iPad' }, true],
    ['iPod', { platform: 'iPod' }, true],
    ['Linux', { platform: 'Linux x86_64' }, false],
    ['userAgentData Mac beats a Windows navigator.platform', { userAgentData: { platform: 'macOS' }, platform: 'Win32' }, true],
    ['Windows via userAgent only', { platform: '', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }, false],
    ['empty navigator', {}, false],
    ['Windows', { platform: 'Win32' }, false],
    ['Android via userAgent', { platform: '', userAgent: 'Mozilla/5.0 (Linux; Android 14)' }, false],
    ['Mac via userAgent only', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }, true],
  ])('%s', (_n, nav, want) => { expect(isApplePlatform(() => nav)).toBe(want) })

  it('no navigator → false', () => { expect(isApplePlatform(() => undefined)).toBe(false) })
  it('a navigator that throws on access → false', () => {
    expect(isApplePlatform(() => { throw new Error('denied') })).toBe(false)
  })
})

describe('formatModChord', () => {
  it('prints ⌘K / Ctrl+K', () => {
    expect(formatModChord('⌘', 'K')).toBe('⌘K')
    expect(formatModChord('Ctrl', 'K')).toBe('Ctrl+K')
    expect(formatModChord('⌘', '⌫')).toBe('⌘⌫')
    expect(formatModChord('Ctrl', '⌫')).toBe('Ctrl+⌫')
  })
})

function Mod() { return <kbd>{usePlatformModKey()}</kbd> }
function Apple() { return <kbd>{String(useIsApplePlatform())}</kbd> }

describe('usePlatformModKey / useIsApplePlatform', () => {
  it('server snapshot is Ctrl / not Apple, even if a navigator were Apple', () => {
    vi.stubGlobal('navigator', { platform: 'MacIntel' })
    expect(renderToString(<Mod />)).toBe('<kbd>Ctrl</kbd>')
    expect(renderToString(<Apple />)).toBe('<kbd>false</kbd>')
  })
  it.each([['MacIntel', '⌘', 'true'], ['iPhone', '⌘', 'true'], ['Win32', 'Ctrl', 'false']])(
    '%s client → %s',
    (platform, mod, apple) => {
      vi.stubGlobal('navigator', { platform })
      expect(render(<Mod />).container.textContent).toBe(mod)
      cleanup()
      expect(render(<Apple />).container.textContent).toBe(apple)
    },
  )
})

function Label() { return <kbd>{useFavouriteShortcutLabel()}</kbd> }

describe('useFavouriteShortcutLabel', () => {
  it('server render prints Ctrl+D, even if a navigator were Apple', () => {
    vi.stubGlobal('navigator', { platform: 'MacIntel' })
    expect(renderToString(<Label />)).toBe('<kbd>Ctrl+D</kbd>')
  })
  it('Windows client → Ctrl+D', () => {
    vi.stubGlobal('navigator', { platform: 'Win32', userAgent: 'Windows' })
    const { container } = render(<Label />)
    expect(container.textContent).toBe('Ctrl+D')
  })
  it('Mac client → ⌘D', () => {
    vi.stubGlobal('navigator', { platform: 'MacIntel', userAgent: 'Macintosh' })
    const { container } = render(<Label />)
    expect(container.textContent).toBe('⌘D')
  })
})

describe('TOUCH_HIDDEN', () => {
  it('is the hover:none + pointer:coarse media variant that hides (CSS only, no JS)', () => {
    expect(TOUCH_HIDDEN).toBe('[@media(hover:none)_and_(pointer:coarse)]:hidden')
  })
})

function Narrow() { return <kbd>{String(useIsNarrowViewport())}</kbd> }

describe('useIsNarrowViewport', () => {
  const stubMatch = (matches: boolean) => {
    const matchMedia = vi.fn((query: string) => ({ matches, media: query, addEventListener: () => {}, removeEventListener: () => {} }))
    vi.stubGlobal('matchMedia', matchMedia)
    window.matchMedia = matchMedia as unknown as typeof window.matchMedia
    return matchMedia
  }
  it('server snapshot is false (the wide wording), even if the viewport were narrow', () => {
    stubMatch(true)
    expect(renderToString(<Narrow />)).toBe('<kbd>false</kbd>')
  })
  it('client reads the media query', () => {
    const mm = stubMatch(true)
    expect(render(<Narrow />).container.textContent).toBe('true')
    expect(mm).toHaveBeenCalledWith(NARROW_VIEWPORT_QUERY)
    cleanup()
    stubMatch(false)
    expect(render(<Narrow />).container.textContent).toBe('false')
  })
})
