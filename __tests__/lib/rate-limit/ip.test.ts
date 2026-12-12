import { describe, it, expect } from 'vitest'
import { NextRequest } from 'next/server'
import { getClientIp } from '@/lib/rate-limit/ip'

function makeReq(headers: Record<string, string>): NextRequest {
  return new NextRequest('http://localhost/test', { headers })
}

describe('getClientIp', () => {
  it('returns rightmost entry from x-forwarded-for (Vercel convention)', () => {
    expect(getClientIp(makeReq({
      'x-forwarded-for': '203.0.113.5, 10.0.0.1, 198.51.100.7',
    }))).toBe('198.51.100.7')
  })

  it('returns the only entry when x-forwarded-for has one IP', () => {
    expect(getClientIp(makeReq({
      'x-forwarded-for': '203.0.113.5',
    }))).toBe('203.0.113.5')
  })

  it('trims surrounding whitespace from forwarded entries', () => {
    expect(getClientIp(makeReq({
      'x-forwarded-for': ' 203.0.113.5 ,  198.51.100.7 ',
    }))).toBe('198.51.100.7')
  })

  it('falls back to x-real-ip when x-forwarded-for is absent', () => {
    expect(getClientIp(makeReq({
      'x-real-ip': '203.0.113.42',
    }))).toBe('203.0.113.42')
  })

  it('returns null when no IP headers present', () => {
    expect(getClientIp(makeReq({}))).toBeNull()
  })

  it('handles IPv6 addresses', () => {
    expect(getClientIp(makeReq({
      'x-forwarded-for': '2001:db8::1',
    }))).toBe('2001:db8::1')
  })
})
