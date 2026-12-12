#!/usr/bin/env node
// Standalone service-worker build for the Turbopack production pipeline.
//
// WHY: `@serwist/next` only emits `public/sw.js` during a *webpack* build, which
// OOMs on Vercel's build machine for an app this size. We build the app with
// `next build --turbopack` (low memory) and emit the SW here instead.
//
// PIPELINE (must run AFTER `next build --turbopack`):
//   1. esbuild bundles app/sw.ts -> .next/pwa-tmp/sw-bundled.js
//      (classic IIFE worker; the `serwist` runtime is bundled in; the
//       `self.__SW_MANIFEST` injection point is preserved — NOT minified).
//   2. @serwist/build injectManifest replaces `self.__SW_MANIFEST` with the
//      precache list globbed from .next/static (served at /_next/static/*),
//      plus the /offline fallback and the 192px icon.
//   3. Output -> public/sw.js
//
// This reproduces what the @serwist/next webpack plugin used to emit: precache =
// hashed static build artefacts + /offline + /icons/icon-192.png. All runtime
// caching strategies (the never-stale-data contract) live in app/sw.ts.

import { build as esbuild } from 'esbuild'
import { injectManifest } from '@serwist/build'
import { createHash } from 'node:crypto'
import { mkdirSync, existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const SW_SRC = path.join(ROOT, 'app/sw.ts')
const STATIC_DIR = path.join(ROOT, '.next/static')
const TMP_DIR = path.join(ROOT, '.next/pwa-tmp')
const BUNDLED = path.join(TMP_DIR, 'sw-bundled.js')
const SW_DEST = path.join(ROOT, 'public/sw.js')
const INJECTION_POINT = 'self.__SW_MANIFEST'

// Tie the non-hashed precache entries (/offline, icon) to the deploy so they
// re-fetch on every release. Mirrors next.config.ts's old BUILD_REVISION.
const BUILD_REVISION =
  process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 12) ??
  createHash('sha256').update(String(process.hrtime.bigint())).digest('hex').slice(0, 12)

function die(msg) {
  console.error(`[build-sw] ERROR: ${msg}`)
  process.exit(1)
}

async function main() {
  if (!existsSync(STATIC_DIR)) {
    die('.next/static not found — run `next build --turbopack` before this script.')
  }
  mkdirSync(TMP_DIR, { recursive: true })

  // ── 1. Bundle app/sw.ts (classic worker; serwist runtime bundled in) ───────
  console.log('[build-sw] bundling app/sw.ts with esbuild…')
  await esbuild({
    entryPoints: [SW_SRC],
    outfile: BUNDLED,
    bundle: true,
    format: 'iife', // classic SW (best old-Android support); not a module worker
    platform: 'browser',
    target: 'es2020',
    minify: false, // keep `self.__SW_MANIFEST` literal so injection can find it
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'warning',
  })

  // Fail loud if the injection point didn't survive bundling — otherwise we'd
  // ship a SW that precaches nothing and silently breaks offline support.
  if (!readFileSync(BUNDLED, 'utf8').includes(INJECTION_POINT)) {
    die(`injection point "${INJECTION_POINT}" missing from bundled SW — aborting.`)
  }

  // ── 2. Inject the precache manifest from the Turbopack static output ───────
  // Glob INSIDE .next/static (avoids glob's default dotdir skipping, which would
  // silently yield an empty manifest), then prepend the served URL prefix.
  console.log('[build-sw] injecting precache manifest…')
  // Non-hashed public assets that must be available offline (NOT passed
  // through manifestTransforms — they're already correct absolute URLs).
  const additionalPrecacheEntries = [
    { url: '/offline', revision: BUILD_REVISION },
    { url: '/offline/guide', revision: BUILD_REVISION }, // empty shell for the saved Guard Guide (no guide text)
    { url: '/icons/icon-192.png', revision: BUILD_REVISION },
  ]
  const { count, size, warnings } = await injectManifest({
    swSrc: BUNDLED,
    swDest: SW_DEST,
    globDirectory: STATIC_DIR,
    globPatterns: [
      '**/*.{js,css,woff,woff2,ttf,otf,ico,png,jpg,jpeg,gif,svg,webp,avif}',
    ],
    globIgnores: ['**/*.map'],
    // .next/static/chunks/abc.js  ->  /_next/static/chunks/abc.js
    manifestTransforms: [
      (entries) => ({
        manifest: entries.map((e) => ({ ...e, url: `/_next/static/${e.url}` })),
        warnings: [],
      }),
    ],
    additionalPrecacheEntries,
    injectionPoint: INJECTION_POINT,
    maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
  })

  for (const w of warnings) console.warn('[build-sw] warning:', w)
  if (count <= additionalPrecacheEntries.length) {
    die(`only ${count} precache entries — expected the static build artefacts. ` +
      'Glob likely matched nothing; check .next/static output.')
  }
  console.log(`[build-sw] ✓ public/sw.js written — ${count} precache entries, ${(size / 1024).toFixed(1)} KB.`)
}

main().catch((err) => die(err?.stack || String(err)))
