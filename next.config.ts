import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs";
import withBundleAnalyzerFactory from "@next/bundle-analyzer";
import path from "node:path";
import { getSentryBuildOptions } from "./lib/monitoring/sentry-build-options";
import { CONTACTS, PERSON_CONTACT_IDS } from "./lib/guard-guide/contacts";
import { checkDirectoryNames } from "./lib/guard-guide/directory-names";
import { checkDirectoryPhones } from "./lib/guard-guide/directory-phones";

// NOTE: The service worker (public/sw.js) is NOT emitted by a Next plugin here.
// @serwist/next only emits it during a *webpack* build, which OOMs on Vercel.
// The production build runs `next build --turbopack` (low memory) and emits the
// SW via a standalone post-build step — see scripts/pwa/build-sw.mjs (wired into
// the `build` script) and components/pwa/RegisterServiceWorker.tsx for
// registration. app/sw.ts remains the SW source of truth.

// The Guard Guide directory mobiles live in the NEXT_PUBLIC_GUARD_GUIDE_CONTACT_PHONES env var, not in the code (contacts.ts
// holds placeholders). A production build without a complete map would ship placeholder numbers to guards, so it fails.
// Preview/local/CI builds may run without it (placeholders); Preview warns. Problems name kinds and ids, never numbers.
const directoryIds = CONTACTS.filter((c) => !c.phones.every((p) => 'shortCode' in p && p.shortCode)).map((c) => c.id);
const directoryPhoneProblems = checkDirectoryPhones(process.env.NEXT_PUBLIC_GUARD_GUIDE_CONTACT_PHONES, directoryIds);
if (directoryPhoneProblems.length > 0) {
  if (process.env.VERCEL_ENV === 'production') {
    throw new Error(`Guard Guide directory phones: ${directoryPhoneProblems.join('; ')}`);
  }
  if (process.env.VERCEL_ENV === 'preview') {
    console.warn(`Guard Guide directory phones: ${directoryPhoneProblems.join('; ')}`);
  }
}

// Same for the people's names (NEXT_PUBLIC_GUARD_GUIDE_NAMES, contact id -> name): without them a production build would show
// the placeholder names. Problems name kinds and ids, never names.
const directoryNameProblems = checkDirectoryNames(process.env.NEXT_PUBLIC_GUARD_GUIDE_NAMES, PERSON_CONTACT_IDS);
if (directoryNameProblems.length > 0) {
  if (process.env.VERCEL_ENV === 'production') {
    throw new Error(`Guard Guide directory names: ${directoryNameProblems.join('; ')}`);
  }
  if (process.env.VERCEL_ENV === 'preview') {
    console.warn(`Guard Guide directory names: ${directoryNameProblems.join('; ')}`);
  }
}

// The proposal reply-to inbox and business mobile come from env only (lib/website-leads/proposal-contact.ts has no fallback and
// throws at request time). Fail a production build that lacks them; Preview warns. Problems name the variables, never values.
const proposalEnvProblems = ['PROPOSAL_REPLY_TO', 'PROPOSAL_CONTACT_MOBILE'].filter((k) => !(process.env[k] ?? '').split(',').map((s) => s.trim()).filter(Boolean).length);
if (proposalEnvProblems.length > 0) {
  if (process.env.VERCEL_ENV === 'production') {
    throw new Error(`Proposal contact: ${proposalEnvProblems.join(', ')} not set or empty`);
  }
  if (process.env.VERCEL_ENV === 'preview') {
    console.warn(`Proposal contact: ${proposalEnvProblems.join(', ')} not set or empty`);
  }
}

const withBundleAnalyzer = withBundleAnalyzerFactory({
  // Only activate when ANALYZE=true (webpack-only; does not run under Turbopack)
  enabled: process.env.ANALYZE === "true",
  openAnalyzer: false,
});

const nextConfig: NextConfig = {
  // exceljs's pinned unzipper 0.12 lazily requires an uninstalled
  // @aws-sdk/client-s3, which Turbopack cannot resolve when bundling; loaded
  // from node_modules at runtime that require never runs. Server-only: the one
  // client importer (lib/export-xlsx.ts via NonComplianceDashboard) gets
  // exceljs's prebuilt browser bundle and is unaffected.
  serverExternalPackages: ['exceljs'],
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '*.supabase.co',
        pathname: '/storage/v1/object/public/**',
      },
    ],
  },
  // Mobile camera photos routinely exceed Vercel's 1 MB default for Server
  // Action bodies, which surfaces as an unhandled "Application error" on the
  // client (no useful message) when a sound-off / inspection / UIR submission
  // includes a typical phone photo. 10 MB is comfortable headroom.
  experimental: {
    serverActions: { bodySizeLimit: '10mb' },
    // E2E_NO_MINIFY=1 (e2e only, #1452): keep the client bundle's component and function names so the e2e
    // context-change probe (e2e/fixtures/test.ts, E2E_CTX_PROBE) can name the provider that fires. Unset in every
    // real build, which then gets exactly the config above.
    ...(process.env.E2E_NO_MINIFY === '1' ? { turbopackMinify: { client: false } } : {}),
  },
  // `next build` runs an in-process type-check pass, which is expensive for an
  // app this size (the old webpack build OOM-SIGKILLed on Vercel's 8 GB build
  // machine). Skip it; type safety is enforced separately via `tsc --noEmit`
  // (locally on every commit + the Playwright/CI gate), per the project
  // convention "don't trust the build output for type correctness, run tsc
  // separately." Next 16 no longer lints during `next build` at all (the
  // `eslint` config key was removed); lint runs via the npm scripts.
  typescript: { ignoreBuildErrors: true },
  async redirects() {
    return [
      { source: '/dashboard/notifications/preferences', destination: '/dashboard/settings', permanent: true },
      // Legacy hyphenated guard sound-off route retired (2026-06-25) — it was a
      // second guard_soundoffs writer with no terminated-detachment guardrail.
      // Distinct path from the active slashed route, so no redirect loop.
      { source: '/dashboard/reports/guard-soundoff',      destination: '/dashboard/reports/guard/soundoff',     permanent: true },
      { source: '/dashboard/reports/guard-soundoff/new',  destination: '/dashboard/reports/guard/soundoff/new', permanent: true },
      { source: '/dashboard/admin/guard-movement-reports',      destination: '/dashboard/admin/deployment/guard-movement',     permanent: true },
      { source: '/dashboard/admin/guard-movement-reports/:id',  destination: '/dashboard/admin/deployment/guard-movement/:id', permanent: true },
      { source: '/dashboard/reports/admin/duty-gaps',           destination: '/dashboard/admin/manhour/manpower-deviation', permanent: true },
      { source: '/dashboard/admin/deployment/biometrics',                destination: '/dashboard/admin/manhour/biometrics',                permanent: true },
      { source: '/dashboard/admin/deployment/biometrics/:rest*',         destination: '/dashboard/admin/manhour/biometrics/:rest*',         permanent: true },
      { source: '/dashboard/admin/deployment/manpower-deviation',        destination: '/dashboard/admin/manhour/manpower-deviation',        permanent: true },
      { source: '/dashboard/admin/deployment/manpower-deviation/:rest*', destination: '/dashboard/admin/manhour/manpower-deviation/:rest*', permanent: true },
      { source: '/dashboard/admin/deployment/dmc',                       destination: '/dashboard/admin/manhour/dmc',                       permanent: true },
      { source: '/dashboard/admin/deployment/dmc/:rest*',                destination: '/dashboard/admin/manhour/dmc/:rest*',                permanent: true },
      { source: '/dashboard/admin/deployment/dar',                       destination: '/dashboard/admin/manhour/dar',                       permanent: true },
      { source: '/dashboard/admin/deployment/dar/:rest*',                destination: '/dashboard/admin/manhour/dar/:rest*',                permanent: true },
      // Discipline Cases relocated out of /deployment/ (2026-06-10) so it can
      // be RBAC-gated independently of Deployment. Query string is preserved
      // automatically; hash anchors (#iasId) are client-only and not forwarded
      // by a server redirect — internal links point straight at the new path.
      { source: '/dashboard/admin/deployment/discipline-cases',          destination: '/dashboard/admin/discipline-cases',          permanent: true },
      { source: '/dashboard/admin/deployment/discipline-cases/:rest*',   destination: '/dashboard/admin/discipline-cases/:rest*',   permanent: true },
      // Admin page renamed McDo Sending -> McDo UIR Stats (2026-11-20); old bookmarks and links keep working (query string preserved).
      { source: '/dashboard/admin/mcdo-sending',         destination: '/dashboard/admin/mcdo-uir-stats',         permanent: true },
      { source: '/dashboard/admin/mcdo-sending/:path*',  destination: '/dashboard/admin/mcdo-uir-stats/:path*',  permanent: true },
      // Discipline Dashboard relocated from /reports/disciplineofficer to the
      // admin discipline section (2026-06-23) — stale bookmarks still resolve.
      { source: '/dashboard/reports/disciplineofficer', destination: '/dashboard/admin/discipline-cases/overview', permanent: true },
      // Old orphaned detachments route (deleted 2026-04-26 — was never linked
      // from the nav, kept here for any stray bookmarks).
      { source: '/dashboard/admin/master-lists/detachments',     destination: '/dashboard/admin/clients/detachments',     permanent: true },
      { source: '/dashboard/admin/master-lists/detachments/:rest*', destination: '/dashboard/admin/clients/detachments/:rest*', permanent: true },
      // Old orphaned employees route (deleted 2026-04-28 — superseded by
      // /admin/human-resources/employees, kept for any stray bookmarks).
      { source: '/dashboard/admin/employees',          destination: '/dashboard/admin/human-resources/employees',          permanent: true },
      { source: '/dashboard/admin/employees/:rest*',   destination: '/dashboard/admin/human-resources/employees/:rest*',   permanent: true },
      // Legacy critical-incident route (deleted 2026-06-19 — old admin-review version,
      // superseded by /securityassistant/critical-incident). Same table + same incident
      // IDs, so old notification-email links and stray bookmarks resolve to the same
      // report on the current page. :rest* covers both /new and /:id.
      { source: '/dashboard/reports/sa-critical-incident',          destination: '/dashboard/reports/securityassistant/critical-incident',          permanent: true },
      { source: '/dashboard/reports/sa-critical-incident/:rest*',   destination: '/dashboard/reports/securityassistant/critical-incident/:rest*',   permanent: true },
      // Sound-off & Inspection (2026-10-05): the McDonald's / Planet Sports
      // inspection LISTS became tabs of the SA sound-off page. Exact paths only —
      // the detail (/[id]) and new (/new) pages under these addresses did not
      // move. Temporary (307): browsers cache a 308 forever, and in-app links no
      // longer use these sources; they serve bookmarks and sent emails. The
      // incoming query string (sa_id/from/to/store_id/flash) carries over.
      { source: '/dashboard/reports/securityassistant/mcdonalds/inspection',          destination: '/dashboard/reports/securityassistant/soundoff/inspection/mcdonalds',                permanent: false },
      { source: '/dashboard/reports/securityassistant/planet-sports/inspection',      destination: '/dashboard/reports/securityassistant/soundoff/inspection/planet-sports',            permanent: false },
      { source: '/dashboard/reports/securityassistant/planet-sports/inspection/det',  destination: '/dashboard/reports/securityassistant/soundoff/inspection/planet-sports/detachments', permanent: false },
      // The bare /soundoff/inspection folder has no page of its own, so without
      // this it would fall into soundoff/[id] (an "id" of "inspection"). Exact path.
      { source: '/dashboard/reports/securityassistant/soundoff/inspection',           destination: '/dashboard/reports/securityassistant/soundoff',                                     permanent: false },
      // Legacy SA sound-off pages (retired 2026-10-06): a viewer-only list and a
      // stripped-down form that skipped the duplicate / open-duty checks. Both
      // now land on the live Sound-off tab / form. Exact paths, temporary (307);
      // the incoming query string carries over. Serves old bookmarks only.
      { source: '/dashboard/reports/sa-soundoff',      destination: '/dashboard/reports/securityassistant/soundoff',     permanent: false },
      { source: '/dashboard/reports/sa-soundoff/new',  destination: '/dashboard/reports/securityassistant/soundoff/new', permanent: false },
      // Management-tab reorg (2026-07-10): Allowance Review folded into the HR
      // Supervisors page as the ?view=allowance tab; Accessibility relocated
      // under Deployment (carries the deployment section gate). Incoming query
      // params on allowance-review (e.g. ?client=…) are merged onto the target.
      { source: '/dashboard/admin/reports/allowance-review',        destination: '/dashboard/admin/human-resources/supervisors?view=allowance', permanent: true },
      { source: '/dashboard/admin/reports/allowance-review/:rest*', destination: '/dashboard/admin/human-resources/supervisors?view=allowance', permanent: true },
      { source: '/dashboard/reports/admin/accessibility',        destination: '/dashboard/admin/deployment/accessibility',        permanent: true },
      { source: '/dashboard/reports/admin/accessibility/:rest*', destination: '/dashboard/admin/deployment/accessibility/:rest*', permanent: true },
      { source: '/dashboard/admin/reports/uir-share-links',              destination: '/dashboard/admin/reports/share-links?tab=uir',        permanent: true },
      { source: '/dashboard/admin/reports/uir-share-links/:rest*',       destination: '/dashboard/admin/reports/share-links?tab=uir',        permanent: true },
      { source: '/dashboard/admin/reports/ci-share-links',              destination: '/dashboard/admin/reports/share-links?tab=ci',         permanent: true },
      { source: '/dashboard/admin/reports/ci-share-links/:rest*',       destination: '/dashboard/admin/reports/share-links?tab=ci',         permanent: true },
      { source: '/dashboard/admin/reports/inspection-share-links',       destination: '/dashboard/admin/reports/share-links?tab=inspection', permanent: true },
      { source: '/dashboard/admin/reports/inspection-share-links/:rest*', destination: '/dashboard/admin/reports/share-links?tab=inspection', permanent: true },
      // My Documents (self-scoped 201 view) relocated out of the Guard portal
      // (2026-08-24) — it was never guard-specific (any role with a linked
      // employee row uses it), so nesting it under /reports/guard was
      // misleading and it duplicated across the Guard/Supervisor/Security
      // Assistant nav groups. Now a single top-level Dashboard nav item.
      // Existing notification-email links + bookmarks still resolve.
      { source: '/dashboard/reports/guard/documents', destination: '/dashboard/documents', permanent: true },
      // Supervisor Accessibility retired (2026-11): the form + review pages saw one
      // submission ever. The table stays; only the pages are gone. Every old URL
      // (list, /new, /det, /det/new, /[id], /det/[id]) lands on the portal.
      // Temporary (307) so a bookmark is not cached forever; serves old
      // bookmarks only. The Deployment Accessibility feature is a different thing.
      { source: '/dashboard/reports/supervisor/accessibility',        destination: '/dashboard/supervisors-portal', permanent: false },
      { source: '/dashboard/reports/supervisor/accessibility/:path*', destination: '/dashboard/supervisors-portal', permanent: false },
      // IDOF hub (2026-09): safety net for sent emails/bookmarks only. Rollback policy = revert forward (browsers cache 308s) — spec §4.6.
      { source: '/dashboard/admin/daily-reports',                           destination: '/dashboard/admin/clients/idof/augmentation',                     permanent: true },
      { source: '/dashboard/admin/daily-reports/:type/:id',                 destination: '/dashboard/admin/clients/idof/augmentation/:id',                 permanent: true },
      { source: '/dashboard/admin/daily-reports/:type/:id/export-pdf',      destination: '/dashboard/admin/clients/idof/augmentation/:id/export-pdf',      permanent: true },
      { source: '/dashboard/admin/clients/post-proposals',                  destination: '/dashboard/admin/clients/idof/post-proposals',                   permanent: true },
    ]
  },
};

export default withBundleAnalyzer(
  withSentryConfig(
    nextConfig,
    getSentryBuildOptions(path.resolve(process.cwd(), nextConfig.distDir ?? '.next')),
  ),
);
