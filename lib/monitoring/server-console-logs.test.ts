// lib/monitoring/server-console-logs.test.ts
//
// Server code reports handled failures with tagged console.error calls
// ('[ci-status] …', '[share-token] …'). Those only reach Sentry if the server
// and edge inits turn on Sentry Logs with the console integration. Nothing
// else goes red if that wiring is dropped, so pin it here.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const init = vi.fn()
const consoleLoggingIntegration = vi.fn((opts: unknown) => ({ name: 'ConsoleLogs', opts }))

vi.mock('@sentry/nextjs', () => ({ init, consoleLoggingIntegration }))
import { SIGNED_OUT_ERROR_MESSAGE } from '@/lib/auth/signed-out'

// Literal specifiers (a template import() trips vite's dynamic-import-vars warning, and a literal also lets the bundler see the file).
const CONFIGS: Array<[string, () => Promise<unknown>]> = [
  ['sentry.server.config', () => import('../../sentry.server.config')],
  ['sentry.edge.config', () => import('../../sentry.edge.config')],
]

describe.each(CONFIGS)('%s', (_name, load) => {
  beforeEach(() => {
    vi.resetModules()
    init.mockClear()
    consoleLoggingIntegration.mockClear()
  })

  it('sends console.error (only) to Sentry Logs', async () => {
    await load()
    expect(init).toHaveBeenCalledTimes(1)
    const opts = init.mock.calls[0][0]
    expect(opts.enableLogs).toBe(true)
    expect(consoleLoggingIntegration).toHaveBeenCalledWith({ levels: ['error'] })
    expect(opts.integrations).toContainEqual({ name: 'ConsoleLogs', opts: { levels: ['error'] } })
  })

  it('scrubs every log before it leaves the server', async () => {
    await load()
    const hook = init.mock.calls[0][0].beforeSendLog
    expect(typeof hook).toBe('function')
    const out = hook({ level: 'error', message: '[x] failed for ops@eaglewatch.ph', attributes: {} })
    expect(out.message).toBe('[x] failed for [email]')
  })

  it('keeps ignoring Next redirect / not-found control flow, and the expected signed-out Error (#2034)', async () => {
    await load()
    const ignore = init.mock.calls[0][0].ignoreErrors as Array<string | RegExp>
    expect(ignore).toEqual(['NEXT_REDIRECT', 'NEXT_NOT_FOUND', /^(Error: )?Signed out\.$/])
    const signedOut = ignore.find((p): p is RegExp => p instanceof RegExp)!
    expect(signedOut.test(SIGNED_OUT_ERROR_MESSAGE)).toBe(true)
    expect(signedOut.test('Error: Signed out.')).toBe(true)
    expect(signedOut.test('User Signed out. mid-write')).toBe(false)
  })
})
