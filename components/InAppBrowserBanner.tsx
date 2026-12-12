'use client'

import { useEffect, useState } from 'react'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import WarningBanner from '@/components/WarningBanner'

// Google blocks OAuth in embedded WebViews ("disallowed_useragent" error). If
// the guard taps a login link from inside Messenger / Facebook / Instagram /
// LINE / TikTok / etc., they hit a generic "Access blocked" screen with no
// useful instructions. We detect those user-agents and tell them to open the
// link in a real browser before they ever tap "Sign in with Google".
const IN_APP_RE = new RegExp(
  [
    'FBAN', 'FBAV', 'FB_IAB', 'FB4A', 'FBIOS',
    'Messenger', 'MessengerLiteForiOS',
    'Instagram',
    'Line/', 'LineLite',
    'musical_ly', 'BytedanceWebview', 'TikTok',
    'WhatsApp',
    'Twitter for', 'TwitterAndroid',
    'LinkedInApp',
    'Pinterest',
    'MicroMessenger',
    'Snapchat',
    'Slack',
    'Discord',
    'KAKAOTALK',
    'GSA/',
    '; wv\\)',
  ].join('|'),
)

function detect(ua: string): { blocked: boolean; appName: string | null } {
  if (!ua) return { blocked: false, appName: null }
  const ordered: { pattern: RegExp; name: string }[] = [
    { pattern: /FBAN|FBAV|FB_IAB|FB4A|FBIOS/i,             name: 'Facebook' },
    { pattern: /Messenger|MessengerLite/i,                 name: 'Messenger' },
    { pattern: /Instagram/i,                               name: 'Instagram' },
    { pattern: /Line\/|LineLite/i,                         name: 'LINE' },
    { pattern: /musical_ly|BytedanceWebview|TikTok/i,      name: 'TikTok' },
    { pattern: /WhatsApp/i,                                name: 'WhatsApp' },
    { pattern: /MicroMessenger/i,                          name: 'WeChat' },
    { pattern: /Twitter|TwitterAndroid/i,                  name: 'X / Twitter' },
    { pattern: /LinkedInApp/i,                             name: 'LinkedIn' },
    { pattern: /Pinterest/i,                               name: 'Pinterest' },
    { pattern: /Snapchat/i,                                name: 'Snapchat' },
    { pattern: /KAKAOTALK/i,                               name: 'KakaoTalk' },
    { pattern: /Slack/i,                                   name: 'Slack' },
    { pattern: /Discord/i,                                 name: 'Discord' },
    { pattern: /GSA\//i,                                   name: 'Google App' },
    { pattern: /;\s*wv\)/i,                                name: 'an in-app browser' },
  ]
  for (const { pattern, name } of ordered) {
    if (pattern.test(ua)) return { blocked: true, appName: name }
  }
  return { blocked: IN_APP_RE.test(ua), appName: null }
}

export default function InAppBrowserBanner() {
  const [state, setState] = useState<{ blocked: boolean; appName: string | null; url: string }>({
    blocked: false,
    appName: null,
    url: '',
  })
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()

  useEffect(() => {
    const det = detect(navigator.userAgent || '')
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
