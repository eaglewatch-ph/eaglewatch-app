export interface PublishInput {
  lessonCount: number
  hasExam: boolean
  questionCount: number
  drawCount: number
  passPct: number
  isRequired: boolean
  hasRequiredAck: boolean
}

export interface PublishResult { ok: boolean; reasons: string[] }

export function validateModuleForPublish(input: PublishInput): PublishResult {
  const reasons: string[] = []
  if (input.lessonCount < 1) reasons.push('Add at least one lesson before publishing.')
  if (input.hasExam) {
    if (input.questionCount < input.drawCount) {
      reasons.push(`Exam needs at least ${input.drawCount} question${input.drawCount === 1 ? '' : 's'} (has ${input.questionCount}).`)
    }
    if (input.passPct < 1 || input.passPct > 100) {
      reasons.push('Pass percentage must be between 1 and 100.')
    }
  }
  if (input.isRequired && !input.hasExam && !input.hasRequiredAck) {
    reasons.push('A required module needs an exam or a required acknowledgement.')
  }
  return { ok: reasons.length === 0, reasons }
}
