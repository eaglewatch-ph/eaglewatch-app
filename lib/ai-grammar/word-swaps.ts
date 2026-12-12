// lib/ai-grammar/word-swaps.ts
// Coaching's "most common word swaps" (spec §17.4.4 O13): adjacent
// removed->added word runs from a word diff, lower-cased, trimmed, counted,
// shown when seen at least twice. Pure.
import { diffWords } from 'diff'

export type WordSwap = { from: string; to: string; count: number }

const stripEdgePunct = (w: string) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')

export function topWordSwaps(
  pairs: { original: string; suggested: string }[],
  opts: { minCount?: number; top?: number } = {},
): WordSwap[] {
  const minCount = opts.minCount ?? 2
  const top = opts.top ?? 10
  const counts = new Map<string, number>()

  for (const { original, suggested } of pairs) {
    const parts = diffWords(original, suggested)
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]
      if (!part.removed) continue
      const next = parts[i + 1]
      if (!next?.added) continue
      const from = part.value.trim().toLowerCase()
      const to = next.value.trim().toLowerCase()
      if (!from || !to) continue
      // diffWords merges neighbouring changed words into ONE run (`nakita ni`
      // -> `seen by`). An equal-length run is paired word for word so the
      // same swap counts the same wherever it sits; an unequal run has no
      // reliable word alignment, so it stays one phrase swap.
      const fromWords = from.split(/\s+/)
      const toWords = to.split(/\s+/)
      const swaps: [string, string][] = fromWords.length === toWords.length
        ? fromWords.map((w, k): [string, string] => [w, toWords[k]])
        : [[from, to]]
      for (const [rawF, rawT] of swaps) {
        // Compare words, not their punctuation: a case-only or
        // punctuation-only edit ("Nakita" -> "nakita", "sleeping," ->
        // "sleeping.") is not a word swap and would otherwise top the list.
        const f = stripEdgePunct(rawF)
        const t = stripEdgePunct(rawT)
        if (!f || !t || f === t) continue
        const key = `${f}\u0000${t}`
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
    }
  }

  return [...counts.entries()]
    .map(([key, count]) => {
      const [from, to] = key.split('\u0000')
      return { from, to, count }
    })
    .filter((s) => s.count >= minCount)
    .sort((a, b) => b.count - a.count)
    .slice(0, top)
}
