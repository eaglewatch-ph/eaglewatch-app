// scripts/lib/viewer-projection-matchers.mjs
//
// Matchers for scripts/check-stats-viewer-projection.mjs. Split out so they are
// unit-testable against fixtures that must come back BOTH red and green — see
// scripts/__tests__/viewer-projection-matchers.test.ts. A matcher that matches
// nothing reports a clean run, which is the failure mode every guard in this
// repo shares.

/**
 * Blank out comments and string/template literals, RECORDING the spans blanked.
 * Same device as scripts/lib/stats-keys-matchers.mjs' scrubber and for the same
 * reason: a guard that reads raw lines is asking "does this LOOK like code",
 * which differs from "is this code" wherever a literal can hold the token —
 * `// import { projectCiStatsForViewer }` in a comment must not satisfy the
 * import check, and the string `'as CiStatsResult'` must not trip the cast check.
 *
 * Replacement preserves length and newlines so reported line numbers are real.
 */
export function scrub(src) {
  let out = ''
  let i = 0
  const n = src.length
  const keep = (ch) => (ch === '\n' ? '\n' : ' ')
  while (i < n) {
    const two = src.slice(i, i + 2)
    if (two === '//') {
      while (i < n && src[i] !== '\n') { out += keep(src[i]); i++ }
      continue
    }
    if (two === '/*') {
      const end = src.indexOf('*/', i + 2)
      const stop = end === -1 ? n : end + 2
      while (i < stop) { out += keep(src[i]); i++ }
      continue
    }
    const q = src[i]
    if (q === '"' || q === "'" || q === '`') {
      out += q; i++
      while (i < n) {
        // An escape is two source characters; blank BOTH, but keep a real
        // newline if one of them is one (a line continuation) so line numbers
        // downstream stay true.
        if (src[i] === '\\') { out += keep(src[i]) + keep(src[i + 1] ?? ' '); i += 2; continue }
        if (src[i] === q) { out += q; i++; break }
        out += keep(src[i]); i++
      }
      continue
    }
    out += src[i]; i++
  }
  return out
}

/** 1-indexed line number of an offset in `src`. */
export function lineOf(src, index) {
  let line = 1
  for (let i = 0; i < index && i < src.length; i++) if (src[i] === '\n') line++
  return line
}

/**
 * Does this file import anything from `spec` (an exact module specifier, as
 * written)? Reads the SCRUBBED source, so a commented-out import does not count.
 * Covers `import … from 'spec'`, a bare `import 'spec'`, and `await import('spec')`.
 */
export function importsFrom(src, spec) {
  const scrubbed = scrub(src)
  // The specifier itself lives inside a string, which the scrubber blanks — so
  // match on the RAW text but only at offsets the scrubber left as code.
  const re = new RegExp(`(?:from|import)\\s*\\(?\\s*['"\`]${spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`, 'g')
  for (let m; (m = re.exec(src)); ) {
    // The `from`/`import` keyword must be real code, not text inside a comment.
    if (scrubbed[m.index] === src[m.index]) return true
  }
  return false
}

/** Every call site of the named functions, as { name, line }. Scrubbed source. */
export function callSites(src, names) {
  const scrubbed = scrub(src)
  const out = []
  for (const name of names) {
    const re = new RegExp(`\\b${name}\\s*\\(`, 'g')
    for (let m; (m = re.exec(scrubbed)); ) out.push({ name, line: lineOf(src, m.index) })
  }
  return out.sort((a, b) => a.line - b.line)
}

/**
 * Casts that would LAUNDER the projection: `as <RawType>` / `as Partial<RawType>`
 * / `satisfies` is not enough to matter here, and `as unknown as <RawType>` is
 * caught by the same pattern (its second half is the cast that lies).
 *
 * The point is narrow and worth stating: a cast to the RAW result type tells tsc
 * that the redacted fields are present, which is exactly how the detail panel
 * re-widened a projected payload (`a.data.current as CiStatsResult`) before
 * 2026-09-14. A cast to the PROJECTED shape cannot do that — the redacted fields
 * are optional there — so it is deliberately legal.
 */
export function launderingCasts(src, rawTypes) {
  const scrubbed = scrub(src)
  const names = rawTypes.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
  const re = new RegExp(`\\bas\\s+(?:Partial\\s*<\\s*)?(${names})\\b`, 'g')
  const out = []
  for (let m; (m = re.exec(scrubbed)); ) out.push({ type: m[1], line: lineOf(src, m.index) })
  return out
}
