import { describe, expect, it } from 'vitest'
import { HEADED_MARKER, browserLaunchEnv, browserLaunchOptions } from '../lib/browser-env'

const env = { DISPLAY: ':0', PATH: '/usr/bin', HOME: '/home/x' }
const argv = ['node', 'playwright', 'test']

describe('browserLaunchEnv', () => {
  it('headless: drops DISPLAY and keeps every other variable', () => {
    expect(browserLaunchEnv(env, argv)).toEqual({ PATH: '/usr/bin', HOME: '/home/x' })
  })

  it('headless: does not mutate the input env', () => {
    browserLaunchEnv(env, argv)
    expect(env.DISPLAY).toBe(':0')
  })

  it.each([['--headed'], ['--debug'], ['--ui'], ['--ui-port=8080'], ['--ui-host=0.0.0.0'], ['--ui-port']])(
    'argv %s: headed, leaves the env untouched (undefined)',
    (flag) => {
      expect(browserLaunchEnv(env, [...argv, flag])).toBeUndefined()
    },
  )

  it.each([['1'], ['console'], ['true']])('PWDEBUG=%s: headed (undefined)', (v) => {
    expect(browserLaunchEnv({ ...env, PWDEBUG: v }, argv)).toBeUndefined()
  })

  it("PWDEBUG='0' or empty: headless", () => {
    expect(browserLaunchEnv({ ...env, PWDEBUG: '0' }, argv)).toEqual({ PATH: '/usr/bin', HOME: '/home/x', PWDEBUG: '0' })
    expect(browserLaunchEnv({ ...env, PWDEBUG: '' }, argv)).toEqual({ PATH: '/usr/bin', HOME: '/home/x', PWDEBUG: '' })
  })

  it('an unrelated flag that merely starts with a headed flag name stays headless', () => {
    expect(browserLaunchEnv(env, [...argv, '--headed-ish'])).toEqual({ PATH: '/usr/bin', HOME: '/home/x' })
  })
})

// Playwright forks workers with no CLI args and re-imports the config there, so `--headed` is invisible to a worker's
// argv: the runner's decision has to travel through the env the worker inherits.
describe('browserLaunchOptions across the runner → worker boundary', () => {
  const workerArgv = ['node', '/x/node_modules/playwright/lib/common/process.js']

  it('runner sees --headed: no env override, and marks the env so forked workers stay headed', () => {
    const runnerEnv: Record<string, string | undefined> = { ...env }
    expect(browserLaunchOptions(runnerEnv, [...argv, '--headed'])).toEqual({})
    expect(runnerEnv[HEADED_MARKER]).toBe('1')
    // the worker inherits that env but none of the runner's argv
    expect(browserLaunchOptions({ ...runnerEnv }, workerArgv)).toEqual({})
  })

  it('headless runner: drops DISPLAY and leaves no marker, so its workers drop it too', () => {
    const runnerEnv: Record<string, string | undefined> = { ...env }
    expect(browserLaunchOptions(runnerEnv, argv)).toEqual({ env: { PATH: '/usr/bin', HOME: '/home/x' } })
    expect(runnerEnv[HEADED_MARKER]).toBeUndefined()
    expect(browserLaunchOptions({ ...runnerEnv }, workerArgv)).toEqual({ env: { PATH: '/usr/bin', HOME: '/home/x' } })
  })
})
