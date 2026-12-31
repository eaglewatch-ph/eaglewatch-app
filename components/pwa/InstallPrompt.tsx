"use client";
// PWA install prompt.
//
// Android / Chromium: captures `beforeinstallprompt`, shows a banner with a
// one-tap "Install app" button.  Dismissal is persisted in localStorage.
//
// iOS / Safari: no beforeinstallprompt — shows a static hint
// ("tap Share → Add to Home Screen").  Also persisted.
//
// Hidden entirely when already installed (standalone display mode), and on /apply: a job applicant is not offered the app.

import { useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { TAP_ICON_MD, TAP_MD } from '@/lib/ui/tap-target'
import { readStorage, writeStorage } from '@/lib/safe-storage'

const DISMISSED_KEY = "pwa-install-dismissed";

type PromptState =
  | { kind: "hidden" }
  | { kind: "android"; deferredPrompt: BeforeInstallPromptEvent }
  | { kind: "ios" };

// BeforeInstallPromptEvent is not in the standard TS lib yet.
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

function isIos(): boolean {
  if (typeof navigator === "undefined") return false;
  return /iphone|ipad|ipod/i.test(navigator.userAgent);
}

function isInStandaloneMode(): boolean {
  if (typeof window === "undefined") return false;
  // try/catch, not a feature check, and for the same reason lib/safe-storage.ts
  // exists: this is the FIRST line of this component's effect, and this
  // component renders in the ROOT layout. matchMedia is not permission-gated
  // the way localStorage is, so this is a rarer trigger than #1168 — but it is
  // the identical shape (an unguarded browser API in a root-layout effect), and
  // a missing or non-callable matchMedia in a locked-down WebView throws a
  // TypeError straight through to app/global-error.tsx. Degrading to "assume
  // not installed" costs at worst one redundant install prompt.
  try {
    if (window.matchMedia("(display-mode: standalone)").matches) return true;
  } catch {
    /* no matchMedia — fall through to the iOS check below */
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (navigator as any).standalone === true;
}

function isSafariOnIos(): boolean {
  if (!isIos()) return false;
  // Chrome on iOS includes "CriOS"; Firefox includes "FxiOS".
  // Plain Safari does not include these.
  const ua = navigator.userAgent;
  return !/(CriOS|FxiOS|OPiOS|mercury)/i.test(ua);
}

export default function InstallPrompt() {
  const [state, setState] = useState<PromptState>({ kind: "hidden" });
  const [animatingOut, setAnimatingOut] = useState(false);
  // The 200ms fade-out timer in dismiss(). Held in a ref so unmount can clear
  // it: left running it calls setState on a gone component (a no-op in prod),
  // but in the test suite it can fire after the jsdom window is torn down and
  // React's update scheduling throws "window is not defined".
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const pathname = usePathname();
  const onPortal = pathname?.startsWith("/dashboard/supervisors-portal") ?? false;
  const onApply = pathname === "/apply" || (pathname?.startsWith("/apply/") ?? false);

  useEffect(() => {
    // Already installed → nothing to show.
    if (isInStandaloneMode()) return;

    // Already dismissed recently → nothing to show.
    // Legacy: an old stored value of "1" → Number("1") = 1 → Date.now() - 1
    // is enormous (>> 30 days), so the condition is false and the prompt
    // re-offers immediately on the first visit after upgrading. Desired.
    // readStorage, not localStorage: Chrome throws on the property read when
    // site data is blocked for the origin, and this component renders in the
    // ROOT layout — an unguarded throw here takes the whole app to
    // app/global-error.tsx on every route. A banner must never do that.
    const dismissed = readStorage(DISMISSED_KEY);
    if (dismissed && Date.now() - Number(dismissed) < 30 * 24 * 3600 * 1000) return;

    // iOS Safari path — static hint only.
    if (isSafariOnIos()) {
      setState({ kind: "ios" });
      return;
    }

    // Android / Chromium path — capture the deferred prompt.
    function handleBeforeInstallPrompt(e: Event) {
      e.preventDefault();
      setState({ kind: "android", deferredPrompt: e as BeforeInstallPromptEvent });
    }

    window.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
    };
  }, []);

  // The banner is `fixed` over the bottom of every page, so without a reserved
  // strip the bottom of the page can never be scrolled out from under it —
  // on McDonald's Manpower that was the SA headers, whose taps hit the banner.
  // While it shows, pad the body by the strip it covers (its top edge down to
  // the viewport bottom, so the portal's offset above the bottom nav is
  // included); give the space back when it goes. Layout reads only — nothing
  // here can throw into the root layout.
  const bannerRef = useRef<HTMLDivElement>(null);
  const shown = state.kind !== "hidden" && !onApply;
  useEffect(() => {
    if (!shown) return;
    const body = document.body;
    const previous = body.style.paddingBottom;
    const reserve = () => {
      const el = bannerRef.current;
      if (!el) return;
      const strip = Math.max(0, window.innerHeight - el.getBoundingClientRect().top);
      body.style.paddingBottom = `${Math.ceil(strip) + 8}px`;
    };
    reserve();
    window.addEventListener("resize", reserve);
    return () => {
      window.removeEventListener("resize", reserve);
      body.style.paddingBottom = previous;
    };
  }, [shown]);

  useEffect(() => {
    return () => {
      if (hideTimer.current !== null) clearTimeout(hideTimer.current);
    };
  }, []);

  function dismiss() {
    setAnimatingOut(true);
    // Best-effort: if storage is denied the banner still closes for this
    // page load, it just re-offers on the next one.
    writeStorage(DISMISSED_KEY, String(Date.now()));
    if (hideTimer.current !== null) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setState({ kind: "hidden" }), 200);
  }

  async function install() {
    if (state.kind !== "android") return;
    // prompt() rejects if the browser has already consumed the deferred event
    // (a second tap, or a stale event after an install elsewhere). An
    // unhandled rejection is not caught by RootWidgetBoundary — it lands in
    // Sentry as a spurious error — so swallow it the way InAppBrowserBanner's
    // copyLink() handles a missing clipboard, and just close the banner.
    try {
      await state.deferredPrompt.prompt();
      const choice = await state.deferredPrompt.userChoice;
      if (choice.outcome === "accepted") {
        setState({ kind: "hidden" });
        return;
      }
    } catch {
      /* the prompt is spent — treat it as a dismissal */
    }
    dismiss();
  }

  if (state.kind === "hidden" || onApply) return null;

  return (
    <div
      ref={bannerRef}
      className={`fixed ${
        onPortal
          ? "bottom-[max(5rem,calc(env(safe-area-inset-bottom)+4.5rem))] md:bottom-[max(1rem,env(safe-area-inset-bottom))]"
          : "bottom-[max(1rem,env(safe-area-inset-bottom))]"
      } left-4 right-4 z-50 max-w-md mx-auto transition-all duration-200
        ${animatingOut ? "opacity-0 translate-y-2" : "opacity-100 translate-y-0"}`}
      role="dialog"
      // Always-on chrome, not a modal: NewAddressBanner's auto-move does not wait for it to close.
      data-install-prompt=""
      aria-label="Install Eaglewatch app"
    >
      <div className="bg-slate-900 border border-slate-700 rounded-2xl p-4 shadow-2xl space-y-3">
        <div className="flex items-start gap-3">
          {/* Eaglewatch icon */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/icons/icon-192.png"
            alt=""
            width={40}
            height={40}
            className="rounded-xl flex-shrink-0"
          />
          <div className="flex-1 min-w-0">
            <p className="text-white font-semibold text-sm leading-snug">
              Install Eaglewatch App
            </p>
            {state.kind === "android" ? (
              <p className="text-slate-400 text-xs mt-0.5">
                Add to your home screen for faster access.
              </p>
            ) : (
              <p className="text-slate-400 text-xs mt-0.5">
                Tap{" "}
                <span className="text-slate-300 font-medium">Share</span>
                {" "}→{" "}
                <span className="text-slate-300 font-medium">
                  Add to Home Screen
                </span>
                {" "}to install.
              </p>
            )}
          </div>

          {/* Dismiss button */}
          <button
            type="button"
            onClick={dismiss}
            aria-label="Dismiss install prompt"
            className={`flex-shrink-0 inline-flex items-center justify-center p-1 text-slate-500 hover:text-slate-300 transition-colors ${TAP_ICON_MD}`}
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Android: install button */}
        {state.kind === "android" && (
          <button
            type="button"
            onClick={install}
            className={`w-full inline-flex items-center justify-center py-2.5 px-4 rounded-xl bg-white text-slate-900 font-semibold text-sm hover:bg-slate-100 active:scale-95 transition-all ${TAP_MD}`}
          >
            Install app
          </button>
        )}
      </div>
    </div>
  );
}
