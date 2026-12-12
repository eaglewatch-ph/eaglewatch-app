// The environment a Playwright-launched browser gets. Dependency-free on purpose: both Playwright configs and the unit
// test (scripts/__tests__/browser-env.test.ts) import it. It lives here, not in e2e/fixtures, because it is launch
// plumbing, not a test fixture (vitest excludes e2e/** from discovery, and the pipeline counts e2e/** as test files).
//
// HEADLESS runs get process.env without DISPLAY. On the WSL2 PC, WSLg exports DISPLAY=:0 and headless Chromium
// (chromium_headless_shell) picks it up. After ~100 s idle WSLg's X server stalls the compositor: requestAnimationFrame
// fires once and never again, and page.screenshot fails with "Unable to capture screenshot" or times out. A headless
// browser never needs an X server, so drop it. No-op wherever DISPLAY is already unset (CI).
//
// HEADED / debug / UI runs need DISPLAY to open a window, and `launchOptions.env` REPLACES the browser's env, so they
// get `undefined` (Playwright then inherits process.env unchanged). Set through `use.launchOptions.env` only — never
// the `webServer` env.
//
// Workers re-import the config WITHOUT the runner's argv (Playwright forks them with no CLI args and passes `--headed`
// only as a `headless: false` override), so the runner records its decision in HEADED_MARKER, which every forked worker
// inherits through process.env.
export const HEADED_MARKER = 'EW_PLAYWRIGHT_HEADED'
const HEADED_FLAGS = ['--headed', '--debug', '--ui']
const HEADED_FLAG_PREFIXES = ['--ui-port', '--ui-host']

export function browserLaunchEnv(env: Record<string, string | undefined>, argv: string[]): Record<string, string> | undefined {
  const pwdebug = env.PWDEBUG
  const headed =
    env[HEADED_MARKER] === '1' ||
    (pwdebug !== undefined && pwdebug !== '' && pwdebug !== '0') ||
    argv.some(
      (a) => HEADED_FLAGS.includes(a) || HEADED_FLAG_PREFIXES.some((p) => a === p || a.startsWith(`${p}=`)),
    )
  if (headed) return undefined
  const { DISPLAY: _display, ...rest } = env
  return rest as Record<string, string>
}

/** `use.launchOptions` for the Playwright configs: sets `env` only for headless runs. A headed decision is written to
 *  `env` (process.env in the runner) so the workers it forks see it too. */
export function browserLaunchOptions(
  env: Record<string, string | undefined> = process.env,
  argv: string[] = process.argv,
): { env?: Record<string, string> } {
  const launchEnv = browserLaunchEnv(env, argv)
  if (launchEnv) return { env: launchEnv }
  env[HEADED_MARKER] = '1'
  return {}
}
