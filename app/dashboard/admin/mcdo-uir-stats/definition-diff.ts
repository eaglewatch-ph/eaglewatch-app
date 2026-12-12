// Human-readable difference between two stored McDo form definitions (plan Task 13: "form-definition card (hash, checked,
// diff, approve)"). Only the stored definition is kept per target, so the diff is against the one that was stored before the
// latest refresh. Titles and choice counts only: choice texts can be long, and nothing here is logged.
import type { FormDefinition, FormQuestion } from '@/lib/mcdo-form/types'

export type DefinitionChange = { kind: 'added' | 'removed' | 'changed' | 'setting'; text: string }

const byId = (def: FormDefinition): Map<string, FormQuestion> => new Map(def.questions.map((q) => [q.id, q]))

export function diffDefinitions(before: FormDefinition, after: FormDefinition): DefinitionChange[] {
  const out: DefinitionChange[] = []
  const a = byId(before)
  const b = byId(after)
  for (const [id, q] of b) {
    const old = a.get(id)
    if (!old) {
      out.push({ kind: 'added', text: `Question added: ${q.title}` })
      continue
    }
    if (old.title !== q.title) out.push({ kind: 'changed', text: `Question renamed: ${old.title} to ${q.title}` })
    if (old.type !== q.type || old.required !== q.required || old.order !== q.order) {
      out.push({ kind: 'changed', text: `Question settings changed: ${q.title}` })
    }
    const added = q.choices.filter((c) => !old.choices.includes(c))
    const removed = old.choices.filter((c) => !q.choices.includes(c))
    if (added.length || removed.length) {
      out.push({ kind: 'changed', text: `Choices changed on ${q.title}: ${added.length} added, ${removed.length} removed` })
    } else if (JSON.stringify(old.choices) !== JSON.stringify(q.choices) || JSON.stringify(old.branchInfo) !== JSON.stringify(q.branchInfo)) {
      out.push({ kind: 'changed', text: `Choice order or branching changed on ${q.title}` })
    }
  }
  for (const [id, q] of a) if (!b.has(id)) out.push({ kind: 'removed', text: `Question removed: ${q.title}` })
  for (const key of ['isAnonymous', 'requiresUniqueResponse', 'hasCaptcha', 'acceptingResponses', 'startDate', 'endDate'] as const) {
    if (before[key] !== after[key]) out.push({ kind: 'setting', text: `Form setting changed: ${key}` })
  }
  return out
}
