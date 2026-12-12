import { describe, expect, it } from 'vitest'
import { notificationIdempotencyBasePrefix, notificationIdempotencyKey, notificationIdempotencyPrefix } from '../idempotency'

const base = 'doc201.licence_offscreen_digest:2026-W46'

describe('notificationIdempotencyKey (#1995)', () => {
  it('is identical for an identical retry of the same window, recipient and payload', () => {
    expect(notificationIdempotencyKey(base, 'u1', '[MEDIUM] t', '<p>b</p>', 'a@example.test')).toBe(notificationIdempotencyKey(base, 'u1', '[MEDIUM] t', '<p>b</p>', 'a@example.test'))
  })
  it('carries the base and the recipient, so recipients and windows never share a key', () => {
    const k = notificationIdempotencyKey(base, 'u1', 's', 'h', 'a@example.test')
    expect(k.startsWith(`${base}:u1:`)).toBe(true)
    expect(k).not.toBe(notificationIdempotencyKey(base, 'u2', 's', 'h', 'a@example.test'))
    expect(k).not.toBe(notificationIdempotencyKey('doc201.licence_offscreen_digest:2026-W47', 'u1', 's', 'h', 'a@example.test'))
  })
  it('changes with the payload, so a changed retry is sent instead of rejected by the provider (a lost notice)', () => {
    const k = notificationIdempotencyKey(base, 'u1', 's', '<p>one</p>', 'a@example.test')
    expect(k).not.toBe(notificationIdempotencyKey(base, 'u1', 's', '<p>two</p>', 'a@example.test'))
    expect(k).not.toBe(notificationIdempotencyKey(base, 'u1', 'other subject', '<p>one</p>', 'a@example.test'))
  })
  it('changes with the address the request is sent to, so a retry after an address change is delivered, not rejected (a lost notice)', () => {
    const k = notificationIdempotencyKey(base, 'u1', 's', 'h', 'old@example.test')
    expect(k).toBe(notificationIdempotencyKey(base, 'u1', 's', 'h', 'old@example.test'))
    expect(k).not.toBe(notificationIdempotencyKey(base, 'u1', 's', 'h', 'new@example.test'))
  })
  // #3172: the queue lookup must find a recipient's key whatever the payload, including when the base was truncated.
  it('the recipient prefix and the shared base prefix are exact prefixes of the key, also for a truncated base', () => {
    for (const b of [base, 'x'.repeat(400)]) {
      const k = notificationIdempotencyKey(b, 'user-1', 's', 'h', 'a@example.test')
      const other = notificationIdempotencyKey(b, 'user-1', 'different subject', 'other html', 'a@example.test')
      expect(k.startsWith(notificationIdempotencyPrefix(b, 'user-1'))).toBe(true)
      expect(other.startsWith(notificationIdempotencyPrefix(b, 'user-1'))).toBe(true)
      expect(k.startsWith(notificationIdempotencyBasePrefix(b, ['user-1', 'user-22']))).toBe(true)
      expect(notificationIdempotencyKey(b, 'user-22', 's', 'h', 'a@example.test').startsWith(notificationIdempotencyBasePrefix(b, ['user-1', 'user-22']))).toBe(true)
    }
  })
  it('does not let a subject/html boundary shift collide', () => {
    expect(notificationIdempotencyKey(base, 'u1', 'ab', 'c', 'a@example.test')).not.toBe(notificationIdempotencyKey(base, 'u1', 'a', 'bc', 'a@example.test'))
  })
  it('stays within the provider 256 character cap, truncating the base and never the discriminating suffix', () => {
    const k = notificationIdempotencyKey('x'.repeat(400), 'user-1', 's', 'h', 'a@example.test')
    expect(k.length).toBeLessThanOrEqual(256)
    expect(k).toMatch(/:user-1:[0-9a-f]{16}$/)
  })
})
