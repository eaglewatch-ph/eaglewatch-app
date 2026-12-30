// Pure decision logic shared by every guard sound-off write path: given the
// candidate detachment (form-picked, else the guard's home) and whether it is
// BLOCKED, decide what to record — or whether to block.
//
// "Blocked" is decided by the caller: the guard self-file path (today) blocks any
// terminated detachment; the SA / admin correction writers (createGuardSoundoffAsSA,
// updateGuardSoundoff) block only a terminated detachment on a work date it was NOT
// served (detachmentNotServedOn in guard/soundoff/actions.ts), because an auto-closed
// store is still served up to its last day and its history stays correctable.
//
// The invariant: a sound-off never lands on a detachment that was not served on its
// work date. Start/End must be at a served post (block otherwise, error on missing);
// a Day-Off needs no detachment, so a blocked candidate is dropped to null
// rather than dead-ending a guard who is mid-reconciliation.
//
// One exception: an End at the store of the Start it closes goes through even though
// that store is now blocked. A store can be closed while a guard is on duty there, and
// no other End could close that duty (one store per day, one open Start).

export type SoundoffType = 'start' | 'end' | 'day_off'

export type DetachmentDecision =
  | { kind: 'ok'; detachmentId: string | null } // record against this id (may be null for day-off)
  | { kind: 'block' }                            // terminated Start/End → reassignment error
  | { kind: 'missing' }                          // Start/End with no detachment → "pick one"

export function decideSoundoffDetachment(opts: {
  type: SoundoffType
  candidateDetachmentId: string | null
  candidateIsTerminated: boolean
  /** The store of the Start an End closes, as the SERVER read it (never from the form). */
  startDetachmentId?: string | null
}): DetachmentDecision {
  const { type, candidateDetachmentId, candidateIsTerminated, startDetachmentId } = opts

  if (type !== 'day_off' && !candidateDetachmentId) return { kind: 'missing' }

  if (candidateIsTerminated && !(type === 'end' && startDetachmentId === candidateDetachmentId)) {
    return type === 'day_off'
      ? { kind: 'ok', detachmentId: null }
      : { kind: 'block' }
  }

  return { kind: 'ok', detachmentId: candidateDetachmentId }
}
