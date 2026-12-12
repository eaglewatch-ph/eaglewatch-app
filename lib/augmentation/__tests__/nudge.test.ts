import { describe, it, expect } from 'vitest'
import {
  canNudge,
  buildStalePendingNudgeMessage,
  buildCloseoutDueDigestMessage,
  STALE_PENDING_RATE_LIMIT_HOURS,
  type NudgeSiteRow,
} from '../nudge'

describe('canNudge', () => {
  const now = '2026-07-20T00:00:00.000Z'
  it('true when never nudged before', () => {
    expect(canNudge(null, now)).toBe(true)
  })
  it('false when nudged within the rate-limit window', () => {
    const last = new Date(new Date(now).getTime() - 1 * 3_600_000).toISOString() // 1h ago
    expect(canNudge(last, now)).toBe(false)
  })
  it('true once the rate-limit window has fully elapsed', () => {
    const last = new Date(
      new Date(now).getTime() - STALE_PENDING_RATE_LIMIT_HOURS * 3_600_000,
    ).toISOString()
    expect(canNudge(last, now)).toBe(true)
  })
  it('true on unparseable input (fail open, never blocks a legitimate nudge)', () => {
    expect(canNudge('not-a-date', now)).toBe(true)
  })
})

const rows: NudgeSiteRow[] = [
  { id: '1', detachmentName: 'Store A' },
  { id: '2', detachmentName: 'Store B' },
]

describe('buildStalePendingNudgeMessage', () => {
  it('summarizes count + lists sites', () => {
    const { title, body } = buildStalePendingNudgeMessage(rows)
    expect(title).toBe('2 augmentation reports awaiting review')
    expect(body).toContain('Store A')
    expect(body).toContain('Store B')
  })
  it('singularizes for exactly one report', () => {
    const { title } = buildStalePendingNudgeMessage([rows[0]])
    expect(title).toBe('1 augmentation report awaiting review')
  })
  it('caps the listed sites at 5 and adds a "+N more" suffix', () => {
    const many: NudgeSiteRow[] = Array.from({ length: 7 }, (_, i) => ({
      id: String(i),
      detachmentName: `Store ${i}`,
    }))
    const { body } = buildStalePendingNudgeMessage(many)
    expect(body).toContain('+2 more')
    expect(body).not.toContain('Store 5')
  })
})

describe('buildCloseoutDueDigestMessage', () => {
  it('summarizes count + lists sites', () => {
    const { title, body } = buildCloseoutDueDigestMessage(rows)
    expect(title).toBe('2 augmentation reports awaiting closeout')
    expect(body).toContain('Store A')
    expect(body).toContain('Store B')
  })
  it('singularizes for exactly one report', () => {
    const { title } = buildCloseoutDueDigestMessage([rows[0]])
    expect(title).toBe('1 augmentation report awaiting closeout')
  })
})

describe('site list — tenant (20260925100000)', () => {
  it('appends the tenant when present, matching the notify tail wording', () => {
    const withTenant: NudgeSiteRow[] = [{ id: '1', detachmentName: 'Store A', tenantName: 'BDO' }]
    const { body } = buildStalePendingNudgeMessage(withTenant)
    expect(body).toContain('Store A for BDO')
  })
  it('omits the tenant cleanly when blank/absent — never flagged as missing', () => {
    const noTenant: NudgeSiteRow[] = [{ id: '1', detachmentName: 'Store A', tenantName: null }]
    const { body } = buildStalePendingNudgeMessage(noTenant)
    expect(body).toContain('Store A')
    expect(body).not.toContain('Store A for')
    expect(body).not.toMatch(/missing/i)
  })
  it('mixes tenant and no-tenant sites in the same list', () => {
    const mixed: NudgeSiteRow[] = [
      { id: '1', detachmentName: 'Store A', tenantName: 'BDO' },
      { id: '2', detachmentName: 'Store B' },
    ]
    const { body } = buildCloseoutDueDigestMessage(mixed)
    expect(body).toContain('Store A for BDO')
    expect(body).toContain('Store B')
    expect(body).not.toContain('Store B for')
  })
})
