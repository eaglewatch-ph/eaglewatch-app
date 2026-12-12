'use client'

// lib/offline/use-online-status.ts
// The repo had no real online detector (only ad-hoc `navigator.onLine`
// point-reads and a Realtime-WS health flag). This is the single source.
// `navigator.onLine === false` is authoritative for "definitely offline";
// `true` is optimistic — a request may still fail mid-flight, which the submit
// helper handles by enqueueing on a network TypeError.

import { useEffect, useState } from 'react'

/** Imperative read for non-hook paths (the submit handler). SSR-safe. */
export function isOnline(): boolean {
  if (typeof navigator === 'undefined') return true
  return navigator.onLine !== false
}

/** SSR-safe hook: true on the server; client seeds from navigator.onLine. */
export function useOnlineStatus(): boolean {
  const [online, setOnline] = useState(true)
  useEffect(() => {
    setOnline(isOnline())
    const on = () => setOnline(true)
    const off = () => setOnline(false)
    window.addEventListener('online', on)
    window.addEventListener('offline', off)
    return () => {
      window.removeEventListener('online', on)
      window.removeEventListener('offline', off)
    }
  }, [])
  return online
}
