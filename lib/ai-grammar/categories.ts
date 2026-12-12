// The fixed correction-category enum the model must tag every non-empty
// suggestion with (spec §17.4.4). Pure, client-safe. Matches the
// ai_grammar_checks.categories CHECK 1:1 — change both together.
export const CATEGORIES = [
  'spelling', 'grammar', 'punctuation_capitalisation', 'taglish_translation', 'word_choice', 'clarity',
] as const
export type Category = typeof CATEGORIES[number]

export function isCategory(v: unknown): v is Category {
  return (CATEGORIES as readonly string[]).includes(v as string)
}

/** Plain-English chip labels for the reviewer and filing UIs (PR 3). */
export const CATEGORY_LABELS: Record<Category, string> = {
  spelling: 'Spelling',
  grammar: 'Grammar',
  punctuation_capitalisation: 'Punctuation & capitalisation',
  taglish_translation: 'Taglish → English',
  word_choice: 'Word choice',
  clarity: 'Clarity',
}
