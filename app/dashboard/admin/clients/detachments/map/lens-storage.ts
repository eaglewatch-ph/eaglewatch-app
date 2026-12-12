// Per-user active-lens persistence (coverage ↔ workforce). Mirrors density.ts /
// viewport.ts: read in a useState initializer — the map tree mounts client-only
// (MapView.dynamic is ssr:false), so there's no SSR markup to mismatch. The
// stored value is validated AND must be clamped to an RBAC-accessible lens by the
// caller before use (defense-in-depth alongside the server gate). NO Leaflet imports.
import type { LensKey } from './lens-registry'

export const LENS_STORAGE_KEY = 'detachment-map:lens'

const KNOWN_LENS_KEYS: readonly LensKey[] = ['coverage', 'workforce', 'trouble', 'experience', 'travel']

export function parseLens(raw: string | null): LensKey | null {
  return raw && (KNOWN_LENS_KEYS as readonly string[]).includes(raw) ? (raw as LensKey) : null
}

export function readStoredLens(): LensKey | null {
  try { return parseLens(localStorage.getItem(LENS_STORAGE_KEY)) }
  catch { return null }
}

export function writeStoredLens(k: LensKey): void {
  try { localStorage.setItem(LENS_STORAGE_KEY, k) }
  catch { /* quota / private mode */ }
}
