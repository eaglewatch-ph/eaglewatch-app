// Unit tests for scripts/check-e2e-fixture-import.mjs — the guard behind `npm run lint:e2e-fixture`: under e2e/ the
// ONLY module allowed a value import of @playwright/test is e2e/fixtures/test.ts (the dup-window probe fixture);
// Playwright configs may import only defineConfig / devices. Every flagged and every passing form is pinned.
import { describe, it, expect } from 'vitest'
import {
  SCAN_FLOOR,
  findFixtureBypasses,
  isRunnerSpecifier,
  listScannedFiles,
  run,
  scanTree,
  selfTest,
} from '../check-e2e-fixture-import.mjs'

type Hit = { line: number; col: number; kind: string; code: string }
const hits = (src: string, file = 'e2e/x.spec.ts') => findFixtureBypasses(src, file) as Hit[]
const kinds = (src: string, file?: string) => hits(src, file).map((h) => h.kind)

describe('flagged — a value import of @playwright/test outside the fixture', () => {
  it('a bare value import in a .spec.ts', () => expect(kinds(`import { test, expect } from '@playwright/test'`)).toEqual(['import']))
  it('the same in a .test.ts (Playwright runs any name, not just *.spec.ts)', () =>
    expect(kinds(`import { test } from '@playwright/test'`, 'e2e/thing.test.ts')).toEqual(['import']))
  it('the same in a helper .ts that registers tests', () =>
    expect(kinds(`import { test } from '@playwright/test'`, 'e2e/helpers/register.ts')).toEqual(['import']))
  it('a .mjs / .js / .cjs helper', () => {
    expect(kinds(`import { test } from '@playwright/test'`, 'e2e/helpers/r.mjs')).toEqual(['import'])
    expect(kinds(`import { test } from '@playwright/test'`, 'e2e/helpers/r.js')).toEqual(['import'])
    expect(kinds(`const { test } = require('@playwright/test')`, 'e2e/helpers/r.cjs')).toEqual(['require'])
  })
  it('an aliased import: { test as t }', () => expect(kinds(`import { test as t } from '@playwright/test'`)).toEqual(['import']))
  it('a mixed value + type import', () => expect(kinds(`import { test, type Page } from '@playwright/test'`)).toEqual(['import']))
  it('a default import', () => expect(kinds(`import pw from '@playwright/test'`)).toEqual(['default-import']))
  it('a namespace import', () => expect(kinds(`import * as pw from '@playwright/test'`)).toEqual(['namespace-import']))
  it('a side-effect import', () => expect(kinds(`import '@playwright/test'`)).toEqual(['side-effect-import']))
  it('import x = require(...)', () => expect(kinds(`import pw = require('@playwright/test')`)).toEqual(['import-equals']))
  it('require()', () => expect(kinds(`const { test } = require('@playwright/test')`)).toEqual(['require']))
  it('a dynamic import()', () => expect(kinds(`const m = await import('@playwright/test')`)).toEqual(['dynamic-import']))
  it('export * from outside the fixture', () => expect(kinds(`export * from '@playwright/test'`)).toEqual(['re-export']))
  it('export { test } from outside the fixture', () => expect(kinds(`export { test } from '@playwright/test'`)).toEqual(['re-export']))
  it('a subpath of @playwright/test', () => {
    expect(kinds(`import * as r from '@playwright/test/reporter'`)).toEqual(['namespace-import'])
    expect(kinds(`import { test } from '@playwright/test/internal'`)).toEqual(['import'])
  })
  it('playwright/test — the same runner re-exported by the playwright package', () =>
    expect(kinds(`import { test } from 'playwright/test'`)).toEqual(['import']))
  it('a double-quoted specifier and a no-substitution template', () => {
    expect(kinds(`import { test } from "@playwright/test"`)).toEqual(['import'])
    expect(kinds('const m = await import(`@playwright/test`)')).toEqual(['dynamic-import'])
  })
  it('a Playwright config importing test (configs may take only defineConfig / devices)', () => {
    expect(kinds(`import { defineConfig, test } from '@playwright/test'`, 'e2e/smoke/playwright.smoke.config.ts')).toEqual(['config-import'])
    expect(kinds(`import { test } from '@playwright/test'`, 'playwright.config.ts')).toEqual(['config-import'])
  })
  it('reports the line and column', () => {
    const h = hits(`// header\n\nimport { test } from '@playwright/test'`)
    expect(h).toHaveLength(1)
    expect(h[0]).toMatchObject({ line: 3, col: 1 })
  })
})

describe('passes', () => {
  it('a type-only import', () => expect(hits(`import type { Page } from '@playwright/test'`)).toEqual([]))
  it('an inline-type-only import (no value specifier)', () => expect(hits(`import { type Page, type Locator } from '@playwright/test'`)).toEqual([]))
  it('an inline type reference import("…").Page', () => expect(hits(`type P = import('@playwright/test').Page`)).toEqual([]))
  it('export type … from', () => expect(hits(`export type { Page } from '@playwright/test'`)).toEqual([]))
  it('the fixture itself (the one module allowed a value import and re-export)', () =>
    expect(hits(`import { test as base } from '@playwright/test'\nexport * from '@playwright/test'`, 'e2e/fixtures/test.ts')).toEqual([]))
  it('an import of the fixture', () => expect(hits(`import { test, expect } from './fixtures/test'`)).toEqual([]))
  it('a config importing defineConfig / devices', () => {
    expect(hits(`import { defineConfig, devices } from '@playwright/test'`, 'e2e/smoke/playwright.smoke.config.ts')).toEqual([])
    expect(hits(`import { defineConfig, devices } from '@playwright/test'`, 'playwright.config.ts')).toEqual([])
  })
  it('a config with a type-only extra', () =>
    expect(hits(`import { defineConfig, type PlaywrightTestConfig } from '@playwright/test'`, 'playwright.config.ts')).toEqual([]))
  it('the playwright library package (the tap-target .mjs probes)', () => {
    expect(hits(`import { webkit } from 'playwright'`, 'e2e/tap-targets/p.mjs')).toEqual([])
    expect(hits(`const { webkit } = require('playwright')`, 'e2e/tap-targets/p.cjs')).toEqual([])
  })
  it('a comment or string that merely mentions the import', () =>
    expect(
      hits(`// import { test } from '@playwright/test'\nconst s = "require('@playwright/test')"\nconst t = \`import('@playwright/test')\``),
    ).toEqual([]))
  it('a require / import() of something else', () => expect(hits(`require('./x'); import('./y')`)).toEqual([]))
})

describe('isRunnerSpecifier', () => {
  it.each(['@playwright/test', '@playwright/test/reporter', 'playwright/test'])('%s is the runner', (s) => expect(isRunnerSpecifier(s)).toBe(true))
  it.each(['playwright', 'playwright-core', '@playwright/testing', '@playwright/experimental-ct-react', './fixtures/test'])('%s is not', (s) =>
    expect(isRunnerSpecifier(s)).toBe(false),
  )
})

describe('anti-blindness', () => {
  it('the planted self-test passes', () => expect(selfTest()).toBeNull())
  it('the live tree is clean and the census clears the floor', () => {
    const files = listScannedFiles()
    expect(files.length).toBeGreaterThanOrEqual(SCAN_FLOOR)
    expect(files).toContain('e2e/fixtures/test.ts')
    expect(files).toContain('playwright.config.ts')
    const { hits: live, missing } = scanTree(files)
    expect(missing).toEqual([])
    expect(live).toEqual([])
  })
  it('exit 2 when the listing went blind', () => {
    const r = run(['e2e/a.spec.ts'])
    expect(r.code).toBe(2)
    expect(r.err.join('\n')).toContain('almost certainly blind')
  })
  it('an explicit file list skips the census floor', () => expect(run(['e2e/fixtures/test.ts'], { explicit: true }).code).toBe(0))
})
