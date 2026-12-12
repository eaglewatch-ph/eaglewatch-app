// lib/showcase/theme.ts
//
// Showcase theme tokens (Map Program spec §3.3). EVERY showcase visual — the
// basemap style URL, pin/glow palette, chrome colors, type accents — reads
// from a ShowcaseTheme object. PR4 (D2) ships all three skins + a runtime
// switcher that swaps the token object (react-map-gl applies setStyle when
// the mapStyle prop changes). Keep this module pure (types + constants only)
// — it is imported by client components and tests.

import type { CoverageHealth } from '@/lib/detachments/coverage'

export type ShowcaseThemeKey = 'dark' | 'light' | 'gold'

export type ShowcaseTheme = {
  key: ShowcaseThemeKey
  label: string
  /** One-word label for the switcher pill segments. */
  shortLabel: string
  /** MapLibre style.json URL. Free-tier-safe basemap (spec risk §12 #4) —
   *  CARTO basemaps require the attribution control to stay visible, and an
   *  API key — ShowcaseMapCanvas adds it to every request (lib/basemap). */
  styleUrl: string
  /** Pin core / glow colors per coverage health (same 4-state model as the ops map). */
  pin: Record<CoverageHealth, string>
  glow: Record<CoverageHealth, string>
  /** Pin-core circle stroke — must contrast the basemap, not the pin. */
  pinStroke: string
  /** Opacity applied to non-spotlighted pins while a client is spotlighted. */
  dimOpacity: number
  chrome: {
    bg: string           // page background behind/around the canvas
    panel: string        // glass surfaces (chips, cards, rail)
    panelBorder: string
    text: string
    textMuted: string
    accent: string       // stat numbers, active rail ring
  }
}

export const COMMAND_CENTER_DARK: ShowcaseTheme = {
  key: 'dark',
  label: 'Command Center Dark',
  shortLabel: 'Dark',
  styleUrl: 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json',
  pin:  { green: '#34d399', amber: '#fbbf24', red: '#f87171', grey: '#64748b', pooled: '#64748b' },
  glow: { green: '#10b981', amber: '#f59e0b', red: '#ef4444', grey: '#475569', pooled: '#475569' },
  pinStroke: '#0b1220',
  dimOpacity: 0.15,
  chrome: {
    bg: '#0a0f1c',
    panel: 'rgba(13, 20, 36, 0.78)',
    panelBorder: 'rgba(148, 163, 184, 0.18)',
    text: '#e2e8f0',
    textMuted: '#94a3b8',
    accent: '#38bdf8',
  },
}

export const CORPORATE_LIGHT: ShowcaseTheme = {
  key: 'light',
  label: 'Corporate Light',
  shortLabel: 'Light',
  styleUrl: 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json',
  // Deeper cores than the dark skin — they must read against a pale basemap.
  pin:  { green: '#059669', amber: '#d97706', red: '#dc2626', grey: '#94a3b8', pooled: '#94a3b8' },
  glow: { green: '#34d399', amber: '#fbbf24', red: '#f87171', grey: '#cbd5e1', pooled: '#cbd5e1' },
  pinStroke: '#ffffff',
  dimOpacity: 0.18,
  chrome: {
    bg: '#eef2f7',
    panel: 'rgba(255, 255, 255, 0.86)',
    panelBorder: 'rgba(15, 23, 42, 0.12)',
    text: '#0f172a',
    textMuted: '#64748b',
    accent: '#0369a1',
  },
}

export const MIDNIGHT_GOLD: ShowcaseTheme = {
  key: 'gold',
  label: 'Midnight & Gold',
  shortLabel: 'Gold',
  // No-labels variant: pure cinematic skin for boardroom demos.
  styleUrl: 'https://basemaps.cartocdn.com/gl/dark-matter-nolabels-gl-style/style.json',
  // Warmer hues but the 4-state health semantics stay distinguishable.
  pin:  { green: '#a3e635', amber: '#fbbf24', red: '#fb7185', grey: '#78716c', pooled: '#78716c' },
  glow: { green: '#84cc16', amber: '#f59e0b', red: '#f43f5e', grey: '#57534e', pooled: '#57534e' },
  pinStroke: '#181203',
  dimOpacity: 0.15,
  chrome: {
    bg: '#0b0905',
    panel: 'rgba(26, 20, 8, 0.80)',
    panelBorder: 'rgba(212, 175, 55, 0.28)',
    text: '#f3e8c8',
    textMuted: '#b5a276',
    accent: '#d4af37',
  },
}

export const SHOWCASE_THEMES: Record<ShowcaseThemeKey, ShowcaseTheme> = {
  dark: COMMAND_CENTER_DARK,
  light: CORPORATE_LIGHT,
  gold: MIDNIGHT_GOLD,
}

/** Pill / 1-2-3 keyboard order. */
export const THEME_ORDER: readonly ShowcaseThemeKey[] = ['dark', 'light', 'gold']

export function isShowcaseThemeKey(v: unknown): v is ShowcaseThemeKey {
  // Derived from THEME_ORDER so the list can't drift from the union.
  return (THEME_ORDER as readonly string[]).includes(v as string)
}
