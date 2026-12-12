// lib/pagasa/signals.ts
// Shared pure helper over PagasaStatus.signals — used by BOTH the storm-signal
// dashboard anomaly and the showcase typhoon layer so "which province is under
// what signal" has one source of truth. Imports provinces.ts → SERVER-side use only.
import type { PagasaSignal } from './types'
import type { SignalLevel } from './colors'
import { normalizeProvince, canonicalProvinceName, PH_PROVINCE_NAMES } from './provinces'

// Canonical province "keys" — the same normalized form the consumers
// (affectedProvinceFeatures / showcaseSitesUnderSignal / selectStormAffected)
// look up by — deduped (the 4 NCR districts collapse to one "metro manila" key),
// each paired with its word tokens for substring matching.
type ProvinceKey = { key: string; tokens: string[] }

function buildProvinceKeys(names: string[]): ProvinceKey[] {
  const seen = new Set<string>()
  const out: ProvinceKey[] = []
  for (const raw of names) {
    const key = normalizeProvince(canonicalProvinceName(raw))
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push({ key, tokens: key.split(' ').filter(Boolean) })
  }
  return out
}

const PROVINCE_KEYS = buildProvinceKeys(PH_PROVINCE_NAMES)

/** Is `needle` a contiguous run of tokens inside `hay`? */
function containsTokens(hay: string[], needle: string[]): boolean {
  if (needle.length === 0 || needle.length > hay.length) return false
  for (let i = 0; i + needle.length <= hay.length; i++) {
    let ok = true
    for (let j = 0; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) { ok = false; break }
    }
    if (ok) return true
  }
  return false
}

/** Resolve ONE PAGASA wind-signal area string to the province key(s) it names.
 *  PAGASA frequently describes sub-provincial areas in free text
 *  ("the northeastern portion of Cagayan (Gonzaga, Santa Ana) including …"), so a
 *  province matches whenever its whole name appears as consecutive words in the
 *  area — lighting the WHOLE province (this is a province-granularity safety
 *  overlay; showing the full province when a portion is under signal is the safe
 *  approximation). Two guards keep it honest:
 *   • parenthetical municipality/island lists are stripped first, so e.g.
 *     "(… Camiguin Is.)" inside a Cagayan/Babuyan area can't false-match the
 *     Camiguin PROVINCE in Mindanao;
 *   • when a longer province name also matches the area (e.g. "Eastern Samar"),
 *     the shorter contained sibling ("Samar") is dropped — no sibling cross-match. */
function provincesForArea(areaRaw: string): string[] {
  const stripped = (areaRaw ?? '').replace(/\([^)]*\)/g, ' ')
  const areaTokens = normalizeProvince(canonicalProvinceName(stripped)).split(' ').filter(Boolean)
  if (areaTokens.length === 0) return []
  const hits = PROVINCE_KEYS.filter((p) => containsTokens(areaTokens, p.tokens))
  return hits
    .filter((p) => !hits.some((q) => q.key !== p.key && q.tokens.length > p.tokens.length && containsTokens(q.tokens, p.tokens)))
    .map((p) => p.key)
}

/** Normalized+canonical province name → max wind-signal level. Resolves each
 *  PAGASA area to the province(s) it references (see provincesForArea), so
 *  sub-provincial phrasings still light up the whole province. The HIGHEST
 *  signal wins when several areas map to the same province. */
export function buildSignalsByProvince(signals: PagasaSignal[]): Map<string, SignalLevel> {
  const m = new Map<string, SignalLevel>()
  for (const s of signals) {
    for (const key of provincesForArea(s.province)) {
      const prev = m.get(key) ?? 0
      if (s.level > prev) m.set(key, s.level as SignalLevel)
    }
  }
  return m
}
