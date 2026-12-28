// lib/in-app-browser.ts
//
// In-app browser detection by user agent. Two consumers: components/InAppBrowserBanner.tsx (sign-in page) and
// components/NewAddressBanner.tsx (never auto-moves a guard into a browser that cannot sign in).
// Pure and client-safe: no browser globals read.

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

export function detectInAppBrowser(ua: string): { blocked: boolean; appName: string | null } {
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
