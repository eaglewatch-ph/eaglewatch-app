// Advisory tripwires shown on a suggestion card (spec §6). Never blocks.
import { LENGTH_SHIFT_MAX, LENGTH_SHIFT_MIN } from './config'

export type DriftFlag = 'number_missing' | 'name_missing' | 'length_shift'
export type DriftResult = { flags: DriftFlag[]; missingNumbers: string[]; missingNames: string[] }

// Capitalised words that are not names (English + Tagalog function words, and
// honorific-free common openers). Case-sensitive match on the capitalised form.
const STOP = new Set([
  'The', 'A', 'An', 'He', 'She', 'They', 'We', 'I', 'It', 'At', 'On', 'In', 'And', 'But', 'Or', 'So',
  'Then', 'When', 'While', 'After', 'Before', 'Upon', 'According', 'Per', 'No', 'Yes',
  'Si', 'Sina', 'Ang', 'Ng', 'Nang', 'Sa', 'Na', 'Ay', 'Mga', 'Siya', 'Sya', 'Sila', 'Kami', 'Kami', 'Tayo',
  'Ako', 'Ikaw', 'Po', 'Opo', 'Dahil', 'Kasi', 'Tapos', 'Pero', 'Kaya', 'Yung', 'Ung', 'Nung', 'Noong',
  'Habang', 'Pagkatapos', 'Bago', 'Walang', 'May', 'Meron',
])

const NUMBER_RE = /\d+(?:[:.,/-]\d+)*/g
const WORD_RE = /[A-ZÑ][A-Za-zÑñ'-]*/g

function sentenceStart(text: string, index: number): boolean {
  const before = text.slice(0, index).trimEnd()
  return before === '' || /[.!?]$/.test(before)
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Whole-word, case-insensitive containment check. A plain substring search
// (a) is case-sensitive, so a correctly lowercased common noun ("Guard" ->
// "guard") falsely flags, and (b) matches inside an unrelated longer word
// ("Cruz" inside "Cruzado"). Boundaries are the same char class WORD_RE uses
// for a name token (letters incl. Ñ/ñ, apostrophe, hyphen), via lookaround
// rather than \b so an accented boundary char is still respected.
function containsWholeWordCI(haystack: string, word: string): boolean {
  const boundary = "[A-Za-zÑñ'-]"
  const re = new RegExp(`(?<!${boundary})${escapeRegExp(word)}(?!${boundary})`, 'i')
  return re.test(haystack)
}

export function detectFactDrift(original: string, suggested: string): DriftResult {
  const flags: DriftFlag[] = []

  // Compare against the SET of the suggestion's own whole digit runs (same
  // NUMBER_RE), not a substring search — `suggested.includes(n)` let "2" hide
  // inside "12" (2 pcs -> 12 pieces, not flagged) and let a plate fragment
  // hide inside a longer number ("1234" inside "51234").
  const suggestedNumbers = new Set(suggested.match(NUMBER_RE) ?? [])
  const missingNumbers = [...new Set(original.match(NUMBER_RE) ?? [])].filter((n) => !suggestedNumbers.has(n))
  if (missingNumbers.length) flags.push('number_missing')

  const missingNames: string[] = []
  for (const m of original.matchAll(WORD_RE)) {
    const word = m[0]
    // Sentence-start capitalised tokens are exempt per spec §6 (English/
    // Tagalog sentences routinely open with a capitalised function word, and
    // a translation is free to re-case the opening word). This does not
    // create a blind spot for a leading rank+name like "SG Dela Cruz" —
    // "SG" is exempt as the opener, but "Dela" and "Cruz" are still
    // mid-sentence tokens and are checked normally. Fact drift is an
    // advisory tripwire shown on the review card, never a blocking gate or a
    // security boundary — a human reviews every suggestion before it is
    // applied.
    if (STOP.has(word) || sentenceStart(original, m.index ?? 0)) continue
    if (!containsWholeWordCI(suggested, word) && !missingNames.includes(word)) missingNames.push(word)
  }
  if (missingNames.length) flags.push('name_missing')

  const ratio = original.length === 0 ? 1 : suggested.length / original.length
  if (ratio < LENGTH_SHIFT_MIN || ratio > LENGTH_SHIFT_MAX) flags.push('length_shift')

  return { flags, missingNumbers, missingNames }
}
