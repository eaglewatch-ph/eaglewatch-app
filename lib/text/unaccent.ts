// Diacritic folding, shared between the import matcher and the employee
// search. Mirrors the DB-side public.f_unaccent (the employees
// full_name_unaccent generated column) so a query folded here matches the
// folded column: "Niño"/"Nino" → "Nino".

const COMBINING_MARKS = /[̀-ͯ]/g

/** Strip diacritics (NFD decompose + drop combining marks). */
export function foldAccents(s: string): string {
  return (s ?? '').normalize('NFD').replace(COMBINING_MARKS, '')
}
