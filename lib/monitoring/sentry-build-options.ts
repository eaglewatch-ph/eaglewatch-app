// lib/monitoring/sentry-build-options.ts
//
// The `withSentryConfig` build options, kept out of next.config.ts so a unit
// test can feed them to @sentry/nextjs's own `getBuildPluginOptions` and prove
// which files get uploaded and deleted. next.config.ts imports this by relative
// path (Next's config loader does not resolve the `@/` alias).
import type { SentryBuildOptions } from '@sentry/nextjs'

/** Windows-safe: Sentry joins its globs with posix separators. */
function toPosix(p: string): string {
  return p.replace(/\\/g, '/')
}

/**
 * @param distDirAbs absolute path of Next's output directory (`.next`).
 *
 * Why `sourcemaps.assets` is set explicitly: Next 16 + Turbopack writes browser
 * chunks to `<dist>/static/immutable/chunks/**`, but @sentry/nextjs's Turbopack
 * default only uploads `<dist>/server` and `<dist>/static/chunks`, so browser
 * maps were never uploaded (issue #2205) and browser stack traces stayed
 * minified. `<dist>/static` covers both layouts.
 *
 * The entries are absolute DIRECTORY paths, like the plugin's own defaults: the
 * after-production-compile hook hands `assets` straight to sentry-cli (no glob
 * expansion), which walks each directory. The plugin's default `ignore` list
 * (framework/polyfills/webpack chunks, manifests) still applies because we leave
 * `sourcemaps.ignore` unset.
 *
 * `deleteSourcemapsAfterUpload` removes `<dist>/static/**\/*.{js,mjs,cjs,css}.map`
 * (which includes `static/immutable/**`) and strips the sourceMappingURL
 * comments, so no map is ever served to browsers.
 */
export function getSentryBuildOptions(distDirAbs: string): SentryBuildOptions {
  const dist = toPosix(distDirAbs).replace(/\/+$/, '')
  return {
    // Org + project come from env so we don't pin them in source.
    // SENTRY_AUTH_TOKEN must be present in Vercel for source-map upload to
    // work in production builds. Source-map upload is a no-op locally.
    org: process.env.SENTRY_ORG,
    project: process.env.SENTRY_PROJECT,
    silent: !process.env.CI,

    // Tunnel client errors through this app to defeat ad blockers that
    // sometimes drop direct *.sentry.io requests.
    tunnelRoute: '/monitoring',

    // Upload the wider set of client files (e.g. main-* chunks are not ignored)
    // for better stack-trace resolution, at the cost of a longer build step.
    // It does NOT make an upload failure non-fatal.
    widenClientFileUpload: true,

    sourcemaps: {
      assets: [`${dist}/server`, `${dist}/static`],
      deleteSourcemapsAfterUpload: true,
    },
  }
}
