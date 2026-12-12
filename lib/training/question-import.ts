import type { TrainingExamQuestionOption } from '@/types/training'

export interface ParsedQuestion {
  stem: string
  options: TrainingExamQuestionOption[]
  correctKey: string
  explanation?: string
  hint?: string
}

export interface ParseResult {
  questions: ParsedQuestion[]
  errors: string[]
}

const OPTION_RE = /^(\*\s*)?([A-Za-z])[).]\s*(.+?)(\s*\*)?$/
const STEM_PREFIX_RE = /^(?:Q[:.]\s*|\d+[).]\s*)/i
const EXPLANATION_RE = /^explanation[:.]\s*(.+)$/i
const HINT_RE = /^hint[:.]\s*(.+)$/i

export function parseQuestionImport(raw: string): ParseResult {
  const questions: ParsedQuestion[] = []
  const errors: string[] = []
  const blocks = raw
    .split(/\n\s*\n/)
    .map((b) => b.split('\n').map((l) => l.trim()).filter(Boolean))
    .filter((lines) => lines.length > 0)

  blocks.forEach((lines, idx) => {
    const label = `Question ${idx + 1}`
    let stem: string | null = null
    let explanation: string | undefined
    let hint: string | undefined
    const options: TrainingExamQuestionOption[] = []
    const correctKeys: string[] = []

    for (const line of lines) {
      const hnt = line.match(HINT_RE)
      if (hnt) { hint = hnt[1].trim(); continue }
      const exp = line.match(EXPLANATION_RE)
      if (exp) { explanation = exp[1].trim(); continue }
      const opt = line.match(OPTION_RE)
      if (opt && stem !== null) {
        const key = opt[2].toUpperCase()
        const text = opt[3].trim()
        const isCorrect = Boolean(opt[1]) || Boolean(opt[4])
        options.push({ key, text })
        if (isCorrect) correctKeys.push(key)
        continue
      }
      if (stem === null) { stem = line.replace(STEM_PREFIX_RE, '').trim(); continue }
      stem = `${stem} ${line}`.trim()
    }

    if (!stem) { errors.push(`${label}: missing question text.`); return }
    if (options.length < 2) { errors.push(`${label}: needs at least two options.`); return }
    if (correctKeys.length === 0) { errors.push(`${label}: no correct option marked (use * before the letter).`); return }
    if (correctKeys.length > 1) { errors.push(`${label}: multiple correct options marked.`); return }

    questions.push({ stem, options, correctKey: correctKeys[0], explanation, hint })
  })

  return { questions, errors }
}
