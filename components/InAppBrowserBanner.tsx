'use client'

import { useEffect, useState } from 'react'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import WarningBanner from '@/components/WarningBanner'
import { detectInAppBrowser } from '@/lib/in-app-browser'

export default function InAppBrowserBanner() {
  const [state, setState] = useState<{ blocked: boolean; appName: string | null; url: string }>({
    blocked: false,
    appName: null,
    url: '',
  })
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()

  useEffect(() => {
    const det = detectInAppBrowser(navigator.userAgent || '')
    setState({ blocked: det.blocked, appName: det.appName, url: window.location.href })
  }, [])

  if (!state.blocked) return null

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(state.url)
      setCopied(true)
      flashTimer.after(() => setCopied(false), 2000)
    } catch {
      /* clipboard might not be available — user can long-press the URL below */
    }
  }

  return (
    <WarningBanner
      title="Open this page in your browser"
      description={
        <>
          Google sign-in is blocked inside {state.appName ?? 'this in-app browser'}.
          To continue, open Eaglewatch in <strong>Chrome</strong> (Android) or <strong>Safari</strong> (iPhone).
        </>
      }
    >
      <ol className="text-xs text-amber-900 list-decimal list-inside space-y-1 pl-1">
        <li>Tap the menu icon (⋮ or ⋯) at the top of the screen.</li>
        <li>
          Choose <em>&ldquo;Open in browser&rdquo;</em> / <em>&ldquo;Open in Chrome&rdquo;</em> /{' '}
          <em>&ldquo;Open in Safari&rdquo;</em>.
        </li>
        <li>Sign in with Google there.</li>
      </ol>

      <div className="flex flex-col gap-2">
        <button
          type="button"
          onClick={copyLink}
          className="w-full text-sm font-medium px-4 py-2 bg-amber-600 text-white rounded-lg hover:bg-amber-700"
        >
          {copied ? 'Copied!' : 'Copy link'}
        </button>
        <p className="text-[11px] text-amber-700 break-all font-mono">
          {state.url}
        </p>
      </div>
    </WarningBanner>
  )
}
