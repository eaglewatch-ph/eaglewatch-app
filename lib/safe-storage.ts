// lib/safe-storage.ts
// The safe way to touch localStorage / sessionStorage anywhere in this app.
//
// ── WHY THIS EXISTS ────────────────────────────────────────────────────────
// Chrome denies storage per ORIGIN when the user (or an MDM policy, or a
// privacy/security app) sets "Cookies and site data → Blocked" for the site.
// In that state the *property read itself* throws:
//
//   SecurityError: Failed to read the 'localStorage' property from 'Window':
//   Access is denied for this document.
//
// Two things about that keep catching people out:
//
//   1. `typeof localStorage === 'undefined'` DOES NOT protect you. `typeof` on
//      a global performs a Get, and the Get is what throws. (`'localStorage'
//      in window` is a HasProperty so it is safe — but it returns true, so it
//      tells you nothing either.) The ONLY reliable probe is try/catch.
//   2. The throw is not confined to the feature that wanted storage. A guard
//      on Chrome for Android hit this on the PWA install banner, which renders
//      in the ROOT layout: there is no nested error boundary above the root
//      layout, so Next.js fell through to app/global-error.tsx and EVERY page
//      showed "Something went wrong". A dismissible banner took down the app.
//
// Same posture as lib/forms/draft-storage.ts and lib/chunk-error.ts: nothing
// here throws, and every failure degrades to "this device just doesn't
// remember the preference", which is always survivable. Storage in this app is
// a convenience — column prefs, drafts, a dismissal flag. Nothing load-bearing
// may depend on it, because for some guards in the field it is simply absent.
//
// Do NOT memoize the Storage object: the setting can change between calls (the
// guard fixes their Chrome settings mid-session) and a cached `null` would
// keep the app degraded until a reload. Each call is a cheap property read.
//
// scripts/check-storage-access.mjs (npm run lint:storage) enforces that every
// storage access in the tree is either routed through here or wrapped in a
// try/catch of its own.

type StorageKind = 'local' | 'session'

/** The Storage object, or null when the origin is denied storage / on the server. */
function area(kind: StorageKind): Storage | null {
  if (typeof window === 'undefined') return null
  try {
    // The one sanctioned read of these globals in the tree — everything else
    // goes through the helpers below (enforced by scripts/check-storage-access.mjs).
    const s = kind === 'local' ? window.localStorage : window.sessionStorage
    // Denied origins can also hand back null rather than throwing.
    return s ?? null
  } catch {
    return null
  }
}

/** Reads a key. Returns null when absent, unreadable, or storage is denied. */
export function readStorage(key: string, kind: StorageKind = 'local'): string | null {
  try {
    return area(kind)?.getItem(key) ?? null
  } catch {
    return null
  }
}

/** Writes a key. Returns false when the write was dropped (quota, denied, SSR). */
export function writeStorage(key: string, value: string, kind: StorageKind = 'local'): boolean {
  try {
    const s = area(kind)
    if (!s) return false
    s.setItem(key, value)
    return true
  } catch {
    return false
  }
}

/** Removes a key. A no-op when storage is denied. */
export function removeStorage(key: string, kind: StorageKind = 'local'): void {
  try {
    area(kind)?.removeItem(key)
  } catch {
    /* denied / private mode — nothing to remove from our point of view */
  }
}

/**
 * Reads a key and JSON-parses it, returning `fallback` on absent / denied /
 * corrupt. Corrupt JSON is the common case after a schema change, and it must
 * never be louder than a missing key.
 */
export function readStorageJson<T>(key: string, fallback: T, kind: StorageKind = 'local'): T {
  const raw = readStorage(key, kind)
  if (raw === null) return fallback
  try {
    const parsed: unknown = JSON.parse(raw)
    return (parsed ?? fallback) as T
  } catch {
    return fallback
  }
}

/** JSON-stringifies and writes. Returns false when the write was dropped. */
export function writeStorageJson(key: string, value: unknown, kind: StorageKind = 'local'): boolean {
  try {
    return writeStorage(key, JSON.stringify(value), kind)
  } catch {
    // Circular structure / BigInt — stringify itself threw.
    return false
  }
}

/**
 * True when this origin can actually persist. Use it to hide UI that promises
 * persistence, NOT to gate the read/write helpers above — they are already safe.
 */
export function isStorageAvailable(kind: StorageKind = 'local'): boolean {
  const s = area(kind)
  if (!s) return false
  const probe = '__ew_probe__'
  try {
    s.setItem(probe, '1')
    s.removeItem(probe)
    return true
  } catch {
    return false
  }
}
