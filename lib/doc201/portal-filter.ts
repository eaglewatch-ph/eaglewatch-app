// lib/doc201/portal-filter.ts
//
// Pure search helpers for the portal "201 Files" tab search bar. No React, no
// Supabase — vitest-covered. All four sub-views (Expired / Expiring / Newly
// Renewed / Pending verification) filter through the same tokenizer so a
// supervisor's query behaves identically whichever pill is active.

import type { Doc201Guard } from './portal-rows'

/**
 * Split a raw query into lowercased tokens. Every token must match somewhere
 * in the row (AND semantics), which is what makes "aba jom" find
 * "Vomiti, Yacegu L." — a single substring match never would, because the
 * stored name puts the surname first.
 */
export function queryTokens(raw: string): string[] {
  return raw.toLowerCase().split(/\s+/).filter(Boolean)
}

/**
 * The searchable text for a guard: name, guard code, detachment, position.
 * Callers append view-specific fields (document label, rejection reason) via
 * `extra` so one tokenizer serves every tab.
 */
export function guardHaystack(guard: Doc201Guard, extra: (string | null | undefined)[] = []): string {
  return [
    guard.fullName,
    guard.guardCode,
    guard.detachmentName,
    guard.position,
    ...extra,
  ]
    .filter((v): v is string => !!v)
    .join(' ')
    .toLowerCase()
}

/** True when EVERY token appears in the haystack. Empty query matches all. */
export function matchesTokens(haystack: string, tokens: string[]): boolean {
  if (tokens.length === 0) return true
  return tokens.every((t) => haystack.includes(t))
}
