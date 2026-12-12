import { describe, it, expect, afterEach } from 'vitest'
import {
  signGateCookie,
  verifyGateCookie,
  GATE_COOKIE_TTL_SECONDS,
  type GateVerdict,
} from './gate-cookie'

const NOW = 1_754_000_000_000
const USER = 'user-aaaa-bbbb'
const VERDICT: GateVerdict = {
  applies: true,
  gateHeader: 'soft|5|0',
  retroHeader: null,
}

const ORIGINAL_SECRET = process.env.TRAINING_GATE_COOKIE_SECRET

afterEach(() => {
  if (ORIGINAL_SECRET === undefined) delete process.env.TRAINING_GATE_COOKIE_SECRET
  else process.env.TRAINING_GATE_COOKIE_SECRET = ORIGINAL_SECRET
})

describe('gate-cookie', () => {
  it('round-trips a verdict for the same user within the TTL', async () => {
    const cookie = await signGateCookie(USER, VERDICT, NOW)
    expect(cookie).toBeTruthy()
    const back = await verifyGateCookie(cookie, USER, NOW + 30_000)
    expect(back).toEqual(VERDICT)
  })

  it('round-trips a pass verdict (no banners, applies false)', async () => {
    const pass: GateVerdict = { applies: false, gateHeader: null, retroHeader: null }
    const cookie = await signGateCookie(USER, pass, NOW)
    expect(await verifyGateCookie(cookie, USER, NOW + 1)).toEqual(pass)
  })

  it('rejects an expired cookie', async () => {
    const cookie = await signGateCookie(USER, VERDICT, NOW)
    const afterTtl = NOW + GATE_COOKIE_TTL_SECONDS * 1000 + 1
    expect(await verifyGateCookie(cookie, USER, afterTtl)).toBeNull()
  })

  it('rejects a cookie minted for a different user', async () => {
    const cookie = await signGateCookie('someone-else', VERDICT, NOW)
    expect(await verifyGateCookie(cookie, USER, NOW + 1)).toBeNull()
  })

  it('rejects a tampered payload (signature mismatch)', async () => {
    const cookie = (await signGateCookie(USER, VERDICT, NOW))!
    const [payload, sig] = cookie.split('.')
    // Flip a character in the payload while keeping the original signature.
    const tampered = `${payload.slice(0, -1)}${payload.endsWith('A') ? 'B' : 'A'}.${sig}`
    expect(await verifyGateCookie(tampered, USER, NOW + 1)).toBeNull()
  })

  it('rejects garbage values without throwing', async () => {
    expect(await verifyGateCookie('not-a-cookie', USER, NOW)).toBeNull()
    expect(await verifyGateCookie('a.b', USER, NOW)).toBeNull()
    expect(await verifyGateCookie('', USER, NOW)).toBeNull()
    expect(await verifyGateCookie(null, USER, NOW)).toBeNull()
    expect(await verifyGateCookie(undefined, USER, NOW)).toBeNull()
  })

  it('honors TRAINING_GATE_COOKIE_SECRET: rotating the secret invalidates cookies', async () => {
    process.env.TRAINING_GATE_COOKIE_SECRET = 'secret-one'
    const cookie = await signGateCookie(USER, VERDICT, NOW)
    expect(await verifyGateCookie(cookie, USER, NOW + 1)).toEqual(VERDICT)
    process.env.TRAINING_GATE_COOKIE_SECRET = 'secret-two'
    expect(await verifyGateCookie(cookie, USER, NOW + 1)).toBeNull()
  })
})
