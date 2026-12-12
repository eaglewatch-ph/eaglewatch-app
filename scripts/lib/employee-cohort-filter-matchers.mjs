// Whole-file matching keeps multiline queries and SQL templates visible.
import { stripComments } from './tap-target-matchers.mjs'
import { blankCommentsAndStrings } from './csv-injection-matchers.mjs'
import { lineOf } from './viewer-projection-matchers.mjs'

export function analyzeSource(path, src) {
  const report = {}
  const text = stripComments(src, report)
  if (/\bapplyCohortFilter\b/.test(blankCommentsAndStrings(src))) return []

  // File-level exemption, like CSV rule B. Only real line comments count;
  // string literals and reasons on the following line cannot opt out.
  if ((report.spans ?? []).some(([start, end]) =>
    /^\/\/[ \t]*cohort-ok:[ \t]*\S/.test(src.slice(start, end)),
  )) return []

  const lines = src.split('\n')
  return [...text.matchAll(/\bv_employees_with_effective_detachment\b/g)].map((m) => {
    const line = lineOf(src, m.index)
    return { path, line, text: lines[line - 1].trim() }
  })
}
