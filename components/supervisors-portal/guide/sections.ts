// components/supervisors-portal/guide/sections.ts
//
// The single source of truth for the portal guide's section set. Both
// language files must cover SECTION_IDS 1:1 in order (enforced by
// section-parity.test.tsx) — that is what keeps EN and Taglish aligned.

import type { ReactNode } from 'react'

export const SECTION_IDS = [
  'getting-around',
  'home',
  'daily-reports',
  'post-setup',
  'inspections',
  'roster',
  'movements-requests',
  'dmc',
  'manhour',
  'ddo',
  'licences',
  'notifications-training',
  'faq',
] as const

export type GuideSectionId = (typeof SECTION_IDS)[number]

export type GuideSection = {
  id: GuideSectionId
  /** TOC + H2 label (per language). */
  label: string
  /** Everything below the H2 (per language). Figures are shared across languages. */
  body: ReactNode
}
