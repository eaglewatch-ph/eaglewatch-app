// lib/training/invite.test.ts
import { describe, it, expect, afterEach } from 'vitest'
import {
  hashInviteToken, generateInviteToken,
  buildTrainingInviteEmailHtml, buildTrainingCodeEmailHtml, inviteAppUrl,
} from '@/lib/training/invite'

describe('inviteAppUrl', () => {
  const saved = { pub: process.env.NEXT_PUBLIC_APP_URL, plain: process.env.APP_URL }
  afterEach(() => {
    if (saved.pub === undefined) delete process.env.NEXT_PUBLIC_APP_URL
    else process.env.NEXT_PUBLIC_APP_URL = saved.pub
    if (saved.plain === undefined) delete process.env.APP_URL
    else process.env.APP_URL = saved.plain
  })

  // The load-bearing assertion. NEXT_PUBLIC_APP_URL is flagged *sensitive* on
  // Vercel, so nobody can read it back to confirm it is set — if this ever
  // defaults to localhost again, a bulk drive mails hundreds of dead links and
  // still reports every one of them as "sent".
  it('falls back to PRODUCTION, never localhost, when nothing is set', () => {
    delete process.env.NEXT_PUBLIC_APP_URL
    delete process.env.APP_URL
    expect(inviteAppUrl()).toBe('https://ewiapp.eaglewatch.ph')
    expect(inviteAppUrl()).not.toContain('localhost')
  })

  it('prefers NEXT_PUBLIC_APP_URL, then APP_URL', () => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://one.example'
    process.env.APP_URL = 'https://two.example'
    expect(inviteAppUrl()).toBe('https://one.example')
    delete process.env.NEXT_PUBLIC_APP_URL
    expect(inviteAppUrl()).toBe('https://two.example')
  })

  it('trims trailing slashes so the path cannot double up', () => {
    process.env.NEXT_PUBLIC_APP_URL = 'https://one.example//'
    expect(inviteAppUrl()).toBe('https://one.example')
    expect(`${inviteAppUrl()}/auth/training-invite`).toBe('https://one.example/auth/training-invite')
  })

  it('ignores an empty-string env var rather than emitting a relative link', () => {
    process.env.NEXT_PUBLIC_APP_URL = ''
    delete process.env.APP_URL
    expect(inviteAppUrl()).toBe('https://ewiapp.eaglewatch.ph')
  })
})

describe('invite tokens', () => {
  it('hash is deterministic, 64-hex, and not the raw token', () => {
    const h1 = hashInviteToken('abc123')
    const h2 = hashInviteToken('abc123')
    expect(h1).toBe(h2)
    expect(h1).toMatch(/^[0-9a-f]{64}$/)
    expect(h1).not.toBe('abc123')
  })

  it('generateInviteToken returns a long url-safe random string, unique per call', () => {
    const a = generateInviteToken()
    const b = generateInviteToken()
    expect(a).not.toBe(b)
    expect(a.length).toBeGreaterThanOrEqual(32)
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/)
  })
})

describe('buildTrainingInviteEmailHtml', () => {
  const html = buildTrainingInviteEmailHtml({
    guardName: 'Dela Cruz, Juan',
    inviteUrl: 'https://app.example.com/auth/training-invite?invite=raw',
    codeEntryUrl: 'https://app.example.com/auth/training-code?invite=raw',
    expiresDays: 7,
  })
  it('greets the guard and embeds the mint-on-click landing URL as an href', () => {
    expect(html).toContain('Dela Cruz, Juan')
    expect(html).toContain('href="https://app.example.com/auth/training-invite?invite=raw"')
  })
  it('offers the code-entry page as the fallback and states the real expiry', () => {
    expect(html).toContain('https://app.example.com/auth/training-code?invite=raw')
    expect(html).toContain('expires in 7 days')
  })
  it('escapes HTML in the guard name', () => {
    const evil = buildTrainingInviteEmailHtml({
      guardName: '<script>x</script>', inviteUrl: 'https://x/y', codeEntryUrl: 'https://x/c', expiresDays: 7,
    })
    expect(evil).not.toContain('<script>x</script>')
    expect(evil).toContain('&lt;script&gt;')
  })
})

describe('buildTrainingCodeEmailHtml', () => {
  it('shows the code and the entry URL, escaping the guard name', () => {
    const html = buildTrainingCodeEmailHtml({
      guardName: '<b>Juan</b>', otpCode: '654321',
      codeEntryUrl: 'https://app.example.com/auth/training-code?invite=raw',
    })
    expect(html).toContain('654321')
    expect(html).toContain('https://app.example.com/auth/training-code?invite=raw')
    expect(html).not.toContain('<b>Juan</b>')
  })
})
