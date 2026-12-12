'use client'

// Shared guard-facing language preference (English / Taglish). The toggle
// lives in LocationCapture's GPS error guide; any guard-facing helper text
// (camera fallback link, upload states, …) reads the same stored choice via
// useGuardLang and re-renders live when it changes. Client-safe: no server
// deps, safe to import from any 'use client' component.

import { useEffect, useState } from 'react'

export type GuardLang = 'en' | 'tl'

// Key predates this module (shipped with the GPS error guide) — keep it so
// already-stored preferences survive.
export const GUARD_LANG_KEY = 'ew-location-help-lang'
const CHANGE_EVENT = 'ew-guard-lang-change'

export function readGuardLang(): GuardLang {
  try { return localStorage.getItem(GUARD_LANG_KEY) === 'tl' ? 'tl' : 'en' } catch { return 'en' }
}

export function writeGuardLang(next: GuardLang) {
  try { localStorage.setItem(GUARD_LANG_KEY, next) } catch { /* private mode */ }
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT))
}

// Starts as 'en' and syncs in an effect so SSR and the first client render
// agree; the custom event keeps every mounted consumer in step when the
// guard toggles, and 'storage' covers a second open tab.
export function useGuardLang(): GuardLang {
  const [lang, setLang] = useState<GuardLang>('en')
  useEffect(() => {
    const sync = () => setLang(readGuardLang())
    sync()
    window.addEventListener(CHANGE_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(CHANGE_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [])
  return lang
}
