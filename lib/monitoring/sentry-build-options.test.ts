// lib/monitoring/sentry-build-options.test.ts
//
// Issue #2205: browser source maps never reached Sentry because Next 16 emits
// client chunks to `static/immutable/chunks` while @sentry/nextjs only uploads
// `static/chunks`. This feeds our options to the plugin's own option builder
// (the one `runAfterProductionCompile` uses) and checks, against real files on
// disk, what would be uploaded and what would be deleted.
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { glob } from 'glob'
import { getSentryBuildOptions } from './sentry-build-options'

// @sentry/nextjs does not export this internal; load it by file path.
const nextjsDir = dirname(createRequire(import.meta.url).resolve('@sentry/nextjs/package.json'))
const { getBuildPluginOptions } = createRequire(import.meta.url)(
  join(nextjsDir, 'build/cjs/config/getBuildPluginOptions.js'),
) as {
  getBuildPluginOptions: (args: {
    sentryBuildOptions: unknown
    releaseName?: string
    distDirAbsPath: string
    buildTool: string
  }) => {
    sourcemaps: { assets: string[]; ignore: string[]; filesToDeleteAfterUpload?: string[] }
  }
}

let root: string
let dist: string
const files = {
  browserImmutable: 'static/immutable/chunks/x.js.map',
  browserLegacy: 'static/chunks/y.js.map',
  server: 'server/app/page.js.map',
  frameworkIgnored: 'static/chunks/framework-abc.js',
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'sentry-opts-'))
  dist = join(root, '.next')
  for (const rel of Object.values(files)) {
    mkdirSync(dirname(join(dist, rel)), { recursive: true })
    writeFileSync(join(dist, rel), '{}')
  }
  writeFileSync(join(dist, 'static/immutable/chunks/x.js'), '')
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

function pluginOptions() {
  const built = getBuildPluginOptions({
    sentryBuildOptions: getSentryBuildOptions(dist),
    releaseName: 'test',
    distDirAbsPath: dist,
    buildTool: 'after-production-compile-turbopack',
  })
  return built.sourcemaps
}

describe('getSentryBuildOptions -> plugin sourcemap options (turbopack)', () => {
  it('uploads the server and the whole static dir, including static/immutable', async () => {
    const { assets, ignore } = pluginOptions()
    expect(assets).toEqual([`${dist}/server`, `${dist}/static`])
    // sentry-cli walks each directory; mimic that and apply the plugin's ignore list.
    const uploaded = (
      await Promise.all(assets.map((a) => glob(`${a}/**`, { nodir: true, absolute: true, ignore })))
    ).flat()
    expect(uploaded).toContain(join(dist, files.browserImmutable))
    expect(uploaded).toContain(join(dist, files.browserLegacy))
    expect(uploaded).toContain(join(dist, files.server))
  })

  it('keeps the plugin default ignore list (framework chunks stay out)', async () => {
    const { assets, ignore } = pluginOptions()
    expect(ignore.length).toBeGreaterThan(0)
    const uploaded = (
      await Promise.all(assets.map((a) => glob(`${a}/**`, { nodir: true, absolute: true, ignore })))
    ).flat()
    expect(uploaded).not.toContain(join(dist, files.frameworkIgnored))
  })

  it('deletes every static map after upload, including static/immutable, so none is served', async () => {
    const { filesToDeleteAfterUpload } = pluginOptions()
    expect(filesToDeleteAfterUpload).toBeDefined()
    const doomed = await glob(filesToDeleteAfterUpload!, { nodir: true, absolute: true })
    expect(doomed).toContain(join(dist, files.browserImmutable))
    expect(doomed).toContain(join(dist, files.browserLegacy))
    // Server maps stay on disk (deleting them broke Vercel builds, per the plugin).
    expect(doomed).not.toContain(join(dist, files.server))
  })

  it('normalises a Windows-style dist dir to posix separators', () => {
    const opts = getSentryBuildOptions('C:\\app\\.next')
    expect(opts.sourcemaps?.assets).toEqual(['C:/app/.next/server', 'C:/app/.next/static'])
  })
})
