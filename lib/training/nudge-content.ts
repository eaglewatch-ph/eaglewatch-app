// lib/training/nudge-content.ts
// Pure content builder for the training "Nudge supervisor" action. Keeps the
// notification copy + kind out of the server action so it is unit-testable and
// so the onboarding dashboard and the refresher lens stay in sync. The `type`
// values are live supervisor-source registry kinds (training.guard_stuck /
// training.refresher_due) routed by lib/notifications/supervisor-notify.ts.
export type TrainingNudgeKind = 'onboarding' | 'refresher'

export interface TrainingNudgeContent {
  type: 'training.guard_stuck' | 'training.refresher_due'
  title: string
  body: string
}

export function buildTrainingNudgeContent(
  kind: TrainingNudgeKind,
  fullName: string,
): TrainingNudgeContent {
  if (kind === 'refresher') {
    return {
      type: 'training.refresher_due',
      title: 'Guard due for training re-certification',
      body: `${fullName} has a module re-certification that is due. Please follow up.`,
    }
  }
  return {
    type: 'training.guard_stuck',
    title: 'Guard stuck in onboarding training',
    body: `${fullName} has not completed required onboarding training. Please follow up.`,
  }
}

/** How many guard names to spell out before switching to "+N more". Keeps a
 *  50-guard detachment's notification readable in the bell dropdown. */
const BULK_NAME_LIMIT = 8

/**
 * Content for ONE detachment's share of a "Nudge all pending" fan-out.
 *
 * Deliberately per-detachment rather than per-guard: the supervisor audience is
 * resolved from the detachment, so sending one notification per guard would
 * deliver the same supervisor eight near-identical messages for one click.
 * One message listing their guards is both fewer notifications and more
 * actionable — they can see the whole follow-up list at once.
 *
 * `moduleTitle` names the module the chip filtered on, so the supervisor knows
 * WHAT to chase. Omitted when the nudge came from an unfiltered view.
 */
export function buildTrainingBulkNudgeContent(
  kind: TrainingNudgeKind,
  args: { fullNames: string[]; moduleTitle?: string | null },
): TrainingNudgeContent {
  const names = args.fullNames
  const shown = names.slice(0, BULK_NAME_LIMIT).join(', ')
  const extra = names.length - BULK_NAME_LIMIT
  const list = extra > 0 ? `${shown} +${extra} more` : shown
  const countPhrase = names.length === 1 ? '1 guard' : `${names.length} guards`
  const single = names.length === 1

  if (kind === 'refresher') {
    return {
      type: 'training.refresher_due',
      title: `${countPhrase} due for training re-certification`,
      body: args.moduleTitle
        ? `${countPhrase} ${single ? 'is' : 'are'} due to re-certify “${args.moduleTitle}”: ${list}. Please follow up.`
        : `${countPhrase} ${single ? 'has' : 'have'} a module re-certification due: ${list}. Please follow up.`,
    }
  }
  return {
    type: 'training.guard_stuck',
    title: `${countPhrase} stuck in onboarding training`,
    body: args.moduleTitle
      ? `${countPhrase} ${single ? 'has' : 'have'} not completed “${args.moduleTitle}”: ${list}. Please follow up.`
      : `${countPhrase} ${single ? 'has' : 'have'} not completed required onboarding training: ${list}. Please follow up.`,
  }
}
