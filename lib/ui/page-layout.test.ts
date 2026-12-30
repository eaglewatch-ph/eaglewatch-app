import { describe, expect, it } from 'vitest'
import { resolveLayout } from './page-layout'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
const IPAD = 'Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1'
const ANDROID_PHONE = 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36'
const ANDROID_TABLET = 'Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
const DESKTOP = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

describe('resolveLayout', () => {
  // The hint winning over the choice would undo the switch on every reload.
  it('takes a saved choice over the client hint', () => {
    expect(resolveLayout({ cookie: 'laptop', chMobile: '?1', userAgent: IPHONE })).toBe('laptop')
    expect(resolveLayout({ cookie: 'phone', chMobile: '?0', userAgent: DESKTOP })).toBe('phone')
  })

  // Safari sends no client hint: without the User-Agent an iPhone would get the wide tables.
  it('reads the User-Agent when there is no hint', () => {
    expect(resolveLayout({ userAgent: IPHONE })).toBe('phone')
    expect(resolveLayout({ userAgent: ANDROID_PHONE })).toBe('phone')
    expect(resolveLayout({ userAgent: IPAD })).toBe('laptop')
    expect(resolveLayout({ userAgent: ANDROID_TABLET })).toBe('laptop')
    expect(resolveLayout({ userAgent: DESKTOP })).toBe('laptop')
  })

  // A hand-edited or stale cookie value must not reach the page as a third layout.
  it('ignores a cookie value it does not know', () => {
    expect(resolveLayout({ cookie: 'wide', chMobile: '?1' })).toBe('phone')
    expect(resolveLayout({ cookie: '', userAgent: DESKTOP })).toBe('laptop')
  })
})
