// smsHref: iOS/macOS expect "sms:<num>&body=", Android expects "sms:<num>?body=". The wrong separator
// opens the composer with an empty message (or a broken number), so the branch is pinned per user agent.
import { describe, expect, it } from 'vitest'
import { smsHref } from '../template-engine'

const E164 = '+639001234567'
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1'
// iPadOS 13+ Safari reports itself as a Mac in desktop mode.
const IPAD_AS_MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15'
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36'

describe('smsHref body separator', () => {
  it('uses & for an iPhone', () => {
    expect(smsHref(E164, 'Hello', IPHONE_UA)).toBe(`sms:${E164}&body=Hello`)
  })

  it('uses & for an iPad reporting a Macintosh user agent', () => {
    expect(smsHref(E164, 'Hello', IPAD_AS_MAC_UA)).toBe(`sms:${E164}&body=Hello`)
  })

  it('uses ? for Android', () => {
    expect(smsHref(E164, 'Hello', ANDROID_UA)).toBe(`sms:${E164}?body=Hello`)
  })

  it('uses ? when the user agent is unknown (server render, empty string)', () => {
    expect(smsHref(E164, 'Hello')).toBe(`sms:${E164}?body=Hello`)
  })
})

describe('smsHref body encoding', () => {
  const body = 'Line one\nLine two – with an en dash & an = sign'

  it.each([['iPhone', IPHONE_UA], ['Android', ANDROID_UA]])('round-trips a newline and an en dash on %s', (_name, ua) => {
    const href = smsHref(E164, body, ua)
    const encoded = href.slice(href.indexOf('body=') + 'body='.length)
    expect(decodeURIComponent(encoded)).toBe(body)
    // No raw newline, space, or separator character survives in the encoded body.
    expect(encoded).not.toMatch(/[\n &=?]/)
    expect(encoded).toContain('%0A')
    expect(encoded).toContain('%E2%80%93')
  })
})
