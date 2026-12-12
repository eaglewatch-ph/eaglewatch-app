// lib/monitoring/instrumentation-client-wiring.test.ts
//
// instrumentation-client.ts runs only in a real browser bundle, so nothing
// else would go red if the hydration signal stopped being installed. A
// source-text check, the same style the repo's static guards use.
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const src = readFileSync(join(process.cwd(), 'instrumentation-client.ts'), 'utf8')

describe('instrumentation-client wiring', () => {
  it('imports and installs the hydration signal', () => {
    expect(src).toMatch(/import \{ installHydrationTap(, type HydrationLocator)? \} from '@\/lib\/monitoring\/hydration-signal'/)
    expect(src).toMatch(/installHydrationTap\(\{/)
  })

  it('installs it before the pre-init buffer, inside the browser-only branch', () => {
    const windowBranch = src.indexOf("if (typeof window !== 'undefined')")
    const tap = src.indexOf('installHydrationTap({')
    const preInit = src.indexOf('installPreInitCapture({')
    expect(windowBranch).toBeGreaterThan(-1)
    expect(tap).toBeGreaterThan(windowBranch)
    expect(tap).toBeLessThan(preInit)
  })

  it('wires the real console, window and lazy-Sentry hooks', () => {
    const call = src.slice(src.indexOf('installHydrationTap({'), src.indexOf('installPreInitCapture({'))
    expect(call).toMatch(/\bconsole\b/)
    expect(call).toMatch(/target: window/)
    expect(call).toMatch(/onReady: onSentryReady/)
    expect(call).toMatch(/kickLoad/)
    expect(call).toMatch(/window\.location\.pathname/)
  })

  it('records redraws from before the tap, and passes the locator to it', () => {
    const recorder = src.indexOf('installRedrawRecorder({')
    const tap = src.indexOf('installHydrationTap({')
    expect(recorder).toBeGreaterThan(src.indexOf("if (typeof window !== 'undefined')"))
    expect(recorder).toBeLessThan(tap)
    expect(src.slice(recorder, tap)).toMatch(/root: document/)
    expect(src.slice(recorder, tap)).toMatch(/redraws\.stop/)
    expect(src.slice(tap, src.indexOf('installPreInitCapture({'))).toMatch(/\blocator\b/)
  })

  it('loads the comparison code lazily — never in the every-page bundle', () => {
    expect(src).toMatch(/import\('@\/lib\/monitoring\/hydration-locate'\)/)
    expect(src).not.toMatch(/^import [^\n]*hydration-locate/m)
  })
})
