import { describe, it, expect } from 'vitest'
import { decideTravelDigest, buildTravelDigestMessage, type DigestRow } from './travel-digest'

const row = (id: string, name: string, det: string, detail: string): DigestRow =>
  ({ id, guardName: name, detachmentName: det, verificationDetail: detail })

describe('decideTravelDigest', () => {
  it('first run (empty cursor) seeds silently — no fire, cursor set', () => {
    const d = decideTravelDigest(['b', 'a'], '')
    expect(d.fire).toBe(false)
    expect(d.fingerprint).toBe('a,b')       // sorted, order-independent
    expect(d.added).toEqual([])
  })
  it('fires only for NEWLY flagged ids and counts cleared ones', () => {
    const d = decideTravelDigest(['a', 'c'], 'a,b')
    expect(d.fire).toBe(true)
    expect(d.added).toEqual(['c'])
    expect(d.cleared).toBe(1)               // b dropped off
  })
  it('cleared-only week stays silent but advances the cursor', () => {
    const d = decideTravelDigest(['a'], 'a,b')
    expect(d.fire).toBe(false)
    expect(d.fingerprint).toBe('a')
    expect(d.cleared).toBe(1)
  })
  it('identical set is a no-op', () => {
    expect(decideTravelDigest(['a', 'b'], 'a,b').fire).toBe(false)
  })
})

describe('buildTravelDigestMessage', () => {
  it('lists newly flagged guards with site + detail, notes cleared + total', () => {
    const { title, body } = buildTravelDigestMessage(
      [row('1', 'Juan Cruz', 'HTI Panel', 'claims 30m, est. 2h5m')], 2, 37)
    expect(title).toContain('1 newly flagged')
    expect(body).toContain('Juan Cruz')
    expect(body).toContain('HTI Panel')
    expect(body).toContain('claims 30m, est. 2h5m')
    expect(body).toContain('2 previous flag')
    expect(body).toContain('37')
  })
  it('caps the listed guards at 10 with a +N more line', () => {
    const rows = Array.from({ length: 14 }, (_, i) => row(String(i), `G${i}`, 'Site', 'x'))
    const { body } = buildTravelDigestMessage(rows, 0, 14)
    expect(body).toContain('+4 more')
  })

  it('degrades gracefully — body unchanged when address-fix progress is omitted', () => {
    const withArg = buildTravelDigestMessage([row('1', 'Juan Cruz', 'HTI Panel', 'x')], 0, 1)
    const withoutArg = buildTravelDigestMessage([row('1', 'Juan Cruz', 'HTI Panel', 'x')], 0, 1, undefined)
    expect(withArg.body).toBe(withoutArg.body)
    expect(withArg.body).not.toContain('Routable today')
  })

  it('appends the address-fix progress section with a reconciling free/needsHR/dismissed split', () => {
    const addressFixCounts = { never_geocoded: 150, no_city: 47, province_as_city: 206, unresolvable: 505, dismissed: 12 }
    const { body } = buildTravelDigestMessage(
      [row('1', 'Juan Cruz', 'HTI Panel', 'claims 30m, est. 2h5m')], 2, 37,
      { routablePreciseCount: 1098, addressFixCounts },
    )
    const blocked = Object.values(addressFixCounts).reduce((a, b) => a + b, 0)
    const free = addressFixCounts.never_geocoded
    const needsHr = addressFixCounts.no_city + addressFixCounts.province_as_city + addressFixCounts.unresolvable
    const dismissed = addressFixCounts.dismissed
    expect(free + needsHr + dismissed).toBe(blocked) // reconciles — no arithmetic bug

    expect(body).toContain('Routable today: 1,098')
    expect(body).toContain(`${blocked.toLocaleString()} still blocked`)
    expect(body).toContain(`${free.toLocaleString()} free`)
    expect(body).toContain(`${needsHr.toLocaleString()} need an HR fix`)
    expect(body).toContain(`${dismissed.toLocaleString()} marked can't-fix`)
    expect(body).toContain('address-fix worklist')
  })

  it('omits the dismissed clause when nothing is dismissed', () => {
    const addressFixCounts = { never_geocoded: 150, no_city: 47, province_as_city: 206, unresolvable: 505, dismissed: 0 }
    const { body } = buildTravelDigestMessage(
      [row('1', 'Juan Cruz', 'HTI Panel', 'claims 30m, est. 2h5m')], 2, 37,
      { routablePreciseCount: 1098, addressFixCounts },
    )
    expect(body).not.toContain("marked can't-fix")
    expect(body).toContain('908 still blocked')
  })
})
