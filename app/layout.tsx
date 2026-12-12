import type { Metadata, Viewport } from "next";
import { Suspense } from "react";
import { Geist, Geist_Mono } from "next/font/google";
import { SpeedInsights } from "@vercel/speed-insights/next";
import { Analytics } from "@vercel/analytics/next";
import ProgressBar from "@/components/ProgressBar";
import ChunkErrorReloader from "@/components/ChunkErrorReloader";
import StaleDeployNotice from "@/components/StaleDeployNotice";
import InstallPrompt from "@/components/pwa/InstallPrompt";
import { RootWidgetBoundary } from "@/components/RootWidgetBoundary";
import { StagingBanner } from "@/components/staging/StagingBanner";
import RegisterServiceWorker from "@/components/pwa/RegisterServiceWorker";
import SwHandshakeResponder from "@/components/pwa/SwHandshakeResponder";
import { RESPONDER_INLINE_SCRIPT } from "@/lib/offline/responder-script";
import { buildMarker } from "@/lib/build-marker";
import "./globals.css";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  // Per-page titles render as "<page> · Eaglewatch"; pages without their own
  // metadata fall back to the bare default.
  title: {
    default: "Eaglewatch",
    template: "%s · Eaglewatch",
  },
  description: "Operations Management",
  // Tells Google Translate / Chrome auto-translate to leave the UI alone.
  // Translation extensions wrap text nodes in <font> tags that React then
  // tries to remove on update — surfacing as "removeChild of null" crashes.
  // `ewi-build` = <commit sha>:<deployment host>, read by the production smoke to see which
  // deployment is live. Never set `other` on a page: it REPLACES this object, not merges.
  other: { google: 'notranslate', 'ewi-build': buildMarker() },
  // iOS Safari and in-app WKWebViews (Facebook) may rewrite phone numbers,
  // dates, addresses and emails in the server HTML into links BEFORE React
  // hydrates, so the client tree no longer matches → React #418. Defensive:
  // the measured cause of the iPhone #418s (Sentry EWIAPP-2B) was different —
  // WebKit formats a date+time Intl call as "Oct 4 at 8:20 PM" where Node says
  // "Oct 4, 8:20 PM" (NOT fixed here — the PR after clock follow-ups PR 7
  // splits those calls). Same family as the translate opt-out
  // above: something outside React edits the DOM first.
  formatDetection: { telephone: false, date: false, address: false, email: false },
  // PWA — apple-touch-icon is auto-emitted from app/apple-icon.png by Next;
  // we don't need to set icons.apple here to avoid duplicate tags.
  appleWebApp: {
    capable: true,
    statusBarStyle: "black-translucent",
    title: "Eaglewatch",
  },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  maximumScale: 5,
  // Enables env(safe-area-inset-*) to resolve to real values on iPhone.
  // Must be shipped together with safe-area padding on every persistent
  // bottom bar — otherwise those bars tuck under the home indicator.
  viewportFit: 'cover',
  // PWA theme colour — matches manifest.ts theme_color (#0f172a).
  themeColor: "#0f172a",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" translate="no">
      {/* The SW version handshake's page side, registered before hydration (a hello posted
          before the listener exists is lost). No CSP is sent, so no nonce. */}
      <head>
        <script dangerouslySetInnerHTML={{ __html: RESPONDER_INLINE_SCRIPT }} />
      </head>
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        {/* Staging only (renders nothing elsewhere): says plainly this is a test copy. */}
        <Suspense fallback={null}>
          <RootWidgetBoundary label="StagingBanner">
            <StagingBanner />
          </RootWidgetBoundary>
        </Suspense>
        {children}
        {/* next-nprogress-bar's <AppProgressBar> calls useSearchParams()
            in its body. An unsuspended useSearchParams() in the root layout
            forces every route into a client-side-rendering bailout and makes
            the App Router re-render through that bailout path on each
            navigation — the source of the intermittent "Rendered more hooks
            than during the previous render" crash on iOS Safari (Sentry
            EWIAPP-A, whose stack points at the AppRouter searchParams useMemo).
            Wrapping it in <Suspense> is Next's prescribed boundary and keeps
            the progress bar out of the prerender bailout. */}
        {/* Each widget below gets its OWN boundary rather than one shared
            wrapper. ChunkErrorReloader and StaleDeployNotice are recovery
            mechanisms; losing them because the install banner threw would be a
            second bug. See components/RootWidgetBoundary.tsx for why null is
            the right fallback and what the boundary does not catch. */}
        <Suspense fallback={null}>
          <RootWidgetBoundary label="ProgressBar">
            <ProgressBar />
          </RootWidgetBoundary>
        </Suspense>
        {/* Recovers from stale-deploy chunk-load failures by reloading once
            (Sentry EWIAPP-C). Guards keep the PWA open across deploys, so the
            in-memory router can request chunk hashes that 404 after a ship. */}
        <RootWidgetBoundary label="ChunkErrorReloader">
          <ChunkErrorReloader />
        </RootWidgetBoundary>
        {/* Same stale-deploy root cause, but for Server Actions (Sentry
            EWIAPP-D). Cannot auto-reload like the chunk path: this fires right
            after a submit, so reloading would discard the guard's typed text
            and photos. Prompts instead. */}
        <RootWidgetBoundary label="StaleDeployNotice">
          <StaleDeployNotice />
        </RootWidgetBoundary>
        {/* Registers public/sw.js in production (built by scripts/pwa/build-sw.mjs).
            Replaces the registration @serwist/next used to auto-inject. */}
        <RootWidgetBoundary label="RegisterServiceWorker">
          <RegisterServiceWorker />
        </RootWidgetBoundary>
        {/* Client fallback for the handshake responder in <head>. */}
        <RootWidgetBoundary label="SwHandshakeResponder">
          <SwHandshakeResponder />
        </RootWidgetBoundary>
        {/* Stays in the root layout deliberately. Moving it under /dashboard
            would cost the install offer on the sign-in and offline surfaces,
            and 'beforeinstallprompt' fires ONCE per page load — a listener that
            mounts later simply misses it. The boundary is the better fix
            because it generalises; relocating one widget does not. */}
        <RootWidgetBoundary label="InstallPrompt">
          <InstallPrompt />
        </RootWidgetBoundary>
        {/* Real-user Core Web Vitals + page-view analytics from Vercel
            (lazy-loaded after hydration; ~3KB on first load; reports
            LCP/FID/CLS + visitors to the project's Web Analytics tab).
            Gated on VERCEL_ENV so they render ONLY on Vercel deployments:
            their client scripts load from /_vercel/insights/script.js and
            /_vercel/speed-insights/script.js, which exist only behind
            Vercel's edge. A local production build (`next build && next
            start` — the pre-merge smoke path) has no such edge, so rendering
            them unconditionally 404s both scripts → 2 console errors on
            every page. No-op on real prod/preview, where VERCEL_ENV is set
            and the scripts are served (verified 200). */}
        {process.env.VERCEL_ENV ? (
          <>
            <SpeedInsights />
            <Analytics />
          </>
        ) : null}
      </body>
    </html>
  );
}
