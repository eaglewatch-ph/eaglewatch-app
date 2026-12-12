import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  reportUploadRecovery,
  _resetUploadRecoveryReportForTests,
  type UploadRecoveryTag,
} from './report-upload-recovery'

const captureExceptionLazy = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('./sentry-lazy', () => ({ captureExceptionLazy }))

type Ctx = { level: string; tags: Record<string, string>; fingerprint?: string[] }

beforeEach(() => {
  _resetUploadRecoveryReportForTests()
  captureExceptionLazy.mockClear()
})

describe('reportUploadRecovery', () => {
  it('sends a warning-level synthetic error carrying the enum tag (failure tags)', () => {
    reportUploadRecovery('getsession_timeout')
    expect(captureExceptionLazy).toHaveBeenCalledTimes(1)
    const [err, ctx] = captureExceptionLazy.mock.calls[0] as unknown as [Error, Ctx]
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('UploadRecovery')
    expect(ctx.level).toBe('warning')
    expect(ctx.tags).toEqual({ upload_recovery: 'getsession_timeout' })
  })

  const ALL_TAGS: UploadRecoveryTag[] = [
    'getsession_timeout', 'getsession_threw', 'server_ok', 'server_failed',
    'server_offline', 'server_unreachable', 'server_timeout', 'user_mismatch', 'session_user_mismatch', 'visibility_probe_timeout', 'xhr_stalled', 'watchdog_fired', 'getsession_hang_recovered', 'visibility_probe_hang_recovered', 'missing_user_id',
    'auto_retry_started', 'auto_retry_ok',
  ]

  it('puts the enum tag in the message so Sentry Dedupe (which ignores tags) never drops a different outcome', () => {
    for (const t of ALL_TAGS) reportUploadRecovery(t)
    expect(captureExceptionLazy).toHaveBeenCalledTimes(ALL_TAGS.length)
    const messages = captureExceptionLazy.mock.calls.map((c) => (c as unknown as [Error])[0].message)
    expect(new Set(messages).size).toBe(ALL_TAGS.length)
    // Closed, constant set (h14): the message is the tag and nothing else.
    expect(messages).toEqual(ALL_TAGS.map((t) => `Upload recovery: ${t}`))
    const sent = captureExceptionLazy.mock.calls.map((c) => (c as unknown as [Error, Ctx])[1].tags.upload_recovery)
    expect(sent).toEqual(ALL_TAGS)
  })

  const SUCCESS_TAGS: UploadRecoveryTag[] = ['server_ok', 'auto_retry_ok', 'getsession_hang_recovered', 'visibility_probe_hang_recovered']
  const FAILURE_TAGS = ALL_TAGS.filter((t) => !SUCCESS_TAGS.includes(t))
  const sentFor = (tags: UploadRecoveryTag[]) => {
    captureExceptionLazy.mockClear()
    for (const t of tags) reportUploadRecovery(t)
    return captureExceptionLazy.mock.calls.map((c) => (c as unknown as [Error, Ctx])[1])
  }

  it('pins one constant fingerprint on every failure / stuck tag so they group into a single Sentry issue', () => {
    const sent = sentFor(FAILURE_TAGS)
    expect(sent).toHaveLength(FAILURE_TAGS.length)
    expect(new Set(sent.map((c) => JSON.stringify(c.fingerprint))).size).toBe(1)
    expect(sent[0].fingerprint).toEqual(['upload-recovery'])
    expect(new Set(sent.map((c) => c.level))).toEqual(new Set(['warning']))
  })

  it('splits the success tags into their own low-level fingerprint so they never share the failure issue', () => {
    const sent = sentFor(SUCCESS_TAGS)
    expect(sent).toHaveLength(SUCCESS_TAGS.length)
    for (const c of sent) {
      expect(c.fingerprint).toEqual(['upload-recovery-ok'])
      expect(c.level).toBe('info')
    }
    // The tag breakdown still works inside the success issue.
    expect(sent.map((c) => c.tags.upload_recovery)).toEqual(SUCCESS_TAGS)
  })

  it('dedupes a repeat of the same tag, but not a different tag', () => {
    reportUploadRecovery('xhr_stalled')
    reportUploadRecovery('xhr_stalled')
    expect(captureExceptionLazy).toHaveBeenCalledTimes(1)
    reportUploadRecovery('watchdog_fired')
    expect(captureExceptionLazy).toHaveBeenCalledTimes(2)
  })

  it('never throws, even when the capture itself throws', () => {
    captureExceptionLazy.mockImplementationOnce(() => { throw new Error('sdk down') })
    expect(() => reportUploadRecovery('server_ok')).not.toThrow()
  })
})

describe('reportUploadRecovery user (issue #2206)', () => {
  it('passes an id-only event-level user when the id is a non-blank string', () => {
    reportUploadRecovery('server_ok', 'u-1')
    const [, ctx] = captureExceptionLazy.mock.calls[0] as unknown as [Error, Record<string, unknown>]
    expect(ctx.user).toEqual({ id: 'u-1' })
    expect(Object.keys(ctx.user as object)).toEqual(['id'])
  })

  it.each([undefined, '', '   '])('adds no user key for %j (call shape unchanged)', (id) => {
    reportUploadRecovery('server_failed', id as string | undefined)
    const [, ctx] = captureExceptionLazy.mock.calls[0] as unknown as [Error, Record<string, unknown>]
    expect('user' in ctx).toBe(false)
    expect(Object.keys(ctx).sort()).toEqual(['fingerprint', 'level', 'tags'])
  })
})
