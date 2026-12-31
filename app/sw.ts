/// <reference lib="webworker" />
// Eaglewatch service worker — compiled by @serwist/next (esbuild).
//
// SAFETY CONTRACT: This SW is network-first or network-only for ALL data.
// Guards must never see a stale DTR number, sound-off or headcount.
// The ONLY things cached here are static build artefacts (hashed JS/CSS/fonts)
// and static public assets (icons/images). App-Router HTML, RSC payloads,
// Supabase requests, and API routes are ALWAYS network-only.

// We deliberately do NOT import defaultCache from "@serwist/next/worker".
// Its defaults include StaleWhileRevalidate for RSC/Next data payloads —
// that is exactly the stale-data bug we must prevent. All strategies are
// defined explicitly below.
import {
  CacheFirst,
  ExpirationPlugin,
  NetworkFirst,
  NetworkOnly,
  Serwist,
  StaleWhileRevalidate,
} from "serwist";

// The closed, audited set of form paths that may be served from cache offline.
// RELATIVE import: scripts/pwa/build-sw.mjs bundles this file with esbuild,
// which has no "@/" tsconfig path alias. cold-open-forms.ts has zero imports.
import { COLD_OPEN_FORM_PATHS, SHELL_CACHE_NAME } from "../lib/offline/cold-open-forms";
// Also relative and import-free (besides ./protocol): the activate-time handshake with open pages.
import { handshake } from "../lib/offline/sw-handshake";
// Also relative and import-free: the matcher for the Guard Guide's saved-copy fallback.
import { guideFallbackMatcher } from "../lib/guard-guide/paths";
// Also relative and import-free: which failed navigations get the /offline page (not /apply).
import { offlineFallbackMatcher } from "../lib/offline/sw-offline-fallback";
// Also relative and import-free: what the image cache takes (never /media/).
import { dropCachedStoredMedia, isStaticImagePath, STATIC_IMAGE_CACHE } from "../lib/offline/sw-static-images";

// @serwist/next injects the precache manifest here at build time.
declare const self: ServiceWorkerGlobalScope & {
  __SW_MANIFEST: (string | { url: string; revision: string | null })[];
};

// ── Runtime caching strategy table ──────────────────────────────────────────
//
// Order matters: first-match-wins within the Serwist router.
//
// ❌ NEVER-CACHE (NetworkOnly) — data that must always be fresh:
//   1. Supabase (all reads/writes)
//   2. Auth routes
//   3. Server actions (POST) / mutations
//   4. Sentry tunnel (/monitoring)
//   5. API routes (/api/*)
//   6. RSC payloads (?_rsc= / RSC request header)
//   7. /_next/data/* (pages-router data, kept for safety)
//   8. Document navigations (served from network; if offline → /offline fallback)
//
// ✅ CACHE-FIRST (static, immutable, content-hashed):
//   9.  /_next/static/* — hashed build artefacts (JS/CSS chunks).
//       Bounded (ExpirationPlugin) + one network retry — see the rule for why.
//  10. Google Fonts (stylesheet + font files)
//
// 🔄 STALE-WHILE-REVALIDATE (static public assets — non-data):
//  11. /icons/* and common image extensions (png/jpg/svg/webp)
//      SWR is acceptable here because these are non-data visual assets.
//      Prefer CacheFirst if you want to be maximally conservative.
//
// ⬜ NOT HANDLED (no rule matches, so the browser does the request itself):
//      /media/* image and video sub-requests — stored photos and videos. Access is
//      checked on every request, and video range requests are not proxied through
//      the worker. An opened /media/ link is a document navigation and goes through
//      rule 8 (network only, /offline fallback).

// Retry a failed fetch exactly once, after a short pause, before the strategy
// gives up (Sentry EWIAPP-C). A guard's phone routinely loses a single request
// when the screen locks, the PWA is backgrounded, or the carrier hands off
// between cells. Without this a CacheFirst miss during that blip surfaces as a
// fatal "Failed to load chunk" — the chunk is a subresource, so the /offline
// navigation fallback (below) never applies to it.
//
// `handlerDidError` is the documented recovery hook: returning a Response makes
// it the strategy's result, returning undefined lets the original failure
// stand. Deliberately ONE retry — a second is unlikely to help a genuinely dead
// connection, and each attempt delays the error the UI needs to show.
const CHUNK_RETRY_DELAY_MS = 400

const retryOnceOnNetworkError = {
  handlerDidError: async ({ request }: { request: Request }): Promise<Response | undefined> => {
    await new Promise((resolve) => setTimeout(resolve, CHUNK_RETRY_DELAY_MS))
    try {
      return await fetch(request)
    } catch {
      return undefined
    }
  },
}

const runtimeCaching = [
  // ── 1. Supabase — all reads/writes, always network ────────────────────────
  {
    matcher: ({ url }: { url: URL }) => url.hostname.endsWith(".supabase.co"),
    handler: new NetworkOnly(),
  },

  // ── 2. Auth routes ────────────────────────────────────────────────────────
  {
    matcher: ({ url }: { url: URL }) => url.pathname.startsWith("/auth/"),
    handler: new NetworkOnly(),
  },

  // ── 3. Sentry tunnel ─────────────────────────────────────────────────────
  {
    matcher: ({ url }: { url: URL }) => url.pathname === "/monitoring",
    handler: new NetworkOnly(),
  },

  // ── 4. API routes ─────────────────────────────────────────────────────────
  {
    matcher: ({ url }: { url: URL }) => url.pathname.startsWith("/api/"),
    handler: new NetworkOnly(),
  },

  // ── 5. RSC payloads — carry live data; never stale ────────────────────────
  {
    matcher: ({ url, request }: { url: URL; request: Request }) =>
      url.searchParams.has("_rsc") ||
      request.headers.get("RSC") === "1" ||
      request.headers.get("Next-Router-State-Tree") !== null,
    handler: new NetworkOnly(),
  },

  // ── 6. Next data routes (pages router safety net) ─────────────────────────
  {
    matcher: ({ url }: { url: URL }) => url.pathname.startsWith("/_next/data/"),
    handler: new NetworkOnly(),
  },

  // ── 7. POST / mutation requests — server actions and forms ────────────────
  {
    matcher: ({ request }: { request: Request }) => request.method !== "GET",
    handler: new NetworkOnly(),
  },

  // ── 7b. Cold-open form shells — the ONLY navigation cache exception ────────
  // Allowlisted blank-entry forms (cold-open-forms.ts) are served NetworkFirst:
  // online ALWAYS fetches fresh (never stale); offline serves the last cached
  // shell so a guard can cold-open the form with no signal. These forms embed
  // NO live operational data (audited) — roster + identity hydrate from
  // IndexedDB on the client. Every other navigation stays NetworkOnly (rule 8).
  // The cache is a GENERATION (SHELL_CACHE_NAME, v2): shells are now stamped for the user they
  // were rendered for (ShellOwnerGate), so the pre-v2 cache is deleted on activate (below) and
  // pages still running pre-v2 code are reloaded by the version handshake.
  {
    matcher: ({ url, request }: { url: URL; request: Request }) =>
      (request.destination === "document" || request.mode === "navigate") &&
      COLD_OPEN_FORM_PATHS.includes(url.pathname),
    handler: new NetworkFirst({
      cacheName: SHELL_CACHE_NAME,
      networkTimeoutSeconds: 3,
      plugins: [
        // Cap the cold-open shell cache. 12 static form paths (one entry each) +
        // the PR3 parameterized supervisor forms, which cache ONE entry per
        // ?det= variant (NetworkFirst keys on the full URL). 64 leaves room for
        // a supervisor's full assignment set (≈2× their detachments) alongside
        // the static shells. Not a stale-serve risk: a path removed from
        // COLD_OPEN_FORM_PATHS no longer matches rule 7b, so its shell is never
        // served (falls through to rule 8, NetworkOnly); LRU-evicted shells
        // re-cache on the next online open.
        new ExpirationPlugin({ maxEntries: 64 }),
      ],
    }),
  },

  // ── 8. Document navigations — network-first; /offline fallback if down ────
  {
    matcher: ({ request }: { request: Request }) =>
      request.destination === "document" ||
      request.mode === "navigate",
    handler: new NetworkOnly(),
  },

  // ── 9. Hashed Next.js static build artefacts ─────────────────────────────
  // These are content-hashed (e.g. /_next/static/chunks/abc123.js).
  // Cache-first is correct — a given URL is always the same bytes.
  //
  // The cache MUST be bounded. `cleanupOutdatedCaches` only prunes precaches,
  // not runtime caches, so before this cap every chunk of every build a guard
  // ever visited accumulated here forever on an installed PWA. Once the origin
  // hits its storage quota the Cache API starts throwing, which turns into the
  // same fatal "Failed to load chunk" this rule is supposed to prevent.
  //
  // maxEntries is set well above one build's working set (a user touches a few
  // dozen chunks per session) so eviction never fights the CURRENT build —
  // capping too low would evict chunks still in use and make offline WORSE.
  {
    matcher: ({ url }: { url: URL }) => url.pathname.startsWith("/_next/static/"),
    handler: new CacheFirst({
      cacheName: "next-static-assets",
      plugins: [
        new ExpirationPlugin({
          maxEntries: 600,
          maxAgeSeconds: 60 * 60 * 24 * 30, // 30 days — assets are re-fetchable
          purgeOnQuotaError: true,          // let the browser reclaim under pressure
        }),
        retryOnceOnNetworkError,
      ],
    }),
  },

  // ── 10. Google Fonts ──────────────────────────────────────────────────────
  {
    matcher: ({ url }: { url: URL }) =>
      url.hostname === "fonts.googleapis.com" ||
      url.hostname === "fonts.gstatic.com",
    handler: new CacheFirst({
      cacheName: "google-fonts",
    }),
  },

  // ── 11. Icons and static public images ───────────────────────────────────
  // SWR is acceptable for these non-data visual assets.
  {
    matcher: ({ url }: { url: URL }) => isStaticImagePath(url.pathname),
    handler: new StaleWhileRevalidate({
      cacheName: STATIC_IMAGE_CACHE,
    }),
  },
];

const serwist = new Serwist({
  precacheEntries: self.__SW_MANIFEST,
  precacheOptions: {
    // Clean up outdated precaches from previous SW versions so deploys
    // auto-update the shell without stale assets accumulating.
    cleanupOutdatedCaches: true,
    // Ignore URL parameters when matching precache entries.
    ignoreURLParametersMatching: [/^utm_/, /^fbclid$/],
  },
  skipWaiting: true,     // new SW takes over immediately on deploy
  clientsClaim: true,    // claim all existing clients
  runtimeCaching,
  // Navigations that fail (network down) fall back to the precached offline
  // page. The /offline URL is added to the precache manifest via
  // withSerwistInit({ additionalPrecacheEntries }) in next.config.ts.
  // Entries are walked in order and the first whose matcher passes AND whose URL is precached wins, so the guide's own (empty,
  // content-free) shell comes BEFORE the generic /offline page. Guide section content is never cached: the reader fills the shell
  // from the phone's saved copy (IndexedDB).
  fallbacks: {
    entries: [
      {
        url: "/offline/guide",
        matcher: guideFallbackMatcher,
      },
      {
        url: "/offline",
        matcher: offlineFallbackMatcher,
      },
    ],
  },
});

serwist.addEventListeners();

// ── Activate: retire the pre-v2 shell cache, then handshake with open pages ──
// Our own listener, in addition to Serwist's. Order matters (spike S2): the worker claims its
// clients FIRST, because client.navigate() rejects for a window this worker does not control;
// then lists every window (also uncontrolled ones). The handshake reloads pages that do not
// answer; it never awaits navigate() (it settles only after activation ends: a deadlock) and
// nothing it does may fail the activation.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      try {
        await self.clients.claim();
        await caches.delete("offline-form-shells"); // one-time cleanup of the pre-v2 cache
        await dropCachedStoredMedia(caches); // never rejects
        const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        await handshake(windows, {
          createChannel: () => new MessageChannel(),
          wait: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
          // log-args-ok: HandshakeLog is a closed union of constant strings (sw-handshake.ts)
          log: (message) => console.warn(message),
        });
      } catch {
        console.warn("sw activate: handshake step failed");
      }
    })(),
  );
});
